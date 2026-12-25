"""Optional YouTube credentials for servers that YouTube asks to "sign in to confirm you're not a bot".

Called by ``ingest.py`` (captions, audio download) and ``playlists.py``. Both settings are optional;
without them every request is anonymous, exactly as before.

    YTDLP_COOKIES_FILE   path to a Netscape-format cookies.txt exported from a browser that is signed
                         in to a DEDICATED, throwaway YouTube account (never a personal one: YouTube can
                         suspend accounts used this way). A relative path is resolved from the repo
                         root; keep the file under ./.data/ so it is git-ignored and removed by nuke.sh.
    YTDLP_PO_TOKEN       a proof-of-origin token, in yt-dlp's "CLIENT.CONTEXT+TOKEN" form
                         (for example "web.gvs+XXXX"), passed to yt-dlp as
                         ``--extractor-args "youtube:po_token=..."``. See yt-dlp's PO Token Guide.

Security: the cookies and the token are credentials. Neither the values nor the cookies file path
are ever logged or put into an error message; ``describe()`` only says which settings are active.

Read next: ``errors.py``.
"""

from __future__ import annotations

import http.cookiejar
import logging
import os

log = logging.getLogger("lna.ingest")

_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", ".."))


def cookies_file() -> str | None:
    """The configured cookies file, if it is set and exists; else ``None``."""
    raw = (os.environ.get("YTDLP_COOKIES_FILE") or "").strip()
    if not raw:
        return None
    path = raw if os.path.isabs(raw) else os.path.join(_REPO_ROOT, raw)
    if not os.path.isfile(path):
        log.warning("YTDLP_COOKIES_FILE is set but the file does not exist; continuing without cookies")
        return None
    return path


def po_token() -> str | None:
    """The configured PO token ("client.context+token"), or ``None``."""
    token = (os.environ.get("YTDLP_PO_TOKEN") or "").strip()
    return token if token and "+" in token and len(token) < 4096 else None


def ytdlp_auth_opts() -> dict:
    """Extra yt-dlp options for the configured cookies file and PO token (``{}`` when none)."""
    opts: dict = {}
    path = cookies_file()
    if path:
        opts["cookiefile"] = path
    token = po_token()
    if token:
        opts["extractor_args"] = {"youtube": {"po_token": [token]}}
    return opts


def load_cookie_jar() -> http.cookiejar.CookieJar | None:
    """The cookies file as a cookie jar for plain HTTP requests, or ``None`` (missing or unreadable)."""
    path = cookies_file()
    if not path:
        return None
    jar = http.cookiejar.MozillaCookieJar(path)
    try:
        jar.load(ignore_discard=True, ignore_expires=True)
    except (OSError, http.cookiejar.LoadError):
        log.warning("YTDLP_COOKIES_FILE could not be read as a Netscape cookies file; continuing without cookies")
        return None
    return jar


def describe() -> str:
    """Which credentials are active, for logs ("cookies, po_token" or "none"). Never the values."""
    active = [name for name, on in (("cookies", bool(cookies_file())), ("po_token", bool(po_token()))) if on]
    return ", ".join(active) or "none"
