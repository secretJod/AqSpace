"""Gemini text embeddings for the notes assistant, with a small disk cache for passages.

What it does
    ``gemini_embedder(key)`` returns ``embed(texts, task_type) -> vectors`` that calls Gemini's
    ``batchEmbedContents`` (passages use task type RETRIEVAL_DOCUMENT, questions RETRIEVAL_QUERY).
    ``document_vectors`` wraps any such ``embed`` with a cache keyed by sha256(model + size + text),
    so a passage is only embedded once; questions are never written to disk.

Limits and safety
    * The key goes in the ``x-goog-api-key`` header, never in the URL, and is never logged.
    * One request carries at most 100 texts (the API limit); a short timeout keeps the assistant
      responsive, and any failure raises ``EmbeddingError`` so the caller can fall back to BM25.
    * The cache lives under ``LNA_CACHE_DIR/embedding`` (off when that is unset) and keeps at most
      ``EMBED_CACHE_MAX`` files; the least recently used are deleted first.

Who calls it
    ``assistant.answer_question`` (through ``assistant.hybrid_rank``).

Read next: ``assistant.hybrid_rank`` for how the vectors are fused with BM25.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import tempfile
from collections.abc import Callable
from pathlib import Path

import requests

from . import cache
from .ai import tracing

MODEL = "gemini-embedding-001"
DIMENSIONS = 768  # smaller than the 3072 default: ranking quality stays close, cache and memory stay small
BATCH = 100  # batchEmbedContents accepts at most 100 requests per call
TIMEOUT = (5.0, 20.0)  # (connect, read) seconds
EMBED_CACHE_MAX = 20000  # passage vectors kept on disk (about 8 KB each)
NAMESPACE = "embedding"
API_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:batchEmbedContents"

Embedder = Callable[[list[str], str], list[list[float]]]


class EmbeddingError(Exception):
    """Embedding failed (network, quota, bad key, odd reply). The message never contains the key."""


def gemini_embedder(api_key: str, model: str = MODEL, session: object | None = None) -> Embedder:
    """Return ``embed(texts, task_type)`` bound to ``api_key``; raises ``EmbeddingError`` on failure."""
    post = getattr(session, "post", None) or requests.post

    def embed(texts: list[str], task_type: str) -> list[list[float]]:
        out: list[list[float]] = []
        for i in range(0, len(texts), BATCH):
            part = texts[i : i + BATCH]
            body = {
                "requests": [
                    {
                        "model": f"models/{model}",
                        "content": {"parts": [{"text": t}]},
                        "taskType": task_type,
                        "outputDimensionality": DIMENSIONS,
                    }
                    for t in part
                ]
            }
            with tracing.span(
                "embedding: Gemini",
                "embedding",
                inputs={"texts": part, "task_type": task_type},
                metadata={"provider": "gemini", "model": model, "task": "embedding", "count": len(part)},
                keys=(api_key,),
            ) as run:
                try:
                    resp = post(
                        API_URL.format(model=model),
                        headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
                        json=body,
                        timeout=TIMEOUT,
                    )
                except requests.RequestException as e:
                    raise EmbeddingError(f"embedding request failed ({type(e).__name__})") from None
                if resp.status_code != 200:
                    raise EmbeddingError(f"embedding request failed (HTTP {resp.status_code})")
                try:
                    vectors = [list(map(float, e["values"])) for e in resp.json()["embeddings"]]
                except (ValueError, KeyError, TypeError):
                    raise EmbeddingError("embedding reply was not understood") from None
                if len(vectors) != len(part):
                    raise EmbeddingError("embedding reply had the wrong number of vectors")
                run.end({"dimensions": len(vectors[0]) if vectors else 0, "count": len(vectors)})
            out += vectors
        return out

    embed.model = model  # type: ignore[attr-defined]
    return embed


def cosine(a: list[float], b: list[float]) -> float:
    """Cosine similarity of two vectors (0.0 when either is all zeros)."""
    dot = sum(x * y for x, y in zip(a, b, strict=False))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


# --------------------------------------------------------------------------- #
# Passage vector cache
# --------------------------------------------------------------------------- #
def _cache_dir() -> Path | None:
    root = os.environ.get(cache.ENV_DIR, "").strip()
    return Path(root) / NAMESPACE if root else None


def _key(model: str, text: str) -> str:
    return hashlib.sha256(f"{model}\n{DIMENSIONS}\n{text}".encode()).hexdigest()


def _read(path: Path) -> list[float] | None:
    try:
        vec = json.loads(path.read_text(encoding="utf-8"))
        os.utime(path)  # recently used files are pruned last
    except (OSError, ValueError):
        return None
    return vec if isinstance(vec, list) and vec else None


def _write(path: Path, vec: list[float]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump([round(x, 6) for x in vec], f)
        os.replace(tmp, path)
    except OSError:
        return


def _prune(folder: Path, limit: int) -> None:
    """Delete the least recently used vectors once there are more than ``limit``."""
    try:
        files = sorted(folder.glob("*.json"), key=lambda f: f.stat().st_mtime)
    except OSError:
        return
    for f in files[: max(0, len(files) - limit)]:
        try:
            f.unlink()
        except OSError:
            pass


def document_vectors(texts: list[str], embed: Embedder, limit: int = EMBED_CACHE_MAX) -> list[list[float]]:
    """Vectors for passage ``texts``: cached ones from disk, the rest in one ``embed`` call."""
    model = str(getattr(embed, "model", "custom"))
    folder = _cache_dir()
    vectors: list[list[float] | None] = [None] * len(texts)
    if folder is not None:
        for i, t in enumerate(texts):
            vectors[i] = _read(folder / f"{_key(model, t)}.json")
    missing = [i for i, v in enumerate(vectors) if v is None]
    if missing:
        fresh = embed([texts[i] for i in missing], "RETRIEVAL_DOCUMENT")
        for i, vec in zip(missing, fresh, strict=True):
            vectors[i] = vec
            if folder is not None:
                _write(folder / f"{_key(model, texts[i])}.json", vec)
        if folder is not None:
            _prune(folder, limit)
    return [v or [] for v in vectors]
