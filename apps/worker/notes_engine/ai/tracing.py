"""Optional LangSmith tracing of every AI call the worker makes.

Off unless ``LANGSMITH_API_KEY`` is set and ``LANGSMITH_TRACING`` is true. When off, or when the
``langsmith`` package is missing, every helper here is a cheap no-op, so callers never need to check.

Inputs and outputs are traced in full (the prompts, the notes passages and the answers), but every
value goes through ``scrub()`` first: API keys are replaced by ``***`` and are never put in metadata.
A tracing failure (network, bad key, package bug) is swallowed: it must never break a request.

Who calls it
    ``llm._Client.complete`` (one "llm" run per model call), ``llm.generate_notes``,
    ``smart_playlist.analyze`` and ``assistant.answer_question`` (parent runs),
    ``embeddings.embed_texts`` (one "embedding" run per batch) and ``ingest`` (one
    "speech-to-text" run per audio chunk, Groq Whisper or local faster-whisper).

Read next: ``key_safety.py`` for the key patterns that are scrubbed.
"""

from __future__ import annotations

import contextlib
import logging
import os
import time
from collections.abc import Iterator
from typing import Any

from .. import timings
from .key_safety import KEY_PATTERNS

log = logging.getLogger(__name__)

DEFAULT_PROJECT = "aqspace"
_TRUE = ("1", "true", "yes", "on")


def enabled() -> bool:
    """True when tracing is switched on in the environment and the package can be imported."""
    if not os.environ.get("LANGSMITH_API_KEY", "").strip():
        return False
    if os.environ.get("LANGSMITH_TRACING", "").strip().lower() not in _TRUE:
        return False
    try:
        import langsmith  # noqa: F401
    except Exception:
        return False
    return True


def scrub(value: Any, keys: tuple[str, ...] = ()) -> Any:
    """Copy of ``value`` (nested dicts, lists, strings) with every API key replaced by ``***``.

    Unlike ``scrub_secrets`` this keeps whitespace and length, so traced prompts stay readable.
    """
    if isinstance(value, str):
        for k in keys:
            if k:
                value = value.replace(k, "***")
        return KEY_PATTERNS.sub("***", value)
    if isinstance(value, dict):
        return {str(k): scrub(v, keys) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [scrub(v, keys) for v in value]
    return value


class Span:
    """Handle for one traced run. ``end()`` and ``add_metadata()`` are safe to call when tracing is off."""

    def __init__(self, run: Any, keys: tuple[str, ...]):
        self.run = run
        self.keys = keys
        self.started = time.monotonic()
        self.outputs: dict | None = None
        self.metadata: dict = {}

    def end(self, outputs: dict) -> None:
        """Record the run's outputs (scrubbed when the run closes)."""
        self.outputs = outputs

    def add_metadata(self, **meta: Any) -> None:
        """Add metadata (provider, model, token counts...). Values are scrubbed too."""
        self.metadata.update(meta)


@contextlib.contextmanager
def span(
    name: str,
    run_type: str = "chain",
    *,
    inputs: dict | None = None,
    metadata: dict | None = None,
    keys: tuple[str, ...] = (),
    parent: Any = None,
) -> Iterator[Span]:
    """Trace the ``with`` body as one LangSmith run, nested under the current run if any.

    ``keys`` are the exact secrets in play (removed even when they match no known pattern).
    ``parent`` is a run tree to attach to when the body runs on another thread. Exceptions from the
    body propagate unchanged; their class name is recorded as ``error_class``.
    The duration is always recorded in ``timings`` as ``ai.<run_type>: <name>`` (served by
    ``GET /api/metrics``), so step latencies are visible even when LangSmith is off.
    """
    with timings.timed(f"ai.{run_type}: {name}"):
        with _trace(name, run_type, inputs=inputs, metadata=metadata, keys=keys, parent=parent) as handle:
            yield handle


@contextlib.contextmanager
def _trace(
    name: str,
    run_type: str,
    *,
    inputs: dict | None,
    metadata: dict | None,
    keys: tuple[str, ...],
    parent: Any,
) -> Iterator[Span]:
    """The LangSmith part of ``span()``: a no-op handle when tracing is off."""
    if not enabled():
        yield Span(None, keys)
        return
    manager = None
    run = None
    try:
        from langsmith import run_helpers

        kwargs: dict[str, Any] = {
            "inputs": scrub(inputs or {}, keys),
            "metadata": scrub(metadata or {}, keys),
            "project_name": os.environ.get("LANGSMITH_PROJECT", "").strip() or DEFAULT_PROJECT,
        }
        if parent is not None and run_helpers.get_current_run_tree() is None:
            kwargs["parent"] = parent
        manager = run_helpers.trace(name, run_type, **kwargs)
        run = manager.__enter__()
    except Exception as e:  # tracing must never break the request
        log.warning("tracing disabled for this call: %s", type(e).__name__)
        manager = None
    handle = Span(run, keys)
    error: BaseException | None = None
    try:
        yield handle
    except BaseException as e:
        error = e
        raise
    finally:
        if manager is not None:
            _close(manager, run, handle, error)


def _close(manager: Any, run: Any, handle: Span, error: BaseException | None) -> None:
    meta = dict(handle.metadata)
    meta["latency_ms"] = int((time.monotonic() - handle.started) * 1000)
    if error is not None:
        meta["error_class"] = type(error).__name__
    try:
        if run is not None:
            run.add_metadata(scrub(meta, handle.keys))
            # only the class name: an exception message could quote a server reply
            err = type(error).__name__ if error is not None else None
            run.end(outputs=scrub(handle.outputs or {}, handle.keys), error=err)
        manager.__exit__(None, None, None)
    except Exception as e:
        log.warning("tracing could not close a run: %s", type(e).__name__)


def current_parent() -> Any:
    """The run tree of the current trace (to hand to worker threads), or None."""
    if not enabled():
        return None
    try:
        from langsmith import run_helpers

        return run_helpers.get_current_run_tree()
    except Exception:
        return None
