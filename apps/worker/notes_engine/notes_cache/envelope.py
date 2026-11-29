"""The cached file format: a gzip (level 9) of a small UTF-8 JSON envelope around the notes.

The envelope holds exactly ``schema, format_version, cache_key, video_id, language, created_at, notes``.
Nothing user-specific (user id, job id, keys, request data) is ever written; a test asserts the key set.

How it fits: ``service.NotesCache.put`` encodes finished notes into the outbox; readers (the PDF/HTML
routes, ``POST /api/render/pdf``, the GC tool) decode with ``decode_envelope``.

Read next: ``store.py``.
"""

from __future__ import annotations

import datetime as _dt
import gzip
import io
import json
from typing import Any

from ..notes_schema import NOTES_FORMAT_VERSION
from .key import cache_key, normalize_language, validate_video_id

SCHEMA = "aqspace.notes-cache"
ENVELOPE_KEYS = ("schema", "format_version", "cache_key", "video_id", "language", "created_at", "notes")
MAX_DECODED_BYTES = 20 * 1024 * 1024  # a notes JSON is a few hundred KB; this stops a gzip bomb


class EnvelopeError(ValueError):
    """The bytes are not a valid notes envelope (or not the one that was asked for)."""


def build_envelope(notes: dict, video_id: str, language: str | None, *, now: _dt.datetime | None = None) -> dict:
    """Wrap validated notes in the envelope for ``(video_id, language)`` at the current format version."""
    vid = validate_video_id(video_id)
    lang = normalize_language(language)
    stamp = (now or _dt.datetime.now(_dt.timezone.utc)).astimezone(_dt.timezone.utc).replace(microsecond=0)
    return {
        "schema": SCHEMA,
        "format_version": NOTES_FORMAT_VERSION,
        "cache_key": cache_key(vid, lang),
        "video_id": vid,
        "language": lang,
        "created_at": stamp.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "notes": notes,
    }


def encode_envelope(envelope: dict) -> bytes:
    """Return the gzip bytes of the envelope (RFC 1952, level 9, mtime 0 so equal notes give equal bytes)."""
    raw = json.dumps(envelope, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return gzip.compress(raw, compresslevel=9, mtime=0)


def decode_envelope(data: bytes, *, expect_key: str | None = None, require_current: bool = True) -> dict[str, Any]:
    """Parse gzip envelope bytes and check them.

    Args:
        data: the gzip bytes.
        expect_key: when given, ``cache_key`` must equal it.
        require_current: when True, ``format_version`` must be the current ``NOTES_FORMAT_VERSION``.

    Raises:
        EnvelopeError: bad gzip or JSON, wrong ``schema``, ``format_version`` or ``cache_key``, or no notes.
    """
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as gz:
            raw = gz.read(MAX_DECODED_BYTES + 1)
    except (OSError, EOFError) as e:
        raise EnvelopeError("not a gzip file") from e
    if len(raw) > MAX_DECODED_BYTES:
        raise EnvelopeError("envelope too large")
    try:
        env = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as e:
        raise EnvelopeError("not UTF-8 JSON") from e
    if not isinstance(env, dict) or env.get("schema") != SCHEMA:
        raise EnvelopeError("wrong schema")
    if require_current and env.get("format_version") != NOTES_FORMAT_VERSION:
        raise EnvelopeError("wrong format version")
    if expect_key is not None and env.get("cache_key") != expect_key:
        raise EnvelopeError("wrong cache key")
    if not isinstance(env.get("notes"), dict):
        raise EnvelopeError("no notes")
    return env


def is_complete(notes: object) -> bool:
    """True when finished notes may be shared: validated sections, no fallback run, no failed section.

    Every provider and model is shared; only completeness decides.
    """
    if not isinstance(notes, dict):
        return False
    sections = notes.get("sections")
    if not isinstance(sections, list) or not sections:
        return False
    meta = notes.get("meta") if isinstance(notes.get("meta"), dict) else {}
    if meta.get("fallback_from") or meta.get("partial") or meta.get("draft"):
        return False
    return all(isinstance(s, dict) and not s.get("failed") and not s.get("error") for s in sections)
