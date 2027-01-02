import numpy as np

from server import pitch_track, rooms


def test_estimate_frame_pitch_sine_440hz():
    sr = 16000
    t = np.arange(2048, dtype=np.float32) / sr
    wave = 0.5 * np.sin(2.0 * np.pi * 440.0 * t)
    hz = pitch_track.estimate_frame_pitch(wave, sr)
    assert hz is not None
    assert abs(hz - 440.0) <= 2.5


def test_estimate_frame_pitch_ignores_silence():
    silence = np.zeros(2048, dtype=np.float32)
    assert pitch_track.estimate_frame_pitch(silence, 16000) is None


def test_room_score_update_sanitization(monkeypatch):
    monkeypatch.setattr(rooms, "_rooms", {})
    monkeypatch.setattr(rooms, "get_lan_ip", lambda: "192.168.1.2")
    created = rooms.create_room("TV")
    code = created["code"]

    cmd = rooms.push_guest_command(
        code,
        "score_update",
        {
            "guest_id": "g_123",
            "video_id": "vid_abc",
            "score": 150,  # should clamp to 100
            "combo": -3,   # should clamp to 0
            "max_combo": 12,
            "perfect_pct": 80,
            "good_pct": 15,
            "last_grade": "perfect",
            "active": True,
            "finished": False,
        },
        "Minh",
    )
    assert cmd is not None
    assert cmd["action"] == "score_update"
    assert cmd["payload"]["score"] == 100
    assert cmd["payload"]["combo"] == 0
    assert cmd["payload"]["last_grade"] == "PERFECT"
    assert cmd["payload"]["max_combo"] == 12


def test_get_or_create_pitch_track_falls_back_to_original(tmp_path, monkeypatch):
    song_dir = tmp_path / "song_test"
    song_dir.mkdir()
    orig = song_dir / "original.mp3"
    orig.write_bytes(b"0" * 12000)

    called = {}

    def fake_extract(path, is_approx=False):
        called["name"] = path.name
        called["is_approx"] = is_approx
        return {"step_ms": 100, "source": "original_approx", "points": [[10, 440.0]]}

    monkeypatch.setattr(pitch_track, "extract_pitch_track", fake_extract)
    res = pitch_track.get_or_create_pitch_track(song_dir)
    assert called == {"name": "original.mp3", "is_approx": True}
    assert res["source"] == "original_approx"
    assert (song_dir / "pitch.json").exists()


def test_api_pitch_track_local_and_gateway_fallback(monkeypatch):
    import json
    from fastapi.testclient import TestClient
    import app as app_mod

    client = TestClient(app_mod.app)

    # 1) Local pitch.json hit
    vid_local = "locPitch123"
    sdir = app_mod.CACHE_DIR / vid_local
    sdir.mkdir(parents=True, exist_ok=True)
    local_payload = {"step_ms": 100, "source": "vocals", "points": [[5, 330.0]]}
    (sdir / "pitch.json").write_text(json.dumps(local_payload), encoding="utf-8")

    r1 = client.get(f"/api/songs/{vid_local}/pitch")
    assert r1.status_code == 200
    assert r1.json() == local_payload

    # 2) Missing locally (no song_dir) -> SHARED_GATEWAY_URL fallback
    vid_remote = "remPitch456"
    remote_payload = {"step_ms": 100, "source": "vocals", "points": [[12, 440.0]]}

    class FakeResp:
        ok = True
        def json(self):
            return remote_payload

    seen = {}

    def fake_get(url, timeout=8.0):
        seen["url"] = url
        return FakeResp()

    monkeypatch.setattr(app_mod, "SHARED_GATEWAY_URL", "https://gw.example.test")
    monkeypatch.setattr(app_mod.requests, "get", fake_get)

    r2 = client.get(f"/api/songs/{vid_remote}/pitch")
    assert r2.status_code == 200
    assert r2.json() == remote_payload
    assert seen["url"] == f"https://gw.example.test/api/songs/{vid_remote}/pitch"
