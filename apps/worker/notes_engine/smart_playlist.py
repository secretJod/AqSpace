"""Smart playlist: three AI agents plus checks in plain code.

The learning goal comes from the videos themselves. An explicit goal sent with the request wins; otherwise the
Sequencer infers it from what the videos teach, and the playlist name is only a weak hint (a playlist called
"QA Test - Python" holding two Python lessons is about Python, not testing).

  Agent 1  Profiler    reads transcript excerpts and notes headings -> what each video teaches (quoted evidence)
  Agent 2  Sequencer   reads the profiles (+ goal or name hint)      -> the goal and the order to watch them in
  Agent 3  Gap analyst reads the profiles + goal                     -> covered / missing areas and what to add

The agents only *propose*. Code then verifies: quotes must really appear in the transcript, every video id must
exist, the order must contain each video once, a "covered" area must cite a real playlist video, and suggested
videos are real YouTube search results.

Public surface:
    analyze(goal, videos, provider, api_key, model=None, progress=None, *, name=None, notes_for=None, ...)
        -> {"result": Result, "usage": Usage}
    verify(inputs, a1, a2, a3) -> Result without candidates (pure: no network, unit-tested)
    LLMError (user-safe messages, re-exported from llm)

Transcripts come from ``ingest.get_transcript`` (so they share its 30-day disk cache with the notes pipeline).
Long videos get more, evenly spread transcript windows (within each provider's budget). When a video already has
finished notes, ``notes_for`` supplies them and their section headings and glossary terms count as topic evidence.
A video whose transcript cannot be fetched is still analysed from its title and channel (or its notes), `checks`
says so, and a video with neither transcript nor notes never drives the inferred goal.
The API key is only handled by ``llm._Client`` (header only, scrubbed from errors).

How it fits: reuses ``llm._Client`` (HTTP, retries, JSON repair) and ``ingest.get_transcript``;
``backend/app/server.py`` calls ``analyze``.  Contract: ``docs/smart-playlist-contract.md``.

Speed: profiler batches run in parallel (bounded, so a free-tier rate limit is still respected), the Sequencer
and the Gap analyst run side by side when the learner set the goal, each video's profile is cached by its prompt
(so a re-run with another goal skips the Profiler), and a whole result is cached for a few hours by its inputs.
Both caches live in ``cache.py`` (off unless ``LNA_CACHE_DIR`` is set). Every step is a traced child run.

Read next: ``verify()`` (the plain-code checks) and then ``analyze()`` at the bottom.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, wait

from . import cache as disk_cache
from . import ingest
from .ai import tracing
from .ai.key_safety import clean_api_key
from .llm import PROVIDERS, LLMError, _BadJSON, _Client, _OutputTruncated

Progress = Callable[[str, int, str], None]

WINDOW_CHARS = 1200  # one transcript window; short videos get start, middle and end
MIN_WINDOWS = 3
MAX_WINDOWS = {"groq": 5}  # Groq's free tier allows about 8k tokens per minute, so its excerpts stay small
DEFAULT_MAX_WINDOWS = 12  # about 3.6k tokens per video, four videos per call
MAX_TOPICS = 15
MAX_NOTE_TERMS = 40
MAX_AREAS = 15
MAX_SUGGESTIONS = 6
CANDIDATES_PER_TOPIC = 2
MIN_CANDIDATE_SEC, MAX_CANDIDATE_SEC = 120, 1500
LEVELS = ("beginner", "intermediate", "advanced")
KINDS = ("overview", "deep-dive", "practice")
PROFILE_WORKERS = {"groq": 1}  # Groq's token-per-minute limit makes parallel profiler calls just wait
DEFAULT_PROFILE_WORKERS = 3  # the Gemini pacer still caps requests per minute across these threads
PROFILE_CACHE_DAYS = 30  # a profile depends only on the video's transcript excerpt and the prompt
TRANSCRIPT_BUDGET_SEC = 30  # after this, videos still being read are judged from their title (fail fast)
BLOCKED_BUDGET_SEC = 3  # while YouTube is known to block us, only cached transcripts (milliseconds) are waited for
BLOCKED_MEMORY_SEC = 10 * 60  # how long a "YouTube is blocking this server" answer is remembered
SMART_READ_TIMEOUT = 45  # seconds per model call: Smart arrange replies are small, a stuck call is retried sooner
RESULT_CACHE_SEC = 6 * 3600  # the same playlist and goal again within a few hours: answer at once
CACHE_VERSION = 1  # bump when the cached profile or result shape changes

# ---------------------------------------------------------------------------
# 1. Prompts
# ---------------------------------------------------------------------------
SYS_1 = """You are the Profiler in a learning-playlist assistant. You read transcript excerpts of several videos and \
describe what each video actually teaches. Use ONLY what the excerpt says. Never add outside knowledge.

For every video return:
- level: beginner | intermediate | advanced (judge from the excerpt)
- summary: one plain sentence
- topics: the distinct concepts the video teaches, at most `max_topics` (given per video; long videos cover more, so \
list every distinct concept you can prove). Each topic has `name` (2-4 words) and `evidence`, a SHORT quote of at \
most 12 words copied EXACTLY from the excerpt, or one notes heading or glossary term copied EXACTLY. If you cannot \
quote it, leave the topic out.
- prerequisites: up to 3 concepts a viewer should already know (short names, may be empty)
If a video has neither excerpt nor notes, judge it from the title only and return an empty topics list.
Return ONE JSON object only."""

USER_1 = """Return JSON: {{"profiles":[{{"video_id":"...","level":"...","summary":"...","topics":[{{"name":"...","evidence":"..."}}],"prerequisites":["..."]}}]}}
One profile per video, same order, same video_id.

VIDEOS:
{videos}"""

SYS_2 = """You are the Sequencer in a learning-playlist assistant. Given profiles of the videos a learner saved, \
state the learning goal they serve and decide the best order to watch them so that each video builds on the \
previous ones.

Rules:
- `goal`: a short phrase (at most 10 words) naming what these videos teach together. When the learner set a goal, \
repeat it. Otherwise infer it from the profiles' topics and summaries; the playlist name is only a weak hint and when \
it disagrees with the content, trust the content. Never base the goal on a video marked "no transcript".
- Foundations and overviews first, specialised or advanced material later. Respect each video's prerequisites.
- Put a video that does not serve the goal into `unplaced` with a reason, do not force it into the path.
- Every video_id appears exactly once, either in `order` or in `unplaced`. Use only the ids you are given.
- Each `reason` is one short sentence that refers to what the video teaches.
Return ONE JSON object only."""

USER_2 = """{goal_line}

Return JSON: {{"goal":"...","order":[{{"video_id":"...","reason":"..."}}],"unplaced":[{{"video_id":"...","reason":"..."}}],"path_summary":"one sentence"}}

VIDEO PROFILES:
{profiles}"""

SYS_3 = """You are the Gap Analyst in a learning-playlist assistant. You are given the learner's GOAL. The saved \
videos are the topics they cover so far. Compare them with what someone pursuing that goal needs.

Rules:
- List 8 to 12 `areas` a learner needs for this goal, from fundamentals to more advanced.
- status: covered (a saved video teaches it), partial (touched on only briefly), missing (no saved video teaches it).
- For covered or partial, `covered_by` must list the video_ids that teach it. Cite only ids you are given, and only if \
that video's topics really include the area. Missing areas have an empty `covered_by`.
- priority: high | medium | low, how important the area is for the goal.
- `suggestions`: for the missing or partial areas with the highest priority (at most 6), give a `search_query` a person \
could type into YouTube to find a good short video on exactly that area, and `kind` (overview | deep-dive | practice).
- Videos that do not belong to the goal go in `off_goal` with a reason.
Return ONE JSON object only."""

USER_3 = """Goal: "{goal}"

Return JSON: {{"areas":[{{"area":"...","why":"one short sentence","status":"covered|partial|missing","covered_by":["video_id"],"priority":"high|medium|low"}}],"suggestions":[{{"topic":"...","reason":"...","search_query":"...","kind":"overview|deep-dive|practice"}}],"off_goal":[{{"video_id":"...","reason":"..."}}]}}

VIDEO PROFILES:
{profiles}"""


# ---------------------------------------------------------------------------
# 2. Helpers
# ---------------------------------------------------------------------------
def _report(cb: Progress | None, stage: str, pct: int, msg: str) -> None:
    if cb:
        try:
            cb(stage, max(0, min(100, int(pct))), msg)
        except Exception:  # noqa: BLE001 - a broken progress callback must not kill the job
            pass


def _mmss(sec: float) -> str:
    sec = int(sec)
    return f"{sec // 60:02d}:{sec % 60:02d}"


def _fmt_dur(sec) -> str:
    sec = int(sec or 0)
    return f"{sec // 60}:{sec % 60:02d}"


def _windows_for(duration_sec: int, provider: str) -> int:
    """How many transcript windows a video gets: 3, plus one per 10 minutes beyond the first 10, capped per provider."""
    extra = max(0, int(duration_sec or 0) - 600) // 600
    return min(MIN_WINDOWS + extra, MAX_WINDOWS.get(provider, DEFAULT_MAX_WINDOWS))


def _excerpt(segments: list[dict], windows: int = MIN_WINDOWS) -> str:
    """`windows` evenly spread windows of the transcript (all of it if it is short), with [mm:ss] markers.

    The first window starts at the beginning and the last one ends at the end, so a long course is sampled across
    its whole length instead of only its introduction."""
    text = " ".join(f"[{_mmss(s['start'])}] {s['text']}" for s in segments)
    windows = max(MIN_WINDOWS, int(windows))
    if len(text) <= WINDOW_CHARS * windows:
        return text
    span = len(text) - WINDOW_CHARS
    starts = [round(i * span / (windows - 1)) for i in range(windows)]
    return " ... ".join(text[a : a + WINDOW_CHARS] for a in starts)


def _notes_terms(notes: object) -> list[str]:
    """Section titles and glossary terms of finished notes (empty when the notes are missing or malformed)."""
    if not isinstance(notes, dict):
        return []
    terms = [_s(s.get("title"), 80) for s in _rows(notes.get("sections"))]
    terms += [_s(g.get("term"), 80) for g in _rows(notes.get("glossary"))]
    seen, out = set(), []
    for t in terms:
        key = _norm(t)
        if key and key not in seen and key != "untitled section":
            seen.add(key)
            out.append(t)
    return out[:MAX_NOTE_TERMS]


def _norm(s: str) -> str:
    """Lower-case, drop [mm:ss] markers and punctuation, squeeze spaces: so a quote can be matched to the transcript."""
    s = re.sub(r"\[\d+:\d+\]", " ", s.lower())
    return " ".join(re.sub(r"[^a-z0-9 ]+", "", s).split())


def _is_grounded(quote: str, excerpt: str) -> bool:
    q = _norm(quote or "")
    return len(q.split()) >= 2 and q in _norm(excerpt)


def _is_grounded_in_video(quote: str, video: dict) -> bool:
    """A quote from the transcript excerpt, or exactly one heading or glossary term of the video's finished notes."""
    if _is_grounded(quote, video["excerpt"]):
        return True
    q = _norm(quote or "")
    return bool(q) and q in {_norm(t) for t in video.get("notes_terms") or []}


def _has_content(video: dict) -> bool:
    """True when the video was read (transcript or finished notes), not only judged from its title."""
    return bool(video["excerpt"] or video.get("notes_terms"))


def _s(v, limit: int = 400) -> str:
    return " ".join(str(v or "").split())[:limit]


def _rows(v) -> list[dict]:
    """The dict items of a list the model returned (anything else is ignored)."""
    return [r for r in v if isinstance(r, dict)] if isinstance(v, list) else []


def _clean_videos(videos: list[dict]) -> list[dict]:
    out, seen = [], set()
    for v in videos or []:
        vid = v.get("id") if isinstance(v, dict) else None
        if not isinstance(vid, str) or not ingest.VIDEO_ID_RE.match(vid) or vid in seen:
            continue
        seen.add(vid)
        d = v.get("duration_sec")
        out.append(
            {
                "id": vid,
                "title": _s(v.get("title"), 200) or f"YouTube video {vid}",
                "channel": _s(v.get("channel"), 120),
                "duration_sec": int(d) if isinstance(d, (int, float)) and not isinstance(d, bool) and d > 0 else 0,
            }
        )
    return out


# ---------------------------------------------------------------------------
# 3. Transcripts
# ---------------------------------------------------------------------------
_blocked_until = 0.0  # time.monotonic() until which YouTube is assumed to block transcript requests


def _fetch_excerpts(
    videos: list[dict],
    progress: Progress | None,
    *,
    groq_key: str | None = None,
    work_dir: str | None = None,
    notes_for: Callable[[str], dict | None] | None = None,
    budget_sec: float | None = None,
) -> None:
    """Adds `excerpt` ("" when no transcript could be fetched) and `notes_terms` to every video.

    The one transcript path is ``ingest.get_transcript``: its 30-day disk cache, the captions API / yt-dlp fallbacks
    and the Whisper speech-to-text path (Groq with ``groq_key``, or local Whisper) with checkpoints in ``work_dir``.
    A video's `windows` (default 3) sets how much of its transcript is sampled. ``notes_for(video_id)`` returns
    that video's finished notes or None; a failing lookup only means no notes.

    Fails fast: once YouTube reports that it is blocking this server, the remaining videos are not tried, and
    after ``budget_sec`` (default ``TRANSCRIPT_BUDGET_SEC``, or ``BLOCKED_BUDGET_SEC`` for a few minutes after a
    block) the videos still being read are judged from their
    title. Fetches that are still running keep going in the background and fill the transcript cache for next time.
    """
    global _blocked_until
    if budget_sec is not None:
        budget = budget_sec
    elif time.monotonic() < _blocked_until:
        budget = BLOCKED_BUDGET_SEC  # a block was seen minutes ago: do not wait for YouTube again
    else:
        budget = TRANSCRIPT_BUDGET_SEC
    found: dict[str, tuple[str, list[str]]] = {}
    lock = threading.Lock()
    blocked = threading.Event()

    def one(v: dict) -> None:
        excerpt = ""
        if not blocked.is_set():
            try:
                t = ingest.get_transcript(
                    f"https://www.youtube.com/watch?v={v['id']}", groq_key=groq_key, work_dir=work_dir
                )
                excerpt = _excerpt(t["segments"], v.get("windows", MIN_WINDOWS))
            except Exception as e:  # noqa: BLE001 - IngestError or anything odd: this video is analysed from its title
                if getattr(e, "code", "") == "youtube_blocked":
                    blocked.set()
        try:
            terms = _notes_terms(notes_for(v["id"])) if notes_for else []
        except Exception:  # noqa: BLE001 - notes are optional evidence
            terms = []
        with lock:
            found[v["id"]] = (excerpt, terms)
            done = len(found)
        _report(
            progress,
            "transcripts",
            2 + int(23 * done / len(videos)),
            f"Reading {len(videos)} lectures ({done}/{len(videos)})...",
        )

    pool = ThreadPoolExecutor(max_workers=4)
    futures = [pool.submit(one, v) for v in videos]
    wait(futures, timeout=budget)
    pool.shutdown(wait=False, cancel_futures=True)
    with lock:
        for v in videos:
            v["excerpt"], v["notes_terms"] = found.get(v["id"], ("", []))
    if blocked.is_set():
        _blocked_until = time.monotonic() + BLOCKED_MEMORY_SEC
        _report(progress, "transcripts", 25, "YouTube is not giving out transcripts right now, using the titles...")


# ---------------------------------------------------------------------------
# 4. Agents
# ---------------------------------------------------------------------------
def _max_topics(v: dict) -> int:
    """More topics for videos we sampled more of (or have notes for): 5 for a short video, up to 15."""
    return min(MAX_TOPICS, max(5, 2 + v.get("windows", MIN_WINDOWS) + len(v.get("notes_terms") or []) // 3))


def _video_block(v: dict) -> str:
    terms = v.get("notes_terms") or []
    if v["excerpt"]:
        excerpt = v["excerpt"]
    elif terms:
        excerpt = "(transcript unavailable - use the notes headings below as evidence)"
    else:
        excerpt = "(transcript unavailable - judge from the title only, topics must be empty)"
    block = (
        f"--- video_id: {v['id']}\ntitle: {v['title']}\nchannel: {v['channel']}\n"
        f"length: {_fmt_dur(v['duration_sec'])}\nmax_topics: {_max_topics(v)}\nexcerpt: {excerpt}"
    )
    if terms:
        block += "\nnotes headings and glossary terms: " + " | ".join(terms)
    return block


def _compact_profiles(inputs: dict, profiles: dict) -> str:
    rows = []
    for v in inputs["videos"]:
        p = profiles.get(v["id"], {})
        row = {
            "video_id": v["id"],
            "title": v["title"],
            "length": _fmt_dur(v["duration_sec"]),
            "level": p.get("level", "?"),
            "summary": p.get("summary", ""),
            "topics": [t["name"] for t in p.get("topics", [])],
            "prerequisites": p.get("prerequisites", []),
        }
        if not _has_content(v):
            row["note"] = "no transcript, only the title is known; do not use this video to infer the goal"
        rows.append(row)
    return json.dumps(rows, ensure_ascii=False, indent=1)


def _ask_profiles(client: _Client, vids: list[dict]) -> list[dict]:
    msgs = (SYS_1, USER_1.format(videos="\n\n".join(_video_block(v) for v in vids)))
    budget = sum(max(1000, 120 * _max_topics(v) + 400) for v in vids) + 1200
    try:
        out = client.ask_json(msgs, max_tokens=budget, temperature=0.1, read_timeout=SMART_READ_TIMEOUT)
    except (_OutputTruncated, _BadJSON):
        if len(vids) == 1:
            return []  # this video gets an empty profile; verify() says so
        mid = len(vids) // 2  # too much for one reply: half the videos per call
        return _ask_profiles(client, vids[:mid]) + _ask_profiles(client, vids[mid:])
    return _rows(out.get("profiles") if isinstance(out, dict) else out)


def _profile_key(provider: str, model: str, v: dict) -> str:
    """Cache key of one video's profile: the exact prompt block, the prompt and the model (never the API key)."""
    return disk_cache.make_key("smart_profile", CACHE_VERSION, provider, model, SYS_1, USER_1, _video_block(v))


def _profile_all(client: _Client, videos: list[dict], progress: Progress | None) -> list[dict]:
    """Profiles of every video: cached ones first, the rest in batches run on a small thread pool.

    Batches are independent, so they run in parallel (``PROFILE_WORKERS``); the client's pacer keeps the
    provider's per-minute limits. Each fresh profile is cached under its own video's key."""
    provider, model = client.provider, client.model
    keys = {v["id"]: _profile_key(provider, model, v) for v in videos}
    cached: dict[str, dict] = {}
    for v in videos:
        hit = disk_cache.get("smart_profile", keys[v["id"]], max_age_sec=PROFILE_CACHE_DAYS * 86400)
        if isinstance(hit, dict) and hit.get("video_id") == v["id"]:
            cached[v["id"]] = hit
    todo = [v for v in videos if v["id"] not in cached]
    batch = 2 if provider == "groq" else 4  # Groq free tier: ~8k tokens per minute, keep calls small
    batches = [todo[i : i + batch] for i in range(0, len(todo), batch)]
    n, done, lock = len(videos), len(cached), threading.Lock()
    _report(progress, "profiling", 25 + int(30 * done / n), f"Understanding the lectures ({done}/{n})...")

    def one(vids: list[dict]) -> list[dict]:
        nonlocal done
        rows = _ask_profiles(client, vids)
        mine = {v["id"] for v in vids}
        for row in rows:
            if row.get("video_id") in mine:
                disk_cache.put("smart_profile", keys[row["video_id"]], row)
        with lock:
            done += len(vids)
            _report(progress, "profiling", 25 + int(30 * done / n), f"Understanding the lectures ({done}/{n})...")
        return rows

    workers = min(len(batches), PROFILE_WORKERS.get(provider, DEFAULT_PROFILE_WORKERS)) or 1
    with ThreadPoolExecutor(max_workers=workers) as pool:
        fresh = [row for rows in pool.map(one, batches) for row in rows]
    return [cached[v["id"]] for v in videos if v["id"] in cached] + fresh


def _result_key(provider: str, model: str, explicit: str, name: str, videos: list[dict]) -> str:
    """Cache key of a whole run: provider, model, goal, name and each video's id, title, length and notes terms."""
    vids = [(v["id"], v["title"], v["channel"], v["duration_sec"], v.get("notes_terms") or []) for v in videos]
    return disk_cache.make_key("smart_result", CACHE_VERSION, provider, model, explicit, name, vids, SYS_2, SYS_3)


def _grounded_profiles(inputs: dict, agent1: dict) -> tuple[dict, dict]:
    """Keep only topics whose quoted evidence really is in the transcript excerpt. Returns (profiles, stats)."""
    by_id = {v["id"]: v for v in inputs["videos"]}
    out, kept, total = {}, 0, 0
    for p in _rows(agent1.get("profiles")):
        vid = p.get("video_id")
        if vid not in by_id:
            continue
        topics = []
        for t in (p.get("topics") or [])[:MAX_TOPICS]:
            total += 1
            if (
                isinstance(t, dict)
                and _s(t.get("name"), 80)
                and _is_grounded_in_video(t.get("evidence", ""), by_id[vid])
            ):
                topics.append({"name": _s(t.get("name"), 80), "evidence": str(t["evidence"])})
                kept += 1
        out[vid] = {
            "level": p.get("level") if p.get("level") in LEVELS else "?",
            "summary": _s(p.get("summary")),
            "topics": topics,
            "prerequisites": [_s(x, 80) for x in (p.get("prerequisites") or [])][:3],
        }
    return out, {"topics_claimed": total, "topics_grounded": kept}


# ---------------------------------------------------------------------------
# 5. Verification
# ---------------------------------------------------------------------------
def verify(inputs: dict, a1: dict, a2: dict, a3: dict) -> dict:
    """Turns raw agent answers into a safe Result (candidates still empty) and records every correction in `checks`.

    inputs = {"goal": str, "videos": [{"id", "title", "channel", "duration_sec", "excerpt"}]}; excerpt "" = no transcript.
    """
    ids = [v["id"] for v in inputs["videos"]]
    known = set(ids)
    checks: list[str] = []

    goal_source = inputs.get("goal_source", "request")
    name = inputs.get("playlist_name", "")
    if goal_source == "inferred":
        checks.append(
            f'Goal inferred from what the videos teach: "{inputs["goal"]}"'
            + (f' (playlist name "{name}" used only as a hint).' if name else ".")
        )
    elif goal_source == "name":
        checks.append("Goal taken from the playlist name, because no video's content could be read to infer it.")

    no_transcript = [v for v in inputs["videos"] if not v["excerpt"]]
    blind = [v["title"] for v in no_transcript if not v.get("notes_terms")]
    from_notes = [v["title"] for v in no_transcript if v.get("notes_terms")]
    if blind:
        checks.append(
            f"No transcript could be fetched for {len(blind)} video(s) ({'; '.join(t[:50] for t in blind[:5])}); "
            "they were judged from the title and channel only and did not shape the goal."
        )
    if from_notes:
        checks.append(
            f"No transcript could be fetched for {len(from_notes)} video(s) "
            f"({'; '.join(t[:50] for t in from_notes[:5])}); their finished notes were used instead."
        )
    with_notes = sum(1 for v in inputs["videos"] if v.get("notes_terms"))

    profiles, stats = _grounded_profiles(inputs, a1)
    dropped = stats["topics_claimed"] - stats["topics_grounded"]
    checks.append(
        f"Agent 1: {stats['topics_grounded']} of {stats['topics_claimed']} claimed topics were backed by a quote "
        f"found in the transcript" + (f"; {dropped} unsupported topic(s) removed." if dropped else ".")
    )
    noprofile = [v for v in ids if v not in profiles]
    if noprofile:
        checks.append(f"Agent 1 returned no profile for {len(noprofile)} video(s); they are shown without topics.")
    video_topics = {}
    for v in ids:
        p = profiles.get(v, {})
        video_topics[v] = {
            "level": p.get("level") if p.get("level") in LEVELS else "intermediate",
            "summary": p.get("summary", ""),
            "topics": [t["name"] for t in p.get("topics", [])],
        }

    order, seen = [], set()
    for row in _rows(a2.get("order")):
        vid = row.get("video_id")
        if vid in known and vid not in seen:
            seen.add(vid)
            order.append({"video_id": vid, "reason": _s(row.get("reason"))})
    unplaced = []
    for row in _rows(a2.get("unplaced")):
        vid = row.get("video_id")
        if vid in known and vid not in seen:
            seen.add(vid)
            unplaced.append({"video_id": vid, "reason": _s(row.get("reason"))})
    lost = [v for v in ids if v not in seen]
    for vid in lost:
        order.append({"video_id": vid, "reason": "Not placed by the Sequencer, kept at the end."})
    checks.append(
        "Agent 2: every video appears exactly once"
        + (f"; {len(lost)} missing video(s) re-added at the end." if lost else ".")
    )

    areas, downgraded = [], 0
    for a in _rows(a3.get("areas"))[:MAX_AREAS]:
        name = _s(a.get("area"), 120)
        if not name:
            continue
        status = a.get("status") if a.get("status") in ("covered", "partial", "missing") else "missing"
        cited = []
        for v in a.get("covered_by") or []:
            if v in known and v not in cited:
                cited.append(v)
        if status in ("covered", "partial") and not cited:
            status, downgraded = "missing", downgraded + 1
        if status == "missing":
            cited = []
        areas.append(
            {
                "area": name,
                "why": _s(a.get("why")),
                "status": status,
                "covered_by": cited,
                "priority": a.get("priority") if a.get("priority") in ("high", "medium", "low") else "medium",
            }
        )
    checks.append(
        "Agent 3: every 'covered' claim cites a real video from the playlist"
        + (f"; {downgraded} claim(s) without a valid citation were changed to 'missing'." if downgraded else ".")
    )

    off_goal, flagged = [], set()
    for r in _rows(a3.get("off_goal")):
        if r.get("video_id") in known and r["video_id"] not in flagged:
            flagged.add(r["video_id"])
            off_goal.append({"video_id": r["video_id"], "reason": _s(r.get("reason"))})
    suggestions = []
    for s in _rows(a3.get("suggestions"))[:MAX_SUGGESTIONS]:
        topic, q = _s(s.get("topic"), 120), _s(s.get("search_query"), 150)
        if topic and q:
            suggestions.append(
                {
                    "topic": topic,
                    "reason": _s(s.get("reason")),
                    "kind": s.get("kind") if s.get("kind") in KINDS else "overview",
                    "search_query": q,
                    "candidates": [],
                }
            )
    return {
        "goal": inputs["goal"],
        "goal_source": goal_source,
        "playlist_name": name,
        "path_summary": _s(a2.get("path_summary")),
        "order": order,
        "unplaced": unplaced,
        "off_goal": off_goal,
        "areas": areas,
        "suggestions": suggestions,
        "video_topics": video_topics,
        "checks": checks,
        "stats": {
            "topics_claimed": stats["topics_claimed"],
            "topics_grounded": stats["topics_grounded"],
            "videos_readded_to_order": len(lost),
            "areas_downgraded_to_missing": downgraded,
            "suggestions": len(suggestions),
            "candidates_found": 0,
            "videos_without_transcript": len(no_transcript),
            "videos_with_notes": with_notes,
        },
    }


def choose_goal(explicit: str, name: str, inferred: object, videos: list[dict]) -> tuple[str, str]:
    """Decide the learning goal: ``(goal, source)`` with source ``request``, ``inferred`` or ``name``.

    An explicit goal always wins. Otherwise the Sequencer's inferred goal is used, but only when at least one video
    was actually read (transcript or notes); a goal inferred from titles alone would just echo the name."""
    if explicit:
        return explicit, "request"
    guess = _s(inferred, 120) if isinstance(inferred, str) else ""
    if guess and any(_has_content(v) for v in videos):
        return guess, "inferred"
    return name, "name"


# ---------------------------------------------------------------------------
# 6. Candidates
# ---------------------------------------------------------------------------
def _search_youtube(query: str, exclude: set[str], limit: int = CANDIDATES_PER_TOPIC) -> list[dict]:
    """Real YouTube search results via yt-dlp (no API key). Skips videos already in the playlist and very short/long ones."""
    try:
        import yt_dlp

        opts = dict(ingest._YTDLP_COMMON, skip_download=True, extract_flat=True, noplaylist=False)
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(f"ytsearch8:{query}", download=False)
    except Exception:  # noqa: BLE001 - a failed search just means no candidates for this topic
        return []
    found = []
    for e in _rows((info or {}).get("entries")):
        vid, d = e.get("id"), e.get("duration")
        if not isinstance(vid, str) or not ingest.VIDEO_ID_RE.match(vid) or vid in exclude:
            continue
        if not isinstance(d, (int, float)) or isinstance(d, bool) or not MIN_CANDIDATE_SEC <= d <= MAX_CANDIDATE_SEC:
            continue
        found.append(
            {
                "id": vid,
                "title": ingest._plain(e.get("title"), 200),
                "channel": ingest._plain(e.get("channel") or e.get("uploader"), 120),
                "duration_sec": int(d),
                "url": f"https://www.youtube.com/watch?v={vid}",
            }
        )
        if len(found) >= limit:
            break
    return found


def _add_candidates(result: dict, known: set[str]) -> None:
    sugg = result["suggestions"]
    with ThreadPoolExecutor(max_workers=3) as pool:
        hits = list(pool.map(lambda s: _search_youtube(s["search_query"], known), sugg))
    used = set(known)
    for s, cands in zip(sugg, hits, strict=True):  # one video is offered for one topic only
        s["candidates"] = [c for c in cands if c["id"] not in used]
        used.update(c["id"] for c in s["candidates"])
    n_real = sum(len(s["candidates"]) for s in sugg)
    result["stats"]["candidates_found"] = n_real
    result["checks"].append(
        f"Suggestions: {n_real} real YouTube candidates found for {len(sugg)} suggested topics "
        "(candidates are search results, not yet vetted against the transcript)."
    )


# ---------------------------------------------------------------------------
# 7. Usage ledger
# ---------------------------------------------------------------------------
class _Meter:
    """Counts the real tokens and seconds of every HTTP call a client makes (Gemini and OpenAI-style responses)."""

    def __init__(self, client: _Client):
        self.calls = self.tokens = 0
        self.api_seconds = 0.0
        self._lock = threading.Lock()  # profiler batches call the client from several threads
        real_post = client._post

        # Forward every argument untouched, so the meter keeps working when the client's request signature changes.
        def metered_post(*args, **kwargs):
            t = time.time()
            data = real_post(*args, **kwargs)
            u, g = data.get("usage") or {}, data.get("usageMetadata") or {}
            with self._lock:
                self.api_seconds += time.time() - t
                self.calls += 1
                self.tokens += int(u.get("total_tokens") or g.get("totalTokenCount") or 0)
            return data

        client._post = metered_post


class _Step:
    """One Smart arrange step: a traced child run plus its wall time in ``steps[name]`` (seconds)."""

    def __init__(self, name: str, steps: dict, inputs: dict, keys: tuple[str, ...], parent: object = None):
        self.name, self.steps, self.inputs, self.keys, self.parent = name, steps, inputs, keys, parent

    def __enter__(self) -> _Step:
        self.t = time.monotonic()
        self.cm = tracing.span(f"smart_arrange.{self.name}", inputs=self.inputs, keys=self.keys, parent=self.parent)
        self.run = self.cm.__enter__()
        return self

    def __exit__(self, *exc) -> bool:
        took = time.monotonic() - self.t
        self.steps[self.name] = self.steps.get(self.name, 0.0) + took
        self.run.add_metadata(step=self.name, seconds=round(took, 3))
        self.cm.__exit__(*exc)
        return False


# ---------------------------------------------------------------------------
# 8. Public API
# ---------------------------------------------------------------------------
def analyze(
    goal: str,
    videos: list[dict],
    provider: str,
    api_key: str,
    model: str | None = None,
    progress: Progress | None = None,
    *,
    name: str | None = None,
    groq_key: str | None = None,
    work_dir: str | None = None,
    notes_for: Callable[[str], dict | None] | None = None,
) -> dict:
    """Arrange a playlist (see ``_analyze``); one traced parent run when LangSmith is on."""
    with tracing.span(
        "smart_arrange",
        inputs={"goal": goal, "name": name, "videos": videos},
        metadata={"provider": provider, "model": model, "task": "smart_arrange"},
        keys=(api_key or "", groq_key or ""),
    ) as run:
        out = _analyze(
            goal,
            videos,
            provider,
            api_key,
            model,
            progress,
            name=name,
            groq_key=groq_key,
            work_dir=work_dir,
            notes_for=notes_for,
        )
        run.end(out)
        return out


def _analyze(
    goal: str,
    videos: list[dict],
    provider: str,
    api_key: str,
    model: str | None = None,
    progress: Progress | None = None,
    *,
    name: str | None = None,
    groq_key: str | None = None,
    work_dir: str | None = None,
    notes_for: Callable[[str], dict | None] | None = None,
) -> dict:
    """Videos [{id,title,channel,duration_sec}] + goal / playlist name -> {"result": Result, "usage": Usage}.

    With ``name`` given, ``goal`` is the learner's explicit goal ("" to infer it from the videos) and ``name`` is the
    playlist name, a weak hint. Without ``name`` (older callers), ``goal`` is the playlist name and the goal is
    inferred. ``notes_for(video_id)`` returns a video's finished notes or None; their headings become evidence.

    Raises LLMError (user-safe message) on failure. Usage `wall_seconds` is the whole run, `api_seconds` the time spent
    inside the provider's API, `waiting_seconds` the rest (transcripts, rate-limit pacing, searches), `steps` the wall seconds of each
    step and `cached` whether the whole result came from the result cache.
    `groq_key` enables Groq Whisper for videos without captions (default: $GROQ_API_KEY, or `api_key` when the
    provider is groq); `work_dir` is ingest's speech-to-text checkpoint dir (default: ingest's own default).
    """
    if provider not in PROVIDERS:
        raise LLMError(f"Unknown provider '{_s(provider, 40)}'. Choose one of: {', '.join(PROVIDERS)}.")
    key = clean_api_key(api_key)
    model = (model or "").strip() or PROVIDERS[provider]["default_model"]
    if provider == "gemini":
        model = model.removeprefix("models/")
    if not re.fullmatch(r"[A-Za-z0-9._\-/:]+", model):
        raise LLMError("Invalid model name.")
    if name is None:
        explicit, name = "", _s(goal, 120)
    else:
        explicit, name = _s(goal, 120), _s(name, 120)
    videos = _clean_videos(videos)
    if not (explicit or name) or len(videos) < 2:
        raise LLMError("A smart playlist needs a name or a goal and at least two videos.")
    for v in videos:
        v["windows"] = _windows_for(v["duration_sec"], provider)

    t0 = time.time()
    client = _Client(provider, key, model)
    client.task = "smart_arrange"
    client.trace_parent = tracing.current_parent()
    meter = _Meter(client)
    steps: dict[str, float] = {}

    def step(name: str, **inputs):
        """A traced child run for one step; its wall time also goes into ``usage.steps``."""
        return _Step(name, steps, inputs, (key, groq_key or ""), client.trace_parent)

    try:
        n = len(videos)
        _report(progress, "transcripts", 2, f"Reading {n} lectures...")
        stt_key = (
            groq_key or os.environ.get("GROQ_API_KEY") or (key if provider == "groq" else "") or ""
        ).strip() or None
        with step("transcripts", videos=n):
            _fetch_excerpts(videos, progress, groq_key=stt_key, work_dir=work_dir, notes_for=notes_for)
        inputs = {"goal": explicit or name, "playlist_name": name, "videos": videos}

        rkey = _result_key(provider, model, explicit, name, videos)
        hit = disk_cache.get("smart_result", rkey, max_age_sec=RESULT_CACHE_SEC)
        if isinstance(hit, dict) and isinstance(hit.get("result"), dict):
            _report(progress, "candidates", 99, "Done (same playlist and goal as a recent run).")
            wall = time.time() - t0
            usage = {
                "calls": 0,
                "total_tokens": 0,
                "wall_seconds": round(wall, 1),
                "api_seconds": 0.0,
                "waiting_seconds": round(wall, 1),
                "cached": True,
                "steps": {k: round(v, 2) for k, v in steps.items()},
            }
            return {"result": hit["result"], "usage": usage}

        with step("profiling", videos=n):
            profiles = _profile_all(client, videos, progress)
        a1 = {"profiles": profiles}
        grounded, _stats = _grounded_profiles(inputs, a1)
        compact = _compact_profiles(inputs, grounded)

        _report(progress, "ordering", 56, "Ordering the lectures...")
        if explicit:
            goal_line = f'Goal (set by the learner): "{explicit}"'
        else:
            goal_line = (
                f'Playlist name (a weak hint only, it may be misleading): "{name}"\n'
                "Infer the goal from what the videos actually teach; if the name conflicts with the content, "
                "trust the content."
            )

        def ask_order() -> dict:
            with step("ordering"):
                out = client.ask_json(
                    (SYS_2, USER_2.format(goal_line=goal_line, profiles=compact)),
                    max_tokens=3500 if provider == "groq" else 2500 + 150 * n,
                    temperature=0.1,
                    read_timeout=SMART_READ_TIMEOUT,
                )
            return out if isinstance(out, dict) else {}

        def ask_gaps(goal: str) -> dict:
            with step("gaps"):
                out = client.ask_json(
                    (SYS_3, USER_3.format(goal=goal, profiles=compact)),
                    max_tokens=3500,
                    temperature=0.1,
                    read_timeout=SMART_READ_TIMEOUT,
                )
            return out if isinstance(out, dict) else {}

        if explicit and provider != "groq":
            # The goal is known, so the Gap analyst does not need the Sequencer's answer: ask both at once.
            _report(progress, "gaps", 60, "Ordering the lectures and finding gaps...")
            with ThreadPoolExecutor(max_workers=2) as pool:
                f2, f3 = pool.submit(ask_order), pool.submit(ask_gaps, explicit)
                a2, a3 = f2.result(), f3.result()
            goal, source = choose_goal(explicit, name, a2.get("goal"), videos)
        else:
            a2 = ask_order()
            goal, source = choose_goal(explicit, name, a2.get("goal"), videos)
            _report(progress, "gaps", 70, "Finding gaps against your goal...")
            a3 = ask_gaps(goal)
        inputs.update(goal=goal, goal_source=source)

        _report(progress, "checking", 84, "Checking the answers against the transcripts...")
        with step("checking"):
            result = verify(inputs, a1, a2, a3)
        _report(progress, "candidates", 88, "Finding real videos for the missing topics...")
        with step("candidates", suggestions=len(result["suggestions"])):
            _add_candidates(result, {v["id"] for v in videos})
        disk_cache.put("smart_result", rkey, {"result": result})
    except LLMError:
        raise
    except Exception as e:  # noqa: BLE001 - never leak internals/keys
        raise LLMError(f"Unexpected error while analysing the playlist ({type(e).__name__}). Please retry.") from None

    wall = time.time() - t0
    usage = {
        "calls": meter.calls,
        "total_tokens": meter.tokens,
        "wall_seconds": round(wall, 1),
        "api_seconds": round(meter.api_seconds, 1),
        "waiting_seconds": round(max(0.0, wall - meter.api_seconds), 1),
        "cached": False,
        "steps": {k: round(v, 2) for k, v in steps.items()},
    }
    return {"result": result, "usage": usage}
