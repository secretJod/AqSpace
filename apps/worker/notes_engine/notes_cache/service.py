"""``NotesCache``: the shared notes cache as the worker uses it (index, outbox, batched uploads).

* **Index.** The set of cached hashes, listed from the store at start and every 10 minutes, plus every
  hash this worker adds. A lookup is a set check; a stale index only causes a harmless duplicate run.
* **Outbox.** Finished notes are written to ``<outbox>/<hash>.json.gz`` first and served from there
  until they are uploaded. One commit carries up to 25 files, flushed every 60 s or as soon as 25 wait.
  A failed commit keeps the files and backs off 1, 2, 4 ... minutes, at most 30.
* **Off.** Without a store (no ``HF_TOKEN`` / ``NOTES_CACHE_REPO``) every lookup is a miss and nothing
  is uploaded. ``status()`` reports ``off`` / ``ok`` / ``degraded`` for the health route.

How it fits: ``server.create_app`` builds one with ``from_env()`` and keeps it on ``State.notes_cache``;
routes read through ``lookup`` / ``open``; ``jobs.run_note_job`` calls ``put`` when notes are complete.

Read next: ``store.py`` (the Hugging Face adapter) and ``backend/app/routes.py`` (the ``/api/cache`` routes).
"""

from __future__ import annotations

import logging
import os
import threading
import time
from pathlib import Path

from .envelope import build_envelope, encode_envelope
from .key import HASH_RE
from .store import Download, HfStore, Store, StoreUnavailable

log = logging.getLogger("lna")

REFRESH_SEC = 600
FLUSH_SEC = 60
BATCH_MAX = 25
BACKOFF_MAX_SEC = 30 * 60


class NotesCache:
    """The shared cache. Thread-safe; background threads start only with ``start()``."""

    def __init__(self, store: Store | None, outbox_dir: Path):
        self.store = store
        self.outbox = Path(outbox_dir)
        self._index: set[str] = set()
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._index_loaded = False
        self._last_error: float | None = None  # time of the last store failure (health: degraded)
        self._backoff = 0.0
        self._next_flush = 0.0
        if store is not None:
            self.outbox.mkdir(parents=True, exist_ok=True)

    # --- 1. State ------------------------------------------------------------------------------
    @property
    def enabled(self) -> bool:
        """True when a store is configured."""
        return self.store is not None

    def status(self) -> str:
        """``off`` (no store), ``degraded`` (index not loaded or a recent store failure) or ``ok``."""
        if not self.enabled:
            return "off"
        with self._lock:
            if not self._index_loaded or self._last_error is not None:
                return "degraded"
        return "ok"

    def _outbox_file(self, key: str) -> Path:
        return self.outbox / f"{key}.json.gz"

    def _failed(self) -> None:
        with self._lock:
            self._last_error = time.time()

    # --- 2. Lookups ----------------------------------------------------------------------------
    def lookup(self, key: str) -> bool:
        """True when ``key`` is cached (in the outbox or in the index). Never touches the network."""
        if not self.enabled or not HASH_RE.match(key or ""):
            return False
        if self._outbox_file(key).is_file():
            return True
        with self._lock:
            return key in self._index

    def open(self, key: str) -> Download | None:
        """Open the cached file for ``key``: from the outbox when waiting there, else from the store.

        Returns None on a miss. Raises ``StoreUnavailable`` when the store cannot be reached.
        """
        if not self.enabled or not HASH_RE.match(key or ""):
            return None
        path = self._outbox_file(key)
        try:
            data = path.read_bytes()
            return Download(iter((data,)), len(data))
        except OSError:
            pass
        try:
            download = self.store.open(key)
        except StoreUnavailable:
            self._failed()
            raise
        if download is not None:
            with self._lock:
                self._index.add(key)
        return download

    def refresh(self) -> bool:
        """Reload the index from the store. Returns False (and keeps the old index) on failure."""
        if not self.enabled:
            return False
        try:
            keys = self.store.list_keys()
        except Exception as e:
            log.warning("notes cache: index refresh failed (%s)", type(e).__name__)
            self._failed()
            return False
        with self._lock:
            self._index = set(keys)
            self._index_loaded = True
            self._last_error = None
        return True

    # --- 3. Writes -----------------------------------------------------------------------------
    def put(self, notes: dict, video_id: str, language: str | None) -> str | None:
        """Queue complete notes for upload. First write wins: a known hash is not written again.

        Returns the cache key, or None when the cache is off. Callers check ``envelope.is_complete`` first.
        """
        if not self.enabled:
            return None
        envelope = build_envelope(notes, video_id, language)
        key = envelope["cache_key"]
        if self.lookup(key):
            return key
        path = self._outbox_file(key)
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(encode_envelope(envelope))
        os.replace(tmp, path)
        log.info("notes cache: queued %s", key)
        if len(self.pending()) >= BATCH_MAX:
            self._wake.set()
        return key

    def pending(self) -> list[str]:
        """Hashes waiting in the outbox, oldest first."""
        if not self.outbox.is_dir():
            return []
        files = [p for p in self.outbox.glob("*.json.gz") if HASH_RE.match(p.name[: -len(".json.gz")])]
        files.sort(key=lambda p: p.stat().st_mtime)
        return [p.name[: -len(".json.gz")] for p in files]

    def flush(self) -> int:
        """Upload up to ``BATCH_MAX`` outbox files in one commit; returns how many were uploaded.

        On success the files leave the outbox and join the index. On failure they stay and the next
        attempt is delayed (doubling backoff, at most 30 minutes).
        """
        if not self.enabled:
            return 0
        keys = self.pending()[:BATCH_MAX]
        if not keys:
            return 0
        files = {k: self._outbox_file(k) for k in keys}
        try:
            self.store.commit(files, f"add {len(files)} notes")
        except Exception as e:
            self._backoff = min(BACKOFF_MAX_SEC, max(60.0, self._backoff * 2))
            self._next_flush = time.time() + self._backoff
            log.warning("notes cache: upload failed (%s), retry in %ds", type(e).__name__, int(self._backoff))
            self._failed()
            return 0
        with self._lock:
            self._index.update(keys)
            self._last_error = None
        self._backoff = 0.0
        for path in files.values():
            path.unlink(missing_ok=True)
        log.info("notes cache: uploaded %d file(s)", len(keys))
        return len(keys)

    # --- 4. Background threads -----------------------------------------------------------------
    def start(self) -> None:
        """Start the index refresher and the uploader (daemon threads). Does nothing when off."""
        if not self.enabled:
            return
        threading.Thread(target=self._refresh_loop, name="notes-cache-index", daemon=True).start()
        threading.Thread(target=self._flush_loop, name="notes-cache-upload", daemon=True).start()

    def stop(self) -> None:
        """Ask the background threads to end (used by tests)."""
        self._stop.set()
        self._wake.set()

    def _refresh_loop(self) -> None:
        while not self._stop.is_set():
            ok = self.refresh()
            self._stop.wait(REFRESH_SEC if ok else 60)

    def _flush_loop(self) -> None:
        while not self._stop.is_set():
            self._wake.wait(FLUSH_SEC)
            self._wake.clear()
            if self._stop.is_set():
                return
            if time.time() >= self._next_flush:
                while self.flush() == BATCH_MAX:
                    pass


def from_env(data_dir: Path) -> NotesCache:
    """Build the cache from the environment.

    ``HF_TOKEN`` + ``NOTES_CACHE_REPO`` switch it on (``NOTES_CACHE_ENABLED=0`` forces it off). ``HF_HOME``
    defaults to ``<data_dir>/hf`` so ``huggingface_hub`` never writes to the home folder; the outbox is
    ``<NOTES_CACHE_DIR or data_dir/notes-cache>/outbox``.
    """
    os.environ.setdefault("HF_HOME", str(data_dir / "hf"))
    outbox = Path(os.environ.get("NOTES_CACHE_DIR") or data_dir / "notes-cache") / "outbox"
    token = (os.environ.get("HF_TOKEN") or "").strip()
    repo = (os.environ.get("NOTES_CACHE_REPO") or "").strip()
    flag = (os.environ.get("NOTES_CACHE_ENABLED") or "1").strip().lower()
    if not token or not repo or flag in ("0", "false", "no", "off"):
        return NotesCache(None, outbox)
    return NotesCache(HfStore(repo, token), outbox)
