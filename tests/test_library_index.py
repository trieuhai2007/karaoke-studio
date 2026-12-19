import json
import os

import pytest

from server import library_index


def _fresh_state():
    return {
        "payload": None,
        "entries": {},
        "built_at": 0.0,
        "size_mb": 0.0,
        "size_at": 0.0,
        "size_refreshing": False,
        "disk_loaded": False,
    }


@pytest.fixture
def temp_library(tmp_path, monkeypatch):
    monkeypatch.setattr(library_index, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(library_index, "_INDEX_FILE", tmp_path / ".library_index.json")
    monkeypatch.setattr(library_index, "_state", _fresh_state())
    monkeypatch.setattr(library_index, "get_cache_size_bytes", lambda: 5 * 1024 * 1024)
    return tmp_path


def _write_song(cache_dir, vid, title, artist, category="en"):
    song_dir = cache_dir / vid
    song_dir.mkdir()
    (song_dir / "meta.json").write_text(
        json.dumps(
            {
                "video_id": vid,
                "title": title,
                "artist": artist,
                "duration": 200,
                "lrc": "[00:00.00] hello",
                "category": category,
                "approved": True,
                "play_count": 3,
            }
        ),
        encoding="utf-8",
    )
    (song_dir / "vocals.mp3").write_bytes(b"x" * 20)


def test_library_payload_caches_and_invalidates_on_meta_change(temp_library):
    _write_song(temp_library, "vid_a", "Shape of You", "Ed Sheeran")
    payload = library_index.get_library_payload()
    assert [s["title"] for s in payload["songs"]] == ["Shape of You"]
    assert payload["songs"][0]["has_lyrics"] is True
    assert payload["songs"][0]["has_vocals"] is True
    assert payload["total_size_mb"] == 5.0

    # Second call uses cached entry.
    again = library_index.get_library_payload()
    assert again["songs"][0]["title"] == "Shape of You"

    # Editing meta.json changes mtime/size and must refresh the entry.
    meta_file = temp_library / "vid_a" / "meta.json"
    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    meta["title"] = "Shape of You (Live)"
    meta_file.write_text(json.dumps(meta) + " ", encoding="utf-8")
    os.utime(meta_file, (meta_file.stat().st_atime, meta_file.stat().st_mtime + 2))
    updated = library_index.get_library_payload()
    assert updated["songs"][0]["title"] == "Shape of You (Live)"


def test_query_library_payload_paging_and_filtering(temp_library):
    _write_song(temp_library, "vid_a", "Shape of You", "Ed Sheeran", "en")
    _write_song(temp_library, "vid_b", "Đừng Làm Trái Tim Anh Đau", "Sơn Tùng M-TP", "vi")
    _write_song(temp_library, "vid_c", "Dynamite", "BTS", "kr")

    page = library_index.query_library_payload(limit=2)
    assert page["total"] == 3
    assert len(page["songs"]) == 2
    assert page["has_more"] is True
    assert page["offset"] == 0 and page["limit"] == 2

    last = library_index.query_library_payload(offset=2, limit=2)
    assert len(last["songs"]) == 1
    assert last["has_more"] is False

    # Search ignores Vietnamese accents and matches tokens in title + artist.
    found = library_index.query_library_payload(q="dung lam", limit=10)
    assert [s["video_id"] for s in found["songs"]] == ["vid_b"]

    by_cat = library_index.query_library_payload(category="kr", limit=10)
    assert [s["video_id"] for s in by_cat["songs"]] == ["vid_c"]

    none = library_index.query_library_payload(q="no such song", limit=10)
    assert none["total"] == 0 and none["songs"] == [] and none["has_more"] is False


def test_invalid_meta_is_skipped(temp_library):
    bad = temp_library / "vid_bad"
    bad.mkdir()
    (bad / "meta.json").write_text("{not json", encoding="utf-8")
    _write_song(temp_library, "vid_good", "Good Song", "Artist")
    payload = library_index.get_library_payload()
    assert [s["video_id"] for s in payload["songs"]] == ["vid_good"]
