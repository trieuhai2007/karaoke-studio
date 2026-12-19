from server import itunes_meta


def test_lookup_itunes_metadata_matches_exact_and_extracts_feat(monkeypatch):
    class FakeResp:
        status_code = 200

        def json(self):
            return {
                "results": [
                    {
                        "wrapperType": "track",
                        "trackId": 111,
                        "trackName": "Hãy Trao Cho Anh (Karaoke Version)",
                        "artistName": "Various Artists",
                        "trackTimeMillis": 245000,
                    },
                    {
                        "wrapperType": "track",
                        "trackId": 222,
                        "trackName": "Hãy Trao Cho Anh (feat. Snoop Dogg)",
                        "artistName": "Sơn Tùng M-TP",
                        "collectionName": "Hãy Trao Cho Anh - Single",
                        "releaseDate": "2019-07-01T07:00:00Z",
                        "primaryGenreName": "V-Pop",
                        "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg",
                        "trackTimeMillis": 245300,
                    },
                ]
            }

    monkeypatch.setattr(itunes_meta.requests, "get", lambda *a, **kw: FakeResp())
    meta = itunes_meta.lookup_itunes_metadata("Hãy Trao Cho Anh [Official MV]", "Sơn Tùng M-TP - Topic", duration_sec=245)
    assert meta is not None
    assert meta["title"] == "Hãy Trao Cho Anh"
    assert meta["artist"] == "Sơn Tùng M-TP, Snoop Dogg"
    assert meta["album"] == "Hãy Trao Cho Anh - Single"
    assert meta["year"] == 2019
    assert "600x600bb.jpg" in meta["cover_url"]


def test_lookup_itunes_metadata_rejects_large_duration_mismatch(monkeypatch):
    class FakeResp:
        status_code = 200

        def json(self):
            return {
                "results": [
                    {
                        "wrapperType": "track",
                        "trackId": 333,
                        "trackName": "Test Song",
                        "artistName": "Test Artist",
                        "trackTimeMillis": 300000,
                    }
                ]
            }

    monkeypatch.setattr(itunes_meta.requests, "get", lambda *a, **kw: FakeResp())
    assert itunes_meta.lookup_itunes_metadata("Test Song", "Test Artist", duration_sec=200) is None
