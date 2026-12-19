import xml.etree.ElementTree as ET

from server import lyrics


def test_parse_netease_yrc_to_ttml():
    yrc = "\n".join([
        '{"t":0,"c":[{"tx":"作词: "},{"tx":"Tester"}]}',
        "[1000,2000](1000,500,0)Hel(1500,500,0)lo (2000,1000,0)world",
        "[3500,1500](3500,700,0)Sing (4200,800,0)along",
        "[5500,1200](5500,600,0)Kara(6100,600,0)oke",
        "[7000,1000](7000,1000,0)纯音乐，请欣赏",
    ])
    ttml = lyrics.parse_netease_yrc_to_ttml(yrc)
    assert ttml.startswith("<?xml")
    root = ET.fromstring(ttml)
    p_elems = list(root.iter("{http://www.w3.org/ns/ttml}p"))
    assert len(p_elems) == 3
    spans = list(p_elems[0].iter("{http://www.w3.org/ns/ttml}span"))
    assert [s.text for s in spans] == ["Hel", "lo ", "world"]


def test_netease_match_ids_prefers_exact_and_returns_album_releases():
    songs = [
        # Wrong duration cover (> 4.5s off)
        {"id": 999, "name": "Lemon", "dt": 280000, "ar": [{"name": "Kenshi Yonezu"}]},
        # Single release (exact match)
        {"id": 101, "name": "Lemon", "dt": 255000, "ar": [{"name": "米津玄師", "alias": ["Kenshi Yonezu"]}]},
        # Album release (same duration, slightly different id)
        {"id": 102, "name": "Lemon", "dt": 255400, "ar": [{"name": "米津玄師", "alias": ["Kenshi Yonezu"]}]},
    ]
    ids = lyrics._netease_match_ids(songs, "Lemon (Official Video)", "Kenshi Yonezu", 255000)
    assert ids == [101, 102]


def test_fetch_netease_checks_second_release_for_word_yrc(monkeypatch):
    class FakeResp:
        def __init__(self, data, status_code=200):
            self._data = data
            self.status_code = status_code

        def json(self):
            return self._data

    def fake_get(url, params=None, headers=None, timeout=5):
        if "cloudsearch" in url:
            return FakeResp({
                "result": {
                    "songs": [
                        {"id": 101, "name": "Lemon", "dt": 255000, "ar": [{"name": "Kenshi Yonezu"}]},
                        {"id": 102, "name": "Lemon", "dt": 255200, "ar": [{"name": "Kenshi Yonezu"}]},
                    ]
                }
            })
        if params.get("id") == "101":
            return FakeResp({
                "lrc": {"lyric": "[00:01.00]Line 1\n[00:04.00]Line 2\n[00:08.00]Line 3"},
            })
        return FakeResp({
            "yrc": {
                "lyric": "\n".join([
                    "[1000,2000](1000,1000,0)Line (2000,1000,0)1",
                    "[4000,2000](4000,1000,0)Line (5000,1000,0)2",
                    "[8000,2000](8000,1000,0)Line (9000,1000,0)3",
                ])
            }
        })

    monkeypatch.setattr(lyrics.requests, "get", fake_get)
    txt, is_word = lyrics.fetch_netease("Lemon", "Kenshi Yonezu", 255)
    assert is_word is True
    assert "<span " in txt


def test_sanitize_lyric_query():
    t, a = lyrics.sanitize_lyric_query("Sơn Tùng M-TP - Chúng Ta Của Hiện Tại (Official Music Video)", "Sơn Tùng M-TP - Topic")
    assert t == "Chúng Ta Của Hiện Tại"
    assert a == "Sơn Tùng M-TP"

    t2, a2 = lyrics.sanitize_lyric_query("Lemon [Official Audio] | Lyrics Video", "Kenshi Yonezu")
    assert t2 == "Lemon"
    assert a2 == "Kenshi Yonezu"


def test_fetch_lyrics_with_meta_parallel_respects_priority(monkeypatch):
    import time

    def slow_high(*a, **kw):
        time.sleep(0.08)
        return "<tt>high-word</tt>", True

    def fast_low(*a, **kw):
        return "<tt>low-word</tt>", True

    def empty(*a, **kw):
        return "", False

    monkeypatch.setattr(lyrics, "fetch_unison", empty)
    monkeypatch.setattr(lyrics, "fetch_lyricsplus", slow_high)
    monkeypatch.setattr(lyrics, "fetch_betterlyrics", empty)
    monkeypatch.setattr(lyrics, "fetch_betterlyrics_potato", empty)
    monkeypatch.setattr(lyrics, "fetch_netease", fast_low)
    monkeypatch.setattr(lyrics, "fetch_lrclib_only", empty)
    monkeypatch.setattr(lyrics, "fetch_lrcred", empty)
    monkeypatch.setattr(lyrics, "fetch_binilyrics", empty)
    monkeypatch.setattr(lyrics, "fetch_ytmusic_timed_lyrics", lambda *a, **kw: "")

    txt, src, is_word = lyrics.fetch_lyrics_with_meta("Test Song (Official MV)", "Artist - Topic", 200, video_id="dQw4w9WgXcQ")
    assert src == "LyricsPlus"
    assert txt == "<tt>high-word</tt>"
    assert is_word is True

    # Excluding LyricsPlus should fall through to NetEase
    txt2, src2, is_word2 = lyrics.fetch_lyrics_with_meta(
        "Test Song (Official MV)",
        "Artist - Topic",
        200,
        video_id="dQw4w9WgXcQ",
        exclude_sources=["LyricsPlus"],
    )
    assert src2 == "NetEase"
    assert txt2 == "<tt>low-word</tt>"
    assert is_word2 is True
