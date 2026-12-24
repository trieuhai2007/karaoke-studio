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
