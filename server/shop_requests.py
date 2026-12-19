from __future__ import annotations

import logging

import json
import threading
import time
from typing import Callable

import requests

from server.aligner import align_song_lyrics_sync, get_align_status, is_aligner_ready
from server.cloud_sync import (
    download_remote_bytes,
    ensure_song_audio_local,
    ensure_song_file_local,
    is_cloud_sync_enabled,
    upload_remote_bytes,
    upload_song_sync,
)
from server.config import CACHE_DIR, CLOUD_MODE, DISCORD_WEBHOOK_URL, jobs_status
from server.lyrics import preserve_original_lyrics
from server.separator import load_sep_config

logger = logging.getLogger(__name__)

_REMOTE_REQUESTS_PATH = "requests/align_requests.json"
_LOCAL_REQUESTS_FILE = CACHE_DIR / ".align_requests.json"

_req_lock = threading.Lock()
_process_lock = threading.Lock()
_last_pull_at = 0.0
_autopilot_started = False
_song_processor: Callable[[str, str, str, str, str], None] | None = None
_processing_state: dict = {
    "running": False,
    "kind": "",
    "current_video_id": "",
    "current_title": "",
    "index": 0,
    "total": 0,
    "message": "",
    "last_finished_title": "",
    "last_finished_at": 0.0,
}


def get_autopilot_progress() -> dict:
    """Trả tiến độ tức thời của Mac Autopilot từ RAM (0 request mạng) để UI hiện thanh tiến trình 2s/lần."""
    running = bool(_processing_state["running"])
    vid = str(_processing_state["current_video_id"] or "")
    kind = str(_processing_state["kind"] or "")
    msg = str(_processing_state["message"] or "")
    q_info = None

    if running and vid:
        if kind == "song":
            j = jobs_status.get(vid) or {}
            if j.get("message") and j.get("status") not in ("done", "error", "cancelled"):
                msg = str(j["message"])
            q_info = j.get("queue")
        else:
            a = get_align_status(vid) or {}
            if a.get("message") and a.get("status") == "aligning":
                msg = str(a["message"])

    items = _load_local_requests()
    pending_cnt = sum(1 for x in items if x.get("status") == "pending")
    return {
        "running": running,
        "kind": kind,
        "video_id": vid,
        "title": str(_processing_state["current_title"] or ""),
        "index": int(_processing_state["index"] or 0),
        "total": int(_processing_state["total"] or 0),
        "message": msg,
        "queue": q_info,
        "pending_count": pending_cnt,
        "last_finished_title": str(_processing_state["last_finished_title"] or ""),
        "last_finished_at": float(_processing_state["last_finished_at"] or 0.0),
    }


def register_song_processor(fn: Callable[[str, str, str, str, str], None]) -> None:
    """Đăng ký hàm process_song_pipeline từ app.py để Mac Autopilot tải & tách bài mới trọn gói."""
    global _song_processor
    _song_processor = fn


def _can_process_on_this_machine() -> bool:
    if CLOUD_MODE:
        return False
    return is_aligner_ready() or (_song_processor is not None)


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
        args=(_REMOTE_REQUESTS_PATH, payload, f"Update shop requests ({reason})"),
        daemon=True,
    ).start()


def send_discord_notification(
    title: str,
    artist: str,
    video_id: str,
    note: str = "",
    completed: bool = False,
    blocking: bool = False,
    kind: str = "align",
    url: str = "",
) -> tuple[bool, str]:
    """Gửi thông báo đẹp qua Discord Webhook (hỗ trợ cả 'align' làm lời lẫn 'song' tách bài mới)."""
    webhook_url = DISCORD_WEBHOOK_URL
    if not webhook_url:
        return False, "Chưa cấu hình DISCORD_WEBHOOK_URL."

    is_song = kind == "song"

    def _post() -> tuple[bool, str]:
        try:
            if completed:
                embed = {
                    "title": "✅ Chủ shop đã tách xong bài mới!" if is_song else "✅ Chủ shop đã làm xong lời chạy chữ!",
                    "description": f"**{title}** — {artist}",
                    "color": 0x10B981,
                    "fields": [
                        {
                            "name": "Trạng thái",
                            "value": (
                                "Đã tải nhạc, tách beat AI + lời chạy từng chữ & đẩy lên Cloud — mở điện thoại hát ngay thôi! 🎤"
                                if is_song
                                else "Đã đồng bộ Word-by-Word lên Cloud — mở hát ngay thôi! 🎤"
                            ),
                            "inline": False,
                        },
                    ],
                    "footer": {"text": f"Karaoke Studio Autopilot • {video_id}"},
                }
            else:
                fields = [
                    {"name": "🎵 Bài hát", "value": f"**{title}**", "inline": True},
                    {"name": "👤 Ca sĩ", "value": artist or "YouTube", "inline": True},
                ]
                if is_song and url:
                    fields.append({"name": "🔗 Link", "value": url, "inline": False})
                if note.strip():
                    fields.append({"name": "💬 Lời nhắn của khách", "value": note.strip()[:300], "inline": False})
                fields.append({
                    "name": "🤖 Xử lý",
                    "value": (
                        "Đã xếp hàng chờ máy Mac Autopilot tải bằng IP nhà + tách GPU M1 + căn lời từng chữ!"
                        if is_song
                        else "Đã xếp hàng chờ máy Mac Autopilot tự chạy AI `MMS_FA` khi mở app!"
                    ),
                    "inline": False,
                })
                embed = {
                    "title": (
                        "💿 Khách nhờ chủ shop tải & tách bài mới!"
                        if is_song
                        else "🎤 Không thấy chạy chữ rồi kìa — Khách nhắc chủ shop!"
                    ),
                    "color": 0x8B5CF6 if is_song else 0xFA2D48,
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
                logger.info(f"[Discord Webhook OK] {kind}:{video_id} (HTTP {resp.status_code})")
                return True, f"HTTP {resp.status_code}"
            err_msg = f"Discord trả HTTP {resp.status_code}: {resp.text[:160]}"
            logger.warning(f"[Discord Webhook Error] {err_msg}")
            return False, err_msg
        except Exception as exc:
            logger.warning(f"[Discord Webhook Warning]: {exc}")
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
    if pending and cfg.get("shop_autopilot", True) and _can_process_on_this_machine() and not _processing_state["running"]:
        threading.Thread(target=_process_requests_worker, args=("",), daemon=True).start()
    return {
        "requests": items,
        "pending_count": len(pending),
        "autopilot_enabled": bool(cfg.get("shop_autopilot", True)),
        "can_process_local": _can_process_on_this_machine(),
        "discord_configured": bool(DISCORD_WEBHOOK_URL),
        "processing": get_autopilot_progress(),
    }


def submit_shop_request(
    video_id: str,
    title: str,
    artist: str,
    note: str = "",
    kind: str = "align",
    url: str = "",
) -> dict:
    now = round(time.time(), 3)
    norm_kind = "song" if str(kind).strip().lower() == "song" else "align"
    clean_note = (note or "").strip()[:300]
    clean_url = (url or "").strip() or f"https://www.youtube.com/watch?v={video_id}"

    with _req_lock:
        items = _pull_requests_from_cloud(force=True)
        existing = next((x for x in items if x.get("video_id") == video_id), None)
        if existing:
            existing["title"] = title or existing.get("title") or video_id
            existing["artist"] = artist or existing.get("artist") or "YouTube"
            existing["kind"] = norm_kind
            existing["url"] = clean_url
            if clean_note:
                existing["note"] = clean_note
            existing["requested_at"] = now
            existing["status"] = "pending"
            existing["error"] = ""
            entry = existing
        else:
            entry = {
                "video_id": video_id,
                "kind": norm_kind,
                "url": clean_url,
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
        _push_requests_to_cloud(items, f"add {norm_kind}:{video_id}")

    discord_ok, discord_msg = send_discord_notification(
        entry["title"],
        entry["artist"],
        video_id,
        clean_note,
        completed=False,
        blocking=True,
        kind=norm_kind,
        url=clean_url,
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
    if not _can_process_on_this_machine():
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
        _processing_state["total"] = len(targets)
        for idx, req in enumerate(targets, start=1):
            vid = str(req.get("video_id") or "").strip()
            if not vid:
                continue
            req_kind = "song" if req.get("kind") == "song" else "align"
            title = str(req.get("title") or vid)
            artist = str(req.get("artist") or "YouTube")
            url = str(req.get("url") or f"https://www.youtube.com/watch?v={vid}")

            _processing_state["index"] = idx
            _processing_state["kind"] = req_kind
            _processing_state["current_video_id"] = vid
            _processing_state["current_title"] = title
            _processing_state["message"] = (
                f"💿 ({idx}/{len(targets)}) Đang tải & tách bài mới '{title}'..."
                if req_kind == "song"
                else f"✨ ({idx}/{len(targets)}) Đang căn lời từng chữ cho '{title}'..."
            )
            logger.info(f"[ShopAutopilot] Processing ({idx}/{len(targets)}) {req_kind}:{vid} ({title})...")

            try:
                song_dir = CACHE_DIR / vid
                meta_file = song_dir / "meta.json"

                if req_kind == "song":
                    if _song_processor is None:
                        raise RuntimeError("Chưa đăng ký bộ xử lý tải & tách nhạc trên máy chủ.")
                    if not meta_file.exists():
                        _song_processor(vid, url, title if title != vid else "", artist if artist != "YouTube" else "", "local")
                    if not meta_file.exists():
                        st_err = (jobs_status.get(vid) or {}).get("message") or "Tách bài mới thất bại."
                        raise RuntimeError(st_err)
                    meta = json.loads(meta_file.read_text(encoding="utf-8"))
                    title = str(meta.get("title") or title)
                    artist = str(meta.get("artist") or artist)
                    meta["updated_at"] = round(time.time(), 3)
                    meta_file.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
                    # Đồng bộ đồng bộ (sync) để khi Discord báo xong là Cloud đã có ngay bài để hát!
                    _processing_state["message"] = f"☁️ Đang đồng bộ '{title}' lên kho Hugging Face..."
                    upload_song_sync(vid, "shop-song-autopilot")
                else:
                    if not is_aligner_ready():
                        raise RuntimeError("Máy này chưa cài torchaudio (MMS_FA).")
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

                    preserve_original_lyrics(meta)
                    meta["ttml"] = ttml_out
                    meta["updated_at"] = round(time.time(), 3)
                    meta_file.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
                    upload_song_sync(vid, "shop-auto-align")

                with _req_lock:
                    cur_items = _load_local_requests()
                    for item in cur_items:
                        if item.get("video_id") == vid:
                            item["title"] = title
                            item["artist"] = artist
                            item["status"] = "done"
                            item["completed_at"] = round(time.time(), 3)
                            item["error"] = ""
                    _push_requests_to_cloud(cur_items, f"done {req_kind}:{vid}")

                send_discord_notification(title, artist, vid, completed=True, blocking=True, kind=req_kind, url=url)
                _processing_state["last_finished_title"] = title
                _processing_state["last_finished_at"] = round(time.time(), 3)
                logger.info(f"[ShopAutopilot] Done {req_kind}:{vid} ({title})!")
            except Exception as exc:
                logger.warning(f"[ShopAutopilot Error] {req_kind}:{vid}: {exc}")
                with _req_lock:
                    cur_items = _load_local_requests()
                    for item in cur_items:
                        if item.get("video_id") == vid:
                            item["status"] = "error"
                            item["error"] = str(exc)[:200]
                    _push_requests_to_cloud(cur_items, f"error {req_kind}:{vid}")
    finally:
        _processing_state["running"] = False
        _processing_state["kind"] = ""
        _processing_state["current_video_id"] = ""
        _processing_state["current_title"] = ""
        _processing_state["index"] = 0
        _processing_state["total"] = 0
        _processing_state["message"] = ""
        _process_lock.release()


def trigger_shop_requests_processing(target_video_id: str = "") -> dict:
    if not _can_process_on_this_machine():
        return {"started": False, "message": "Chỉ máy Mac cục bộ mới xử lý trực tiếp yêu cầu được."}
    if _processing_state["running"]:
        return {"started": False, "message": _processing_state["message"] or "Đang xử lý yêu cầu khác..."}
    threading.Thread(target=_process_requests_worker, args=(target_video_id,), daemon=True).start()
    return {"started": True, "message": "Đã bắt đầu xử lý yêu cầu trên máy Mac!"}


def start_shop_autopilot_loop() -> None:
    """Trên máy Mac (không phải Cloud Mode), tự động kiểm tra mỗi 15 giây & xử lý yêu cầu làm bài / làm lời."""
    global _autopilot_started
    if _autopilot_started or not _can_process_on_this_machine():
        return
    _autopilot_started = True

    def _loop() -> None:
        time.sleep(3)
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
                logger.warning(f"[ShopAutopilot Loop Warning]: {exc}")
            time.sleep(15)

    threading.Thread(target=_loop, daemon=True).start()
