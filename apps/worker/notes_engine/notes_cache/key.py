"""The shared notes cache key: one SHA-256 hash per (video, notes format, language).

This is the only place the key is computed; the API and the browser receive it as ``cacheKey``.
The recipe is fixed by the cache contract, and the tests pin it with known vectors, so any change
here makes every cached file unreachable.

Read next: ``envelope.py`` (what is stored under the key).
"""

from __future__ import annotations

import hashlib
import re

from ..notes_schema import NOTES_FORMAT_VERSION

VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
LANGUAGE_RE = re.compile(r"^[a-z]{2,3}(-[a-z0-9]{2,8})*$")
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
DEFAULT_LANGUAGE = "en"
_DOMAIN = "aqspace-notes"  # keeps this hash apart from any other hash we may add later


class CacheKeyError(ValueError):
    """An input of the cache key is invalid. ``code`` is ``invalid_video_id`` or ``invalid_language``."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def normalize_language(language: object) -> str:
    """Return the canonical language tag: trimmed, lowercase, ``_`` -> ``-``; empty means ``en``.

    Raises:
        CacheKeyError: ``invalid_language`` when the result is not a BCP 47 shaped tag.
    """
    if language is None:
        return DEFAULT_LANGUAGE
    if not isinstance(language, str):
        raise CacheKeyError("invalid_language", "The language must be text, for example 'en'.")
    lang = language.strip().lower().replace("_", "-")
    if not lang:
        return DEFAULT_LANGUAGE
    if len(lang) > 35 or not LANGUAGE_RE.match(lang):
        raise CacheKeyError("invalid_language", "The language looks invalid, for example 'en' or 'pt-br'.")
    return lang


def validate_video_id(video_id: object) -> str:
    """Return ``video_id`` unchanged when it is an 11-character YouTube id (case-sensitive).

    Raises:
        CacheKeyError: ``invalid_video_id`` otherwise. Full URLs are rejected on purpose.
    """
    if not isinstance(video_id, str) or not VIDEO_ID_RE.match(video_id):
        raise CacheKeyError("invalid_video_id", "The video id must be an 11-character YouTube id.")
    return video_id


def cache_key(video_id: str, language: str | None = None, *, format_version: str = NOTES_FORMAT_VERSION) -> str:
    """Return the 64-character lowercase hex cache key for one video's notes.

    SHA-256 over ``"aqspace-notes\\n<video_id>\\n<format_version>\\n<language>"`` (UTF-8, no trailing
    newline). ``language`` is normalised first, so ``PT_br`` and ``pt-br`` give the same key.

    Raises:
        CacheKeyError: for an invalid video id or language.
    """
    vid = validate_video_id(video_id)
    lang = normalize_language(language)
    payload = "\n".join((_DOMAIN, vid, format_version, lang)).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def repo_path(key: str) -> str:
    """Path of a cached file inside the dataset repo: ``notes/<hash>.json.gz``."""
    return f"notes/{key}.json.gz"
