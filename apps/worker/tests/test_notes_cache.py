"""Tests for the shared notes cache: key, envelope, outbox/index, worker routes and the GC tool.

No network: every test uses ``FakeStore`` in place of Hugging Face.
"""

import gzip
import json
from pathlib import Path

import pytest
from test_api import GOOD_URL, SECRET, make_fakes, post, wait_done

from app import server as srv
from notes_engine.notes_cache import (
    CacheKeyError,
    Download,
    EnvelopeError,
    NotesCache,
    StoreUnavailable,
    build_envelope,
    cache_key,
    decode_envelope,
    encode_envelope,
    is_complete,
)
from notes_engine.notes_cache.store import key_from_path
from tools import notes_cache_gc

VID = "dQw4w9WgXcQ"
KEY_EN = "8f3b7a0bddd897db890cb1f6a61275f66c734cbb561d8c70ea40ef9e5da8e6a8"
KEY_PTBR = "51b99b0ffe00e50418e8882fe0962db845bb49a1148b6e3f132773b62331d513"
NOTES = {"meta": {"title": "T"}, "cover": {}, "sections": [{"title": "A", "blocks": []}], "glossary": [], "recap": {}}


class FakeStore:
    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.commits: list[list[str]] = []
        self.down = False

    def list_keys(self):
        if self.down:
            raise StoreUnavailable("down")
        return set(self.files)

    def open(self, key):
        if self.down:
            raise StoreUnavailable("down")
        data = self.files.get(key)
        return None if data is None else Download(iter((data,)), len(data))

    def commit(self, files, message):
        if self.down:
            raise StoreUnavailable("down")
        assert message == f"add {len(files)} notes"
        for k, p in files.items():
            self.files[k] = p.read_bytes()
        self.commits.append(list(files))

    def delete(self, keys, message):
        for k in keys:
            self.files.pop(k, None)


# --- key -------------------------------------------------------------------------------------
def test_key_vectors():
    assert cache_key(VID, "en") == KEY_EN
    assert cache_key(VID, "PT_br") == KEY_PTBR
    assert cache_key(VID, "") == cache_key(VID, None) == KEY_EN
    assert cache_key(VID, "  EN ") == KEY_EN


@pytest.mark.parametrize("vid", ["dQw4w9WgXc", "https://youtu.be/dQw4w9WgXcQ", "dQw4w9WgXc!", None])
def test_key_rejects_bad_video_id(vid):
    with pytest.raises(CacheKeyError) as e:
        cache_key(vid, "en")
    assert e.value.code == "invalid_video_id"


@pytest.mark.parametrize("lang", ["e", "english-language-tag-way-too-long", "en us", "1n", 5])
def test_key_rejects_bad_language(lang):
    with pytest.raises(CacheKeyError) as e:
        cache_key(VID, lang)
    assert e.value.code == "invalid_language"


def test_key_is_case_sensitive():
    assert cache_key("DQW4W9WGXCQ", "en") != KEY_EN


def test_key_from_path_ignores_underscore_and_junk():
    assert key_from_path(f"notes/{KEY_EN}.json.gz") == KEY_EN
    assert key_from_path(f"notes/8f/{KEY_EN}.json.gz") == KEY_EN
    assert key_from_path("notes/_probe.json.gz") is None
    assert key_from_path(f"other/{KEY_EN}.json.gz") is None


# --- envelope --------------------------------------------------------------------------------
def test_envelope_has_exactly_the_contract_keys():
    env = build_envelope(NOTES, VID, "en")
    assert list(env) == ["schema", "format_version", "cache_key", "video_id", "language", "created_at", "notes"]
    assert env["schema"] == "aqspace.notes-cache" and env["format_version"] == "1"
    assert env["cache_key"] == KEY_EN and env["created_at"].endswith("Z")


def test_envelope_roundtrip_and_rejections():
    data = encode_envelope(build_envelope(NOTES, VID, "en"))
    assert data[:2] == b"\x1f\x8b"
    assert decode_envelope(data, expect_key=KEY_EN)["notes"] == NOTES
    with pytest.raises(EnvelopeError):
        decode_envelope(data, expect_key=KEY_PTBR)
    with pytest.raises(EnvelopeError):
        decode_envelope(b"not gzip")
    old = build_envelope(NOTES, VID, "en") | {"format_version": "0"}
    with pytest.raises(EnvelopeError):
        decode_envelope(encode_envelope(old))
    assert decode_envelope(encode_envelope(old), require_current=False)["format_version"] == "0"
    with pytest.raises(EnvelopeError):
        decode_envelope(gzip.compress(json.dumps({"schema": "x"}).encode()))


def test_is_complete():
    assert is_complete(NOTES)
    assert not is_complete({**NOTES, "sections": []})
    assert not is_complete({**NOTES, "meta": {"fallback_from": "gemini"}})
    assert not is_complete({**NOTES, "sections": [{"title": "A", "failed": True}]})
    assert is_complete({**NOTES, "meta": {"provider": "xai", "model": "odd-model"}})  # every provider is shared


# --- service ---------------------------------------------------------------------------------
def test_outbox_serves_then_batches_one_commit(tmp_path):
    store = FakeStore()
    cache = NotesCache(store, tmp_path / "outbox")
    assert cache.refresh() and cache.status() == "ok"
    keys = [cache.put(NOTES, VID, lang) for lang in ("en", "fr", "de")]
    assert keys[0] == KEY_EN and all(cache.lookup(k) for k in keys)
    assert cache.open(KEY_EN).read_all()[:2] == b"\x1f\x8b"  # served from the outbox
    assert cache.flush() == 3 and len(store.commits) == 1 and sorted(store.commits[0]) == sorted(keys)
    assert len(store.files) == 3 and not cache.pending()
    assert cache.lookup(KEY_EN)  # now in the index
    assert cache.put(NOTES, VID, "en") == KEY_EN and not cache.pending()  # first write wins


def test_failed_commit_keeps_files_and_degrades(tmp_path):
    store = FakeStore()
    cache = NotesCache(store, tmp_path / "outbox")
    cache.refresh()
    cache.put(NOTES, VID, "en")
    store.down = True
    assert cache.flush() == 0 and cache.pending() == [KEY_EN] and cache.status() == "degraded"
    store.down = False
    assert cache.flush() == 1 and cache.status() == "ok"


def test_off_without_store(tmp_path):
    cache = NotesCache(None, tmp_path / "outbox")
    assert cache.status() == "off" and not cache.lookup(KEY_EN) and cache.put(NOTES, VID, "en") is None
    assert not (tmp_path / "outbox").exists()


def test_from_env_off_and_hf_home(tmp_path, monkeypatch):
    from notes_engine.notes_cache import from_env

    monkeypatch.delenv("HF_TOKEN", raising=False)
    monkeypatch.delenv("HF_HOME", raising=False)
    assert not from_env(tmp_path).enabled
    import os

    assert os.environ["HF_HOME"] == str(tmp_path / "hf")
    monkeypatch.setenv("HF_TOKEN", "hf_fake")
    monkeypatch.setenv("NOTES_CACHE_REPO", "owner/repo")
    monkeypatch.setenv("NOTES_CACHE_DIR", str(tmp_path / "nc"))
    c = from_env(tmp_path)
    assert c.enabled and c.outbox == tmp_path / "nc" / "outbox"
    monkeypatch.setenv("NOTES_CACHE_ENABLED", "0")
    assert not from_env(tmp_path).enabled


# --- routes ----------------------------------------------------------------------------------
@pytest.fixture
def cached_client(tmp_path, monkeypatch):
    for var in ("GEMINI_API_KEY", "GROQ_API_KEY", "XAI_API_KEY", "HF_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    store = FakeStore()
    cache = NotesCache(store, tmp_path / "outbox")
    cache.refresh()

    def factory(fakes=None):
        app = srv.create_app(
            {"OUTPUT_DIR": tmp_path / "out", "LOAD_DOTENV": False, "RATE_LIMIT": (100, 60), "NOTES_CACHE": cache}
        )
        state = app.extensions["lna"]
        mods, calls = fakes if fakes else make_fakes()
        monkeypatch.setattr(state, "load_modules", lambda: mods)
        return app.test_client(), store, cache

    return factory


def test_health_fields(cached_client):
    client, _, _ = cached_client()
    body = client.get("/api/health").get_json()
    assert body["ok"] and body["notesFormat"] == "1" and body["notesCache"] == "ok"
    assert body["version"] and body["commit"] and len(body["commit"]) <= 12


def test_cache_key_route(cached_client):
    client, _, cache = cached_client()
    r = client.get(f"/api/cache/key?video_id={VID}&language=PT_br").get_json()
    assert r == {"cache_key": KEY_PTBR, "format_version": "1", "language": "pt-br", "cached": False}
    assert client.get("/api/cache/key?video_id=bad&language=en").get_json()["code"] == "invalid_video_id"
    assert client.get(f"/api/cache/key?video_id={VID}&language=x").get_json()["code"] == "invalid_language"
    cache.put(NOTES, VID, "en")
    assert client.get(f"/api/cache/key?video_id={VID}").get_json()["cached"] is True


def complete_fakes():
    """The API test fakes, but the fake model returns complete notes (so they are shared)."""
    mods, calls = make_fakes()
    mods[1].generate_notes = lambda transcript, **kw: json.loads(json.dumps(NOTES))
    return mods, calls


def test_job_miss_then_hit_and_key_never_stored(cached_client, tmp_path):
    client, store, cache = cached_client(complete_fakes())
    r = post(client)
    assert r.status_code == 202 and r.get_json()["cache_key"] == KEY_EN
    job_id = r.get_json()["job_id"]
    assert wait_done(client, job_id)["status"] == "done"
    assert cache.pending() == [KEY_EN]
    for f in tmp_path.rglob("*"):
        if f.is_file():
            raw = f.read_bytes()
            if f.suffix == ".gz":
                raw = gzip.decompress(raw)
            assert SECRET.encode() not in raw, f
    # hit: no key needed, no job
    r = client.post("/api/jobs", json={"url": GOOD_URL, "provider": "gemini"})
    assert r.status_code == 200 and r.get_json() == {"cached": True, "cache_key": KEY_EN}
    # streamed file, byte for byte
    r = client.get(f"/api/cache/{KEY_EN}")
    assert r.status_code == 200 and r.mimetype == "application/gzip"
    assert r.headers["X-AQ-Notes-Key"] == KEY_EN and r.headers["ETag"] == f'"{KEY_EN}"'
    assert "Content-Encoding" not in r.headers
    assert r.data == (tmp_path / "outbox" / f"{KEY_EN}.json.gz").read_bytes()
    cache.flush()
    assert client.get(f"/api/cache/{KEY_EN}").data == store.files[KEY_EN]


def test_running_job_is_shared_by_hash(cached_client):
    import threading

    gate = threading.Event()
    client, _, _ = cached_client(make_fakes(gate=gate))
    first = post(client).get_json()
    second = post(client).get_json()
    assert second["job_id"] == first["job_id"]
    found = client.get(f"/api/jobs?cache_key={KEY_EN}")
    assert found.status_code == 200 and found.get_json()["job_id"] == first["job_id"]
    gate.set()
    wait_done(client, first["job_id"])
    assert client.get(f"/api/jobs?cache_key={KEY_EN}").status_code == 404
    assert client.get("/api/jobs?cache_key=nothex").status_code == 400


def test_invalid_language_on_job(cached_client):
    client, _, _ = cached_client()
    r = post(client, language="??")
    assert r.status_code == 400 and r.get_json()["code"] == "invalid_language"


def test_cache_file_misses_and_outage(cached_client):
    client, store, _ = cached_client()
    assert client.get(f"/api/cache/{KEY_EN}").get_json()["code"] == "not_cached"
    store.down = True
    r = client.get(f"/api/cache/{KEY_EN}")
    assert r.status_code == 503 and r.get_json()["code"] == "cache_unavailable"
    assert client.get("/api/cache/xyz").status_code in (400, 404)
    assert client.get("/api/health").get_json()["notesCache"] == "degraded"


def test_cache_render_routes(cached_client):
    client, store, _ = cached_client()
    store.files[KEY_EN] = encode_envelope(build_envelope(NOTES, VID, "en"))
    assert client.get(f"/api/cache/{KEY_EN}/notes.pdf").status_code == 200
    r = client.get(f"/api/cache/{KEY_EN}/notes.html")
    assert r.status_code == 200 and "Content-Security-Policy" in r.headers
    assert client.get(f"/api/cache/{KEY_PTBR}/notes.pdf").status_code == 404


def test_render_pdf_from_body(cached_client):
    client, _, _ = cached_client()
    sample = json.loads((Path(__file__).parent / "sample_notes.json").read_text(encoding="utf-8"))
    body = encode_envelope(build_envelope(sample, VID, "en"))
    r = client.post("/api/render/pdf", data=body, content_type="application/gzip")
    assert r.status_code == 200 and r.mimetype == "application/pdf"
    assert client.post("/api/render/pdf", data=b"junk", content_type="application/gzip").status_code == 400
    assert client.post("/api/render/pdf", json={}).status_code == 415
    big = gzip.compress(b"x" * 10, mtime=0) + b"\0" * (6 * 1024 * 1024)
    assert client.post("/api/render/pdf", data=big, content_type="application/gzip").status_code == 413


# --- local fallback: a finished job serves its notes while the store is off or down ---------
@pytest.fixture
def plain_client(tmp_path, monkeypatch):
    """A worker whose cache is off (no store), like a run without HF_TOKEN."""
    for var in ("GEMINI_API_KEY", "GROQ_API_KEY", "XAI_API_KEY", "HF_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    app = srv.create_app(
        {
            "OUTPUT_DIR": tmp_path / "out",
            "LOAD_DOTENV": False,
            "RATE_LIMIT": (100, 60),
            "NOTES_CACHE": NotesCache(None, tmp_path / "outbox"),
        }
    )
    state = app.extensions["lna"]
    mods, _ = complete_fakes()
    monkeypatch.setattr(state, "load_modules", lambda: mods)
    return app.test_client(), state


def assert_served_locally(client, state):
    """After one finished job: key cached, file served from the job folder, POST is a hit."""
    assert client.get(f"/api/cache/key?video_id={VID}").get_json()["cached"] is True
    r = client.get(f"/api/cache/{KEY_EN}")
    assert r.status_code == 200 and r.mimetype == "application/gzip"
    assert r.headers["X-AQ-Notes-Key"] == KEY_EN and r.headers["ETag"] == f'"{KEY_EN}"'
    assert r.headers["X-AQ-Notes-Format"] == "1" and "Content-Encoding" not in r.headers
    env = decode_envelope(r.data, expect_key=KEY_EN)
    assert env["notes"] == NOTES and env["video_id"] == VID
    assert client.get(f"/api/cache/{KEY_EN}").data == r.data  # stable bytes
    assert client.get(f"/api/cache/{KEY_EN}/notes.html").status_code == 200
    assert client.get(f"/api/cache/{KEY_EN}/notes.pdf").status_code == 200
    jobs_before = len(state.jobs)
    r = client.post("/api/jobs", json={"url": GOOD_URL, "provider": "gemini"})
    assert r.status_code == 200 and r.get_json() == {"cached": True, "cache_key": KEY_EN}
    assert len(state.jobs) == jobs_before


def test_cache_off_serves_finished_job(plain_client):
    client, state = plain_client
    assert client.get(f"/api/cache/{KEY_EN}").status_code == 404
    job_id = post(client).get_json()["job_id"]
    assert wait_done(client, job_id)["status"] == "done"
    assert_served_locally(client, state)
    assert client.get(f"/api/jobs?cache_key={KEY_EN}").status_code == 404  # only running jobs


def test_store_down_serves_finished_job(cached_client):
    client, store, cache = cached_client(complete_fakes())
    store.down = True
    job_id = post(client).get_json()["job_id"]
    assert wait_done(client, job_id)["status"] == "done"
    assert cache.flush() == 0  # the upload failed
    (cache.outbox / f"{KEY_EN}.json.gz").unlink()  # and the outbox copy is gone too
    assert_served_locally(client, client.application.extensions["lna"])


def test_pruned_job_folder_is_a_miss(plain_client):
    import shutil

    client, state = plain_client
    job_id = post(client).get_json()["job_id"]
    wait_done(client, job_id)
    shutil.rmtree(state.output_dir / job_id)
    assert client.get(f"/api/cache/key?video_id={VID}").get_json()["cached"] is False
    assert client.get(f"/api/cache/{KEY_EN}").get_json()["code"] == "not_cached"
    r = client.post("/api/jobs", json={"url": GOOD_URL, "provider": "gemini"})
    assert r.status_code == 400  # a miss again: no cache hit, and no server key so no new job


# --- GC tool ---------------------------------------------------------------------------------
def test_gc_removes_only_old_format(capsys):
    store = FakeStore()
    store.files[KEY_EN] = encode_envelope(build_envelope(NOTES, VID, "en"))
    store.files[KEY_PTBR] = encode_envelope(build_envelope(NOTES, VID, "pt-br") | {"format_version": "0"})
    assert notes_cache_gc.main([], store=store) == 0 and len(store.files) == 2  # dry run
    assert notes_cache_gc.main(["--apply"], store=store) == 0
    assert list(store.files) == [KEY_EN]
    assert "deleted 1" in capsys.readouterr().out
