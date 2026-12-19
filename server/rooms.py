"""Quản lý Phòng hát Karaoke QR Sync (chia sẻ điều khiển & hàng chờ giữa TV/Laptop Host và Điện thoại Khách).
Hoạt động mượt trên cả bản Cloud HTTPS (Render) lẫn mạng LAN nội bộ trên máy Mac."""
from __future__ import annotations

import logging
import secrets
import socket
import threading
import time

_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
logger = logging.getLogger(__name__)
_ROOM_TTL_SEC = 6 * 3600
_GUEST_ACTIVE_SEC = 45.0
_MAX_ROOMS = 50
_MAX_COMMANDS = 80

_rooms_lock = threading.Lock()
_rooms: dict[str, dict] = {}


def _cleanup_expired_locked(now: float) -> None:
    stale = [code for code, r in _rooms.items() if (now - r["updated_at"]) > _ROOM_TTL_SEC]
    for c in stale:
        _rooms.pop(c, None)


def _gen_code_locked() -> str:
    for _ in range(30):
        code = "".join(secrets.choice(_ALPHABET) for _ in range(6))
        if code not in _rooms:
            return code
    return secrets.token_hex(3).upper()


def get_lan_ip() -> str:
    """Lấy IP LAN cục bộ của máy tính để điện thoại cùng Wi-Fi quét QR truy cập được khi chạy Local."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except Exception as exc:
        logger.debug("cannot detect LAN IP: %s", exc)
    finally:
        s.close()
    return ""


def is_valid_room_code(code: str) -> bool:
    c = (code or "").strip().upper()
    if len(c) != 6:
        return False
    with _rooms_lock:
        r = _rooms.get(c)
        if not r:
            return False
        if (time.time() - r["updated_at"]) > _ROOM_TTL_SEC:
            _rooms.pop(c, None)
            return False
        return True


def create_room(host_name: str = "Màn hình chính") -> dict:
    now = time.time()
    with _rooms_lock:
        _cleanup_expired_locked(now)
        if len(_rooms) >= _MAX_ROOMS:
            oldest = min(_rooms.items(), key=lambda kv: kv[1]["updated_at"])[0]
            _rooms.pop(oldest, None)
        code = _gen_code_locked()
        host_token = secrets.token_hex(16)
        _rooms[code] = {
            "code": code,
            "host_token": host_token,
            "host_name": (host_name or "Màn hình chính").strip()[:40],
            "created_at": now,
            "updated_at": now,
            "now_playing": None,
            "queue_preview": [],
            "cmd_seq": 0,
            "commands": [],
            "guests": {},
        }
    return {"code": code, "host_token": host_token, "lan_ip": get_lan_ip()}


def close_room(code: str, host_token: str) -> bool:
    c = (code or "").strip().upper()
    with _rooms_lock:
        r = _rooms.get(c)
        if not r or r["host_token"] != host_token:
            return False
        _rooms.pop(c, None)
        return True


def update_host_state(code: str, host_token: str, now_playing: dict | None, queue_preview: list[dict], since_cmd: int = 0) -> dict | None:
    c = (code or "").strip().upper()
    now = time.time()
    with _rooms_lock:
        r = _rooms.get(c)
        if not r or r["host_token"] != host_token:
            return None
        r["updated_at"] = now
        r["now_playing"] = now_playing
        r["queue_preview"] = (queue_preview or [])[:40]
        # Đếm số khách đang hoạt động trong 45s gần nhất
        active_guests = [
            g["name"]
            for g in r["guests"].values()
            if (now - g["last_seen"]) <= _GUEST_ACTIVE_SEC
        ]
        new_cmds = [cmd for cmd in r["commands"] if cmd["id"] > since_cmd]
        return {
            "code": c,
            "guest_count": len(active_guests),
            "guests": active_guests[:20],
            "cmd_seq": r["cmd_seq"],
            "commands": new_cmds,
        }


def get_guest_state(code: str, guest_id: str = "", guest_name: str = "") -> dict | None:
    c = (code or "").strip().upper()
    now = time.time()
    with _rooms_lock:
        r = _rooms.get(c)
        if not r:
            return None
        if (now - r["updated_at"]) > _ROOM_TTL_SEC:
            _rooms.pop(c, None)
            return None
        gid = (guest_id or "").strip()[:32]
        if gid:
            r["guests"][gid] = {
                "name": (guest_name or "Khách").strip()[:24] or "Khách",
                "last_seen": now,
            }
            # Dọn khách cũ > 10 phút
            if len(r["guests"]) > 40:
                r["guests"] = {k: v for k, v in r["guests"].items() if (now - v["last_seen"]) < 600}
        active_guests = [
            g["name"]
            for g in r["guests"].values()
            if (now - g["last_seen"]) <= _GUEST_ACTIVE_SEC
        ]
        return {
            "code": c,
            "host_name": r["host_name"],
            "now_playing": r["now_playing"],
            "queue_preview": r["queue_preview"],
            "guest_count": len(active_guests),
            "cmd_seq": r["cmd_seq"],
        }


_ALLOWED_ACTIONS = {
    "add_song",
    "play_pause",
    "next",
    "skip_intro",
    "toggle_vocal",
    "pitch_up",
    "pitch_down",
    "replay",
    "seek",
    "rap_assist",
    "react",
    "score_update",
}
_ALLOWED_GRADES = {"PERFECT", "GOOD", "OK", "MISS", ""}


def _clamp_int(val: object, lo: int, hi: int, default: int = 0) -> int:
    try:
        return max(lo, min(hi, int(round(float(val)))))  # type: ignore[arg-type]
    except Exception:
        return default


def push_guest_command(code: str, action: str, payload: dict | None = None, sender: str = "Khách") -> dict | None:
    c = (code or "").strip().upper()
    act = (action or "").strip().lower()
    if act not in _ALLOWED_ACTIONS:
        raise ValueError(f"Hành động không hợp lệ: {act}")
    clean_payload = payload if isinstance(payload, dict) else {}
    if act == "react":
        emoji = str(clean_payload.get("emoji") or "❤️").strip()[:8] or "❤️"
        text = str(clean_payload.get("text") or "").strip()[:48]
        clean_payload = {"emoji": emoji, "text": text}
    elif act == "score_update":
        grade = str(clean_payload.get("last_grade") or "").strip().upper()
        if grade not in _ALLOWED_GRADES:
            grade = ""
        clean_payload = {
            "guest_id": str(clean_payload.get("guest_id") or "").strip()[:32],
            "video_id": str(clean_payload.get("video_id") or "").strip()[:24],
            "score": _clamp_int(clean_payload.get("score"), 0, 100),
            "combo": _clamp_int(clean_payload.get("combo"), 0, 999),
            "max_combo": _clamp_int(clean_payload.get("max_combo"), 0, 999),
            "perfect_pct": _clamp_int(clean_payload.get("perfect_pct"), 0, 100),
            "good_pct": _clamp_int(clean_payload.get("good_pct"), 0, 100),
            "last_grade": grade,
            "active": bool(clean_payload.get("active", True)),
            "finished": bool(clean_payload.get("finished", False)),
        }
    now = time.time()
    with _rooms_lock:
        r = _rooms.get(c)
        if not r:
            return None
        r["updated_at"] = now
        r["cmd_seq"] += 1
        cmd = {
            "id": r["cmd_seq"],
            "action": act,
            "payload": clean_payload,
            "sender": (sender or "Khách").strip()[:24] or "Khách",
            "ts": round(now, 3),
        }
        r["commands"].append(cmd)
        if len(r["commands"]) > _MAX_COMMANDS:
            r["commands"] = r["commands"][-_MAX_COMMANDS:]
        return cmd
