"""Operator tool: remove shared-cache files written with an old notes format version.

Run it by hand, never automatically. It lists ``notes/`` in the cache repo, reads each file's
``format_version`` and deletes those that differ from the current ``NOTES_FORMAT_VERSION`` in one
commit. Files whose name starts with ``_`` are ignored. Without ``--apply`` it only reports.

Usage (from apps/worker, with HF_TOKEN and NOTES_CACHE_REPO set):
    python -m tools.notes_cache_gc            # dry run
    python -m tools.notes_cache_gc --apply    # delete

Read next: ``notes_engine/notes_cache/store.py``.
"""

from __future__ import annotations

import argparse
import os
import sys

from notes_engine.notes_cache import EnvelopeError, decode_envelope
from notes_engine.notes_cache.store import HfStore, Store
from notes_engine.notes_schema import NOTES_FORMAT_VERSION


def find_stale(store: Store) -> tuple[list[str], int]:
    """Return ``(stale hashes, number of files checked)``. Unreadable files count as stale."""
    stale, keys = [], sorted(store.list_keys())
    for key in keys:
        download = store.open(key)
        if download is None:
            continue
        try:
            env = decode_envelope(download.read_all(), require_current=False)
            if env.get("format_version") != NOTES_FORMAT_VERSION:
                stale.append(key)
        except EnvelopeError:
            stale.append(key)
    return stale, len(keys)


def main(argv: list[str] | None = None, store: Store | None = None) -> int:
    """Command-line entry point; returns the exit code."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--apply", action="store_true", help="delete the stale files (default: dry run)")
    args = parser.parse_args(argv)
    if store is None:
        token, repo = os.environ.get("HF_TOKEN"), os.environ.get("NOTES_CACHE_REPO")
        if not token or not repo:
            print("Set HF_TOKEN and NOTES_CACHE_REPO first.", file=sys.stderr)
            return 2
        store = HfStore(repo, token)
    stale, checked = find_stale(store)
    print(f"checked {checked} file(s), {len(stale)} not at format {NOTES_FORMAT_VERSION}")
    if stale and args.apply:
        store.delete(stale, f"remove {len(stale)} old notes")
        print(f"deleted {len(stale)} file(s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
