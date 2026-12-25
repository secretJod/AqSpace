"""Section numbering (starts at 1) and clickable video timestamps in the notes HTML."""

from __future__ import annotations

import re

from notes_engine import pdf
from notes_engine.notes_schema import validate_notes
from notes_engine.render.page_layout import renumber_from_one, video_id
from notes_engine.render.text import timestamp_link, timestamp_seconds

VID = "kqtD5dpn9C8"


def raw_notes(n: int = 3) -> dict:
    return {
        "meta": {"title": "T", "source_url": f"https://www.youtube.com/watch?v={VID}"},
        "sections": [
            {
                "title": f"topic {i}",
                "timestamp": f"0{i}:39",
                "blocks": [{"type": "paragraph", "text": "hello"}],
                "key_takeaways": ["a", "b"],
                "recall": {"q": "q?", "a": "a"},
            }
            for i in range(n)
        ],
    }


def html_for(notes: dict, monkeypatch, for_print: bool = False) -> str:
    monkeypatch.setattr(pdf, "_rough_js", lambda: "")
    return pdf.render_html(notes, for_print=for_print)


# --- numbering -----------------------------------------------------------------------------------
def test_validated_sections_are_numbered_from_one():
    notes = validate_notes(raw_notes(3))
    assert [s["number"] for s in notes["sections"]] == [1, 2, 3]
    assert notes["sections"][0]["next"] == "pg. 2: topic 1"
    assert notes["cover"]["toc"][0].startswith("1. ")


def test_headings_and_contents_start_at_one(monkeypatch):
    notes = validate_notes(raw_notes(pdf.COVER_TOC_MAX + 2))  # too many for the cover: a contents page too
    html = html_for(notes, monkeypatch)
    assert re.search(r'data-kind="section" data-num="1"', html)
    assert ">1. topic 0<" in html
    assert '<li data-num="1"><span class="num">1</span>' in html
    assert 'data-num="0"' not in html and ">2. topic 0<" not in html


def test_unnumbered_sections_default_to_one(monkeypatch):
    html = html_for({"sections": [{"title": "only", "blocks": []}]}, monkeypatch)
    assert ">1. only<" in html


def test_notes_saved_with_old_numbering_are_shifted():
    old = {
        "cover": {"toc": ["2. a", "3. b"]},
        "sections": [{"number": 2, "title": "a", "next": "pg. 3: b"}, {"number": 3, "title": "b", "next": "pg. 4: r"}],
    }
    new = renumber_from_one(old)
    assert [s["number"] for s in new["sections"]] == [1, 2]
    assert [s["next"] for s in new["sections"]] == ["pg. 2: b", "pg. 3: r"]
    assert new["cover"]["toc"] == ["1. a", "2. b"]
    assert old["sections"][0]["number"] == 2  # the input is not changed
    custom = {"sections": [{"number": 5, "title": "x"}]}
    assert renumber_from_one(custom) is custom


# --- timestamps ----------------------------------------------------------------------------------
def test_timestamp_seconds():
    assert timestamp_seconds("06:39") == 399
    assert timestamp_seconds("1:02:03") == 3723
    assert timestamp_seconds("12:61") is None
    assert timestamp_seconds("soon") is None


def test_timestamp_link_markup():
    assert timestamp_link("06:39") == '<a class="ts" href="#t=399" data-t="399">◷ 06:39</a>'
    assert timestamp_link("") == ""
    assert timestamp_link("intro") == '<span class="ts">◷ intro</span>'


def test_html_has_clickable_timestamps_and_video_id(monkeypatch):
    html = html_for(validate_notes(raw_notes(2)), monkeypatch)
    assert f'data-video-id="{VID}"' in html
    assert '<a class="ts" href="#t=39" data-t="39">◷ 00:39</a>' in html
    assert '<span class="ts">' not in html
    assert "type: 'aq:seek'" in html and "location.origin" in html
    assert "https://www.youtube.com/watch?v=" in html


def test_video_id_is_validated():
    assert video_id({"source_url": f"https://youtu.be/{VID}"}) == VID
    assert video_id({"source_url": "javascript:alert(1)"}) == ""
    assert video_id({}) == ""
