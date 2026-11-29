"""The app version and git commit this worker runs, for ``GET /api/health``.

``APP_VERSION`` and ``GIT_COMMIT`` come from the environment (the image build and the deploy set them).
In local development they fall back to the version in ``pyproject.toml`` and ``git rev-parse``; when
neither works the value is ``"unknown"``. Both are read once, at import.

Read next: ``routes.py`` (the health route).
"""

from __future__ import annotations

import os
import re
import subprocess

from .settings import PROJECT_DIR


def _pyproject_version() -> str | None:
    try:
        text = (PROJECT_DIR / "pyproject.toml").read_text(encoding="utf-8")
    except OSError:
        return None
    m = re.search(r'(?m)^version\s*=\s*"([^"]+)"', text)
    return m.group(1) if m else None


def _git_commit() -> str | None:
    try:
        out = subprocess.run(
            ["git", "rev-parse", "--short=12", "HEAD"],
            cwd=PROJECT_DIR,
            capture_output=True,
            text=True,
            timeout=5,
            check=True,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    return out if re.fullmatch(r"[0-9a-f]{7,40}", out) else None


APP_VERSION = (os.environ.get("APP_VERSION") or "").strip() or _pyproject_version() or "unknown"
GIT_COMMIT = ((os.environ.get("GIT_COMMIT") or "").strip() or _git_commit() or "unknown")[:12]
