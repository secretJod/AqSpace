"""Shared, content-addressed notes cache (private Hugging Face dataset repo).

Modules, in reading order:
    key.py       the cache key recipe (``cache_key``) and input normalisation
    envelope.py  the gzip JSON file format and the "complete notes" rule
    store.py     the storage adapter (Hugging Face; swap it to move to another blob store)
    service.py   ``NotesCache``: in-memory index, on-disk outbox, batched commits

Used by ``backend/app`` (routes, jobs, server) and ``tools/notes_cache_gc.py``.
"""

from .envelope import EnvelopeError, build_envelope, decode_envelope, encode_envelope, is_complete
from .key import CacheKeyError, cache_key, normalize_language, validate_video_id
from .service import NotesCache, from_env
from .store import Download, HfStore, StoreUnavailable

__all__ = [
    "CacheKeyError",
    "Download",
    "EnvelopeError",
    "HfStore",
    "NotesCache",
    "StoreUnavailable",
    "build_envelope",
    "cache_key",
    "decode_envelope",
    "encode_envelope",
    "from_env",
    "is_complete",
    "normalize_language",
    "validate_video_id",
]
