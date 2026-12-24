import pytest

from server import auth, playlists, rooms


@pytest.fixture
def temp_playlists(tmp_path, monkeypatch):
    monkeypatch.setattr(playlists, "_LOCAL_PLAYLISTS_FILE", tmp_path / ".playlists.json")
    monkeypatch.setattr(playlists, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(playlists, "upload_remote_bytes_async", lambda *a, **kw: None)
    return tmp_path


def test_playlist_crud_and_history(temp_playlists):
    pl = playlists.create_or_rename_playlist("Road Trip", "🚗")
    pid = pl["id"]
    assert pl["name"] == "Road Trip"

    res = playlists.update_playlist_song(pid, "vid_a", "add")
    assert res["in_playlist"] is True
    assert res["playlist"]["songs"] == ["vid_a"]

    res = playlists.update_playlist_song(pid, "vid_a", "toggle")
    assert res["in_playlist"] is False
    assert res["playlist"]["songs"] == []

    renamed = playlists.create_or_rename_playlist("Party", "🎉", playlist_id=pid)
    assert renamed["name"] == "Party" and renamed["id"] == pid

    playlists.update_playlist_song(pid, "vid_b", "add")
    hist = playlists.record_play_history("vid_b", "Song B", "Artist B")
    assert hist[0]["video_id"] == "vid_b"

    playlists.remove_songs_from_playlists_and_history(["vid_b"])
    data = playlists.get_playlists_and_history()
    assert data["playlists"][0]["songs"] == []
    assert data["history"] == []
    assert playlists.delete_playlist(pid) is True
    assert playlists.delete_playlist(pid) is False

    with pytest.raises(ValueError):
        playlists.create_or_rename_playlist("   ")
    with pytest.raises(KeyError):
        playlists.update_playlist_song("missing", "vid_x")


def test_rooms_create_command_and_close(monkeypatch):
    monkeypatch.setattr(rooms, "_rooms", {})
    monkeypatch.setattr(rooms, "get_lan_ip", lambda: "192.168.1.2")
    created = rooms.create_room("Living Room")
    code = created["code"]
    token = created["host_token"]
    assert len(code) == 6
    assert rooms.is_valid_room_code(code) is True
    assert rooms.is_valid_room_code("ZZZZZZ") is False

    state = rooms.update_host_state(code, token, {"title": "A"}, [{"title": "B"}], 0)
    assert state["guest_count"] == 0
    cmd = rooms.push_guest_command(code, "play_pause", {}, "Phone")
    assert cmd["action"] == "play_pause"
    react_cmd = rooms.push_guest_command(
        code,
        "react",
        {"emoji": "🔥", "text": "  Hát hay quá! " + ("x" * 80)},
        "Minh",
    )
    assert react_cmd["action"] == "react"
    assert react_cmd["payload"]["emoji"] == "🔥"
    assert len(react_cmd["payload"]["text"]) == 48
    host_state = rooms.update_host_state(
        code,
        token,
        {"title": "A", "requested_by": "Minh"},
        [{"title": "B", "requested_by": "Lan"}],
        0,
    )
    assert [c["action"] for c in host_state["commands"]] == ["play_pause", "react"]

    with pytest.raises(ValueError):
        rooms.push_guest_command(code, "rm -rf")

    guest_state = rooms.get_guest_state(code, "g1", "Guest")
    assert guest_state["code"] == code and guest_state["guest_count"] == 1
    assert guest_state["queue_preview"][0]["requested_by"] == "Lan"
    assert rooms.close_room(code, "wrong-token") is False
    assert rooms.close_room(code, token) is True
    assert rooms.is_valid_room_code(code) is False


def test_auth_pin_helpers_when_enabled(monkeypatch):
    monkeypatch.setattr(auth, "is_pin_required", lambda: True)
    monkeypatch.setattr(auth, "KARAOKE_PIN", "1234")
    assert auth.verify_pin("1234") is True
    assert auth.verify_pin(" 1234 ") is True
    assert auth.verify_pin("0000") is False
    token = auth.make_session_token()
    assert len(token) == 64

    monkeypatch.setattr(auth, "_failed_attempts", auth.defaultdict(list))
    ip = "1.2.3.4"
    assert auth.check_rate_limited(ip) == (False, 0)
    for _ in range(auth._RATE_LIMIT_MAX_FAILS):
        auth.record_failed_attempt(ip)
    limited, retry_after = auth.check_rate_limited(ip)
    assert limited is True and retry_after >= 1
    auth.clear_failed_attempts(ip)
    assert auth.check_rate_limited(ip) == (False, 0)


def test_playlist_backup_recovery(temp_playlists):
    pl = playlists.create_or_rename_playlist("Backup Test", "🛡️")
    playlists.update_playlist_song(pl["id"], "vid_keep", "add")
    bak_file = playlists._LOCAL_PLAYLISTS_FILE.with_suffix(".json.bak")
    assert bak_file.exists()
    # Corrupt primary file and verify automatic recovery from .bak
    playlists._LOCAL_PLAYLISTS_FILE.write_text("{corrupt json", encoding="utf-8")
    recovered = playlists.get_playlists_and_history()
    assert len(recovered["playlists"]) == 1
    assert recovered["playlists"][0]["name"] == "Backup Test"


def test_admin_pin_guard_cloud_only(monkeypatch):
    from starlette.requests import Request

    monkeypatch.setattr(auth, "CLOUD_MODE", False)
    monkeypatch.setattr(auth, "KARAOKE_PIN", "9999")
    assert auth.is_admin_pin_required() is False

    monkeypatch.setattr(auth, "CLOUD_MODE", True)
    assert auth.is_admin_pin_required() is True
    assert auth.verify_admin_pin("9999") is True
    assert auth.verify_admin_pin("1111") is False

    def _make_req(headers=None, cookies=None):
        raw_headers = [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()]
        if cookies:
            cookie_str = "; ".join(f"{k}={v}" for k, v in cookies.items())
            raw_headers.append((b"cookie", cookie_str.encode()))
        return Request({"type": "http", "method": "DELETE", "path": "/api/library/abc", "headers": raw_headers})

    assert auth.is_admin_authenticated(_make_req()) is False
    assert auth.is_admin_authenticated(_make_req(headers={"X-Admin-Pin": "9999"})) is True
    assert auth.is_admin_authenticated(_make_req(headers={"Authorization": "Bearer 9999"})) is True
    assert auth.is_admin_authenticated(_make_req(cookies={auth.SESSION_COOKIE_NAME: auth.make_session_token()})) is True
