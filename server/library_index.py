from __future__ import annotations

import json
import logging
import os
import threading
import time
import unicodedata
from pathlib import Path

from server.admin_tools import detect_song_category
from server.config import CACHE_DIR
from server.library import get_cache_size_bytes

logger = logging.getLogger(__name__)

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


def _build_entry(song_dir: Path, meta_file: Path) -> tuple[dict, str, str] | None:
    try:
        data = json.loads(meta_file.read_text(encoding="utf-8"))
    except Exception as exc:
        logger.debug("skip unreadable meta %s: %s", meta_file, exc)
        return None
    raw_title = str(data.get("title") or "")
    raw_artist = str(data.get("artist") or "")
    title = raw_title or song_dir.name
    artist = raw_artist or "YouTube"
    lrc_raw = str(data.get("ttml") or data.get("lrc") or "")
    play_cnt = int(data.get("play_count") or 0)
    is_approved = bool(data["approved"]) if "approved" in data else (play_cnt > 0)
    entry = {
        "video_id": data.get("video_id") or song_dir.name,
        "title": title,
        "artist": artist,
        "album": str(data.get("album") or "").strip(),
        "year": int(data.get("year") or 0),
        "genre": str(data.get("genre") or "").strip(),
        "track_number": int(data.get("track_number") or 0),
        "disc_number": int(data.get("disc_number") or 0),
        "duration": int(data.get("duration") or 0),
        "has_lyrics": bool(data.get("lrc") or data.get("ttml")),
        "has_vocals": (song_dir / "vocals.mp3").exists(),
        "play_count": play_cnt,
        "approved": is_approved,
        "pitch": int(data.get("pitch") or 0),
        "karaoke_mode": data.get("karaoke_mode") or "",
        "updated_at": float(data.get("updated_at") or 0.0),
        "category": detect_song_category(
            title,
            artist,
            lrc_sample=lrc_raw,
            saved_category=str(data.get("category") or ""),
            genre=str(data.get("genre") or ""),
            album=str(data.get("album") or ""),
        ),
    }
    return entry, raw_title, raw_artist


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
    except Exception as exc:
        logger.debug("cannot load library index file: %s", exc)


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
    except Exception as exc:
        logger.debug("cannot save library index file: %s", exc)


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
        except Exception as exc:
            logger.warning("library size refresh failed: %s", exc)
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
        raw_title = ""
        raw_artist = ""
        if (
            isinstance(prev, dict)
            and prev.get("mtime_ns") == mtime_ns
            and prev.get("size") == size
            and isinstance(prev.get("entry"), dict)
            and "raw_title" in prev
            and "raw_artist" in prev
        ):
            entry = prev["entry"]
            raw_title = str(prev.get("raw_title") if "raw_title" in prev else (entry.get("title") or ""))
            raw_artist = str(prev.get("raw_artist") if "raw_artist" in prev else (entry.get("artist") or ""))
        else:
            built = _build_entry(song_dir, meta_file)
            if built is None:
                continue
            entry, raw_title, raw_artist = built
            changed = True
        new_entries[song_dir.name] = {
            "mtime_ns": mtime_ns,
            "size": size,
            "entry": entry,
            "raw_title": raw_title,
            "raw_artist": raw_artist,
        }
        songs.append(entry)

    list_changed = set(new_entries.keys()) != set(old_entries.keys())
    if len(new_entries) != len(old_entries) or list_changed:
        changed = True
    _state["entries"] = new_entries
    if changed:
        _state["version"] = int(_state.get("version") or 0) + 1
    _state["built_at"] = time.monotonic()
    if list_changed:
        try:
            _state["size_mb"] = round(get_cache_size_bytes() / (1024 * 1024), 1)
            _state["size_at"] = time.time()
        except Exception as exc:
            logger.debug("library initial size calculation failed: %s", exc)
            _state["size_at"] = 0.0
    payload = {"songs": songs, "total_size_mb": _state["size_mb"]}
    _state["payload"] = payload
    if changed:
        _save_disk_state(new_entries, _state["size_mb"], _state["size_at"])
    return payload


def get_library_search_entries() -> tuple[int, list[tuple[str, dict, str, str]]]:
    """Validate the index, then return (version, entries) for search without re-reading meta.json."""
    get_library_payload()
    with _lock:
        version = int(_state.get("version") or 0)
        entries: list[tuple[str, dict, str, str]] = []
        for name, rec in _state["entries"].items():
            if not isinstance(rec, dict):
                continue
            entry = rec.get("entry")
            if not isinstance(entry, dict):
                continue
            raw_title = str(rec.get("raw_title") if "raw_title" in rec else (entry.get("title") or ""))
            raw_artist = str(rec.get("raw_artist") if "raw_artist" in rec else (entry.get("artist") or ""))
            entries.append((name, entry, raw_title, raw_artist))
        return version, entries


def get_library_payload(force: bool = False) -> dict:
    """Return the /api/library payload, reusing cached song entries by meta.json mtime."""
    with _lock:
        if not _state["disk_loaded"]:
            _load_disk_state()
            _state["disk_loaded"] = True

        started = time.monotonic()
        payload = _build_index()
        elapsed_ms = int((time.monotonic() - started) * 1000)
        if elapsed_ms >= 250:
            logger.info("library index validated in %d ms (%d songs)", elapsed_ms, len(payload["songs"]))
        if _state["size_at"] == 0.0:
            # Have a real number on the first request; later refreshes run in the background.
            try:
                _state["size_mb"] = round(get_cache_size_bytes() / (1024 * 1024), 1)
                _state["size_at"] = time.time()
                payload = {"songs": payload["songs"], "total_size_mb": _state["size_mb"]}
                _state["payload"] = payload
                _save_disk_state(_state["entries"], _state["size_mb"], _state["size_at"])
            except Exception as exc:
                logger.debug("library initial payload size failed: %s", exc)
        else:
            _start_size_refresh()
        return payload


def _normalize_query_text(text: str) -> str:
    value = str(text or "").replace("đ", "d").replace("Đ", "D")
    value = unicodedata.normalize("NFD", value)
    value = "".join(ch for ch in value if unicodedata.category(ch) != "Mn")
    return " ".join(value.lower().split())


def query_library_payload(offset: int = 0, limit: int = 200, q: str = "", category: str = "") -> dict:
    """Return a paged/filtered slice of the cached library payload."""
    payload = get_library_payload()
    songs = payload["songs"]
    q_tokens = _normalize_query_text(q).split()
    cat = (category or "").strip().lower()
    if q_tokens or cat:
        filtered = []
        for song in songs:
            if cat and str(song.get("category") or "en").lower() != cat:
                continue
            if q_tokens:
                hay = _normalize_query_text(f"{song.get('title', '')} {song.get('artist', '')}")
                if not all(tok in hay for tok in q_tokens):
                    continue
            filtered.append(song)
        songs = filtered
    total = len(songs)
    start = max(0, int(offset or 0))
    page_size = max(1, int(limit or 200))
    page = songs[start:start + page_size]
    return {
        "songs": page,
        "total": total,
        "offset": start,
        "limit": page_size,
        "has_more": start + len(page) < total,
        "total_size_mb": payload.get("total_size_mb", 0.0),
    }


def warm_library_index_async() -> None:
    """Build the index in the background at startup so the first page load is fast."""
    def _warm() -> None:
        try:
            get_library_payload(force=True)
        except Exception:
            logger.exception("library index warm-up failed")

    threading.Thread(target=_warm, daemon=True, name="library-index-warm").start()
