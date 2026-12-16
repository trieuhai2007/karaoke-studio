from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

from server.admin_tools import detect_song_category
from server.config import CACHE_DIR
from server.library import get_cache_size_bytes

_INDEX_FILE = CACHE_DIR / ".library_index.json"
_SIZE_TTL_SECONDS = 300.0

_lock = threading.Lock()
_state: dict = {
    "payload": None,
    "entries": {},  # dir name -> {"mtime_ns": int, "entry": dict}
    "built_at": 0.0,
    "size_mb": 0.0,
    "size_at": 0.0,
    "size_refreshing": False,
    "disk_loaded": False,
}


def _build_entry(song_dir: Path, meta_file: Path) -> dict | None:
    try:
        data = json.loads(meta_file.read_text(encoding="utf-8"))
    except Exception:
        return None
    title = data.get("title") or song_dir.name
    artist = data.get("artist") or "YouTube"
    lrc_raw = str(data.get("ttml") or data.get("lrc") or "")
    play_cnt = int(data.get("play_count") or 0)
    is_approved = bool(data["approved"]) if "approved" in data else (play_cnt > 0)
    return {
        "video_id": data.get("video_id") or song_dir.name,
        "title": title,
        "artist": artist,
        "duration": int(data.get("duration") or 0),
        "has_lyrics": bool(data.get("lrc") or data.get("ttml")),
        "has_vocals": (song_dir / "vocals.mp3").exists(),
        "play_count": play_cnt,
        "approved": is_approved,
        "pitch": int(data.get("pitch") or 0),
        "karaoke_mode": data.get("karaoke_mode") or "",
        "category": detect_song_category(
            title, artist, lrc_sample=lrc_raw, saved_category=str(data.get("category") or "")
        ),
    }


def _load_disk_state() -> None:
    try:
        raw = json.loads(_INDEX_FILE.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            entries = raw.get("entries")
            if isinstance(entries, dict):
                _state["entries"] = entries
            if raw.get("size_at"):
                _state["size_mb"] = float(raw.get("size_mb") or 0.0)
                _state["size_at"] = float(raw.get("size_at") or 0.0)
    except Exception:
        pass


def _save_disk_state(entries: dict, size_mb: float, size_at: float) -> None:
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = _INDEX_FILE.with_suffix(".tmp")
        tmp.write_text(
            json.dumps(
                {"entries": entries, "size_mb": size_mb, "size_at": size_at},
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        tmp.replace(_INDEX_FILE)
    except Exception:
        pass


def _start_size_refresh() -> None:
    now = time.time()
    if _state["size_at"] and now - _state["size_at"] < _SIZE_TTL_SECONDS:
        return
    if _state["size_refreshing"]:
        return
    _state["size_refreshing"] = True

    def _worker() -> None:
        try:
            mb = round(get_cache_size_bytes() / (1024 * 1024), 1)
            with _lock:
                _state["size_mb"] = mb
                _state["size_at"] = time.time()
                if isinstance(_state["payload"], dict):
                    _state["payload"] = {
                        "songs": _state["payload"]["songs"],
                        "total_size_mb": mb,
                    }
                _save_disk_state(_state["entries"], mb, _state["size_at"])
        finally:
            with _lock:
                _state["size_refreshing"] = False

    threading.Thread(target=_worker, daemon=True, name="library-size-refresh").start()


def _build_index() -> dict:
    old_entries = _state["entries"]
    new_entries: dict = {}
    songs: list[dict] = []
    changed = False

    try:
        with os.scandir(CACHE_DIR) as scan:
            song_dirs = sorted(
                (
                    Path(entry.path)
                    for entry in scan
                    if entry.is_dir() and not entry.name.startswith(("_", "."))
                ),
                key=lambda p: p.name,
            )
    except OSError:
        song_dirs = []

    for song_dir in song_dirs:
        meta_file = song_dir / "meta.json"
        try:
            st = meta_file.stat()
        except OSError:
            continue
        mtime_ns = st.st_mtime_ns
        size = st.st_size
        prev = old_entries.get(song_dir.name)
        if (
            isinstance(prev, dict)
            and prev.get("mtime_ns") == mtime_ns
            and prev.get("size") == size
            and isinstance(prev.get("entry"), dict)
        ):
            entry = prev["entry"]
        else:
            entry = _build_entry(song_dir, meta_file)
            if entry is None:
                continue
            changed = True
        new_entries[song_dir.name] = {"mtime_ns": mtime_ns, "size": size, "entry": entry}
        songs.append(entry)

    list_changed = set(new_entries.keys()) != set(old_entries.keys())
    if len(new_entries) != len(old_entries) or list_changed:
        changed = True
    _state["entries"] = new_entries
    _state["built_at"] = time.monotonic()
    if list_changed:
        try:
            _state["size_mb"] = round(get_cache_size_bytes() / (1024 * 1024), 1)
            _state["size_at"] = time.time()
        except Exception:
            _state["size_at"] = 0.0
    payload = {"songs": songs, "total_size_mb": _state["size_mb"]}
    _state["payload"] = payload
    if changed:
        _save_disk_state(new_entries, _state["size_mb"], _state["size_at"])
    return payload


def get_library_payload(force: bool = False) -> dict:
    """Return the /api/library payload, reusing cached song entries by meta.json mtime."""
    with _lock:
        if not _state["disk_loaded"]:
            _load_disk_state()
            _state["disk_loaded"] = True

        payload = _build_index()
        if _state["size_at"] == 0.0:
            # Have a real number on the first request; later refreshes run in the background.
            try:
                _state["size_mb"] = round(get_cache_size_bytes() / (1024 * 1024), 1)
                _state["size_at"] = time.time()
                payload = {"songs": payload["songs"], "total_size_mb": _state["size_mb"]}
                _state["payload"] = payload
                _save_disk_state(_state["entries"], _state["size_mb"], _state["size_at"])
            except Exception:
                pass
        else:
            _start_size_refresh()
        return payload


def warm_library_index_async() -> None:
    """Build the index in the background at startup so the first page load is fast."""
    def _warm() -> None:
        try:
            get_library_payload(force=True)
        except Exception:
            pass

    threading.Thread(target=_warm, daemon=True, name="library-index-warm").start()
