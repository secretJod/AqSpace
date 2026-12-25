"""Transcript fetching when YouTube blocks the server: cookies / PO token, the timedtext fallback,
and the ``youtube_blocked`` error code. Every fetcher is faked; nothing touches the network."""

from __future__ import annotations

import logging
from unittest import mock

import pytest

from notes_engine import ingest
from notes_engine.ingest import _fetch_via_timedtext as real_timedtext  # conftest stubs the module attribute
from notes_engine.transcripts import youtube_auth
from notes_engine.transcripts.errors import IngestError, ytdlp_error_kind

VID = "kqtD5dpn9C8"
URL = f"https://www.youtube.com/watch?v={VID}"
BOT_CHECK = f"ERROR: [youtube] {VID}: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies"
OK_RESULT = ([{"start": 0.0, "text": "hello world"}], "en", "captions", 30.0)
COOKIES = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\tsecret-cookie-value\n"


@pytest.fixture
def stages():
    """Metadata and the disk cache faked out; returns the order in which stages ran."""
    order: list[str] = []
    with (
        mock.patch.object(ingest, "_get_metadata", return_value=("T", "C", None)),
        mock.patch.object(ingest, "_local_whisper_available", return_value=False),
        mock.patch.object(ingest.disk_cache, "get", return_value=None),
        mock.patch.object(ingest.disk_cache, "put"),
    ):
        yield order


def stage(order, name, result=None, fail=None):
    def fn(*args, **kwargs):
        order.append(name)
        if fail:
            raise fail
        return result

    return fn


# --- error classification --------------------------------------------------------------------------
def test_bot_check_is_classified_as_blocked():
    assert ytdlp_error_kind(BOT_CHECK) == "blocked"
    assert ytdlp_error_kind("The following content requires a PO Token") == "blocked"


def test_everything_blocked_gives_youtube_blocked_code_and_logs_root_cause(stages, caplog, monkeypatch, tmp_path):
    cookies = tmp_path / "cookies.txt"
    cookies.write_text(COOKIES)
    monkeypatch.setenv("YTDLP_COOKIES_FILE", str(cookies))
    with (
        mock.patch.object(
            ingest, "_fetch_via_api", stage(stages, "api", fail=ingest._Fail("blocked", "RequestBlocked"))
        ),
        mock.patch.object(ingest, "_fetch_via_ytdlp", stage(stages, "ytdlp", fail=ingest._Fail("blocked", BOT_CHECK))),
        mock.patch.object(
            ingest, "_fetch_via_timedtext", stage(stages, "timedtext", fail=ingest._Fail("nocaps", "empty"))
        ),
        caplog.at_level(logging.WARNING, logger="lna.ingest"),
    ):
        with pytest.raises(IngestError) as ei:
            ingest.get_transcript(URL)
    assert stages == ["api", "ytdlp", "timedtext"]
    assert ei.value.code == "youtube_blocked"
    assert "blocking" in str(ei.value) and "Sign in" not in str(ei.value)  # friendly text, not the raw error
    assert "Sign in to confirm" in caplog.text and "youtube_blocked" in caplog.text
    assert "credentials: cookies" in caplog.text
    assert str(cookies) not in caplog.text and "secret-cookie-value" not in caplog.text


def test_blocked_audio_download_keeps_the_blocked_code(stages, monkeypatch):
    monkeypatch.setattr(ingest, "_pick_transcriber", lambda key: object())
    with (
        mock.patch.object(ingest, "_fetch_via_api", stage(stages, "api", fail=ingest._Fail("blocked"))),
        mock.patch.object(ingest, "_fetch_via_ytdlp", stage(stages, "ytdlp", fail=ingest._Fail("blocked"))),
        mock.patch.object(
            ingest, "_fetch_via_whisper", stage(stages, "whisper", fail=ingest._Fail("blocked", BOT_CHECK))
        ),
    ):
        with pytest.raises(IngestError) as ei:
            ingest.get_transcript(URL)
    assert ei.value.code == "youtube_blocked" and "blocking" in str(ei.value)


def test_other_failures_get_their_own_codes(stages):
    with (
        mock.patch.object(ingest, "_fetch_via_api", stage(stages, "api", fail=ingest._Fail("unavailable"))),
        mock.patch.object(ingest, "_fetch_via_ytdlp", stage(stages, "ytdlp")),
    ):
        with pytest.raises(IngestError) as ei:
            ingest.get_transcript(URL)
    assert ei.value.code == "video_unavailable" and stages == ["api"]


def test_timedtext_rescues_a_blocked_ytdlp(stages):
    with (
        mock.patch.object(ingest, "_fetch_via_api", stage(stages, "api", fail=ingest._Fail("blocked"))),
        mock.patch.object(ingest, "_fetch_via_ytdlp", stage(stages, "ytdlp", fail=ingest._Fail("blocked", BOT_CHECK))),
        mock.patch.object(ingest, "_fetch_via_timedtext", stage(stages, "timedtext", OK_RESULT)),
    ):
        t = ingest.get_transcript(URL)
    assert stages == ["api", "ytdlp", "timedtext"]
    assert t["segments"] and t["video_id"] == VID


# --- the timedtext stage itself, with a fake HTTP session -------------------------------------------
class FakeResponse:
    def __init__(self, status=200, text="", payload=None):
        self.status_code, self.text, self._payload = status, text, payload

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload


def fake_session(responses):
    """A _TimeoutSession stand-in whose get() pops canned responses and records the params."""
    calls = []

    class Session:
        def get(self, url, params=None, timeout=None):
            calls.append(dict(params or {}))
            return responses.pop(0) if responses else FakeResponse(200, "")

    return Session, calls


JSON3 = {"events": [{"tStartMs": 0, "dDurationMs": 2000, "segs": [{"utf8": "attention is all you need"}]}]}
TRACKS = '<transcript_list><track lang_code="de" kind="asr"/><track lang_code="en" kind=""/></transcript_list>'


def test_timedtext_picks_english_manual_track(monkeypatch):
    session, calls = fake_session([FakeResponse(200, TRACKS), FakeResponse(200, "{...}", JSON3)])
    monkeypatch.setattr(ingest, "_TimeoutSession", session)
    segments, lang, source, est = real_timedtext(VID)
    assert segments and lang == "en" and source == "captions" and est == 2.0
    assert calls[0] == {"type": "list", "v": VID}
    assert calls[1] == {"v": VID, "lang": "en", "fmt": "json3"}


def test_timedtext_without_a_list_tries_english_auto_captions(monkeypatch):
    session, calls = fake_session([FakeResponse(200, ""), FakeResponse(200, "{...}", JSON3)])
    monkeypatch.setattr(ingest, "_TimeoutSession", session)
    _, lang, source, _ = real_timedtext(VID)
    assert (lang, source) == ("en", "auto-captions") and calls[1]["kind"] == "asr"


def test_timedtext_empty_is_nocaps_and_429_is_blocked(monkeypatch):
    session, _ = fake_session([FakeResponse(200, "")])
    monkeypatch.setattr(ingest, "_TimeoutSession", session)
    with pytest.raises(ingest._Fail) as ei:
        real_timedtext(VID)
    assert ei.value.kind == "nocaps"

    session, _ = fake_session([FakeResponse(429, "")])
    monkeypatch.setattr(ingest, "_TimeoutSession", session)
    with pytest.raises(ingest._Fail) as ei:
        real_timedtext(VID)
    assert ei.value.kind == "blocked"


# --- cookies file and PO token --------------------------------------------------------------------
def test_no_credentials_by_default():
    assert youtube_auth.ytdlp_auth_opts() == {}
    assert youtube_auth.describe() == "none"
    assert "cookiefile" not in ingest._ytdlp_opts(skip_download=True)


def test_cookies_file_and_po_token_reach_ytdlp(monkeypatch, tmp_path):
    cookies = tmp_path / "cookies.txt"
    cookies.write_text(COOKIES)
    monkeypatch.setenv("YTDLP_COOKIES_FILE", str(cookies))
    monkeypatch.setenv("YTDLP_PO_TOKEN", "web.gvs+TOKEN123")
    opts = ingest._ytdlp_opts(skip_download=True)
    assert opts["cookiefile"] == str(cookies) and opts["skip_download"] is True
    assert opts["extractor_args"] == {"youtube": {"po_token": ["web.gvs+TOKEN123"]}}
    assert opts["quiet"] is True  # the shared defaults are kept
    assert youtube_auth.describe() == "cookies, po_token"


def test_plain_http_requests_send_the_cookies(monkeypatch, tmp_path):
    cookies = tmp_path / "cookies.txt"
    cookies.write_text(COOKIES)
    monkeypatch.setenv("YTDLP_COOKIES_FILE", str(cookies))
    assert ingest._TimeoutSession().cookies.get("SID") == "secret-cookie-value"


def test_missing_or_bad_credentials_are_ignored(monkeypatch, tmp_path, caplog):
    monkeypatch.setenv("YTDLP_COOKIES_FILE", str(tmp_path / "nope.txt"))
    monkeypatch.setenv("YTDLP_PO_TOKEN", "no-plus-sign")
    with caplog.at_level(logging.WARNING, logger="lna.ingest"):
        assert youtube_auth.ytdlp_auth_opts() == {}
    assert "nope.txt" not in caplog.text  # the path is never logged

    bad = tmp_path / "bad.txt"
    bad.write_text("not a cookies file")
    monkeypatch.setenv("YTDLP_COOKIES_FILE", str(bad))
    assert youtube_auth.load_cookie_jar() is None
    assert len(ingest._TimeoutSession().cookies) == 0


def test_relative_cookies_path_is_resolved_from_the_repo_root(monkeypatch):
    monkeypatch.setenv("YTDLP_COOKIES_FILE", ".data/does-not-exist/cookies.txt")
    with mock.patch.object(youtube_auth.os.path, "isfile", return_value=True):
        path = youtube_auth.cookies_file()
    assert path == youtube_auth.os.path.join(youtube_auth._REPO_ROOT, ".data/does-not-exist/cookies.txt")
