"""Hybrid retrieval (BM25 + embeddings), the passage vector cache and the optional LangSmith tracing.

Every test uses a fake embedder or a fake HTTP session: nothing here touches the network.
"""

from __future__ import annotations

import pytest

from notes_engine import assistant, embeddings
from notes_engine.ai import tracing

KEY = "AIzaSyFAKEFAKEFAKEFAKEFAKEFAKE12345"


def passage(heading: str, text: str) -> dict:
    return {"video_id": "v", "title": "Lecture", "heading": heading, "start_sec": 0, "text": text}


PASSAGES = [
    passage("activations", "each neuron holds a number between zero and one"),
    passage("weights", "connections carry weights; a weighted sum feeds the next layer"),
    passage("relu", "modern networks use the rectified linear unit"),
]


class FakeEmbedder:
    """Maps text to a vector by keyword; counts calls and texts embedded."""

    model = "fake-embed"

    def __init__(self, topics: dict[str, list[float]], fail: Exception | None = None):
        self.topics, self.fail = topics, fail
        self.calls: list[tuple[int, str]] = []

    def __call__(self, texts: list[str], task_type: str) -> list[list[float]]:
        self.calls.append((len(texts), task_type))
        if self.fail:
            raise self.fail
        out = []
        for t in texts:
            vec = next((v for word, v in self.topics.items() if word in t), [0.1, 0.1, 0.1])
            out.append(vec)
        return out


TOPICS = {
    "neuron holds": [1.0, 0.0, 0.0],
    "weights": [0.0, 1.0, 0.0],
    "rectified": [0.0, 0.0, 1.0],
    "what is stored inside a cell": [0.95, 0.1, 0.0],  # paraphrase, no shared keyword
    "sum": [0.2, 0.9, 0.0],
}


def test_fuse_rankings_weights_and_order():
    a, b, c = PASSAGES
    fused = assistant.fuse_rankings([[(9, a), (5, b)], [(0.9, b), (0.8, c)]], [1.0, 1.0])
    assert [p["heading"] for _s, p in fused] == ["weights", "activations", "relu"]
    weighted = assistant.fuse_rankings([[(9, a)], [(0.9, c)]], [1.0, 3.0])
    assert weighted[0][1] is c  # the heavier list's first choice wins


def test_paraphrase_found_only_with_embeddings():
    question = "what is stored inside a cell"
    assert assistant.rank_passages(question, PASSAGES) == []
    ranked, mode = assistant.hybrid_rank(question, PASSAGES, FakeEmbedder(TOPICS))
    assert mode == "hybrid"
    assert ranked[0][1]["heading"] == "activations"


def test_embedding_failure_falls_back_to_bm25(caplog):
    embed = FakeEmbedder(TOPICS, fail=embeddings.EmbeddingError("embedding request failed (HTTP 429)"))
    ranked, mode = assistant.hybrid_rank("weighted sum", PASSAGES, embed)
    assert mode == "bm25"
    assert ranked == assistant.rank_passages("weighted sum", PASSAGES)
    assert "weighted sum" not in caplog.text  # the warning never carries the question


def test_off_topic_question_is_not_covered():
    embed = FakeEmbedder({"football": [-1.0, 0.0, 0.0], **TOPICS})
    ranked, _mode = assistant.hybrid_rank("football weights", PASSAGES, embed)
    assert ranked == []  # a keyword hit with no semantic similarity is a coincidence


def test_passage_vectors_are_cached(tmp_path, monkeypatch):
    monkeypatch.setenv("LNA_CACHE_DIR", str(tmp_path))
    embed = FakeEmbedder(TOPICS)
    texts = [assistant.embed_text(p) for p in PASSAGES]
    first = embeddings.document_vectors(texts, embed)
    second = embeddings.document_vectors(texts, embed)
    assert first == second
    assert embed.calls == [(3, "RETRIEVAL_DOCUMENT")]  # the second call came from disk
    assert len(list((tmp_path / "embedding").glob("*.json"))) == 3


def test_cache_is_bounded(tmp_path, monkeypatch):
    monkeypatch.setenv("LNA_CACHE_DIR", str(tmp_path))
    embeddings.document_vectors([f"text {i}" for i in range(5)], FakeEmbedder(TOPICS), limit=2)
    assert len(list((tmp_path / "embedding").glob("*.json"))) == 2


def test_embedded_text_carries_title_and_heading():
    assert assistant.embed_text(PASSAGES[0]).startswith("Lecture\nactivations\n")


class FakeClient:
    profile = {"single_chars": 8000}

    def __init__(self):
        self.messages = None

    def ask_json(self, messages, *a, **k):
        self.messages = messages
        return {"answer": "A neuron holds its activation.", "found": True, "cite": [1]}


NOTES = [
    {
        "video_id": "v",
        "title": "Neural nets",
        "notes": {"sections": [{"title": s["heading"], "blocks": [{"text": s["text"]}]} for s in PASSAGES]},
    }
]


def test_answer_question_uses_injected_embedder(tmp_path):
    client = FakeClient()
    result = assistant.answer_question(
        "what is stored inside a cell",
        "groq",
        "gsk_" + "x" * 30,
        None,
        [],
        tmp_path,
        notes=NOTES,
        make_client=lambda *a: client,
        embed=FakeEmbedder(TOPICS),
    )
    assert result["found"] is True
    assert result["citations"][0]["heading"] == "activations"


def test_no_gemini_key_means_keywords_only(tmp_path, monkeypatch):
    monkeypatch.delenv("LNA_OFFLINE", raising=False)
    built = []
    monkeypatch.setattr(embeddings, "gemini_embedder", lambda key: built.append(key) or FakeEmbedder(TOPICS))
    result = assistant.answer_question(
        "what is stored inside a cell", "groq", "gsk_" + "x" * 30, None, [], tmp_path, notes=NOTES
    )
    assert built == []
    assert result["found"] is False  # no keyword overlap and no embeddings: not covered, no LLM call


def test_server_gemini_key_used_for_other_providers(tmp_path, monkeypatch):
    monkeypatch.delenv("LNA_OFFLINE", raising=False)
    built = []
    monkeypatch.setattr(embeddings, "gemini_embedder", lambda key: built.append(key) or FakeEmbedder(TOPICS))
    client = FakeClient()
    assistant.answer_question(
        "what is stored inside a cell",
        "groq",
        "gsk_" + "x" * 30,
        None,
        [],
        tmp_path,
        notes=NOTES,
        make_client=lambda *a: client,
        embed_key=KEY,
    )
    assert built == [KEY]


class FakeResponse:
    def __init__(self, status: int, payload: dict):
        self.status_code, self.payload = status, payload

    def json(self) -> dict:
        return self.payload


class FakeSession:
    def __init__(self, response: FakeResponse):
        self.response = response
        self.requests: list[dict] = []

    def post(self, url, headers, json, timeout):
        self.requests.append({"url": url, "headers": headers, "json": json})
        return self.response


def test_gemini_embedder_request_shape_and_key_in_header():
    session = FakeSession(FakeResponse(200, {"embeddings": [{"values": [0.1, 0.2]}, {"values": [0.3, 0.4]}]}))
    embed = embeddings.gemini_embedder(KEY, session=session)
    assert embed(["a", "b"], "RETRIEVAL_DOCUMENT") == [[0.1, 0.2], [0.3, 0.4]]
    req = session.requests[0]
    assert KEY not in req["url"] and req["headers"]["x-goog-api-key"] == KEY
    assert req["url"].endswith("gemini-embedding-001:batchEmbedContents")
    first = req["json"]["requests"][0]
    assert first["taskType"] == "RETRIEVAL_DOCUMENT" and first["content"]["parts"][0]["text"] == "a"


def test_gemini_embedder_errors_never_contain_the_key():
    embed = embeddings.gemini_embedder(KEY, session=FakeSession(FakeResponse(403, {"error": KEY})))
    with pytest.raises(embeddings.EmbeddingError) as e:
        embed(["a"], "RETRIEVAL_QUERY")
    assert KEY not in str(e.value)


# --------------------------------------------------------------------------- #
# Tracing
# --------------------------------------------------------------------------- #
def test_tracing_off_without_key(monkeypatch):
    monkeypatch.delenv("LANGSMITH_API_KEY", raising=False)
    monkeypatch.setenv("LANGSMITH_TRACING", "true")
    assert tracing.enabled() is False
    with tracing.span("x", inputs={"k": KEY}) as run:
        run.end({"ok": 1})
    assert run.run is None


def test_scrub_removes_keys_everywhere():
    data = {"user": f"key {KEY} here", "nested": [{"h": "Bearer abcdefghijklmnop"}], "custom": "my-secret-1"}
    out = tracing.scrub(data, ("my-secret-1",))
    assert KEY not in str(out) and "abcdefghijklmnop" not in str(out) and "my-secret-1" not in str(out)
    assert out["user"] == "key *** here"


def test_tracing_failure_never_breaks_the_call(monkeypatch):
    monkeypatch.setattr(tracing, "enabled", lambda: True)
    from langsmith import run_helpers

    def broken(*a, **k):
        raise RuntimeError("tracing backend down")

    monkeypatch.setattr(run_helpers, "trace", broken)
    with tracing.span("x", inputs={"q": "hi"}) as run:
        value = 42
        run.end({"v": value})
    assert value == 42


def test_traced_runs_are_scrubbed(monkeypatch):
    """With tracing on, what reaches LangSmith has no key in inputs, outputs or metadata."""
    monkeypatch.setattr(tracing, "enabled", lambda: True)
    from langsmith import run_helpers

    seen: dict = {}

    class FakeRun:
        def add_metadata(self, meta):
            seen["meta"] = meta

        def end(self, outputs=None, error=None):
            seen["outputs"], seen["error"] = outputs, error

    class FakeTrace:
        def __init__(self, name, run_type, **kwargs):
            seen["inputs"], seen["metadata"] = kwargs["inputs"], kwargs["metadata"]

        def __enter__(self):
            return FakeRun()

        def __exit__(self, *exc):
            return None

    monkeypatch.setattr(run_helpers, "trace", FakeTrace)
    monkeypatch.setattr(run_helpers, "get_current_run_tree", lambda: None)
    with pytest.raises(ValueError):
        with tracing.span("llm", "llm", inputs={"user": KEY}, metadata={"model": "m"}, keys=(KEY,)) as run:
            run.end({"output": f"echo {KEY}"})
            raise ValueError(KEY)
    assert KEY not in repr(seen)
    assert seen["error"] == "ValueError"
    assert seen["meta"]["error_class"] == "ValueError" and "latency_ms" in seen["meta"]
