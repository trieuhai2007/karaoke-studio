from __future__ import annotations

import json
import threading
import time
from pathlib import Path

import requests

from server.aligner import align_song_lyrics_sync, is_aligner_ready
from server.cloud_sync import (
    download_remote_bytes,
    ensure_song_audio_local,
    ensure_song_file_local,
    is_cloud_sync_enabled,
    upload_remote_bytes,
    upload_song_sync,
)
from server.config import CACHE_DIR, CLOUD_MODE, DISCORD_WEBHOOK_URL
from server.separator import load_sep_config

_REMOTE_REQUESTS_PATH = "requests/align_requests.json"
_LOCAL_REQUESTS_FILE = CACHE_DIR / ".align_requests.json"

_req_lock = threading.Lock()
_process_lock = threading.Lock()
_last_pull_at = 0.0
_autopilot_started = False
_processing_state: dict = {
    "running": False,
    "current_video_id": "",
    "current_title": "",
    "message": "",
}


def _load_local_requests() -> list[dict]:
    if _LOCAL_REQUESTS_FILE.exists():
        try:
            data = json.loads(_LOCAL_REQUESTS_FILE.read_text(encoding="utf-8"))
            if isinstance(data, list):
                return data
        except Exception:
            pass
    return []


def _save_local_requests(items: list[dict]) -> None:
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = _LOCAL_REQUESTS_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(_LOCAL_REQUESTS_FILE)
    except Exception:
        pass


def _pull_requests_from_cloud(force: bool = False) -> list[dict]:
    global _last_pull_at
    now = time.time()
    if not force and (now - _last_pull_at) < 12.0:
        return _load_local_requests()

    if not is_cloud_sync_enabled():
        return _load_local_requests()

    raw = download_remote_bytes(_REMOTE_REQUESTS_PATH)
    _last_pull_at = time.time()
    if not raw:
        return _load_local_requests()
    try:
        parsed = json.loads(raw.decode("utf-8"))
        if isinstance(parsed, list):
            _save_local_requests(parsed)
            return parsed
    except Exception:
        pass
    return _load_local_requests()


def _push_requests_to_cloud(items: list[dict], reason: str = "update") -> None:
    _save_local_requests(items)
    if not is_cloud_sync_enabled():
        return
    payload = json.dumps(items, ensure_ascii=False, indent=2).encode("utf-8")
    threading.Thread(
        target=upload_remote_bytes,
        args=(_REMOTE_REQUESTS_PATH, payload, f"Update align requests ({reason})"),
        daemon=True,
    ).start()


def send_discord_notification(
    title: str,
    artist: str,
    video_id: str,
    note: str = "",
    completed: bool = False,
    blocking: bool = False,
) -> tuple[bool, str]:
    """Gửi thông báo đẹp qua Discord Webhook (nếu đã cấu hình DISCORD_WEBHOOK_URL)."""
    webhook_url = DISCORD_WEBHOOK_URL
    if not webhook_url:
        return False, "Chưa cấu hình DISCORD_WEBHOOK_URL."

    def _post() -> tuple[bool, str]:
        try:
            if completed:
                embed = {
                    "title": "✅ Chủ shop đã làm xong lời chạy chữ!",
                    "description": f"**{title}** — {artist}",
                    "color": 0x10B981,
                    "fields": [
                        {"name": "Trạng thái", "value": "Đã đồng bộ Word-by-Word lên Cloud — mở hát ngay thôi! 🎤", "inline": False},
                    ],
                    "footer": {"text": f"Karaoke Studio Autopilot • {video_id}"},
                }
            else:
                fields = [
                    {"name": "🎵 Bài hát", "value": f"**{title}**", "inline": True},
                    {"name": "👤 Ca sĩ", "value": artist or "YouTube", "inline": True},
                ]
                if note.strip():
                    fields.append({"name": "💬 Lời nhắn của khách", "value": note.strip()[:300], "inline": False})
                fields.append({
                    "name": "🤖 Xử lý",
                    "value": "Đã xếp hàng chờ máy Mac Autopilot tự chạy AI `MMS_FA` khi mở app!",
                    "inline": False,
                })
                embed = {
                    "title": "🎤 Không thấy chạy chữ rồi kìa — Khách nhắc chủ shop!",
                    "color": 0xFA2D48,
                    "fields": fields,
                    "footer": {"text": f"Karaoke Studio Cloud • {video_id}"},
                }
            resp = requests.post(
                webhook_url,
                json={"username": "Karaoke Studio", "embeds": [embed]},
                headers={"User-Agent": "KaraokeStudio/1.0"},
                timeout=8,
            )
            if resp.status_code in (200, 204):
                print(f"[Discord Webhook OK] {video_id} (HTTP {resp.status_code})", flush=True)
                return True, f"HTTP {resp.status_code}"
            err_msg = f"Discord trả HTTP {resp.status_code}: {resp.text[:160]}"
            print(f"[Discord Webhook Error] {err_msg}", flush=True)
            return False, err_msg
        except Exception as exc:
            print(f"[Discord Webhook Warning]: {exc}", flush=True)
            return False, str(exc)

    if blocking:
        return _post()
    threading.Thread(target=_post, daemon=True).start()
    return True, "queued"


def list_shop_requests(force_refresh: bool = False) -> dict:
    with _req_lock:
        items = _pull_requests_from_cloud(force=force_refresh)
    pending = [x for x in items if x.get("status") == "pending"]
    cfg = load_sep_config()
    return {
        "requests": items,
        "pending_count": len(pending),
        "autopilot_enabled": bool(cfg.get("shop_autopilot", True)),
        "can_process_local": is_aligner_ready(),
        "discord_configured": bool(DISCORD_WEBHOOK_URL),
        "processing": dict(_processing_state),
    }


def submit_shop_request(video_id: str, title: str, artist: str, note: str = "") -> dict:
    now = round(time.time(), 3)
    clean_note = (note or "").strip()[:300]
    with _req_lock:
        items = _pull_requests_from_cloud(force=True)
        existing = next((x for x in items if x.get("video_id") == video_id), None)
        if existing:
            existing["title"] = title or existing.get("title") or video_id
            existing["artist"] = artist or existing.get("artist") or "YouTube"
            if clean_note:
                existing["note"] = clean_note
            existing["requested_at"] = now
            existing["status"] = "pending"
            existing["error"] = ""
            entry = existing
        else:
            entry = {
                "video_id": video_id,
                "title": title or video_id,
                "artist": artist or "YouTube",
                "note": clean_note,
                "requested_at": now,
                "status": "pending",
                "completed_at": 0,
                "error": "",
            }
            items.insert(0, entry)
        items = items[:80]
        _push_requests_to_cloud(items, f"add {video_id}")

    discord_ok, discord_msg = send_discord_notification(
        entry["title"], entry["artist"], video_id, clean_note, completed=False, blocking=True
    )
    return {**entry, "discord_sent": discord_ok, "discord_detail": discord_msg}


def delete_shop_request(video_id: str) -> bool:
    with _req_lock:
        items = _pull_requests_from_cloud(force=True)
        new_items = [x for x in items if x.get("video_id") != video_id]
        if len(new_items) == len(items):
            return False
        _push_requests_to_cloud(new_items, f"delete {video_id}")
        return True


def _process_requests_worker(target_video_id: str = "") -> None:
    if not is_aligner_ready():
        return
    if not _process_lock.acquire(blocking=False):
        return
    try:
        with _req_lock:
            items = _pull_requests_from_cloud(force=True)

        targets = [
            x for x in items
            if x.get("status") in ("pending", "error")
            and (not target_video_id or x.get("video_id") == target_video_id)
        ]
        if not targets:
            return

        _processing_state["running"] = True
        for req in targets:
            vid = str(req.get("video_id") or "").strip()
            if not vid:
                continue
            title = str(req.get("title") or vid)
            artist = str(req.get("artist") or "YouTube")
            _processing_state["current_video_id"] = vid
            _processing_state["current_title"] = title
            _processing_state["message"] = f"✨ Autopilot đang căn lời từng chữ cho '{title}'..."
            print(f"[ShopAutopilot] Processing {vid} ({title})...", flush=True)

            try:
                song_dir = CACHE_DIR / vid
                meta_file = song_dir / "meta.json"
                if not meta_file.exists():
                    ensure_song_file_local(vid, "meta.json")
                if not meta_file.exists():
                    raise RuntimeError("Không tìm thấy meta.json của bài hát trên Cloud.")

                ensure_song_audio_local(vid, include_vocals=True)
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                lrc_src = str(meta.get("lrc") or "").strip() or str(meta.get("ttml") or "").strip()
                if not lrc_src:
                    raise RuntimeError("Bài hát chưa có lời gốc (LRC/TTML) để căn chỉnh.")

                ttml_out = align_song_lyrics_sync(song_dir, vid, lrc_src)
                if not ttml_out:
                    raise RuntimeError("AI MMS_FA không thể căn khớp lời bài hát này.")

                meta["ttml"] = ttml_out
                meta["updated_at"] = round(time.time(), 3)
                meta_file.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
                upload_song_sync(vid, "shop-auto-align")

                with _req_lock:
                    cur_items = _load_local_requests()
                    for item in cur_items:
                        if item.get("video_id") == vid:
                            item["status"] = "done"
                            item["completed_at"] = round(time.time(), 3)
                            item["error"] = ""
                    _push_requests_to_cloud(cur_items, f"done {vid}")

                send_discord_notification(title, artist, vid, completed=True)
                print(f"[ShopAutopilot] Done {vid} ({title})!", flush=True)
            except Exception as exc:
                print(f"[ShopAutopilot Error] {vid}: {exc}", flush=True)
                with _req_lock:
                    cur_items = _load_local_requests()
                    for item in cur_items:
                        if item.get("video_id") == vid:
                            item["status"] = "error"
                            item["error"] = str(exc)[:200]
                    _push_requests_to_cloud(cur_items, f"error {vid}")
    finally:
        _processing_state["running"] = False
        _processing_state["current_video_id"] = ""
        _processing_state["current_title"] = ""
        _processing_state["message"] = ""
        _process_lock.release()


def trigger_shop_requests_processing(target_video_id: str = "") -> dict:
    if not is_aligner_ready():
        return {"started": False, "message": "Máy này chưa cài AI MMS_FA cục bộ."}
    if _processing_state["running"]:
        return {"started": False, "message": _processing_state["message"] or "Đang xử lý yêu cầu khác..."}
    threading.Thread(target=_process_requests_worker, args=(target_video_id,), daemon=True).start()
    return {"started": True, "message": "Đã bắt đầu xử lý yêu cầu làm lời chạy chữ!"}


def start_shop_autopilot_loop() -> None:
    """Trên máy Mac (không phải Cloud Mode), tự động kiểm tra & xử lý yêu cầu làm lời định kỳ."""
    global _autopilot_started
    if _autopilot_started or CLOUD_MODE or not is_aligner_ready():
        return
    _autopilot_started = True

    def _loop() -> None:
        time.sleep(7)
        while True:
            try:
                cfg = load_sep_config()
                if cfg.get("shop_autopilot", True) and is_cloud_sync_enabled():
                    with _req_lock:
                        items = _pull_requests_from_cloud(force=True)
                    has_pending = any(x.get("status") == "pending" for x in items)
                    if has_pending:
                        _process_requests_worker("")
            except Exception as exc:
                print(f"[ShopAutopilot Loop Warning]: {exc}", flush=True)
            time.sleep(180)  # Kiểm tra lại mỗi 3 phút

    threading.Thread(target=_loop, daemon=True).start()
