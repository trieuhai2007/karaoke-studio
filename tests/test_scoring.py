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
