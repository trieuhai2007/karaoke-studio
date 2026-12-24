from __future__ import annotations

import hashlib
import hmac
import threading
import time
from collections import defaultdict

from fastapi import Request

from server.config import AUTH_SALT, CLOUD_MODE, KARAOKE_PIN

SESSION_COOKIE_NAME = "karaoke_session"
SESSION_MAX_AGE_SECONDS = 30 * 24 * 3600  # 30 ngày

_RATE_LIMIT_WINDOW_SEC = 300  # 5 phút
_RATE_LIMIT_MAX_FAILS = 10
_rate_lock = threading.Lock()
_failed_attempts: dict[str, list[float]] = defaultdict(list)


def is_pin_required() -> bool:
    """Đã bỏ khóa mã PIN phòng theo yêu cầu — truy cập thẳng không cần nhập PIN."""
    return False


def is_admin_pin_required() -> bool:
    """Chỉ bật khóa cho các route quản trị/xóa dữ liệu khi chạy Cloud (CLOUD_MODE=1) và có đặt KARAOKE_PIN."""
    return bool(CLOUD_MODE and KARAOKE_PIN)


def verify_admin_pin(candidate: str) -> bool:
    if not is_admin_pin_required():
        return True
    return hmac.compare_digest((candidate or "").strip(), KARAOKE_PIN)


def is_admin_authenticated(request: Request) -> bool:
    if not is_admin_pin_required():
        return True
    header_pin = (request.headers.get("x-admin-pin") or "").strip()
    if header_pin and hmac.compare_digest(header_pin, KARAOKE_PIN):
        return True
    auth_hdr = (request.headers.get("authorization") or "").strip()
    if auth_hdr.lower().startswith("bearer "):
        token = auth_hdr[7:].strip()
        if token and hmac.compare_digest(token, KARAOKE_PIN):
            return True
    cookie_val = (request.cookies.get(SESSION_COOKIE_NAME) or "").strip()
    if not cookie_val:
        return False
    expected = _compute_session_token(KARAOKE_PIN)
    return hmac.compare_digest(cookie_val, expected)


def _compute_session_token(pin: str) -> str:
    key = f"{AUTH_SALT}:{pin}".encode("utf-8")
    return hmac.new(key, b"karaoke-studio-authenticated-session", hashlib.sha256).hexdigest()


def verify_pin(candidate: str) -> bool:
    if not is_pin_required():
        return True
    return hmac.compare_digest((candidate or "").strip(), KARAOKE_PIN)


def make_session_token() -> str:
    return _compute_session_token(KARAOKE_PIN)


def is_request_authenticated(request: Request) -> bool:
    if not is_pin_required():
        return True
    cookie_val = (request.cookies.get(SESSION_COOKIE_NAME) or "").strip()
    if not cookie_val:
        return False
    expected = _compute_session_token(KARAOKE_PIN)
    return hmac.compare_digest(cookie_val, expected)


def get_client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    if fwd:
        return fwd.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def check_rate_limited(ip: str) -> tuple[bool, int]:
    now = time.time()
    with _rate_lock:
        recent = [t for t in _failed_attempts[ip] if now - t < _RATE_LIMIT_WINDOW_SEC]
        _failed_attempts[ip] = recent
        if len(recent) >= _RATE_LIMIT_MAX_FAILS:
            retry_after = int(max(1, _RATE_LIMIT_WINDOW_SEC - (now - recent[0])))
            return True, retry_after
        return False, 0


def record_failed_attempt(ip: str) -> None:
    now = time.time()
    with _rate_lock:
        _failed_attempts[ip].append(now)


def clear_failed_attempts(ip: str) -> None:
    with _rate_lock:
        _failed_attempts.pop(ip, None)
