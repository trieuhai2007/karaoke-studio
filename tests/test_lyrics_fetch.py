from unittest.mock import patch

from server.lyrics import fetch_lrclib_only, fetch_lrcred


class _FakeResp:
    def __init__(self, status_code=200, text="", json_data=None):
        self.status_code = status_code
        self.text = text
        self._json = json_data

    def json(self):
        return self._json


def test_fetch_lrcred_parses_yaml_word_by_word():
    yaml_body = """
lines:
  - start_ms: 1000
    end_ms: 3000
    words:
      - text: "Hello "
        start_ms: 1000
        end_ms: 1800
      - text: "world"
        start_ms: 1800
        end_ms: 3000
"""

    def _fake_get(url, params=None, headers=None, timeout=5):
        if "search.json" in url:
            return _FakeResp(200, json_data={"hits": [{"isrc": "US12345", "duration": 180}]})
        if url.endswith("/US12345.ttml"):
            return _FakeResp(404, text="")
        if url.endswith("/US12345.yaml"):
            return _FakeResp(200, text=yaml_body)
        return _FakeResp(404, text="")

    with patch("server.lyrics.requests.get", side_effect=_fake_get):
        txt, is_word = fetch_lrcred("Hello", "Artist", 180)
    assert is_word is True
    assert 'itunes:timing="Word"' in txt
    assert "<span begin=" in txt


def test_fetch_lrclib_falls_back_to_title_only_with_artist_filter():
    calls = []

    def _fake_get(url, params=None, headers=None, timeout=8):
        calls.append(params)
        if params == {"q": "My Song"}:
            return _FakeResp(
                200,
                json_data=[
                    {
                        "id": 1,
                        "trackName": "My Song",
                        "artistName": "Wrong Singer",
                        "duration": 200,
                        "syncedLyrics": "[00:01.00] wrong",
                    },
                    {
                        "id": 2,
                        "trackName": "My Song",
                        "artistName": "Real Singer",
                        "duration": 201,
                        "syncedLyrics": "[00:01.00] right",
                    },
                ],
            )
        return _FakeResp(200, json_data=[])

    with patch("server.lyrics.requests.get", side_effect=_fake_get):
        lrc, is_word = fetch_lrclib_only("My Song", "Real Singer", 200)
    assert is_word is False
    assert "right" in lrc
    assert "wrong" not in lrc
    assert {"track_name": "My Song", "artist_name": "Real Singer"} in calls
    assert {"q": "My Song"} in calls


def test_extract_ttml_from_zing_mp3_json():
    import json
    from server.lyrics import extract_ttml_from_input, ttml_has_word_spans

    payload = {
        "err": 0,
        "msg": "Success",
        "data": {
            "enabledVideoBG": True,
            "sentences": [
                {
                    "words": [
                        {"startTime": 8209, "endTime": 8538, "data": "Dù"},
                        {"startTime": 8798, "endTime": 9098, "data": "đã"},
                        {"startTime": 9090, "endTime": 10290, "data": "biết"},
                    ]
                },
                {
                    "words": [
                        {"startTime": 21319, "endTime": 21648, "data": "thật"},
                        {"startTime": 21640, "endTime": 21640, "data": "gần"},
                    ]
                },
                {
                    "words": [
                        {"startTime": 22219, "endTime": 22478, "data": "Mà"},
                    ]
                },
                {
                    "words": [
                        {"startTime": 117280, "endTime": 121970, "data": "I'm still loving you"},
                    ]
                },
            ],
        },
        "timestamp": 1798177267007,
    }
    ttml = extract_ttml_from_input(json.dumps(payload, ensure_ascii=False))
    assert ttml_has_word_spans(ttml) is True
    assert 'itunes:timing="Word"' in ttml
    # Overlapping 9090 clamped cleanly to 9.098
    assert 'begin="9.098" end="10.290">biết<' in ttml
    # Zero-duration final word 21640..21640 padded cleanly and <p end> matches >= 21.990
    assert 'begin="21.648" end="21.998">gần<' in ttml
    assert 'end="21.998" ttm:agent="v1" itunes:key="L2"' in ttml
    assert "I'm still loving you" in ttml

    # Also accepts unwrapped {sentences: [...]}
    unwrapped = extract_ttml_from_input(json.dumps(payload["data"], ensure_ascii=False))
    assert ttml_has_word_spans(unwrapped) is True

