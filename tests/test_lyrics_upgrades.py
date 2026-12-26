import json
from types import SimpleNamespace

import server.lyrics as lyr


def test_lyricsplus_duet_v1_v2_and_background_vocals():
    lines = [
        {
            "time": 1000,
            "duration": 2000,
            "element": {"singer": "v1"},
            "syllabus": [
                {"time": 1000, "duration": 900, "text": "Hello "},
                {"time": 1900, "duration": 800, "text": "world"},
            ],
        },
        {
            "time": 3500,
            "duration": 2000,
            "element": {"singer": "v2"},
            "syllabus": [
                {"time": 3500, "duration": 900, "text": "Reply "},
                {"time": 4400, "duration": 700, "text": "(yeah)", "isBackground": True},
            ],
        },
    ]
    ttml = lyr._lyricsplus_to_ttml(lines, duration=10, metadata={"agents": {"v1": {"type": "person"}, "v2": {"type": "other"}}})
    assert 'xml:id="v1"' in ttml
    assert 'xml:id="v2"' in ttml
    assert 'ttm:agent="v1"' in ttml
    assert 'ttm:agent="v2"' in ttml
    assert 'ttm:role="x-bg"' in ttml
    assert lyr.ttml_has_word_spans(ttml)


def test_unison_works_without_video_id_and_detects_enhanced_lrc(monkeypatch):
    calls = []

    def fake_get(url, params=None, headers=None, timeout=6):
        calls.append((url, dict(params or {})))
        if "unison.boidu.dev" in url:
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "success": True,
                    "data": {
                        "format": "lrc",
                        "syncType": "word",
                        "lyrics": "[00:01.00]<00:01.00>Test <00:01.50>word",
                    },
                },
            )
        return SimpleNamespace(status_code=404, json=lambda: {})

    monkeypatch.setattr(lyr.requests, "get", fake_get)
    txt, is_w = lyr.fetch_unison("My Song", "My Artist", 200, video_id="")
    assert is_w is True
    assert "<00:01.00>Test" in txt
    assert any("unison.boidu.dev" in u for u, _ in calls)


def test_lrclib_exact_get_and_version_words_guard(monkeypatch):
    def fake_get(url, params=None, headers=None, timeout=8):
        if url.endswith("/api/get"):
            return SimpleNamespace(status_code=404, json=lambda: {})
        return SimpleNamespace(
            status_code=200,
            json=lambda: [
                {"id": 1, "trackName": "Fade (Remix)", "artistName": "Alan", "duration": 200, "syncedLyrics": "[00:01.00]Wrong remix"},
                {"id": 2, "trackName": "Fade", "artistName": "Alan", "duration": 201, "syncedLyrics": "[00:01.00]<00:01.00>Right <00:01.40>studio"},
            ],
        )

    monkeypatch.setattr(lyr.requests, "get", fake_get)
    txt, is_w = lyr.fetch_lrclib_only("Fade", "Alan", 200)
    assert "Right" in txt
    assert "Wrong remix" not in txt
    assert is_w is True


def test_admin_lyrics_candidates_endpoint(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient
    import app as app_mod

    vid = "candTest001"
    sdir = app_mod.CACHE_DIR / vid
    sdir.mkdir(parents=True, exist_ok=True)
    (sdir / "meta.json").write_text(json.dumps({"video_id": vid, "title": "Song", "artist": "Singer", "duration": 180}), encoding="utf-8")

    monkeypatch.setattr(
        app_mod,
        "fetch_all_lyrics_candidates",
        lambda *a, **kw: [
            {"source": "Unison", "is_word": True, "format": "ttml", "line_count": 20, "preview": "Line 1", "content": "<tt/>"},
            {"source": "LRCLIB", "is_word": False, "format": "lrc", "line_count": 20, "preview": "Line 1", "content": "[00:01.00]Line 1"},
        ],
    )

    client = TestClient(app_mod.app)
    r = client.post(f"/api/lyrics/{vid}/candidates", json={"title": "Song", "artist": "Singer"})
    assert r.status_code == 200
    cands = r.json()["candidates"]
    assert len(cands) == 2
    assert cands[0]["source"] == "Unison" and cands[0]["is_word"] is True


def test_align_worker_strips_bg_parentheses_and_xbg():
    from server.align_worker import parse_input_lyrics

    raw_lrc = (
        "[00:05.00]Main vocal line (oh yeah)\n"
        "[00:09.00](pure backing vocal)\n"
        "[00:13.00]Second line （合声） [adlib] here\n"
    )
    lines, has_ts = parse_input_lyrics(raw_lrc)
    assert has_ts is True
    assert len(lines) == 2
    assert lines[0]["text"] == "Main vocal line"
    assert lines[1]["text"] == "Second line here"

    raw_ttml = (
        '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">'
        '<body><div>'
        '<p begin="00:05.000" end="00:08.000">'
        '<span begin="00:05.000" end="00:06.000">Lead</span>'
        '<span ttm:role="x-bg" begin="00:06.000" end="00:07.000">(backing)</span>'
        '</p>'
        '<p begin="00:10.000" end="00:12.000">Next (yeah)</p>'
        '</div></body></tt>'
    )
    tlines, thas_ts = parse_input_lyrics(raw_ttml)
    assert thas_ts is True
    assert [x["text"] for x in tlines] == ["Lead", "Next"]

    # Mixed p.text + x-bg span must keep p.text, and all-x-bg TTML must NOT leak raw XML as plain text
    mixed_ttml = (
        '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">'
        '<body><div>'
        '<p begin="00:05.000" end="00:08.000">Lead text <span ttm:role="x-bg">(bg)</span> tail</p>'
        '</div></body></tt>'
    )
    mlines, _ = parse_input_lyrics(mixed_ttml)
    assert [x["text"] for x in mlines] == ["Lead text tail"]

    all_bg_ttml = (
        '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">'
        '<body><div>'
        '<p begin="00:05.000" end="00:08.000"><span ttm:role="x-bg">(only bg)</span></p>'
        '</div></body></tt>'
    )
    blines, bts = parse_input_lyrics(all_bg_ttml)
    assert blines == [] and bts is False

    # Regression test: lrc.red single-line TTML with unbound itunes:key prefix (real bug on Dáng Xinh - Low G)
    lrcred_ttml = (
        '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:lrc="http://lrc.red/lyric-ttml-internal" lrc:timing="Line">'
        '<body dur="00:00:20.000"><div>'
        '<p itunes:key="L1" begin="00:00:02.000" end="00:00:05.000">Line one (yeah)</p>'
        '<p itunes:key="L2" begin="00:00:06.000" end="00:00:09.000">Line two</p>'
        '</div></body></tt>'
    )
    llines, lts = parse_input_lyrics(lrcred_ttml)
    assert lts is True
    assert [x["text"] for x in llines] == ["Line one", "Line two"]
