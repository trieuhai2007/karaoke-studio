from __future__ import annotations

import base64
import logging
import os
import re
import threading
from pathlib import Path
from dotenv import load_dotenv

from server.jobs import JobStore

logger = logging.getLogger(__name__)

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent.parent
CLOUD_MODE = os.getenv("CLOUD_MODE", "0").strip().lower() in ("1", "true", "yes", "on")
KARAOKE_PIN = os.getenv("KARAOKE_PIN", "").strip()
AUTH_SALT = os.getenv("KARAOKE_AUTH_SALT", "karaoke-studio-v1").strip()

CACHE_DIR = Path(os.getenv("KARAOKE_CACHE_DIR", str(BASE_DIR / "songs_cache"))).resolve()
STATIC_DIR = BASE_DIR / "static"
THUMBS_DIR = CACHE_DIR / "_thumbs"
SEP_CFG_FILE = BASE_DIR / "separator_config.json"
COOKIE_FILE = BASE_DIR / "cookies.txt"

CACHE_DIR.mkdir(parents=True, exist_ok=True)
STATIC_DIR.mkdir(exist_ok=True)
THUMBS_DIR.mkdir(parents=True, exist_ok=True)

# Hỗ trợ nạp cookies.txt an toàn qua biến môi trường bí mật (Hugging Face Secrets) thay vì commit file
_COOKIES_B64 = os.getenv("YOUTUBE_COOKIES_B64", "").strip()
if _COOKIES_B64:
    try:
        decoded_cookies = base64.b64decode(_COOKIES_B64).decode("utf-8")
        if decoded_cookies.strip():
            runtime_cookie = Path("/tmp/karaoke_yt_cookies.txt") if CLOUD_MODE else COOKIE_FILE
            runtime_cookie.write_text(decoded_cookies, encoding="utf-8")
            COOKIE_FILE = runtime_cookie
    except Exception as _ce:
        logger.warning("[Cookies B64 Warning]: %s", _ce)

MVSEP_API_KEY = os.getenv("MVSEP_API_KEY", "").strip()
if not MVSEP_API_KEY:
    _mvsep_key_file = CACHE_DIR / ".mvsep_key"
    if _mvsep_key_file.is_file():
        try:
            MVSEP_API_KEY = _mvsep_key_file.read_text(encoding="utf-8").strip()
        except OSError:
            pass


def get_mvsep_api_key() -> str:
    """Return active MVSep API key (env or local .mvsep_key saved from onboarding wizard)."""
    val = os.getenv("MVSEP_API_KEY", "").strip()
    if val:
        return val
    return MVSEP_API_KEY
HF_TOKEN = os.getenv("HF_TOKEN", "").strip()
HF_DATASET_REPO = os.getenv("HF_DATASET_REPO", "").strip()
# Zunni Music (kho nhạc original.mp3 tách biệt ở tài khoản/dataset HF Private riêng — không chứa cookies)
MUSIC_HF_TOKEN = os.getenv("MUSIC_HF_TOKEN", "").strip()
MUSIC_HF_DATASET_REPO = os.getenv("MUSIC_HF_DATASET_REPO", "").strip()
SHARED_GATEWAY_URL = os.getenv("SHARED_GATEWAY_URL", "https://karaoke-media-gateway.karaohyeah.workers.dev").strip().rstrip("/")
DISCORD_WEBHOOK_URL = os.getenv("DISCORD_WEBHOOK_URL", "").strip()
KEEP_ALIVE_URL = os.getenv("KEEP_ALIVE_URL", "").strip()
try:
    KEEP_ALIVE_INTERVAL_SEC = int(os.getenv("KEEP_ALIVE_INTERVAL_SEC", "600") or 600)
except ValueError:
    logger.warning("Invalid KEEP_ALIVE_INTERVAL_SEC; using 600 seconds")
    KEEP_ALIVE_INTERVAL_SEC = 600

_ALLOWED_COOKIE_BROWSERS = ("", "chrome", "safari", "edge", "firefox", "brave")
_COOKIES_BROWSER_FILE = CACHE_DIR / ".yt_cookies_browser"


def get_cookies_browser() -> str:
    if _COOKIES_BROWSER_FILE.is_file():
        try:
            val = _COOKIES_BROWSER_FILE.read_text(encoding="utf-8").strip().lower()
            if val in _ALLOWED_COOKIE_BROWSERS:
                return val
        except OSError:
            pass
    return ""


def set_cookies_browser(browser: str) -> str:
    clean = str(browser or "").strip().lower()
    if clean not in _ALLOWED_COOKIE_BROWSERS:
        raise ValueError(f"Trình duyệt không được hỗ trợ: {clean}")
    if clean:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        _COOKIES_BROWSER_FILE.write_text(clean, encoding="utf-8")
        YDL_BASE_OPTS["cookiesfrombrowser"] = (clean,)
    else:
        _COOKIES_BROWSER_FILE.unlink(missing_ok=True)
        YDL_BASE_OPTS.pop("cookiesfrombrowser", None)
    return clean


_initial_cookie_browser = get_cookies_browser()

YDL_BASE_OPTS: dict = {
    "quiet": True,
    "no_warnings": True,
    "js_runtimes": {"deno": {"path": None}, "node": {"path": None}},
    "remote_components": ["ejs:github"],
    "retries": 4,
    "fragment_retries": 4,
    "extractor_retries": 2,
    "concurrent_fragment_downloads": 1,
    **({"cookiefile": str(COOKIE_FILE)} if COOKIE_FILE.exists() else {}),
    **({"cookiesfrombrowser": (_initial_cookie_browser,)} if (_initial_cookie_browser and not COOKIE_FILE.exists()) else {}),
}


def build_ydl_download_attempts(common_opts: dict) -> list[dict]:
    """Tạo chuỗi 4 tầng tải YouTube ĐỘC LẬP từng player_client (tránh trộn ios/web làm 403/404/part-Frag):
    1) Mặc định sạch của yt-dlp mới nhất (tv_samsung + visionos, không cookies)
    2) visionos độc lập (không cookies, không cần JS, lấy chuẩn Opus 251 HTTPS)
    3) android_vr độc lập (không cookies, audio HTTP trực tiếp)
    4) Mặc định có cookies (nếu có cookies.txt) cho bài giới hạn độ tuổi / yêu cầu đăng nhập."""
    no_cookie_base = {k: v for k, v in YDL_BASE_OPTS.items() if k not in ("cookiefile", "extractor_args")}
    attempts: list[dict] = []
    if YDL_BASE_OPTS.get("cookiefile"):
        with_cookie_base = {k: v for k, v in YDL_BASE_OPTS.items() if k != "extractor_args"}
        attempts.append({**with_cookie_base, "extractor_args": {"youtube": {"player_client": ["web_music"]}}, **common_opts})
        attempts.append({**with_cookie_base, **common_opts})
    attempts.extend([
        {**no_cookie_base, **common_opts},
        {**no_cookie_base, "extractor_args": {"youtube": {"player_client": ["visionos"]}}, **common_opts},
        {**no_cookie_base, "extractor_args": {"youtube": {"player_client": ["android_vr"]}}, **common_opts},
    ])
    return attempts


def apply_runtime_cookies(cookies_text: str) -> Path:
    """Ghi và áp dụng ngay cookies.txt mới vào YDL_BASE_OPTS mà không cần khởi động lại server."""
    global COOKIE_FILE
    target = Path("/tmp/karaoke_yt_cookies.txt") if CLOUD_MODE else (BASE_DIR / "cookies.txt")
    target.write_text(cookies_text, encoding="utf-8")
    COOKIE_FILE = target
    YDL_BASE_OPTS["cookiefile"] = str(target)
    return target

AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".flac", ".ogg", ".aac", ".webm", ".opus"}

local_lock = threading.Lock()
mvsep_lock = threading.Lock()
jobs_status: dict[str, dict] = JobStore(CACHE_DIR / ".jobs_status.json")
cancelled_jobs: set[str] = set()


class JobCancelledError(Exception):
    """Raised when a user cancels an in-progress separation/download job."""


class MVSepQuotaError(Exception):
    """Raised when MVSep API returns quota/limit exceeded error."""


def check_cancelled(video_id: str) -> None:
    if video_id in cancelled_jobs:
        raise JobCancelledError("Tác vụ đã bị người dùng hủy.")

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def validate_video_id(video_id: str) -> str:
    """Validate video_id to prevent path traversal."""
    vid = (video_id or "").strip()
    if not vid or not _SAFE_ID_RE.match(vid) or vid.startswith("_"):
        raise ValueError(f"ID bài hát không hợp lệ: {video_id!r}")
    return vid


def extract_video_id_from_url(url: str) -> str | None:
    """Trích xuất nhanh video_id từ link YouTube / YouTube Music bằng regex."""
    patterns = [
        r"(?:v=|\/)([0-9A-Za-z_-]{11})(?:[&?\/#]|$)",
        r"youtu\.be\/([0-9A-Za-z_-]{11})",
        r"shorts\/([0-9A-Za-z_-]{11})",
    ]
    for pattern in patterns:
        match = re.search(pattern, url)
        if match:
            return match.group(1)
    return None
