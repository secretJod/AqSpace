"""In-memory latency recorder for the worker: per HTTP endpoint and per work step.

What this file does
    ``record(name, ms, ok)`` adds one duration to a bounded sample window for ``name``;
    ``timed(name)`` measures a ``with`` block; ``summary()`` returns count, error count and
    p50 / p95 / p99 / max per name. ``GET /api/metrics`` (backend/app/routes.py) serves it.

Privacy
    Names are fixed labels chosen by the code (route rules such as ``GET /api/jobs/<job_id>``,
    step names such as ``notes.transcript``), never ids, URLs or user text. Only numbers are kept.

Who calls it
    ``backend/app/security.py`` (one sample per request), ``backend/app/jobs.py`` (job stages),
    ``ai/tracing.span`` (every traced AI step, whether LangSmith is on or not) and ``ingest`` (speech-to-text).

Read next: ``ai/tracing.py``.
"""

from __future__ import annotations

import contextlib
import threading
import time
from collections import deque
from collections.abc import Iterator

# Enough samples for stable percentiles while keeping memory flat (about 8 KB per name).
WINDOW = 1000
# Hard cap on distinct names, so a bug can never grow the table without bound.
MAX_NAMES = 200

_lock = threading.Lock()
_samples: dict[str, deque] = {}
_counts: dict[str, list[int]] = {}  # name -> [count, errors] since start


def record(name: str, ms: float, ok: bool = True) -> None:
    """Add one duration in milliseconds for ``name``; ``ok=False`` counts it as an error."""
    with _lock:
        if name not in _samples:
            if len(_samples) >= MAX_NAMES:
                return
            _samples[name] = deque(maxlen=WINDOW)
            _counts[name] = [0, 0]
        _samples[name].append(float(ms))
        _counts[name][0] += 1
        if not ok:
            _counts[name][1] += 1


@contextlib.contextmanager
def timed(name: str) -> Iterator[None]:
    """Time the ``with`` body as ``name``; an exception records an error and propagates."""
    started = time.perf_counter()
    ok = True
    try:
        yield
    except BaseException:
        ok = False
        raise
    finally:
        record(name, (time.perf_counter() - started) * 1000, ok)


def percentile(sorted_values: list[float], p: float) -> float:
    """Nearest-rank percentile of an already sorted list (0 for an empty list)."""
    if not sorted_values:
        return 0.0
    rank = max(1, -(-len(sorted_values) * p // 100))  # ceil without floats drifting
    return sorted_values[int(rank) - 1]


def summary() -> dict[str, dict]:
    """``{name: {count, errors, p50, p95, p99, max}}``; percentiles cover the last ``WINDOW`` samples."""
    with _lock:
        snap = {n: (sorted(s), list(_counts[n])) for n, s in _samples.items()}
    out = {}
    for name, (vals, (count, errors)) in sorted(snap.items()):
        out[name] = {
            "count": count,
            "errors": errors,
            "p50": round(percentile(vals, 50), 1),
            "p95": round(percentile(vals, 95), 1),
            "p99": round(percentile(vals, 99), 1),
            "max": round(vals[-1], 1) if vals else 0.0,
        }
    return out


def reset() -> None:
    """Forget every sample (tests)."""
    with _lock:
        _samples.clear()
        _counts.clear()
