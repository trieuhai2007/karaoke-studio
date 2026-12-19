import json
import logging

import pytest
from fastapi.testclient import TestClient

import app as app_module
from server import library_index
from server.logging_setup import setup_logging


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
def isolated_library(tmp_path, monkeypatch):
    monkeypatch.setattr(library_index, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(library_index, "_INDEX_FILE", tmp_path / ".library_index.json")
    monkeypatch.setattr(library_index, "_state", _fresh_state())
    monkeypatch.setattr(library_index, "get_cache_size_bytes", lambda: 1024 * 1024)
    for i, (vid, title, artist, category) in enumerate(
        [
            ("vid_1", "Shape of You", "Ed Sheeran", "en"),
            ("vid_2", "Dynamite", "BTS", "kr"),
            ("vid_3", "Đừng Làm Trái Tim Anh Đau", "Sơn Tùng M-TP", "vi"),
        ]
    ):
        song_dir = tmp_path / vid
        song_dir.mkdir()
        (song_dir / "meta.json").write_text(
            json.dumps(
                {
                    "video_id": vid,
                    "title": title,
                    "artist": artist,
                    "duration": 180 + i,
                    "category": category,
                    "approved": True,
                }
            ),
            encoding="utf-8",
        )
    return tmp_path


def test_library_api_full_and_paged(isolated_library):
    client = TestClient(app_module.app)

    full = client.get("/api/library")
    assert full.status_code == 200
    body = full.json()
    assert len(body["songs"]) == 3
    assert body["total_size_mb"] == 1.0

    page = client.get("/api/library?limit=2&offset=1")
    assert page.status_code == 200
    pbody = page.json()
    assert pbody["total"] == 3
    assert len(pbody["songs"]) == 2
    assert pbody["offset"] == 1
    assert pbody["has_more"] is False

    search = client.get("/api/library?q=shape&limit=10")
    assert [s["title"] for s in search.json()["songs"]] == ["Shape of You"]

    by_cat = client.get("/api/library?category=kr&limit=10")
    assert [s["video_id"] for s in by_cat.json()["songs"]] == ["vid_2"]


def test_healthz_reports_cache_fetch_stats(isolated_library):
    client = TestClient(app_module.app)
    res = client.get("/api/healthz")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert "cache_fetch_last_ms" in body
    assert "cache_fetch_avg_ms" in body


def test_logging_setup_configures_root_logger():
    logger = setup_logging(level="DEBUG", force=True)
    assert logger.name == "karaoke"
    root = logging.getLogger()
    assert root.level == logging.DEBUG
    assert root.handlers
    assert root.handlers[0].formatter is not None
