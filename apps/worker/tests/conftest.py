"""Shared test setup: keep the transcript fetchers off the network.

Tests fake the caption stages they care about (``ingest._fetch_via_api`` / ``_fetch_via_ytdlp`` /
``_fetch_via_whisper``). The timedtext stage is stubbed here for every test, so a test that does
not mention it never sends a real request to YouTube. tests/test_youtube_resilience.py exercises
the real stage with a fake HTTP session.
"""

from __future__ import annotations

import pytest

from notes_engine import ingest


@pytest.fixture(autouse=True)
def _no_timedtext_network(monkeypatch):
    def offline(video_id):
        raise ingest._Fail("other", "timedtext disabled in tests")

    monkeypatch.setattr(ingest, "_fetch_via_timedtext", offline)
    monkeypatch.delenv("YTDLP_COOKIES_FILE", raising=False)
    monkeypatch.delenv("YTDLP_PO_TOKEN", raising=False)
