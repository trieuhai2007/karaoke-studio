from __future__ import annotations

import json
import logging
import secrets
import shutil
import threading
import time

from server.cloud_sync import upload_remote_bytes_async
from server.config import CACHE_DIR

_LOCAL_PLAYLISTS_FILE = CACHE_DIR / ".playlists.json"
_REMOTE_PLAYLISTS_PATH = "config/playlists.json"
logger = logging.getLogger(__name__)
_pl_lock = threading.Lock()


def _parse_playlist_payload(raw_text: str) -> dict | None:
    d = json.loads(raw_text)
    if not isinstance(d, dict):
        return None
    return {
        "playlists": d.get("playlists") if isinstance(d.get("playlists"), list) else [],
        "history": d.get("history") if isinstance(d.get("history"), list) else [],
        "updated_at": float(d.get("updated_at") or 0.0),
    }


def _load_data() -> dict:
    bak_file = _LOCAL_PLAYLISTS_FILE.with_suffix(".json.bak")
    for candidate in (_LOCAL_PLAYLISTS_FILE, bak_file):
        if not candidate.exists():
            continue
        try:
            parsed = _parse_playlist_payload(candidate.read_text(encoding="utf-8"))
            if parsed is not None:
                if candidate == bak_file:
                    logger.warning("recovered playlists from backup file %s", bak_file.name)
                return parsed
        except Exception as exc:
            logger.warning("cannot read playlists file %s: %s", candidate.name, exc)
    return {"playlists": [], "history": [], "updated_at": 0.0}


def _save_data(data: dict, reason: str = "update") -> dict:
    data["updated_at"] = round(time.time(), 3)
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(data, ensure_ascii=False, indent=2)
    # Keep a verified .bak copy of the previous file before atomic replace
    if _LOCAL_PLAYLISTS_FILE.exists():
        try:
            shutil.copy2(_LOCAL_PLAYLISTS_FILE, _LOCAL_PLAYLISTS_FILE.with_suffix(".json.bak"))
        except Exception as exc:
            logger.debug("cannot backup playlists file: %s", exc)
    tmp = _LOCAL_PLAYLISTS_FILE.with_suffix(".tmp")
    tmp.write_text(raw, encoding="utf-8")
    tmp.replace(_LOCAL_PLAYLISTS_FILE)
    upload_remote_bytes_async(_REMOTE_PLAYLISTS_PATH, raw.encode("utf-8"), f"Sync playlists ({reason})")
    return data


def get_playlists_and_history() -> dict:
    with _pl_lock:
        return _load_data()


def create_or_rename_playlist(name: str, icon: str = "🎵", playlist_id: str = "") -> dict:
    clean_name = (name or "").strip()[:48]
    if not clean_name:
        raise ValueError("Tên playlist không được để trống.")
    clean_icon = (icon or "🎵").strip()[:4] or "🎵"

    with _pl_lock:
        data = _load_data()
        pls = data["playlists"]
        if playlist_id:
            target = next((p for p in pls if p.get("id") == playlist_id), None)
            if not target:
                raise KeyError("Không tìm thấy playlist.")
            target["name"] = clean_name
            target["icon"] = clean_icon
            target["updated_at"] = round(time.time(), 3)
            _save_data(data, f"rename {playlist_id}")
            return target

        new_pl = {
            "id": "pl_" + secrets.token_hex(4),
            "name": clean_name,
            "icon": clean_icon,
            "songs": [],
            "updated_at": round(time.time(), 3),
        }
        pls.append(new_pl)
        _save_data(data, f"create {new_pl['id']}")
        return new_pl


def delete_playlist(playlist_id: str) -> bool:
    with _pl_lock:
        data = _load_data()
        before = len(data["playlists"])
        data["playlists"] = [p for p in data["playlists"] if p.get("id") != playlist_id]
        if len(data["playlists"]) == before:
            return False
        _save_data(data, f"delete {playlist_id}")
        return True


def update_playlist_song(playlist_id: str, video_id: str, action: str = "toggle") -> dict:
    with _pl_lock:
        data = _load_data()
        target = next((p for p in data["playlists"] if p.get("id") == playlist_id), None)
        if not target:
            raise KeyError("Không tìm thấy playlist.")
        songs = list(target.get("songs") or [])
        in_list = video_id in songs
        if action == "add" or (action == "toggle" and not in_list):
            if not in_list:
                songs.append(video_id)
            added = True
        else:
            songs = [s for s in songs if s != video_id]
            added = False
        target["songs"] = songs
        target["updated_at"] = round(time.time(), 3)
        _save_data(data, f"song {playlist_id}")
        return {"playlist": target, "in_playlist": added}


def record_play_history(video_id: str, title: str, artist: str) -> list[dict]:
    with _pl_lock:
        data = _load_data()
        hist = [h for h in data["history"] if h.get("video_id") != video_id]
        hist.insert(0, {
            "video_id": video_id,
            "title": (title or video_id)[:120],
            "artist": (artist or "YouTube")[:120],
            "played_at": round(time.time(), 3),
        })
        data["history"] = hist[:40]
        _save_data(data, f"history {video_id}")
        return data["history"]


def remove_songs_from_playlists_and_history(video_ids: list[str]) -> None:
    """Gỡ sạch danh sách bài đã xóa khỏi tất cả Playlist và Lịch sử phát."""
    vid_set = {v for v in video_ids if v}
    if not vid_set:
        return
    with _pl_lock:
        data = _load_data()
        changed = False
        for pl in data["playlists"]:
            old_songs = list(pl.get("songs") or [])
            new_songs = [s for s in old_songs if s not in vid_set]
            if len(new_songs) != len(old_songs):
                pl["songs"] = new_songs
                pl["updated_at"] = round(time.time(), 3)
                changed = True
        old_hist = list(data["history"])
        new_hist = [h for h in old_hist if h.get("video_id") not in vid_set]
        if len(new_hist) != len(old_hist):
            data["history"] = new_hist
            changed = True
        if changed:
            _save_data(data, f"prune {len(vid_set)} deleted")
