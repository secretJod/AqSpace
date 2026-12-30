"""Tests for the worker's latency recorder and its GET /api/metrics route."""

import pytest

from notes_engine import timings
from notes_engine.ai import tracing


@pytest.fixture(autouse=True)
def _clean():
    timings.reset()
    yield
    timings.reset()


def test_percentiles_use_nearest_rank():
    for ms in range(1, 101):
        timings.record("step", ms)
    s = timings.summary()["step"]
    assert (s["count"], s["errors"], s["p50"], s["p95"], s["p99"], s["max"]) == (100, 0, 50, 95, 99, 100)


def test_timed_records_errors_and_reraises():
    with pytest.raises(ValueError):
        with timings.timed("boom"):
            raise ValueError("x")
    assert timings.summary()["boom"]["errors"] == 1


def test_window_and_name_cap_bound_memory():
    for i in range(timings.WINDOW + 50):
        timings.record("busy", i)
    for i in range(timings.MAX_NAMES + 10):
        timings.record(f"n{i}", 1)
    s = timings.summary()
    assert s["busy"]["count"] == timings.WINDOW + 50
    assert len(s) == timings.MAX_NAMES


def test_tracing_span_records_a_timing_when_langsmith_is_off(monkeypatch):
    monkeypatch.delenv("LANGSMITH_API_KEY", raising=False)
    with tracing.span("notes: Gemini", "llm") as run:
        run.end({"output": "x"})
    assert timings.summary()["ai.llm: notes: Gemini"]["count"] == 1


@pytest.fixture
def client(tmp_path, monkeypatch):
    from backend.app import server as srv

    monkeypatch.delenv("LANGSMITH_API_KEY", raising=False)
    app = srv.create_app({"OUTPUT_DIR": tmp_path / "out", "LOAD_DOTENV": False, "NOTES_CACHE": _NoCache()})
    return app.test_client()


class _NoCache:
    def status(self):
        return "off"


def test_metrics_route_uses_route_rules_not_ids(client):
    client.get("/api/jobs/" + "0" * 32)
    body = client.get("/api/metrics").get_json()
    assert "GET /api/jobs/<job_id>" in body["timings"]
    assert not any("0" * 32 in name for name in body["timings"])
    assert body["tracing"] is False
