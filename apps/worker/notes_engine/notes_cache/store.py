"""Storage adapter for the shared notes cache: a private Hugging Face dataset repo.

Everything that talks to Hugging Face lives here, so another blob store (for example S3/R2) can
replace it by implementing the same four methods: ``list_keys``, ``open``, ``commit`` and ``delete``.

Rules this file keeps:
* Downloads stream over HTTP (``hf_hub_url`` + ``requests``) instead of ``hf_hub_download``, so no copy
  of a file lands on disk. ``HF_HOME`` must point inside the repo (``service.from_env`` sets it).
* The token is only ever sent as an ``Authorization`` header; it is never logged or put in a message.
* Files whose name starts with ``_`` (for example a probe file) are ignored.
* ``huggingface_hub`` is imported lazily, so the worker and its tests run without it.

Read next: ``service.py``.
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
from typing import Protocol

import requests

from .key import HASH_RE

NOTES_DIR = "notes"
SUFFIX = ".json.gz"
CHUNK = 64 * 1024


class StoreUnavailable(RuntimeError):
    """The store could not be reached or refused the request (network, auth, 5xx)."""


class Download:
    """An open download: ``length`` (bytes or None), ``iter_bytes()`` and ``close()``."""

    def __init__(self, chunks: Iterator[bytes], length: int | None, close=None):
        self._chunks = chunks
        self.length = length
        self._close = close

    def iter_bytes(self) -> Iterator[bytes]:
        """Yield the body in chunks; closes the connection at the end."""
        try:
            yield from self._chunks
        finally:
            self.close()

    def read_all(self) -> bytes:
        """Return the whole body (used for rendering, where the notes are needed in memory anyway)."""
        return b"".join(self.iter_bytes())

    def close(self) -> None:
        """Release the connection (safe to call twice)."""
        if self._close:
            self._close()
            self._close = None


class Store(Protocol):
    """What ``NotesCache`` needs from a blob store."""

    def list_keys(self) -> set[str]: ...

    def open(self, key: str) -> Download | None: ...

    def commit(self, files: dict[str, Path], message: str) -> None: ...

    def delete(self, keys: list[str], message: str) -> None: ...


def key_from_path(path: str) -> str | None:
    """``notes/<hash>.json.gz`` or ``notes/<xx>/<hash>.json.gz`` -> hash; anything else (``_`` files) -> None."""
    name = path.rsplit("/", 1)[-1]
    if not path.startswith(NOTES_DIR + "/") or name.startswith("_") or not name.endswith(SUFFIX):
        return None
    key = name[: -len(SUFFIX)]
    return key if HASH_RE.match(key) else None


class HfStore:
    """The cache in a private Hugging Face dataset repo (``repo_type="dataset"``)."""

    def __init__(self, repo_id: str, token: str, *, timeout: float = 20.0):
        self.repo_id = repo_id
        self._token = token
        self.timeout = timeout

    def _api(self):
        from huggingface_hub import HfApi

        return HfApi(token=self._token)

    def list_keys(self) -> set[str]:
        """List every cached hash under ``notes/`` (both the flat and the sharded layout)."""
        try:
            entries = self._api().list_repo_tree(
                self.repo_id, path_in_repo=NOTES_DIR, repo_type="dataset", recursive=True
            )
            return {k for k in (key_from_path(getattr(e, "path", "")) for e in entries) if k}
        except ImportError:
            raise
        except Exception as e:
            if _is_not_found(e):
                return set()  # the folder does not exist yet: an empty cache
            raise StoreUnavailable(type(e).__name__) from None

    def open(self, key: str) -> Download | None:
        """Start a streamed download of one file. None when missing; StoreUnavailable when unreachable."""
        from huggingface_hub import hf_hub_url

        headers = {"Authorization": f"Bearer {self._token}"}
        for path in (f"{NOTES_DIR}/{key}{SUFFIX}", f"{NOTES_DIR}/{key[:2]}/{key}{SUFFIX}"):
            url = hf_hub_url(self.repo_id, path, repo_type="dataset")
            try:
                resp = requests.get(url, headers=headers, stream=True, timeout=self.timeout)
            except requests.RequestException as e:
                raise StoreUnavailable(type(e).__name__) from None
            if resp.status_code == 404:
                resp.close()
                continue
            if resp.status_code != 200:
                resp.close()
                raise StoreUnavailable(f"HTTP {resp.status_code}")
            length = resp.headers.get("Content-Length")
            return Download(resp.iter_content(CHUNK), int(length) if length and length.isdigit() else None, resp.close)
        return None

    def commit(self, files: dict[str, Path], message: str) -> None:
        """Upload several outbox files in one commit (``{hash: local path}``)."""
        from huggingface_hub import CommitOperationAdd

        ops = [
            CommitOperationAdd(path_in_repo=f"{NOTES_DIR}/{k}{SUFFIX}", path_or_fileobj=str(p))
            for k, p in files.items()
        ]
        try:
            self._api().create_commit(self.repo_id, operations=ops, commit_message=message, repo_type="dataset")
        except Exception as e:
            raise StoreUnavailable(type(e).__name__) from None

    def delete(self, keys: list[str], message: str) -> None:
        """Delete cached files in one commit (used only by the GC tool)."""
        from huggingface_hub import CommitOperationDelete

        ops = [CommitOperationDelete(path_in_repo=f"{NOTES_DIR}/{k}{SUFFIX}") for k in keys]
        try:
            self._api().create_commit(self.repo_id, operations=ops, commit_message=message, repo_type="dataset")
        except Exception as e:
            raise StoreUnavailable(type(e).__name__) from None


def _is_not_found(exc: Exception) -> bool:
    resp = getattr(exc, "response", None)
    return getattr(resp, "status_code", None) == 404 or type(exc).__name__ == "EntryNotFoundError"
