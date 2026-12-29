"""Offline retrieval check for the notes assistant: keywords only versus hybrid (keywords + meaning).

Each question in ``questions.json`` names the section heading(s) that answer it, or none for a
question the notes cannot answer. All fixture notes are searched together, as a student asking
across their library would. The script prints recall@1/@3/@8 and MRR for answerable questions,
and for the unanswerable ones how often retrieval returned nothing (so the model is never asked).

The hybrid run needs a Gemini key: ``GEMINI_API_KEY`` from the environment or from
``backend/.env``. Without one only the keyword run is printed. The key is never printed.

Run from ``apps/worker``:
    .venv/bin/python -m tools.rag_eval.run

Read next: ``notes_engine/assistant.py`` (``hybrid_rank``).
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from pathlib import Path

from notes_engine import assistant, embeddings

HERE = Path(__file__).resolve().parent
ENV_FILE = HERE.parents[1] / "backend" / ".env"
KS = (1, 3, 8)


def load_passages() -> list[dict]:
    """Passages of every fixture notes file, titled by its file name."""
    passages: list[dict] = []
    for path in sorted((HERE / "fixtures").glob("*.json")):
        notes = json.loads(path.read_text(encoding="utf-8"))
        passages += assistant.notes_passages(notes, path.stem, path.stem)
    return passages


def gemini_key() -> str:
    """GEMINI_API_KEY from the environment or ``backend/.env`` ("" when neither has one)."""
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if key or not ENV_FILE.is_file():
        return key
    for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
        name, _, value = line.partition("=")
        if name.strip() == "GEMINI_API_KEY":
            return value.strip().strip("\"'")
    return ""


def evaluate(
    questions: list[dict], passages: list[dict], embed: embeddings.Embedder | None, semantic_only: bool = False
) -> dict:
    """Recall@k, MRR and abstention rate of ``hybrid_rank`` (keywords only when ``embed`` is None).

    ``semantic_only`` ranks by embedding similarity alone, with the same "not covered" floor.
    """
    hits = dict.fromkeys(KS, 0)
    rr = 0.0
    answerable = abstained = unanswerable = 0
    misses: list[str] = []
    for item in questions:
        if semantic_only:
            ranked = [
                sp for sp in assistant.semantic_rank(item["q"], passages, embed) if sp[0] >= assistant.SEMANTIC_FLOOR
            ]
        else:
            ranked, _mode = assistant.hybrid_rank(item["q"], passages, embed)
        if not item["expect"]:
            unanswerable += 1
            abstained += not ranked
            continue
        answerable += 1
        wanted = set(item["expect"])
        rank = next(
            (i for i, (_s, p) in enumerate(ranked, 1) if p["heading"] in wanted and p["title"] == item["notes"]),
            None,
        )
        for k in KS:
            hits[k] += rank is not None and rank <= k
        rr += 1.0 / rank if rank else 0.0
        if rank != 1:
            misses.append(f"  rank {rank or '-'}: {item['q']}")
    return {
        **{f"recall@{k}": hits[k] / answerable for k in KS},
        "mrr": rr / answerable,
        "abstain": f"{abstained}/{unanswerable}",
        "misses": misses,
    }


def patient(embed: embeddings.Embedder) -> embeddings.Embedder:
    """Retry on a rate limit: the app falls back to keywords instead, which would skew the numbers."""

    def call(texts: list[str], task_type: str) -> list[list[float]]:
        for _ in range(6):
            try:
                return embed(texts, task_type)
            except embeddings.EmbeddingError as e:
                if "429" not in str(e):
                    raise
                time.sleep(20)
        return embed(texts, task_type)

    call.model = embed.model  # type: ignore[attr-defined]
    return call


def _row(name: str, r: dict) -> str:
    cells = " | ".join(f"{r[f'recall@{k}']:.2f}" for k in KS)
    return f"| {name} | {cells} | {r['mrr']:.2f} | {r['abstain']} |"


def main() -> int:
    """Print the comparison table (Markdown) and the questions each run missed at rank 1."""
    # passages are embedded once per run into a throwaway folder, then reused for every question
    tmp = tempfile.TemporaryDirectory()
    os.environ[embeddings.cache.ENV_DIR] = tmp.name
    questions = json.loads((HERE / "questions.json").read_text(encoding="utf-8"))
    passages = load_passages()
    print(f"{len(questions)} questions over {len(passages)} passages\n")
    print("| retrieval | recall@1 | recall@3 | recall@8 | MRR | unanswerable with no passage |")
    print("|---|---|---|---|---|---|")
    runs = {"BM25 only": evaluate(questions, passages, None)}
    key = gemini_key()
    if key:
        embed = patient(embeddings.gemini_embedder(key))
        runs["Gemini embeddings only"] = evaluate(questions, passages, embed, semantic_only=True)
        runs["Hybrid (BM25 + Gemini, weighted RRF)"] = evaluate(questions, passages, embed)
    for name, r in runs.items():
        print(_row(name, r))
    if not key:
        print("\n(no GEMINI_API_KEY: hybrid run skipped)")
    for name, r in runs.items():
        print(f"\n{name}, not ranked first:")
        print("\n".join(r["misses"]) or "  (none)")
    tmp.cleanup()
    return 0


if __name__ == "__main__":
    sys.exit(main())
