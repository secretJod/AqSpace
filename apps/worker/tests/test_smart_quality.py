"""Smart arrange quality: goal inferred from the videos, long-video coverage, notes as evidence (no network).

Every test runs ``analyze`` with a scripted fake LLM client and fake transcripts, so the answers are fixed and the
plain-code checks (grounding, permutation, citations) decide what survives.
"""

import pytest

from notes_engine import smart_playlist as sp

SECRET = "AIza-test-SECRET-1234567890"
PY1, PY2, LONG, BLOCKED = "pppppppppp1", "pppppppppp2", "llllllllll1", "bbbbbbbbbb1"

TRANSCRIPTS = {
    PY1: "In this lesson we install Python and write our first print statement. "
    "Variables store values like numbers and strings.",
    PY2: "Now we learn if statements and for loops in Python. A function groups code you can reuse.",
}


def long_course() -> list[dict]:
    """A four-hour course: one distinct concept every few minutes, so the whole length must be sampled."""
    concepts = [f"chapter {n} teaches concept number {n} in detail" for n in range(60)]
    segs = []
    for n, line in enumerate(concepts):
        segs += [{"start": n * 240.0 + k * 10, "text": f"{line}. " + "filler words here " * 8} for k in range(4)]
    return segs


class ScriptedClient:
    """Answers each agent from fixed data; remembers every prompt it saw."""

    instances: list["ScriptedClient"] = []
    profiles: dict = {}
    inferred_goal = ""

    def __init__(self, provider, key, model):
        self.provider, self.model, self.prompts = provider, model, []
        ScriptedClient.instances.append(self)

    def _post(self, url, headers, body):
        return {"usageMetadata": {"totalTokenCount": 10}}

    def ask_json(self, messages, max_tokens, temperature=0.3, read_timeout=None):
        self._post("u", {}, {})
        system, user = messages
        self.prompts.append((system, user))
        if system == sp.SYS_1:
            ids = [v for v in self.profiles if f"video_id: {v}" in user]
            return {"profiles": [dict(self.profiles[v], video_id=v) for v in ids]}
        if system == sp.SYS_2:
            return {
                "goal": self.inferred_goal,
                "order": [{"video_id": v, "reason": "r"} for v in self.profiles],
                "unplaced": [],
                "path_summary": "s",
            }
        return {"areas": [], "suggestions": [], "off_goal": []}


def profile(*topics):
    return {
        "level": "beginner",
        "summary": "s",
        "topics": [{"name": n, "evidence": e} for n, e in topics],
        "prerequisites": [],
    }


@pytest.fixture
def engine(monkeypatch):
    ScriptedClient.instances.clear()
    ScriptedClient.profiles, ScriptedClient.inferred_goal = {}, ""
    monkeypatch.setattr(sp, "_Client", ScriptedClient)
    monkeypatch.setattr(sp, "_search_youtube", lambda q, ex, limit=2: [])

    def get_transcript(url, **kw):
        vid = url.rsplit("=", 1)[1]
        if vid == LONG:
            return {"segments": long_course()}
        if vid not in TRANSCRIPTS:
            raise sp.ingest.IngestError("YouTube blocked the transcript")
        return {"segments": [{"start": 0.0, "text": TRANSCRIPTS[vid]}]}

    monkeypatch.setattr(sp.ingest, "get_transcript", get_transcript)
    return ScriptedClient


def video(vid, title, sec=600):
    return {"id": vid, "title": title, "channel": "freeCodeCamp", "duration_sec": sec}


def prompt_of(system):
    return next(u for s, u in ScriptedClient.instances[0].prompts if s == system)


PY_PROFILES = {
    PY1: profile(("Variables", "Variables store values like numbers"), ("Printing", "write our first print statement")),
    PY2: profile(("Loops", "if statements and for loops"), ("Functions", "A function groups code")),
}


def test_misleading_playlist_name_does_not_become_the_goal(engine):
    engine.profiles, engine.inferred_goal = PY_PROFILES, "Python programming basics"
    videos = [video(PY1, "Python for beginners 1"), video(PY2, "Python for beginners 2")]
    res = sp.analyze("QA Test - Python", videos, "gemini", SECRET)["result"]

    assert res["goal"] == "Python programming basics" and res["goal_source"] == "inferred"
    assert res["playlist_name"] == "QA Test - Python"
    assert "weak hint" in prompt_of(sp.SYS_2) and "QA Test - Python" in prompt_of(sp.SYS_2)
    assert '"Python programming basics"' in prompt_of(sp.SYS_3) and "QA Test" not in prompt_of(sp.SYS_3)
    assert "QA Test" not in prompt_of(sp.SYS_1)  # the Profiler never sees the name
    assert any("Goal inferred" in c for c in res["checks"])


def test_explicit_goal_overrides_inference(engine):
    engine.profiles, engine.inferred_goal = PY_PROFILES, "Python programming basics"
    videos = [video(PY1, "P1"), video(PY2, "P2")]
    res = sp.analyze("Automate my spreadsheets", videos, "gemini", SECRET, name="QA Test - Python")["result"]

    assert res["goal"] == "Automate my spreadsheets" and res["goal_source"] == "request"
    assert "set by the learner" in prompt_of(sp.SYS_2)
    assert '"Automate my spreadsheets"' in prompt_of(sp.SYS_3)


def test_long_video_is_sampled_across_its_length_and_yields_many_grounded_topics(engine):
    sampled = sp._excerpt(long_course(), sp._windows_for(4 * 3600, "gemini"))
    picks = [n for n in range(60) if f"chapter {n} teaches" in sampled]
    assert len(picks) >= 10 and picks[0] == 0 and picks[-1] == 59  # spread from the start to the very end
    engine.profiles = {
        LONG: profile(*[(f"Concept {n}", f"chapter {n} teaches concept number {n}") for n in picks]),
        PY1: PY_PROFILES[PY1],
    }
    engine.inferred_goal = "Python from scratch"
    videos = [video(LONG, "Python full course", sec=4 * 3600), video(PY1, "P1")]
    res = sp.analyze("Python", videos, "gemini", SECRET)["result"]

    block = prompt_of(sp.SYS_1)
    assert "chapter 0 teaches" in block and "chapter 59 teaches" in block
    assert "max_topics: 14" in block
    assert len(res["video_topics"][LONG]["topics"]) >= 10
    assert sp._windows_for(4 * 3600, "groq") == 5 and sp._windows_for(300, "gemini") == 3


def test_finished_notes_count_as_topic_evidence(engine):
    notes = {
        "sections": [{"title": "Dictionaries"}, {"title": "List comprehensions"}],
        "glossary": [{"term": "Tuple", "definition": "d"}],
    }
    engine.profiles = {
        BLOCKED: profile(("Dictionaries", "Dictionaries"), ("Tuples", "Tuple"), ("Made up", "Decorators")),
        PY1: PY_PROFILES[PY1],
    }
    engine.inferred_goal = "Python data structures"
    videos = [video(BLOCKED, "Python dicts"), video(PY1, "P1")]
    res = sp.analyze("Python", videos, "gemini", SECRET, notes_for=lambda vid: notes if vid == BLOCKED else None)[
        "result"
    ]

    assert res["video_topics"][BLOCKED]["topics"] == ["Dictionaries", "Tuples"]  # the invented one is dropped
    assert "notes headings and glossary terms: Dictionaries | List comprehensions | Tuple" in prompt_of(sp.SYS_1)
    assert res["stats"]["videos_with_notes"] == 1
    assert any("finished notes were used instead" in c for c in res["checks"])


def test_blocked_transcript_is_flagged_and_does_not_drive_the_goal(engine):
    engine.profiles = {PY1: PY_PROFILES[PY1], BLOCKED: profile()}
    engine.inferred_goal = "Python basics"
    videos = [video(PY1, "P1"), video(BLOCKED, "Selenium testing masterclass")]
    res = sp.analyze("QA Test - Python", videos, "gemini", SECRET)["result"]

    assert res["goal"] == "Python basics"
    assert "do not use this video to infer the goal" in prompt_of(sp.SYS_2)
    assert res["stats"]["videos_without_transcript"] == 1
    assert any("did not shape the goal" in c and "Selenium" in c for c in res["checks"])


def test_goal_falls_back_to_the_name_when_nothing_could_be_read(engine):
    engine.profiles = {BLOCKED: profile(), "bbbbbbbbbb2": profile()}
    engine.inferred_goal = "Software testing"
    videos = [video(BLOCKED, "a"), video("bbbbbbbbbb2", "b")]
    res = sp.analyze("QA Test - Python", videos, "gemini", SECRET)["result"]

    assert res["goal"] == "QA Test - Python" and res["goal_source"] == "name"
    assert any("Goal taken from the playlist name" in c for c in res["checks"])


def test_choose_goal_rules():
    read = [{"excerpt": "x", "notes_terms": []}]
    unread = [{"excerpt": "", "notes_terms": []}]
    assert sp.choose_goal("Mine", "Name", "Guess", read) == ("Mine", "request")
    assert sp.choose_goal("", "Name", "Guess", read) == ("Guess", "inferred")
    assert sp.choose_goal("", "Name", "", read) == ("Name", "name")
    assert sp.choose_goal("", "Name", "Guess", unread) == ("Name", "name")
    assert sp.choose_goal("", "Name", ["not text"], read) == ("Name", "name")
