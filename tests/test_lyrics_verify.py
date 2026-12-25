import json
from unittest.mock import patch

from server.admin_tools import scan_admin_library
from server.config import CACHE_DIR
from server.lyrics_verify import fetch_reference_plain_lyrics, verify_lyrics_match


class _FakeResp:
    def __init__(self, ok=True, json_data=None):
        self.ok = ok
        self._json = json_data

    def json(self):
        return self._json


def test_verify_lyrics_match_and_mismatch():
    lrc_ok = "[00:05.00] Hello my friend\n[00:10.00] We sing together tonight\n[01:50.00] Under the bright sky"
    ref_ok = "Hello my friend\nWe sing together tonight\nUnder the bright sky"
    res = verify_lyrics_match(lrc=lrc_ok, title="Song", artist="Singer", duration=120, ref_text=ref_ok, ref_source="lrclib")
    assert res["status"] == "matched"
    assert res["timing_ok"] is True
    assert res["score"] >= 0.95

    lrc_bad = "[00:05.00] Totally unrelated banana\n[00:10.00] Quantum pizza flying\n[01:50.00] Purple river dream"
    res_bad = verify_lyrics_match(lrc=lrc_bad, title="Song", artist="Singer", duration=120, ref_text=ref_ok, ref_source="lrclib")
    assert res_bad["status"] == "mismatch"
    assert res_bad["score"] < 0.60


def test_verify_lyrics_cjk_bigrams():
    jp_lrc = "[00:05.00] ただ君を守るそのために\n[00:20.00] 走る走る走るんだよ\n[01:30.00] 夜空に響く声"
    jp_ref = "ただ君を守るそのために\n走る走る走るんだよ\n夜空に響く声"
    res = verify_lyrics_match(lrc=jp_lrc, title="JP", artist="Artist", duration=100, ref_text=jp_ref, ref_source="netease")
    assert res["status"] == "matched"
    assert res["token_overlap"] > 0.95

    jp_partial = "[00:05.00] ただ君を守るそのために\n[00:20.00] 走る走るんだよ\n[01:30.00] 夜空に響く声"
    res_p = verify_lyrics_match(lrc=jp_partial, title="JP", artist="Artist", duration=100, ref_text=jp_ref, ref_source="netease")
    assert res_p["status"] == "matched"
    assert res_p["token_overlap"] > 0.70


def test_verify_lyrics_timing_issues():
    ref = "Line one here\nLine two here\nLine three here"
    back = "[00:20.00] Line one here\n[00:10.00] Line two here\n[00:30.00] Line three here"
    assert verify_lyrics_match(lrc=back, duration=100, ref_text=ref, ref_source="lrclib")["timing_issue"] == "backwards_ts:1"

    over = "[00:10.00] Line one here\n[00:20.00] Line two here\n[05:00.00] Line three here"
    assert verify_lyrics_match(lrc=over, duration=120, ref_text=ref, ref_source="lrclib")["timing_issue"] == "exceeds_duration"

    trunc = "[00:05.00] Line one here\n[00:10.00] Line two here\n[00:15.00] Line three here"
    assert verify_lyrics_match(lrc=trunc, duration=180, ref_text=ref, ref_source="lrclib")["timing_issue"] == "truncated_timing"


def test_fetch_reference_falls_back_to_netease():
    def _fake_get(url, params=None, headers=None, timeout=6):
        if "lrclib.net" in url:
            return _FakeResp(ok=True, json_data=[])
        if "music.163.com/api/search/get" in url:
            return _FakeResp(
                ok=True,
                json_data={
                    "result": {
                        "songs": [
                            {
                                "id": 999,
                                "name": "Test Track",
                                "artists": [{"name": "Test Artist"}],
                                "album": {"name": "Album"},
                                "duration": 200000,
                            }
                        ]
                    }
                },
            )
        if "music.163.com/api/song/lyric" in url:
            return _FakeResp(
                ok=True,
                json_data={
                    "lrc": {
                        "lyric": "[00:00.00] 作词 : Someone\n[00:05.00] First long lyric line for testing\n[00:10.00] Second long lyric line for testing"
                    }
                },
            )
        return _FakeResp(ok=False)

    with patch("server.lyrics_verify.requests.get", side_effect=_fake_get):
        txt, src = fetch_reference_plain_lyrics("Test Track", "Test Artist", 200)
    assert src == "netease"
    assert "作词" not in txt
    assert "First long lyric line" in txt


def test_admin_scan_reports_lyrics_mismatch_kpi():
    vid = "lyr_mis_vid_1"
    song_dir = CACHE_DIR / vid
    song_dir.mkdir(parents=True, exist_ok=True)
    meta = {
        "video_id": vid,
        "title": "Mismatch Song",
        "artist": "Artist",
        "duration": 180,
        "lrc": "[00:05.00] Hello",
        "lyrics_verify": {"status": "mismatch", "score": 0.25, "timing_ok": True, "timing_issue": ""},
    }
    (song_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    scan = scan_admin_library()
    row = next(s for s in scan["songs"] if s["video_id"] == vid)
    assert row["lyrics_verify_status"] == "mismatch"
    assert scan["stats"]["lyrics_mismatch"] >= 1
