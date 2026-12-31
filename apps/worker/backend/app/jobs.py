"""Background jobs: what runs in a thread after POST /api/jobs or POST /api/smart.

What this file does
    ``run_note_job``   transcript (0-25 %) -> AI notes (25-85 %) -> HTML preview + PDF (85-100 %)
    ``run_smart_job``  smart playlist analysis (watch order + topics)

    Both write progress into the job dict via ``state.update`` (the browser polls it), and turn
    every failure into a safe, user-friendly message. API keys are never logged (see ``redact``)
    and the references to them are dropped when the job ends.

Read next
    ``routes.py`` (where these threads are started).
"""

from __future__ import annotations

import inspect
import json
import logging
import os
import threading
import time
import traceback
from collections.abc import Callable

from notes_engine import timings

from .helpers import format_duration, redact
from .settings import CHUNK_RE, GENERIC_ERROR
from .state import State

# The smart-arrange stage names the engine reports; only these become metric names.
SMART_STAGES = frozenset({"transcripts", "profiling", "ordering", "gaps", "checking", "candidates"})

log = logging.getLogger("lna")


def _missing_module_error(exc: ImportError) -> str:
    return f"The notes engine is not fully installed yet (missing module: {getattr(exc, 'name', None) or 'unknown'})."


# ----------------------------------------------------------------------------------------------
# 1. Progress
# ----------------------------------------------------------------------------------------------
def scaled_progress(state: State, job: dict, lo: float, hi: float, stage: str) -> Callable[..., None]:
    """Map a module's stage-local progress callback (pct 0-100) into the job's global range.

    Example: with lo=25, hi=85 a module reporting 50 % moves the job to 55 %.
    Progress never goes backwards, and a "chunk i/N" message also sets the job's ``chunk`` / ``chunks``.

    Returns:
        A ``callback(stage, pct, message)`` that never raises.
    """

    def callback(_stage=None, pct=None, message=None, *_a, **_k):
        try:
            local = max(0.0, min(100.0, float(pct if pct is not None else 0)))
            overall = int(round(lo + (hi - lo) * local / 100.0))
            fields = {"stage": stage}
            if overall > job.get("pct", 0):
                fields["pct"] = overall
            if message:
                fields["message"] = str(message)[:240]
                match = CHUNK_RE.search(str(message))
                if match:  # map-stage progress: chunks finished / total (aq-api shows "chunk i/N")
                    fields["chunk"], fields["chunks"] = int(match.group(1)), int(match.group(2))
            state.update(job, **fields)
        except Exception:  # a broken progress callback must never kill the job
            pass

    return callback


# ----------------------------------------------------------------------------------------------
# 2. Live preview (draft.html while the notes are still being written)
# ----------------------------------------------------------------------------------------------
def draft_writer(state: State, job: dict, job_dir, transcript: dict, llm, pdf, secrets: list):
    """Return an ``on_sections`` callback that renders the finished sections so far to draft.html.

    Drawing runs on its own background thread (only the newest set of sections is drawn), so the
    preview never slows down the AI calls.  The page is written to a temp file and swapped in, so a
    reader never gets half a file.  ``job['pages']`` tells the browser how many pages are ready.
    ``on_sections.close()`` stops the thread; failures only log a warning.
    """
    validate = getattr(llm, "validate_notes", None)
    cond = threading.Condition()
    box = {"latest": None, "closed": False}

    def draw(raw_sections: list) -> None:
        partial = validate({"sections": raw_sections}, transcript)
        n = len(partial.get("sections") or [])
        if n <= int(job.get("pages") or 0):
            return
        html = pdf.render_html(partial)
        if job.get("status") != "running":
            return
        job_dir.mkdir(parents=True, exist_ok=True)
        tmp = job_dir / "draft.html.tmp"
        tmp.write_text(html, encoding="utf-8")
        os.replace(tmp, job_dir / "draft.html")
        state.update(job, pages=n)

    def loop() -> None:
        while True:
            with cond:
                while box["latest"] is None and not box["closed"]:
                    cond.wait()
                if box["closed"]:
                    return
                raw, box["latest"] = box["latest"], None
            try:
                draw(raw)
            except Exception as e:  # the preview is optional: never fail the job for it
                log.warning("draft preview failed: %s", redact(e, secrets))

    def on_sections(raw_sections: list) -> None:
        if validate is None:
            return
        with cond:
            if not box["closed"]:
                box["latest"] = raw_sections
                cond.notify()

    def close() -> None:
        with cond:
            box["closed"] = True
            cond.notify()

    threading.Thread(target=loop, name="lna-draft", daemon=True).start()
    on_sections.close = close
    return on_sections


# ----------------------------------------------------------------------------------------------
# 3. Note job
# ----------------------------------------------------------------------------------------------
def share_notes(state: State, notes: dict, video_id: str | None, language: str | None) -> None:
    """Queue finished notes for the shared cache when they are complete (any provider or model).

    Never raises: a cache problem must not fail the user's job. Only the notes, video id and language
    go into the cache; keys, job ids and user data never do.
    """
    cache = state.notes_cache
    if cache is None or not cache.enabled or not video_id:
        return
    from notes_engine.notes_cache import is_complete

    if not is_complete(notes):
        log.info("notes cache: result not complete, not shared")
        return
    try:
        cache.put(notes, video_id, language)
    except Exception as e:
        log.warning("notes cache: could not queue notes (%s)", type(e).__name__)


def run_note_job(
    state: State,
    job_id: str,
    url: str,
    provider: str,
    api_key: str,
    model: str | None,
    groq_key: str | None,
    *,
    video_id: str | None = None,
    language: str | None = None,
) -> None:
    """Turn one lecture into notes; runs in a background thread started by ``POST /api/jobs``.

    Writes ``notes.json``, ``notes.html`` and ``notes.pdf`` to ``<output>/<job_id>/`` and records
    progress, links and errors on ``state.jobs[job_id]``. Never raises: every failure becomes a
    user-safe ``error`` message (the engine's own error classes keep their text, anything else is
    reported as ``GENERIC_ERROR`` and logged with secrets redacted).

    Args:
        state: the shared app state.
        job_id: id of a job already registered in ``state.jobs``.
        url: the YouTube link (already validated).
        provider: provider id, e.g. "groq".
        api_key: provider key, or None for keyless providers.
        model: model name, or None for the provider default.
        groq_key: key for Groq Whisper speech-to-text on videos without captions.
        video_id: the YouTube id; with ``language`` it decides the shared cache entry the notes go to.
        language: the notes language (normalised; None means "en").
    """
    job = state.jobs[job_id]
    secrets = [api_key, groq_key]
    job_dir = state.output_dir / job_id
    on_sections = None  # live preview writer (see draft_writer)
    try:
        state.update(job, status="running", stage="transcript", pct=1, message="Fetching transcript...")
        try:
            ingest, llm, pdf = state.load_modules()
        except ImportError as e:
            log.error("module import failed: %s", redact(e, secrets))
            state.update(job, status="error", error=_missing_module_error(e))
            return
        PdfError = getattr(pdf, "PdfError", ())

        # Step 1: transcript (0-25 %)
        # speech-to-text checkpoints live in output/_cache/<video_id>/ (not a job dir, so
        # cleanup_old_jobs keeps them and a restarted job for the same video resumes)
        with timings.timed("notes.transcript"):
            transcript = ingest.get_transcript(
                url,
                groq_key=groq_key,
                progress=scaled_progress(state, job, 0, 25, "transcript"),
                work_dir=str(state.output_dir / "_cache"),
            )
        meta = {
            "title": str(transcript.get("title") or "Untitled lecture"),
            "channel": str(transcript.get("channel") or ""),
            "duration": format_duration(transcript.get("duration_sec")),
        }
        state.update(
            job, meta=meta, stage="notes", pct=max(job["pct"], 25), message="Transcript ready. Writing notes..."
        )

        # Step 2: notes (25-85 %)
        # per-video checkpoints (output/checkpoints/<video_id>/) let a retry resume finished chunks;
        # on_sections draws the finished pages to draft.html while the rest is still being written
        on_sections = draft_writer(state, job, job_dir, transcript, llm, pdf, secrets)
        with timings.timed("notes.write"):
            notes = llm.generate_notes(
                transcript,
                provider=provider,
                api_key=api_key,
                model=model,
                progress=scaled_progress(state, job, 25, 85, "notes"),
                checkpoint_dir=str(state.output_dir / "checkpoints"),
                on_sections=on_sections,
            )
        job_dir.mkdir(parents=True, exist_ok=True)
        (job_dir / "notes.json").write_text(json.dumps(notes, ensure_ascii=False, indent=2), encoding="utf-8")
        share_notes(state, notes, video_id, language)
        try:  # prefer the notes' own title if the model produced a nicer one
            notes_title = (notes.get("meta") or {}).get("title")
            if notes_title:
                meta["title"] = str(notes_title)
        except AttributeError:
            pass
        state.update(job, meta=meta, stage="pdf", pct=max(job["pct"], 85), message="Drawing the notebook...")

        # Step 3: html preview + pdf (85-100 %). One of the two failing is only a warning.
        warnings: list[str] = []
        have_html = have_pdf = False
        try:
            with timings.timed("notes.render_html"):
                html = pdf.render_html(notes)
            (job_dir / "notes.html").write_text(html, encoding="utf-8")
            have_html = True
            state.update(job, pct=max(job["pct"], 92))
        except Exception as e:
            log.error("render_html failed: %s\n%s", redact(e, secrets), redact(traceback.format_exc(), secrets))
            warnings.append("The on-screen preview could not be drawn.")
        try:
            with timings.timed("notes.render_pdf"):
                pdf.render_pdf(notes, str(job_dir / "notes.pdf"))
            have_pdf = (job_dir / "notes.pdf").is_file()
        except Exception as e:
            if PdfError and isinstance(e, PdfError):
                warnings.append(str(e))  # PdfError messages are written to be user-safe
            else:
                warnings.append("The PDF could not be drawn.")
            log.error("render_pdf failed: %s\n%s", redact(e, secrets), redact(traceback.format_exc(), secrets))
        if not (have_html or have_pdf):
            state.update(job, status="error", error=warnings[-1] if warnings else GENERIC_ERROR)
            return

        base = f"/api/jobs/{job_id}"
        links = {"notes_json": f"{base}/notes.json"}
        if have_pdf:
            links["pdf"] = f"{base}/notes.pdf"
        if have_html:
            links["html"] = f"{base}/notes.html"
        state.update(
            job,
            status="done",
            stage="pdf",
            pct=100,
            message="Your notebook is ready.",
            links=links,
            warning=" ".join(warnings) if warnings else None,
        )
    except Exception as e:  # map every failure to a safe message
        # Our own error classes carry friendly messages; anything else is a crash.
        user_safe = False
        try:
            ingest_mod, llm_mod, pdf_mod = state.load_modules()
            safe_types = tuple(
                t
                for t in (
                    getattr(ingest_mod, "IngestError", None),
                    getattr(llm_mod, "LLMError", None),
                    getattr(pdf_mod, "PdfError", None),
                )
                if isinstance(t, type)
            )
            user_safe = bool(safe_types) and isinstance(e, safe_types)
        except Exception:
            pass
        if user_safe:
            msg = redact(str(e), secrets).strip() or GENERIC_ERROR
            log.warning("job %s failed (%s): %s", job_id, type(e).__name__, msg)
        else:
            msg = GENERIC_ERROR
            log.error(
                "job %s crashed: %s: %s\n%s",
                job_id,
                type(e).__name__,
                redact(e, secrets),
                redact(traceback.format_exc(), secrets),
            )
        # a short machine-readable reason (e.g. "youtube_blocked") lets the app show the right help
        code = getattr(e, "code", None) if user_safe else None
        error_code = code if isinstance(code, str) and code.isidentifier() and len(code) <= 40 else None
        state.update(job, status="error", error=msg[:600], error_code=error_code)
    finally:
        if on_sections is not None:
            on_sections.close()
            try:  # the live preview is only for while the job runs
                (job_dir / "draft.html").unlink(missing_ok=True)
            except OSError:
                pass
        # drop references to the keys as soon as possible
        secrets.clear()


# ----------------------------------------------------------------------------------------------
# 4. Smart-playlist job
# ----------------------------------------------------------------------------------------------
def _finished_notes(state: State, video_id: str) -> dict | None:
    """Finished notes for a video (default language): this worker's own result first, then the shared cache.

    Smart arrange uses their headings as topic evidence. Any failure means "no notes"; it never fails the job."""
    from notes_engine.notes_cache import cache_key, decode_envelope, is_complete

    try:
        key = cache_key(video_id, None)
        found = state.finished_notes_for(key)
        if found is not None:
            return found[1]
        cache = state.notes_cache
        if cache is None or not cache.enabled or not cache.lookup(key):
            return None
        download = cache.open(key)
        if download is None:
            return None
        try:
            notes = decode_envelope(download.read_all(), expect_key=key)["notes"]
        finally:
            download.close()
        return notes if is_complete(notes) else None
    except Exception:  # noqa: BLE001 - notes are optional evidence
        return None


def run_smart_job(
    state: State,
    job_id: str,
    goal: str,
    videos: list[dict],
    provider: str,
    api_key: str,
    model: str | None,
    groq_key: str | None = None,
    name: str | None = None,
) -> None:
    """Run a smart-playlist analysis; runs in a background thread started by ``POST /api/smart``.

    Stores ``result`` and ``usage`` on ``state.smart_jobs[job_id]`` when done. Never raises; failures
    become user-safe ``error`` messages, as in ``run_note_job``.

    Args:
        state: the shared app state.
        job_id: id of a job already registered in ``state.smart_jobs``.
        goal: the learner's explicit goal, or "" to infer it from the videos.
        videos: validated ``{id, title, channel, duration_sec}`` dicts.
        provider: provider id; ``api_key`` is its server-side key.
        api_key: provider key from the server environment.
        model: model name, or None for the provider default.
        groq_key: key for Groq Whisper speech-to-text on videos without captions.
        name: the playlist name, a weak hint for the inferred goal.
    """
    job = state.smart_jobs[job_id]
    secrets = [api_key, groq_key]

    # Each stage's duration is recorded as "smart.<stage>" when the next stage starts (or the job ends).
    clock = {"stage": "transcripts", "t": time.perf_counter()}

    def close_stage(next_stage: str | None, ok: bool = True) -> None:
        now = time.perf_counter()
        if next_stage != clock["stage"]:
            timings.record(f"smart.{clock['stage']}", (now - clock["t"]) * 1000, ok)
            clock["stage"], clock["t"] = next_stage, now

    def progress(stage, pct, message):
        try:
            if str(stage) in SMART_STAGES:
                close_stage(str(stage))
            fields = {"stage": str(stage)}
            if int(pct) > job.get("pct", 0):
                fields["pct"] = max(0, min(99, int(pct)))  # 100 is reserved for "done"
            if message:
                fields["message"] = str(message)[:240]
            state.update(job, **fields)
        except Exception:  # a broken progress callback must never kill the job
            pass

    try:
        state.update(job, status="running", stage="transcripts", pct=1, message="Starting...")
        try:
            smart = state.load_smart()
        except ImportError as e:
            log.error("module import failed: %s", redact(e, secrets))
            state.update(job, status="error", error=_missing_module_error(e))
            return
        # Same transcript path as a notes job: Whisper fallback key and the shared speech-to-text
        # cache. They are keyword-only and passed only when ``analyze`` accepts them, because tests
        # substitute simpler fakes for the smart_playlist module.
        extra = {
            "groq_key": groq_key,
            "work_dir": str(state.output_dir / "_cache"),
            "name": name,
            "notes_for": lambda video_id: _finished_notes(state, video_id),
        }
        try:
            accepted = inspect.signature(smart.analyze).parameters
            extra = {k: v for k, v in extra.items() if k in accepted}
        except (TypeError, ValueError):
            extra = {}
        if "name" not in extra:  # an analyze without `name` takes the goal or the name as its goal
            goal = goal or name or ""
        with timings.timed("smart.total"):
            out = smart.analyze(goal, videos, provider, api_key, model, progress=progress, **extra)
        close_stage(None)
        state.update(
            job,
            status="done",
            pct=100,
            message="Your learning path is ready.",
            result=out["result"],
            usage=out["usage"],
        )
    except Exception as e:  # map every failure to a safe message
        safe = ()
        try:
            safe = tuple(
                t
                for t in (
                    getattr(state.load_smart(), "LLMError", None),
                    getattr(state.load_ingest(), "IngestError", None),
                )
                if isinstance(t, type)
            )
        except Exception:
            pass
        if safe and isinstance(e, safe):
            msg = redact(str(e), secrets).strip() or GENERIC_ERROR
            log.warning("smart job %s failed (%s): %s", job_id, type(e).__name__, msg)
        else:
            msg = GENERIC_ERROR
            log.error(
                "smart job %s crashed: %s: %s\n%s",
                job_id,
                type(e).__name__,
                redact(e, secrets),
                redact(traceback.format_exc(), secrets),
            )
        state.update(job, status="error", error=msg[:600])
    finally:
        secrets.clear()
