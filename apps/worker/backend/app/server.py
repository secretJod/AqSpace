"""Flask app factory of the notes worker (http://127.0.0.1:5055).

What this file does
    ``create_app(config)`` builds the Flask app: loads backend/.env, prepares the output
    folder, creates the shared ``State`` and plugs in security, error handlers and routes.
    backend/run.py (started by docker compose) calls it.

How the worker is organised (read in this order)
    settings.py   folders, validation patterns, providers, CSP strings
    helpers.py    redact secrets, format durations, slugify, delete old job folders
    state.py      State: jobs, rate limits, lazy loading of the notes engine
    jobs.py       background threads: lecture -> transcript -> notes -> HTML/PDF; smart playlist
    security.py   local-only guard, security headers, JSON error pages
    providers.py  provider list + server-side keys
    routes.py     every HTTP route (the full list is at the top of that file)
    keycheck.py   startup check of the provider keys (called by backend/run.py)

The heavy modules (ingest / llm / pdf) are imported lazily inside the worker so
the server starts even when one of them is missing or broken.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path

from flask import Flask
from flask_cors import CORS

from .helpers import cleanup_old_jobs
from .routes import register_routes
from .security import register_security
from .settings import BACKEND_DIR, DEFAULT_DATA_DIR, DEFAULT_OUTPUT_DIR, ENGINE_DIR, LOCAL_ORIGIN_RE
from .state import State

try:  # python-dotenv is in requirements, but never let a missing .env library kill the server
    from dotenv import load_dotenv
except Exception:  # pragma: no cover
    load_dotenv = None

log = logging.getLogger("lna")

# Default settings; tests and callers override any of them through ``create_app(config)``.
DEFAULT_CONFIG = {
    "OUTPUT_DIR": DEFAULT_OUTPUT_DIR,
    "MAX_ACTIVE_JOBS": 2,
    "RATE_LIMIT": (10, 60),  # at most 10 new jobs / 60 s
    "MAX_CONTENT_LENGTH": 64 * 1024,
    "CLEANUP_ON_START": True,
    "LOAD_DOTENV": True,
    "DATA_DIR": None,  # None: LNA_DATA_DIR or settings.DEFAULT_DATA_DIR
    "NOTES_CACHE": None,  # None: built from the environment (tests pass a NotesCache over a fake store)
    "MAX_RENDER_BYTES": 5 * 1024 * 1024,  # POST /api/render/pdf body (gzip envelope)
}


def create_app(config: dict | None = None) -> Flask:
    """Build the Flask app.

    Args:
        config: overrides for ``DEFAULT_CONFIG`` (tests use it for a temporary output folder,
            lower limits and no ``.env`` loading).

    Returns:
        The configured app; its ``State`` is stored on ``app.extensions["lna"]``.
    """
    # 1. Settings
    cfg = dict(DEFAULT_CONFIG)
    cfg.update(config or {})

    if cfg["LOAD_DOTENV"] and load_dotenv is not None:
        load_dotenv(BACKEND_DIR / ".env", override=False)

    # 2. The Flask app (fonts are served from notes_engine/static under /static)
    app = Flask(__name__, static_folder=str(ENGINE_DIR / "static"), static_url_path="/static")
    app.config["MAX_CONTENT_LENGTH"] = cfg["MAX_CONTENT_LENGTH"]
    app.json.ensure_ascii = False

    # 3. Output folder (old job folders are removed on start)
    output_dir = Path(cfg["OUTPUT_DIR"])
    output_dir.mkdir(parents=True, exist_ok=True)
    if cfg["CLEANUP_ON_START"]:
        try:
            n = cleanup_old_jobs(output_dir)
            if n:
                log.info("removed %d old job folder(s)", n)
        except Exception:
            log.warning("cleanup of old jobs failed")

    # 4. Shared state
    state = State(output_dir, int(cfg["MAX_ACTIVE_JOBS"]), tuple(cfg["RATE_LIMIT"]))
    app.extensions["lna"] = state

    # 5. Shared notes cache (off unless HF_TOKEN and NOTES_CACHE_REPO are set)
    if cfg["NOTES_CACHE"] is not None:
        state.notes_cache = cfg["NOTES_CACHE"]
    else:
        from notes_engine.notes_cache import from_env

        data_dir = Path(cfg["DATA_DIR"] or os.environ.get("LNA_DATA_DIR") or DEFAULT_DATA_DIR)
        state.notes_cache = from_env(data_dir)
        state.notes_cache.start()
    app.config["MAX_RENDER_BYTES"] = int(cfg["MAX_RENDER_BYTES"])

    # 6. CORS (only local pages may call the API), security, routes
    CORS(
        app,
        resources={r"/api/*": {"origins": [LOCAL_ORIGIN_RE]}},
        methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type"],
        max_age=600,
    )
    register_security(app)
    register_routes(app, state)
    return app
