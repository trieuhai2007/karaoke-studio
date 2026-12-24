import io
import json
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

import app as main_app
from server.admin_tools import scan_admin_library
from server.config import CACHE_DIR
from server.library import inspect_song_artwork, save_artwork_bytes


def _make_img_bytes(w: int, h: int, fmt: str = "PNG", color=(120, 60, 200)) -> bytes:
    im = Image.new("RGB", (w, h), color)
    buf = io.BytesIO()
    im.save(buf, format=fmt)
    return buf.getvalue()


def _make_noisy_img_bytes(w: int, h: int, fmt: str = "JPEG") -> bytes:
    im = Image.new("RGB", (w, h))
    px = im.load()
    for y in range(0, h, 4):
        for x in range(0, w, 4):
            val = (x * 7 + y * 13) % 256
            for dy in range(min(4, h - y)):
                for dx in range(min(4, w - x)):
                    px[x + dx, y + dy] = (val, (val * 3) % 256, (255 - val))
    buf = io.BytesIO()
    im.save(buf, format=fmt, quality=85)
    return buf.getvalue()


def test_save_artwork_bytes_crops_wide_png_and_webp(tmp_path):
    song_dir = tmp_path / "song_a"
    song_dir.mkdir()

    wide_png = _make_noisy_img_bytes(1280, 720, fmt="PNG")
    res = save_artwork_bytes(song_dir, wide_png, square_size=600)
    assert res is not None
    assert res["width"] == 600
    assert res["height"] == 600
    assert res["cropped"] is True
    assert inspect_song_artwork(song_dir)["status"] == "ok"

    webp_bytes = _make_noisy_img_bytes(800, 500, fmt="WEBP")
    res2 = save_artwork_bytes(song_dir, webp_bytes, square_size=600)
    assert res2 is not None
    assert res2["width"] == res2["height"]
    assert inspect_song_artwork(song_dir)["status"] == "ok"


def test_save_artwork_bytes_rejects_bad_payload_and_preserves_existing(tmp_path):
    song_dir = tmp_path / "song_b"
    song_dir.mkdir()
    good = _make_noisy_img_bytes(600, 600, fmt="JPEG")
    assert save_artwork_bytes(song_dir, good, square_size=600) is not None
    orig_bytes = (song_dir / "thumb.jpg").read_bytes()

    assert save_artwork_bytes(song_dir, b"<html>error 404</html>" * 100) is None
    assert save_artwork_bytes(song_dir, b"tiny") is None
    assert (song_dir / "thumb.jpg").read_bytes() == orig_bytes


def test_inspect_song_artwork_statuses(tmp_path):
    d_miss = tmp_path / "m"
    d_miss.mkdir()
    assert inspect_song_artwork(d_miss)["status"] == "missing"

    d_wide = tmp_path / "w"
    d_wide.mkdir()
    (d_wide / "thumb.jpg").write_bytes(_make_noisy_img_bytes(1280, 720, fmt="JPEG"))
    assert inspect_song_artwork(d_wide)["status"] == "wide"

    d_low = tmp_path / "l"
    d_low.mkdir()
    (d_low / "thumb.jpg").write_bytes(_make_noisy_img_bytes(200, 200, fmt="JPEG"))
    assert inspect_song_artwork(d_low)["status"] == "low_res"

    d_ok = tmp_path / "o"
    d_ok.mkdir()
    (d_ok / "thumb.jpg").write_bytes(_make_noisy_img_bytes(600, 600, fmt="JPEG"))
    assert inspect_song_artwork(d_ok)["status"] == "ok"


def test_batch_and_single_artwork_endpoints_and_thumb_headers():
    vid = "art_test_vid_1"
    song_dir = CACHE_DIR / vid
    song_dir.mkdir(parents=True, exist_ok=True)
    meta = {
        "video_id": vid,
        "title": "Custom Title Kept",
        "artist": "Custom Artist Kept",
        "duration": 200,
    }
    (song_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    (song_dir / "thumb.jpg").write_bytes(_make_noisy_img_bytes(1280, 720, fmt="JPEG"))

    scan = scan_admin_library()
    row = next(s for s in scan["songs"] if s["video_id"] == vid)
    assert row["artwork_status"] == "wide"
    assert scan["stats"]["bad_artwork"] >= 1

    client = TestClient(main_app.app)

    r_batch = client.post(
        "/api/admin/batch-update-artwork",
        json={"video_ids": [vid], "mode": "crop_existing"},
    )
    assert r_batch.status_code == 200
    body = r_batch.json()
    assert body["updated"] == 1
    assert body["cropped_updated"] == 1

    updated_meta = json.loads((song_dir / "meta.json").read_text(encoding="utf-8"))
    assert updated_meta["title"] == "Custom Title Kept"
    assert updated_meta["artist"] == "Custom Artist Kept"
    assert updated_meta["artwork_source"] == "cropped_yt"
    assert inspect_song_artwork(song_dir)["status"] == "ok"

    # Single-song custom URL endpoint (mocked HTTP fetch)
    class _FakeResp:
        status_code = 200
        headers = {"content-type": "image/jpeg"}
        content = _make_noisy_img_bytes(900, 900, fmt="JPEG")

    with patch("server.library.requests.get", return_value=_FakeResp()):
        r_single = client.post(
            f"/api/library/{vid}/artwork",
            json={"cover_url": "https://example.com/cover.jpg"},
        )
    assert r_single.status_code == 200
    sbody = r_single.json()
    assert sbody["artwork_source"] == "custom_url"
    assert "?v=" in sbody["thumbnail"]

    r_thumb_nov = client.get(f"/api/thumb/{vid}")
    assert r_thumb_nov.status_code == 200
    assert "must-revalidate" in r_thumb_nov.headers.get("cache-control", "")

    r_thumb_ver = client.get(sbody["thumbnail"])
    assert r_thumb_ver.status_code == 200
    assert "max-age=604800" in r_thumb_ver.headers.get("cache-control", "")


def test_strict_artist_matching_rejects_wrong_singer():
    from server.itunes_meta import _norm, _score_candidate

    item = {
        "trackName": "Bài Ca Người Giáo Viên Nhân Dân",
        "artistName": "Lương Nguyệt Anh",
        "collectionName": "Tuyển Tập Bài Hát Lương Nguyệt Anh",
        "trackTimeMillis": 210000,
    }
    norm_t = _norm("Bài Ca Người Giáo Viên Nhân Dân")

    # Non-strict still allows exact title + close duration
    assert _score_candidate(item, norm_t, [_norm("Tuấn Dương")], 210, strict_artist=False) > 0
    # Strict rejects completely different singer
    assert _score_candidate(item, norm_t, [_norm("Tuấn Dương")], 210, strict_artist=True) < 0
    # Strict allows matching secondary/featured artist or album show name
    item_feat = {
        "trackName": "Valerie",
        "artistName": "Mark Ronson, Amy Winehouse",
        "collectionName": "Version",
        "trackTimeMillis": 219000,
    }
    assert _score_candidate(item_feat, _norm("Valerie"), [_norm("Amy Winehouse")], 219, strict_artist=True) > 6.5
    item_show = {
        "trackName": "NO FAR, NO STAR",
        "artistName": "Song Luân, RHYDER",
        "collectionName": 'ANH TRAI "SAY HI", Tập 2 - EP',
        "trackTimeMillis": 240000,
    }
    assert _score_candidate(item_show, _norm("NO FAR, NO STAR"), [_norm('ANH TRAI "SAY HI"')], 240, strict_artist=True) > 6.5

