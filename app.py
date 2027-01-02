from __future__ import annotations

import concurrent.futures
from contextlib import asynccontextmanager
import datetime
import json
import os
import re
import shutil
import signal
import threading
import time
from pathlib import Path

from server.logging_setup import get_logger, setup_logging

setup_logging()
log = get_logger("app")

import requests
import yt_dlp
from fastapi import (
    BackgroundTasks,
    FastAPI,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
)
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from server.aligner import (
    align_song_lyrics_sync,
    get_align_status,
    is_aligner_ready,
    run_auto_align_job,
)
from server.audio_utils import (
    compress_song_dir_audio,
    encode_audio_to_mp3,
    find_downloaded_raw_audio,
    get_system_health,
    normalize_audio_loudness,
    start_ytdlp_update,
    verify_and_align_instrumental,
)
from server.cloud_sync import (
    delete_song_async,
    delete_songs_batch_async,
    delete_songs_batch_sync,
    ensure_song_audio_local,
    ensure_song_file_local,
    start_periodic_cloud_sync_loop,
    sync_metadata_async,
    sync_metadata_from_cloud,
    upload_cookies_to_cloud,
    upload_meta_batch_async,
    upload_song_async,
)
from server.admin_tools import clean_song_title_pro, detect_song_category, scan_admin_library
from server.rap_detector import detect_rap_sections
from server.auth import (
    SESSION_COOKIE_NAME,
    SESSION_MAX_AGE_SECONDS,
    check_rate_limited,
    clear_failed_attempts,
    get_client_ip,
    is_admin_authenticated,
    is_admin_pin_required,
    is_pin_required,
    is_request_authenticated,
    make_session_token,
    record_failed_attempt,
    verify_pin,
)
from server.config import (
    AUDIO_EXTS,
    BASE_DIR,
    CACHE_DIR,
    CLOUD_MODE,
    COOKIE_FILE,
    KEEP_ALIVE_INTERVAL_SEC,
    KEEP_ALIVE_URL,
    JobCancelledError,
    STATIC_DIR,
    THUMBS_DIR,
    SHARED_GATEWAY_URL,
    YDL_BASE_OPTS,
    apply_runtime_cookies,
    build_ydl_download_attempts,
    cancelled_jobs,
    check_cancelled,
    extract_video_id_from_url,
    get_cookies_browser,
    jobs_status,
    set_cookies_browser,
    validate_video_id,
)
from server.library import (
    _normalize_search_text,
    cleanup_redundant_original,
    enrich_meta_urls,
    ensure_song_thumbnail,
    get_cache_size_bytes,
    inspect_song_dir,
    iter_song_dirs,
    normalize_single_dir,
    recover_single_song_dir,
    reseparate_song_pipeline,
    save_artwork_bytes,
    save_artwork_from_url,
    save_imported_audio,
    search_local_library,
)
from server.library_index import (
    get_library_payload,
    get_library_search_entries,
    query_library_payload,
    warm_library_index_async,
)
from server.lyrics import (
    clean_song_title,
    extract_ttml_from_input,
    fetch_all_lyrics_candidates,
    fetch_lyrics_with_meta,
    is_ttml_content,
    preserve_original_lyrics,
    romanize_lines_list,
    ttml_has_word_spans,
)
from server.separator import (
    cleanup_unused_models,
    ensure_client_onnx_model_file,
    get_client_onnx_model_info,
    get_local_ai_status,
    load_sep_config,
    run_separation,
    save_sep_config,
    start_local_ai_install,
)
from server.kaggle_runner import (
    get_kaggle_kernel_live_status,
    load_kaggle_config,
    maybe_auto_trigger_kaggle,
    save_kaggle_config,
    trigger_kaggle_gpu_run,
)
from server.playlist_import import (
    build_existing_title_map,
    enqueue_kaggle_batch_items,
    is_song_duplicate_in_index,
    list_kaggle_batch_queue,
    remove_kaggle_batch_item,
    resolve_batch_input_text,
)
from server.rooms import (
    close_room,
    create_room,
    get_guest_state,
    is_valid_room_code,
    push_guest_command,
    update_host_state,
)
from server.playlists import (
    create_or_rename_playlist,
    delete_playlist,
    get_playlists_and_history,
    record_play_history,
    remove_songs_from_playlists_and_history,
    update_playlist_song,
)
from server.shop_requests import (
    delete_shop_request,
    get_autopilot_progress,
    list_shop_requests,
    register_song_processor,
    send_discord_notification,
    start_shop_autopilot_loop,
    submit_shop_request,
    trigger_shop_requests_processing,
)
from server.jp_romanizer import fetch_or_build_japanese_romanization
from server.ytmusic import (
    fetch_explore_audio_tracks,
    find_official_instrumental_candidates,
    is_vietnamese_song,
    search_songs_audio_first,
)

@asynccontextmanager
async def _lifespan(_app: FastAPI):
    """Khởi động đồng bộ 2 chiều từ HF Private Dataset (lúc mở app + định kỳ mỗi 2 phút) & vòng lặp Mac Autopilot."""
    register_song_processor(process_song_pipeline)
    sync_metadata_async()
    warm_library_index_async()
    start_periodic_cloud_sync_loop(interval_sec=120)
    start_shop_autopilot_loop()
    _start_keep_alive_loop()
    _prewarm_recent_audio_async()
    yield


app = FastAPI(title="Karaoke Studio Server", lifespan=_lifespan)


class _TextOnlyGZipMiddleware:
    """Nén GZip cho HTML/JS/CSS/JSON (~75% nhẹ hơn) và bỏ qua file nhị phân MP3/JPEG/ONNX để tiết kiệm CPU."""

    _SKIP_PREFIXES = ("/cache/", "/api/thumb/", "/api/client-ai/model/")

    def __init__(self, app_inner, minimum_size: int = 800):
        self.app_inner = app_inner
        self.gzip_app = GZipMiddleware(app_inner, minimum_size=minimum_size)

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http":
            path = scope.get("path") or ""
            if any(path.startswith(p) for p in self._SKIP_PREFIXES):
                await self.app_inner(scope, receive, send)
                return
            await self.gzip_app(scope, receive, send)
            return
        await self.app_inner(scope, receive, send)


app.add_middleware(_TextOnlyGZipMiddleware, minimum_size=800)

_PUBLIC_API_PREFIXES = (
    "/api/auth/",
    "/api/healthz",
)
_ROOM_GUEST_SAFE_GET = ("/api/library", "/api/search", "/api/explore", "/api/thumb/", "/api/rooms/", "/api/songs/")


@app.middleware("http")
async def static_no_stale_cache_middleware(request: Request, call_next):
    """Đảm bảo trình duyệt (đặc biệt Safari/Mobile Remote) luôn kiểm tra bản JS/CSS mới nhất, không bị kẹt cache cũ."""
    response = await call_next(request)
    p = request.url.path or ""
    if p.startswith("/static/") and (p.endswith(".js") or p.endswith(".css")):
        response.headers["Cache-Control"] = "no-cache, must-revalidate"
    return response


_ADMIN_PROTECTED_EXACT = {
    ("POST", "/api/library/normalize"),
    ("POST", "/api/library/recover"),
    ("POST", "/api/system/cookies"),
    ("POST", "/api/system/cleanup-storage"),
    ("POST", "/api/cache/clean"),
    ("POST", "/api/batch-queue/import"),
}


def _is_destructive_admin_route(method: str, path: str) -> bool:
    m = method.upper()
    if (m, path) in _ADMIN_PROTECTED_EXACT:
        return True
    if m in ("POST", "DELETE", "PUT") and path.startswith("/api/admin/"):
        return True
    if m == "DELETE" and (
        path.startswith("/api/library/")
        or path.startswith("/api/shop-requests/")
        or path.startswith("/api/batch-queue/")
    ):
        return True
    return False


@app.middleware("http")
async def cloud_pin_auth_middleware(request: Request, call_next):
    """Khóa các route quản trị/xóa dữ liệu khi chạy Cloud có KARAOKE_PIN (hoặc toàn bộ nếu bật is_pin_required()).
    Khách quét QR & dùng app bình thường vẫn đi thẳng 0 ma sát."""
    path = request.url.path or "/"
    method = request.method.upper()
    if is_admin_pin_required() and _is_destructive_admin_route(method, path):
        if not is_admin_authenticated(request):
            return JSONResponse(
                status_code=401,
                content={"detail": "Cần mã PIN quản trị để thực hiện thao tác này trên Cloud.", "admin_pin_required": True},
            )
    if is_pin_required():
        is_protected = path.startswith("/api/") or path.startswith("/cache/")
        if is_protected and not any(path.startswith(p) for p in _PUBLIC_API_PREFIXES):
            if not is_request_authenticated(request):
                room_code = (request.headers.get("x-room-code") or request.query_params.get("room") or "").strip().upper()
                guest_allowed = False
                if room_code and is_valid_room_code(room_code):
                    if method == "GET" and any(path.startswith(p) for p in _ROOM_GUEST_SAFE_GET):
                        guest_allowed = True
                    elif method == "POST" and path == f"/api/rooms/{room_code}/command":
                        guest_allowed = True
                if not guest_allowed:
                    return JSONResponse(
                        status_code=401,
                        content={"detail": "Vui lòng nhập mã PIN để sử dụng Karaoke Studio.", "pin_required": True},
                    )
    return await call_next(request)


_vocal_prewarm_lock = threading.Lock()
_vocal_prewarm_inflight: set[str] = set()
_cache_fetch_lock = threading.Lock()
_cache_fetch_stats: dict = {"count": 0, "total_ms": 0.0, "last_ms": None, "last_file": ""}
_recent_prewarm_started = False


def _start_keep_alive_loop() -> None:
    """Optional opt-in keep-alive ping: only runs when KEEP_ALIVE_URL is explicitly set.
    Do NOT fall back to RENDER_EXTERNAL_URL (Render sets it automatically, which would prevent free-tier sleep)."""
    if not CLOUD_MODE:
        return
    target = KEEP_ALIVE_URL
    if not target:
        return
    url = target.rstrip("/") + "/api/healthz"
    interval = max(60, int(KEEP_ALIVE_INTERVAL_SEC or 600))

    def _loop() -> None:
        while True:
            time.sleep(interval)
            try:
                with requests.get(url, timeout=15):
                    pass
            except Exception as exc:
                log.debug("keep-alive ping failed: %s", exc)

    threading.Thread(target=_loop, daemon=True, name="keep-alive").start()
    log.info("keep-alive loop started: %s every %ds", url, interval)


def _prewarm_guide_track_async(vid: str) -> None:
    """Kéo trước vocals.mp3 (hoặc original.mp3 với bài Official Inst) từ HF về đĩa cục bộ server
    ngay khi khách bắt đầu phát instrumental.mp3 -> bấm Nhắc giọng trên bản Cloud sẽ không bị chờ HF."""
    song_dir = CACHE_DIR / vid
    meta_file = song_dir / "meta.json"
    candidate = "vocals.mp3"
    try:
        if meta_file.exists():
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            if not meta.get("vocals_url") and meta.get("original_url"):
                candidate = "original.mp3"
            elif not meta.get("vocals_url"):
                return
    except Exception:
        pass
    if (song_dir / candidate).exists():
        return
    key = f"{vid}/{candidate}"
    with _vocal_prewarm_lock:
        if key in _vocal_prewarm_inflight:
            return
        _vocal_prewarm_inflight.add(key)

    def _worker():
        try:
            ensure_song_file_local(vid, candidate)
        except Exception:
            pass
        finally:
            with _vocal_prewarm_lock:
                _vocal_prewarm_inflight.discard(key)

    threading.Thread(target=_worker, daemon=True, name=f"prewarm-{vid}").start()


def _prewarm_recent_audio_async(delay_sec: float = 15.0) -> None:
    """On cloud startup, fetch audio for the last played song so the next play can start faster."""
    global _recent_prewarm_started
    if _recent_prewarm_started or not CLOUD_MODE:
        return
    _recent_prewarm_started = True

    def _worker() -> None:
        try:
            from server.cloud_sync import is_cloud_sync_enabled
            if not is_cloud_sync_enabled():
                return
            time.sleep(max(0.0, float(delay_sec)))
            history = get_playlists_and_history().get("history") or []
            for entry in history:
                vid = str(entry.get("video_id") or "")
                if not vid:
                    continue
                started = time.monotonic()
                ensure_song_audio_local(vid, include_vocals=False)
                if not (CACHE_DIR / vid / "meta.json").exists():
                    continue
                _prewarm_guide_track_async(vid)
                log.info(
                    "recent audio prewarm: %s elapsed_ms=%d",
                    vid,
                    int((time.monotonic() - started) * 1000),
                )
                break
        except Exception as exc:
            log.debug("recent audio prewarm failed: %s", exc)

    threading.Thread(target=_worker, daemon=True, name="prewarm-recent").start()


@app.get("/cache/{video_id}/{filename}")
def serve_cached_song_file(video_id: str, filename: str):
    """Phục vụ file audio/ảnh của bài hát kèm tự tải theo yêu cầu (Lazy Sync) từ HF Private Dataset."""
    started = time.monotonic()
    vid = _require_safe_id(video_id)
    safe_name = Path(filename).name
    if safe_name != filename or safe_name.startswith("."):
        raise HTTPException(status_code=400, detail="Tên file không hợp lệ.")
    target = CACHE_DIR / vid / safe_name
    needed_fetch = not target.exists()
    if needed_fetch and safe_name == "instrumental.mp3":
        # Start fetching the guide track now, in parallel with the instrumental download.
        _prewarm_guide_track_async(vid)
    if needed_fetch:
        fetched = ensure_song_file_local(vid, safe_name)
        if fetched and fetched.exists():
            target = fetched
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Không tìm thấy file trong cache.")
    if safe_name == "instrumental.mp3":
        _prewarm_guide_track_async(vid)
    elapsed_ms = int((time.monotonic() - started) * 1000)
    if needed_fetch:
        with _cache_fetch_lock:
            _cache_fetch_stats["count"] = int(_cache_fetch_stats.get("count") or 0) + 1
            _cache_fetch_stats["total_ms"] = round(float(_cache_fetch_stats.get("total_ms") or 0.0) + elapsed_ms, 1)
            _cache_fetch_stats["last_ms"] = elapsed_ms
            _cache_fetch_stats["last_file"] = f"{vid}/{safe_name}"
    if needed_fetch or elapsed_ms >= 300:
        log.info("[Cache] %s/%s fetched=%s elapsed_ms=%d", vid, safe_name, needed_fetch, elapsed_ms)
    return FileResponse(
        str(target),
        headers={"Cache-Control": "private, max-age=604800"},
    )


app.mount("/cache", StaticFiles(directory=str(CACHE_DIR)), name="cache")
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

_ACTIVE_JOB_STATES = ("starting", "downloading", "fetching_lyrics", "queued", "uploading", "separating", "saving")


def _require_safe_id(video_id: str) -> str:
    try:
        return validate_video_id(video_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# ================= MODELS =================

class ProcessRequest(BaseModel):
    url: str
    custom_title: str = ""
    custom_artist: str = ""
    prefer_engine: str = ""


class UpdateLyricsRequest(BaseModel):
    lrc: str = ""
    ttml: str = ""


class RefetchLyricsRequest(BaseModel):
    title: str = ""
    artist: str = ""
    force: bool = False
    exclude_sources: list[str] = []


class ItunesMetaRequest(BaseModel):
    title: str = ""
    artist: str = ""
    apply: bool = False


class AutoAlignRequest(BaseModel):
    lyrics: str = ""


class UpdateOffsetRequest(BaseModel):
    offset_ms: int


class UpdatePitchRequest(BaseModel):
    pitch: int


class UpdateFavoriteRequest(BaseModel):
    favorite: bool | None = None


class UpdateSongMetaRequest(BaseModel):
    title: str = ""
    artist: str = ""
    category: str | None = None


class RomanizeRequest(BaseModel):
    lines: list[str]


class SepConfigRequest(BaseModel):
    engine: str = "hybrid"
    colab_url: str = ""
    local_model: str = ""
    karaoke_mode: str = ""
    auto_align_lyrics: bool | None = None
    prefer_official_inst: bool | None = None


class PinLoginRequest(BaseModel):
    pin: str = ""


class ShopRequestCreate(BaseModel):
    video_id: str = ""
    title: str = ""
    artist: str = ""
    note: str = ""
    kind: str = "align"
    url: str = ""


class ShopProcessRequest(BaseModel):
    video_id: str = ""


class ShopAutopilotRequest(BaseModel):
    enabled: bool = True


class PlaylistSaveRequest(BaseModel):
    id: str = ""
    name: str
    icon: str = "🎵"


class PlaylistSongRequest(BaseModel):
    video_id: str
    action: str = "toggle"


class HistoryRecordRequest(BaseModel):
    video_id: str
    title: str = ""
    artist: str = ""


class UpdateCookiesRequest(BaseModel):
    cookies_text: str = ""


# ================= PIPELINE =================

_download_locks_guard = threading.Lock()
_download_locks: dict[str, threading.Lock] = {}


def _get_download_lock(video_id: str) -> threading.Lock:
    with _download_locks_guard:
        if video_id not in _download_locks:
            _download_locks[video_id] = threading.Lock()
        return _download_locks[video_id]


def _ensure_downloaded_and_normalized(
    video_id: str,
    url: str,
    custom_title: str,
    custom_artist: str,
    update_status: bool = True,
) -> tuple[str, str, int]:
    """Tải YouTube -> chuẩn hóa âm lượng -14 LUFS (dùng chung cho prefetch & process)."""
    song_dir = CACHE_DIR / video_id
    song_dir.mkdir(exist_ok=True)
    original_mp3 = song_dir / "original.mp3"
    prefetch_file = song_dir / ".prefetch.json"

    def _ydl_progress_hook(_d):
        if update_status:
            check_cancelled(video_id)

    with _get_download_lock(video_id):
        if original_mp3.exists() and original_mp3.stat().st_size > 10_000 and prefetch_file.exists():
            try:
                pf = json.loads(prefetch_file.read_text(encoding="utf-8"))
                return (
                    custom_title.strip() or pf.get("title") or video_id,
                    custom_artist.strip() or pf.get("artist") or "YouTube",
                    int(pf.get("duration") or 0),
                )
            except Exception:
                pass

        if update_status:
            check_cancelled(video_id)
            jobs_status[video_id] = {"status": "downloading", "message": "Đang trích xuất thông tin & tải nhạc từ YouTube..."}

        raw_audio_template = str(song_dir / "original.%(ext)s")
        ydl_common = {
            "format": "bestaudio[protocol^=http][protocol!=m3u8_native][protocol!=m3u8]/bestaudio*/best",
            "outtmpl": raw_audio_template,
            "noplaylist": True,
            "progress_hooks": [_ydl_progress_hook],
            "postprocessors": [],
        }

        ydl_attempts = build_ydl_download_attempts(ydl_common)

        info = None
        last_dl_err: Exception | None = None
        for idx, attempt_opts in enumerate(ydl_attempts):
            for stale_f in song_dir.glob("original*"):
                if stale_f.is_file() and stale_f.suffix.lower() not in (".json", ".jpg", ".png", ".webp"):
                    stale_f.unlink(missing_ok=True)
            try:
                if idx > 0 and update_status:
                    check_cancelled(video_id)
                    jobs_status[video_id] = {
                        "status": "downloading",
                        "message": f"🔄 Thử lại tải nhạc YouTube qua luồng dự phòng ({idx + 1}/{len(ydl_attempts)})...",
                    }
                with yt_dlp.YoutubeDL(attempt_opts) as ydl:
                    info = ydl.extract_info(url, download=True)
                break
            except JobCancelledError:
                raise
            except Exception as dl_err:
                last_dl_err = dl_err
                log.warning(f"[yt-dlp Attempt {idx + 1} Failed] {video_id}: {dl_err}")
                if idx == len(ydl_attempts) - 1:
                    raise

        if not info:
            raise last_dl_err or Exception("Không thể tải thông tin bài hát từ YouTube.")
        raw_title = info.get("title", "Unknown Song")
        uploader = info.get("artist") or info.get("uploader", "")
        duration = int(info.get("duration") or 0)
        yt_thumb = str(info.get("thumbnail") or "").strip()

        if update_status:
            check_cancelled(video_id)
        raw_orig = find_downloaded_raw_audio(song_dir, "original")
        if raw_orig and raw_orig != original_mp3:
            if not encode_audio_to_mp3(raw_orig, original_mp3, bitrate_kbps=256):
                raise Exception("Không thể chuyển đổi file âm thanh gốc sang MP3.")
            raw_orig.unlink(missing_ok=True)
        if not original_mp3.exists():
            raise Exception("Không tìm thấy file âm thanh sau khi tải từ YouTube.")

        ensure_song_thumbnail(video_id, song_dir, yt_thumb)

        if update_status:
            jobs_status[video_id] = {"status": "downloading", "message": "Đang chuẩn hóa âm lượng (-14 LUFS)..."}
        normalize_audio_loudness(original_mp3)

        parsed_title, parsed_artist = clean_song_title(raw_title)
        final_title = custom_title.strip() or parsed_title or raw_title
        final_artist = custom_artist.strip() or parsed_artist or uploader

        try:
            prefetch_file.write_text(
                json.dumps({"title": final_title, "artist": final_artist, "duration": duration}, ensure_ascii=False),
                encoding="utf-8",
            )
        except Exception:
            pass
        return final_title, final_artist, duration


def prefetch_song_task(video_id: str, url: str, custom_title: str, custom_artist: str) -> None:
    """Tải sẵn bài kế tiếp trong hàng chờ ở chế độ nền (không chiếm lock tách beat)."""
    try:
        song_dir = CACHE_DIR / video_id
        if (song_dir / "meta.json").exists():
            return
        _ensure_downloaded_and_normalized(video_id, url, custom_title, custom_artist, update_status=False)
        log.info(f"[Prefetch Ready] {video_id}")
    except Exception as exc:
        log.warning(f"[Prefetch Warning] {video_id}: {exc}")


def _try_download_official_instrumental(
    song_dir: Path,
    video_id: str,
    title: str,
    artist: str,
    duration: int,
) -> dict | None:
    """Tìm Official Instrumental trên cả YouTube & YT Music, tải thử rồi KIỂM CHỨNG ÂM HỌC + tự căn lệch nhịp với bản gốc.
    Tự động bỏ qua nhạc Việt (luôn tách beat bằng AI cho chuẩn)."""
    if is_vietnamese_song(title, artist):
        log.warning(f"[Official Inst Skip - Nhạc Việt] {video_id}: {title} - {artist}")
        return None

    orig_path = song_dir / "original.mp3"
    cand_mp3 = song_dir / "inst_cand.mp3"
    inst_out = song_dir / "instrumental.mp3"

    try:
        jobs_status[video_id] = {
            "status": "separating",
            "engine": "official",
            "message": "💿 Đang tìm bản Official Instrumental trên YouTube & YT Music...",
        }
        candidates = find_official_instrumental_candidates(
            title, artist, duration, exclude_video_id=video_id, max_candidates=2
        )
        if not candidates:
            return None

        def _hook(_d):
            check_cancelled(video_id)

        for idx, cand in enumerate(candidates, start=1):
            check_cancelled(video_id)
            cand_mp3.unlink(missing_ok=True)
            jobs_status[video_id] = {
                "status": "downloading",
                "engine": "official",
                "message": f"💿 Đang tải ứng viên #{idx}: {cand.get('title', '')}...",
            }
            cand_common = {
                "format": "bestaudio[protocol^=http][protocol!=m3u8_native][protocol!=m3u8]/bestaudio*/best",
                "outtmpl": str(song_dir / "inst_cand.%(ext)s"),
                "noplaylist": True,
                "progress_hooks": [_hook],
                "postprocessors": [],
            }
            cand_attempts = build_ydl_download_attempts(cand_common)
            dl_ok = False
            for c_opts in cand_attempts:
                for stale_c in song_dir.glob("inst_cand*"):
                    stale_c.unlink(missing_ok=True)
                try:
                    with yt_dlp.YoutubeDL(c_opts) as ydl:
                        ydl.extract_info(cand["url"], download=True)
                    dl_ok = True
                    break
                except JobCancelledError:
                    raise
                except Exception as dl_err:
                    log.warning(f"[Official Inst DL Retry] {cand.get('video_id')}: {dl_err}")
            if not dl_ok:
                continue

            check_cancelled(video_id)
            raw_cand = find_downloaded_raw_audio(song_dir, "inst_cand")
            if raw_cand and raw_cand != cand_mp3:
                enc_ok = encode_audio_to_mp3(raw_cand, cand_mp3, bitrate_kbps=256)
                raw_cand.unlink(missing_ok=True)
                if not enc_ok:
                    continue
            if not (cand_mp3.exists() and cand_mp3.stat().st_size > 10_000):
                continue

            jobs_status[video_id] = {
                "status": "separating",
                "engine": "official",
                "message": "🔬 Đang đối chiếu sóng âm & căn khớp nhịp với bản gốc...",
            }
            ver = verify_and_align_instrumental(orig_path, cand_mp3)
            log.info(f"[Official Inst Verify] {video_id} vs {cand.get('video_id')}: {ver}")

            if ver.get("matched"):
                cand_mp3.replace(inst_out)
                normalize_audio_loudness(inst_out)
                cand["verify"] = ver
                log.info(f"[Official Inst ACCEPTED] {video_id} -> {cand['video_id']} ({cand.get('title')})")
                return cand
            else:
                cand_mp3.unlink(missing_ok=True)
                log.warning(f"[Official Inst REJECTED - Không khớp bản gốc] {cand.get('video_id')}")
    except JobCancelledError:
        cand_mp3.unlink(missing_ok=True)
        raise
    except Exception as exc:
        cand_mp3.unlink(missing_ok=True)
        log.warning(f"[Official Inst Skip] {video_id}: {exc}")
    finally:
        for leftover_c in song_dir.glob("inst_cand*"):
            leftover_c.unlink(missing_ok=True)
    return None


def process_song_pipeline(
    video_id: str,
    url: str,
    custom_title: str,
    custom_artist: str,
    prefer_engine: str = "",
) -> None:
    """Luồng xử lý ngầm: Tải/Chuẩn hóa -14 LUFS -> (Song song: Official Inst hoặc Tách Beat AI + Tìm Lyrics)."""
    song_dir = CACHE_DIR / video_id
    song_dir.mkdir(exist_ok=True)
    meta_file = song_dir / "meta.json"
    prefetch_file = song_dir / ".prefetch.json"

    try:
        check_cancelled(video_id)
        final_title, final_artist, duration = _ensure_downloaded_and_normalized(
            video_id, url, custom_title, custom_artist, update_status=True
        )
        check_cancelled(video_id)

        sep_cfg_now = load_sep_config()
        # Chạy tìm lời SONG SONG với kiểm tra Official Instrumental / tách beat AI!
        is_word_lrc = False
        official_hit: dict | None = None
        sep_info: dict = {}
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            lyrics_future = pool.submit(fetch_lyrics_with_meta, final_title, final_artist, duration, video_id)
            if sep_cfg_now.get("prefer_official_inst", True):
                official_hit = _try_download_official_instrumental(
                    song_dir, video_id, final_title, final_artist, duration
                )
            if official_hit:
                sep_info = {"karaoke_mode": "official_inst", "engine": "official"}
            else:
                sep_info = run_separation(song_dir, video_id, prefer_engine=prefer_engine) or {}
            check_cancelled(video_id)
            try:
                lrc_content, _, is_word_lrc = lyrics_future.result(timeout=20)
            except Exception as _le:
                log.warning(f"[Parallel Lyrics Warning]: {_le}")
                lrc_content = ""

        check_cancelled(video_id)

        # Separate TTML and LRC content
        # fetch_lyrics_with_meta returns TTML for word-level sources (Unison, LyricsPlus, BetterLyrics)
        # and LRC for line-level sources (LRCLIB, YouTube Music, etc.)
        ttml_content = ""
        lrc_only = ""
        if lrc_content and is_ttml_content(lrc_content):
            ttml_content = lrc_content
            lrc_only = ""
        else:
            lrc_only = lrc_content

        # Nếu bài chỉ có lời từng dòng (Line-by-Line) và bật tự căn AI -> nâng cấp lên Word-by-Word TTML ngay!
        ttml_aligned = ""
        if (
            lrc_only
            and not is_ttml_content(lrc_only)
            and sep_cfg_now.get("auto_align_lyrics", True)
            and is_aligner_ready()
        ):
            try:
                jobs_status[video_id] = {
                    "status": "separating",
                    "engine": "local",
                    "message": "✨ AI đang tự chuyển lời từng dòng → từng chữ...",
                }
                ttml_aligned = align_song_lyrics_sync(song_dir, video_id, lrc_only)
            except Exception as align_err:
                log.warning(f"[AutoAlign Pipeline Warning] {video_id}: {align_err}")

        # Final TTML: prefer original TTML from source, fallback to auto-aligned
        final_ttml = ttml_content or ttml_aligned

        check_cancelled(video_id)
        cleanup_redundant_original(song_dir)
        compress_song_dir_audio(song_dir)

        meta_data = {
            "video_id": video_id,
            "title": final_title,
            "artist": final_artist,
            "duration": duration,
            "instrumental_url": f"/cache/{video_id}/instrumental.mp3",
            "vocals_url": f"/cache/{video_id}/vocals.mp3" if (song_dir / "vocals.mp3").exists() else "",
            "original_url": f"/cache/{video_id}/original.mp3" if (song_dir / "original.mp3").exists() else "",
            "lrc": lrc_only,
            **({"ttml": final_ttml} if final_ttml else {}),
            **({"official_inst_id": official_hit["video_id"]} if official_hit else {}),
            "offset_ms": 0,
            "pitch": 0,
            "approved": False,
            "play_count": 0,
            "karaoke_mode": sep_info.get("karaoke_mode") or "backing",
            "updated_at": round(time.time(), 3),
        }
        _attach_rap_sections_safe(song_dir, meta_data)
        _attach_jp_romanization_safe(meta_data)
        meta_file.write_text(json.dumps(meta_data, ensure_ascii=False, indent=2), encoding="utf-8")
        prefetch_file.unlink(missing_ok=True)
        upload_song_async(video_id, "process")
        jobs_status[video_id] = {"status": "done", "message": "Hoàn tất!", "data": meta_data}

    except JobCancelledError:
        log.info(f"[Pipeline Cancelled]: {video_id}")
        jobs_status[video_id] = {"status": "cancelled", "message": "Đã hủy tác vụ."}
        if not meta_file.exists():
            shutil.rmtree(song_dir, ignore_errors=True)
    except Exception as e:
        log.warning(f"[Pipeline Error]: {e}")
        if CLOUD_MODE:
            # Trên bản Web: nếu tải/tách MVSEP lỗi -> tự động đẩy sang yêu cầu PC Host (Chủ shop) xử lý!
            auto_sent = False
            try:
                submit_shop_request(
                    video_id=video_id,
                    title=custom_title or video_id,
                    artist=custom_artist or "YouTube",
                    note=f"Tự động chuyển từ Web do Cloud lỗi tách beat: {str(e)[:120]}",
                    kind="song",
                    url=url,
                )
                auto_sent = True
            except Exception as _sre:
                log.info(f"[Cloud Auto-Shop Fallback Err]: {_sre}")
            msg = (
                "☁️ Cloud không tách được bài này → Đã tự động gửi yêu cầu sang PC Chủ Shop xử lý hộ!"
                if auto_sent
                else str(e)
            )
            jobs_status[video_id] = {"status": "error", "message": msg, "auto_requested_shop": auto_sent}
        else:
            jobs_status[video_id] = {"status": "error", "message": str(e)}
    finally:
        cancelled_jobs.discard(video_id)


# ================= PAGES =================

@app.get("/")
def serve_home():
    index_path = STATIC_DIR / "index.html"
    if index_path.exists():
        return FileResponse(
            str(index_path),
            headers={"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"},
        )
    return {"message": "Backend đã sẵn sàng!"}


@app.get("/admin")
def serve_admin_studio():
    """Trang Quản Trị Kho Nhạc Toàn Màn Hình (Chỉ dành cho bản PC Local, ẩn hoàn toàn trên Web Cloud)."""
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Trang Quản Trị Kho Nhạc chỉ khả dụng trên ứng dụng PC chủ shop.")
    admin_path = STATIC_DIR / "admin.html"
    if admin_path.exists():
        return FileResponse(
            str(admin_path),
            headers={"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"},
        )
    raise HTTPException(status_code=404, detail="Không tìm thấy giao diện quản trị.")


@app.get("/ios")
@app.get("/music")
def serve_ios_music_player():
    """Trình phát nhạc siêu nhẹ tối ưu cho iPhone 6 / iOS 12.5.8 (Safari 12)."""
    ios_path = STATIC_DIR / "ios.html"
    if ios_path.exists():
        return FileResponse(
            str(ios_path),
            headers={"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"},
        )
    raise HTTPException(status_code=404, detail="Không tìm thấy trình phát nhạc iOS 12.")


def _download_original_music_file(video_id: str, song_dir: Path) -> tuple[Path | None, str]:
    """Tải bản gốc chất lượng cao nhất tương thích iOS 12 (ưu tiên M4A/AAC 256k Premium `itag 141`,
    0 nén lại, 0 loudnorm; chỉ encode MP3 192k nếu video hiếm không có luồng M4A)."""
    url = f"https://www.youtube.com/watch?v={video_id}"
    tmp_dir = song_dir / ".orig_dl_tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    try:
        ydl_common = {
            "format": (
                "bestaudio[ext=m4a][abr>=200][protocol^=http][protocol!=m3u8_native][protocol!=m3u8]/"
                "bestaudio[ext=m4a][protocol^=http][protocol!=m3u8_native][protocol!=m3u8]/"
                "bestaudio[ext=m4a]/"
                "bestaudio[protocol^=http][protocol!=m3u8_native][protocol!=m3u8]/"
                "bestaudio"
            ),
            "outtmpl": str(tmp_dir / "original.%(ext)s"),
            "noplaylist": True,
            "postprocessors": [],
        }
        ydl_attempts = build_ydl_download_attempts(ydl_common)
        # Copy cookiefile to a per-download temp file so concurrent yt-dlp workers NEVER overwrite/truncate real cookies.txt
        if any(a.get("cookiefile") for a in ydl_attempts):
            src_ck = next((Path(str(a["cookiefile"])) for a in ydl_attempts if a.get("cookiefile")), None)
            if src_ck and src_ck.is_file():
                tmp_ck = tmp_dir / ".cookies_ro.txt"
                try:
                    shutil.copyfile(src_ck, tmp_ck)
                    for a in ydl_attempts:
                        if a.get("cookiefile"):
                            a["cookiefile"] = str(tmp_ck)
                except OSError:
                    pass
        # Prefer default+cookies (supports both itag 141 256k Premium AND regular YT videos without format-18 trap)
        if len(ydl_attempts) >= 2:
            c0 = (ydl_attempts[0].get("extractor_args") or {}).get("youtube", {}).get("player_client")
            c1 = (ydl_attempts[1].get("extractor_args") or {}).get("youtube", {}).get("player_client")
            if c0 == ["web_music"] and not c1:
                ydl_attempts[0], ydl_attempts[1] = ydl_attempts[1], ydl_attempts[0]
        info = None
        raw_orig: Path | None = None
        last_err: Exception | None = None
        for idx, attempt_opts in enumerate(ydl_attempts):
            for stale_f in tmp_dir.glob("original*"):
                if stale_f.is_file():
                    stale_f.unlink(missing_ok=True)
            try:
                with yt_dlp.YoutubeDL(attempt_opts) as ydl:
                    cand_info = ydl.extract_info(url, download=True)
                cand_raw = find_downloaded_raw_audio(tmp_dir, "original")
                if cand_info and cand_raw and cand_raw.stat().st_size > 10_000:
                    info = cand_info
                    raw_orig = cand_raw
                    break
            except Exception as dl_err:
                last_err = dl_err
                log.warning(f"[Music Original yt-dlp Attempt {idx + 1} Failed] {video_id}: {dl_err}")
        if not info or not raw_orig:
            if last_err:
                raise last_err
            return None, ""

        abr = info.get("abr") or 0
        fmt_id = str(info.get("format_id") or "")
        ext = raw_orig.suffix.lower()
        if ext in (".m4a", ".mp4", ".aac") and raw_orig.stat().st_size > 10_000:
            dest = song_dir / "original.m4a"
            raw_orig.replace(dest)
            tag = f"m4a/{int(round(abr))}k" if abr else (f"m4a/{fmt_id}" if fmt_id else "m4a")
            return dest, tag

        # Fallback hiếm: video không có luồng M4A -> chuyển sang MP3 192k (không loudnorm) cho Safari 12
        tmp_mp3 = tmp_dir / "original.mp3"
        if raw_orig != tmp_mp3:
            if not encode_audio_to_mp3(raw_orig, tmp_mp3, bitrate_kbps=192):
                return None, ""
            raw_orig.unlink(missing_ok=True)
        if not tmp_mp3.exists() or tmp_mp3.stat().st_size <= 10_000:
            return None, ""
        dest_mp3 = song_dir / "original.mp3"
        tmp_mp3.replace(dest_mp3)
        return dest_mp3, "mp3/192k"
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _download_original_only_mp3(video_id: str, song_dir: Path, target_mp3: Path) -> bool:
    """Wrapper tương thích ngược: tải bản gốc ưu tiên M4A/AAC (0 re-encode) hoặc MP3 fallback."""
    dest, _tag = _download_original_music_file(video_id, song_dir)
    if not dest or not dest.exists():
        return False
    return dest.stat().st_size > 10_000


def _pull_music_original_from_hf(video_id: str, song_dir_or_dest: Path) -> Path | None:
    """Kéo riêng original.m4a (ưu tiên) hoặc original.mp3 từ dataset Zunni Music (MUSIC_HF_*)."""
    from server.config import MUSIC_HF_DATASET_REPO, MUSIC_HF_TOKEN

    if not MUSIC_HF_TOKEN or not MUSIC_HF_DATASET_REPO:
        return None
    song_dir = song_dir_or_dest if song_dir_or_dest.is_dir() or not song_dir_or_dest.suffix else song_dir_or_dest.parent
    candidates = ("original.m4a", "original.mp3")
    if song_dir_or_dest.name in candidates:
        candidates = (song_dir_or_dest.name,)
    for fname in candidates:
        dest_path = song_dir / fname
        url = f"https://huggingface.co/datasets/{MUSIC_HF_DATASET_REPO}/resolve/main/songs_cache/{video_id}/{fname}"
        tmp = song_dir / f".{fname}.music_tmp"
        try:
            song_dir.mkdir(parents=True, exist_ok=True)
            resp = requests.get(
                url,
                headers={"Authorization": f"Bearer {MUSIC_HF_TOKEN}"},
                stream=True,
                timeout=60,
            )
            if resp.status_code != 200:
                continue
            with open(tmp, "wb") as fh:
                for chunk in resp.iter_content(chunk_size=131072):
                    if chunk:
                        fh.write(chunk)
            if tmp.exists() and tmp.stat().st_size > 10_000:
                tmp.replace(dest_path)
                return dest_path
        except Exception as exc:
            log.debug("[Zunni Music HF] pull %s/%s failed: %s", video_id, fname, exc)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
    return None


def _find_local_original_file(song_dir: Path) -> Path | None:
    for fname in ("original.m4a", "original.mp3"):
        p = song_dir / fname
        if p.exists() and p.stat().st_size > 10_000:
            return p
    return None


@app.post("/api/music/{video_id}/ensure-original")
def api_music_ensure_original(video_id: str):
    """Đảm bảo bài hát có bản gốc original.m4a (AAC 256k Premium) hoặc original.mp3 (không bao giờ fallback về instrumental.mp3)."""
    vid = _require_safe_id(video_id)
    song_dir = CACHE_DIR / vid
    meta_file = song_dir / "meta.json"

    existing = _find_local_original_file(song_dir)
    if existing:
        return {"video_id": vid, "original_url": f"/cache/{vid}/{existing.name}", "source": "local"}

    # 1a) Thử kéo từ kho riêng Zunni Music (MUSIC_HF_*: ưu tiên .m4a, rồi .mp3)
    pulled_music = _pull_music_original_from_hf(vid, song_dir)
    if pulled_music and pulled_music.exists():
        return {"video_id": vid, "original_url": f"/cache/{vid}/{pulled_music.name}", "source": "music_hf"}

    # 1b) Nếu chạy cùng HF cloud sync, thử kéo bản gốc từ kho Karaoke cũ (702 bài Official Inst)
    try:
        pulled = ensure_song_file_local(vid, "original.mp3")
        if pulled and pulled.exists() and pulled.stat().st_size > 10_000:
            return {"video_id": vid, "original_url": f"/cache/{vid}/original.mp3", "source": "hf"}
    except Exception as exc:
        log.debug("ensure_song_file_local original.mp3 for %s skipped: %s", vid, exc)

    # 2) Nếu có shared gateway trả sẵn music_url / original_url đã ký thì dùng ngay
    shared_song = _fetch_shared_library_song(vid)
    if isinstance(shared_song, dict) and (shared_song.get("music_url") or shared_song.get("original_url")):
        return {
            "video_id": vid,
            "original_url": shared_song.get("music_url") or shared_song.get("original_url"),
            "source": "shared",
        }

    # 3) Trên Render Free (512MB RAM) không chạy yt-dlp nặng trực tiếp
    if CLOUD_MODE:
        raise HTTPException(
            status_code=404,
            detail="Bài này chưa có bản gốc trên Cloud.",
        )

    with _get_download_lock(vid):
        existing = _find_local_original_file(song_dir)
        if existing:
            return {"video_id": vid, "original_url": f"/cache/{vid}/{existing.name}", "source": "local"}
        song_dir.mkdir(parents=True, exist_ok=True)
        try:
            saved_path, fmt_tag = _download_original_music_file(vid, song_dir)
        except Exception as exc:
            log.warning("[Music Ensure Original] %s failed: %s", vid, exc)
            raise HTTPException(
                status_code=502,
                detail=f"Không tải được bản gốc từ YouTube: {exc}",
            )
        if not saved_path or not saved_path.exists():
            raise HTTPException(
                status_code=404,
                detail="Không tải được bản gốc cho bài hát này.",
            )

        # Cập nhật meta.json atomic nếu tồn tại (chỉ khi tải file .mp3 mới không đụng .m4a vào Karaoke cũ)
        if meta_file.exists() and saved_path.name == "original.mp3":
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                if isinstance(meta, dict):
                    meta["original_url"] = f"/cache/{vid}/original.mp3"
                    meta["updated_at"] = round(time.time(), 3)
                    tmp_meta = song_dir / ".meta.json.tmp"
                    tmp_meta.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
                    tmp_meta.replace(meta_file)
            except Exception as exc:
                log.warning("[Music Ensure Original] meta update failed for %s: %s", vid, exc)

    return {"video_id": vid, "original_url": f"/cache/{vid}/{saved_path.name}", "source": f"ytdlp:{fmt_tag}"}


# ================= SEARCH & EXPLORE =================

def _load_library_lookup() -> tuple[set[str], dict[str, str], dict[str, set[str]]]:
    """Trả về (existing_ids, norm_title_to_vid, existing_title_map) cho toàn bộ thư viện hiện có."""
    existing_ids: set[str] = set()
    title_to_vid: dict[str, str] = {}
    songs_meta: list[dict] = []
    from server.playlist_import import _norm_match

    for d in iter_song_dirs():
        mf = d / "meta.json"
        if not mf.exists():
            continue
        existing_ids.add(d.name)
        try:
            meta = json.loads(mf.read_text(encoding="utf-8"))
            t = str(meta.get("title") or "")
            a = str(meta.get("artist") or "")
            songs_meta.append({"video_id": d.name, "title": t, "artist": a})
            nt = _norm_match(t)
            if nt and nt not in title_to_vid:
                title_to_vid[nt] = d.name
        except Exception:
            pass
    return existing_ids, title_to_vid, build_existing_title_map(songs_meta)


_LIB_SEARCH_SNAPSHOT_LOCK = threading.Lock()
_LIB_SEARCH_SNAPSHOT: dict = {"version": None}


def _get_library_search_snapshot() -> dict:
    """Build searchable library data once per index version, reusing cached metadata."""
    global _LIB_SEARCH_SNAPSHOT
    from server.playlist_import import _norm_match

    version, entries = get_library_search_entries()
    with _LIB_SEARCH_SNAPSHOT_LOCK:
        snap = _LIB_SEARCH_SNAPSHOT
        if snap.get("version") == version:
            return snap

    songs: list[dict] = []
    existing_ids: set[str] = set()
    title_to_vid: dict[str, str] = {}
    songs_meta: list[dict] = []
    for dir_name, entry, raw_title, raw_artist in entries:
        existing_ids.add(dir_name)
        vid = entry.get("video_id") or dir_name
        title = raw_title or vid
        artist = raw_artist or "Thư viện"
        norm_title = _normalize_search_text(title)
        norm_artist = _normalize_search_text(artist)
        songs.append({
            "dir_name": dir_name,
            "video_id": vid,
            "title": title,
            "artist": artist,
            "duration_sec": int(entry.get("duration") or 0),
            "norm_title": norm_title,
            "norm_artist": norm_artist,
            "haystack": f"{norm_title} {norm_artist}".strip(),
        })
        nt = _norm_match(raw_title)
        if nt and nt not in title_to_vid:
            title_to_vid[nt] = dir_name
        songs_meta.append({"title": raw_title, "artist": raw_artist})

    new_snap = {
        "version": version,
        "songs": songs,
        "existing_ids": existing_ids,
        "title_to_vid": title_to_vid,
        "title_map": build_existing_title_map(songs_meta),
    }
    with _LIB_SEARCH_SNAPSHOT_LOCK:
        # Another request may have built the same version while this one ran.
        if _LIB_SEARCH_SNAPSHOT.get("version") != version:
            _LIB_SEARCH_SNAPSHOT = new_snap
        return _LIB_SEARCH_SNAPSHOT


def _search_local_from_snapshot(snapshot: dict, query: str, limit: int) -> list[dict]:
    norm_q = _normalize_search_text(query)
    if not norm_q:
        return []
    tokens = norm_q.split()
    scored: list[tuple[int, dict]] = []

    for song in snapshot["songs"]:
        norm_title = song["norm_title"]
        norm_artist = song["norm_artist"]
        haystack = song["haystack"]
        if not all(tok in haystack for tok in tokens):
            continue

        score = 50
        if norm_q == norm_title:
            score += 100
        elif norm_q in norm_title:
            score += 60
        elif norm_q in haystack:
            score += 30
        if (CACHE_DIR / song["dir_name"] / "vocals.mp3").exists():
            score += 10

        dur_sec = song["duration_sec"]
        dur_str = ""
        if dur_sec > 0:
            m, s = divmod(dur_sec, 60)
            dur_str = f"{m}:{s:02d}"

        vid = song["video_id"]
        artist = song["artist"]
        scored.append((
            score,
            {
                "video_id": vid,
                "title": song["title"],
                "channel": artist,
                "artist": artist,
                "duration": dur_str,
                "duration_sec": dur_sec,
                "thumbnail": f"/api/thumb/{vid}",
                "url": f"https://www.youtube.com/watch?v={vid}",
                "is_cached": True,
                "source": "library",
                "badge": "Có sẵn",
            },
        ))

    scored.sort(key=lambda pair: pair[0], reverse=True)
    return [item for _, item in scored[:limit]]


def _search_shared_library(query: str, limit: int = 8) -> list[dict]:
    """Tra cứu nhanh kho chung Cloudflare Worker (Hybrid mode: phát ngay Roformer HQ nếu có sẵn!)."""
    if CLOUD_MODE or not SHARED_GATEWAY_URL:
        return []
    try:
        resp = requests.get(
            f"{SHARED_GATEWAY_URL}/api/search",
            params={"q": query, "limit": max(1, min(limit, 12))},
            timeout=2.5,
        )
        if not resp.ok:
            return []
        payload = resp.json()
        rows = payload.get("results") if isinstance(payload, dict) else []
        out: list[dict] = []
        for item in rows or []:
            if not isinstance(item, dict) or not item.get("video_id"):
                continue
            out.append({
                **item,
                "is_cached": True,
                "source": "shared_cloud",
                "badge": "☁️ Kho chung",
            })
        return out
    except Exception as exc:
        log.debug("[SharedLibrary Search Skip]: %s", exc)
        return []


def _fetch_shared_library_song(video_id: str) -> dict | None:
    """Lấy metadata + signed URL từ kho chung Cloudflare Worker nếu bài chưa có ở máy local."""
    if CLOUD_MODE or not SHARED_GATEWAY_URL:
        return None
    try:
        resp = requests.get(f"{SHARED_GATEWAY_URL}/api/songs/{video_id}", timeout=3.0)
        if not resp.ok:
            return None
        data = resp.json()
        if isinstance(data, dict) and data.get("instrumental_url"):
            data.setdefault("video_id", video_id)
            data["source"] = "shared_cloud"
            return data
    except Exception as exc:
        log.debug("[SharedLibrary Song Skip] %s: %s", video_id, exc)
    return None


@app.get("/api/search")
def search_youtube(q: str = Query(..., min_length=1), limit: int = Query(8, ge=1, le=20)):
    from server.playlist_import import _norm_match

    online_box: dict = {"hits": [], "error": None}
    shared_box: dict = {"hits": []}

    def _run_online_search() -> None:
        try:
            online_box["hits"] = search_songs_audio_first(q, limit=limit)
        except Exception as exc:
            online_box["error"] = exc

    def _run_shared_search() -> None:
        shared_box["hits"] = _search_shared_library(q, limit=min(10, max(limit, 6)))

    online_thread = threading.Thread(target=_run_online_search, daemon=True, name="online-search")
    online_thread.start()
    shared_thread = None
    if not CLOUD_MODE and SHARED_GATEWAY_URL:
        shared_thread = threading.Thread(target=_run_shared_search, daemon=True, name="shared-search")
        shared_thread.start()

    snapshot = _get_library_search_snapshot()
    local_hits = _search_local_from_snapshot(snapshot, q, limit=min(12, max(limit, 8)))
    seen_ids = {item["video_id"] for item in local_hits}
    local_tmap = build_existing_title_map(local_hits)

    if shared_thread is not None:
        shared_thread.join(timeout=3.0)
    shared_hits: list[dict] = []
    for sh in shared_box["hits"]:
        svid = str(sh.get("video_id") or "")
        if not svid or svid in seen_ids:
            continue
        if is_song_duplicate_in_index(svid, sh.get("title", ""), sh.get("artist", ""), seen_ids, local_tmap):
            continue
        seen_ids.add(svid)
        shared_hits.append(sh)

    online_thread.join()
    online_hits = online_box["hits"]
    if online_box["error"] is not None:
        e = online_box["error"]
        if not local_hits and not shared_hits:
            raise HTTPException(status_code=500, detail=f"Lỗi tìm kiếm: {e}")
        log.warning(f"[Online Search Warning]: {e}")

    existing_ids = snapshot["existing_ids"]
    title_to_vid = snapshot["title_to_vid"]
    all_lib_tmap = snapshot["title_map"]
    cached_group = list(local_hits) + shared_hits
    shared_tmap = build_existing_title_map(cached_group)
    online_group: list[dict] = []

    for item in online_hits:
        vid = item["video_id"]
        if vid in seen_ids:
            continue
        # Loại trùng nếu kết quả online trùng (tên + ca sĩ) với bài đã hiện ở nhóm "📚 Có sẵn" / "☁️ Kho chung"
        if is_song_duplicate_in_index(vid, item.get("title", ""), item.get("artist", ""), seen_ids, shared_tmap):
            continue
        if is_song_duplicate_in_index(vid, item.get("title", ""), item.get("artist", ""), existing_ids, all_lib_tmap):
            # Hợp nhất về đúng định dạng "📚 Có sẵn" và trỏ về video_id đã lưu trong kho để phát ngay 0ms!
            c_vid = vid if vid in existing_ids else (title_to_vid.get(_norm_match(item.get("title", "")), "") or vid)
            if c_vid in seen_ids:
                continue
            seen_ids.add(vid)
            seen_ids.add(c_vid)
            cached_group.append({
                **item,
                "video_id": c_vid,
                "cached_video_id": c_vid,
                "url": f"https://www.youtube.com/watch?v={c_vid}",
                "thumbnail": f"/api/thumb/{c_vid}",
                "source": "library",
                "badge": "Có sẵn",
                "is_cached": True,
            })
            continue
        seen_ids.add(vid)
        online_group.append(item)
        if len(online_group) >= limit:
            break

    merged = cached_group + online_group
    return {"results": merged, "local_count": len(cached_group)}


_EXPLORE_CACHE: dict[str, dict] = {}
_EXPLORE_TTL = 1800  # 30 phút

_EXPLORE_FALLBACK = {
    "trending": [
        {"video_id": "EWz4fITO5qg", "title": "Vì Yêu Cứ Đâm Đầu", "artist": "MIN, Đen, JustaTee", "duration": 242, "badge": "Audio"},
        {"video_id": "abPmRFsN7lA", "title": "Đừng Làm Trái Tim Anh Đau", "artist": "Sơn Tùng M-TP", "duration": 278, "badge": "Audio"},
    ],
    "vpop": [
        {"video_id": "EWz4fITO5qg", "title": "Vì Yêu Cứ Đâm Đầu", "artist": "MIN, Đen, JustaTee", "duration": 242, "badge": "Audio"},
        {"video_id": "abPmRFsN7lA", "title": "Đừng Làm Trái Tim Anh Đau", "artist": "Sơn Tùng M-TP", "duration": 278, "badge": "Audio"},
    ],
    "kpop": [
        {"video_id": "ekr2nIex040", "title": "APT.", "artist": "ROSÉ & Bruno Mars", "duration": 173, "badge": "Audio"},
    ],
    "pop": [
        {"video_id": "kPa7bsKwL-c", "title": "Die With A Smile", "artist": "Lady Gaga & Bruno Mars", "duration": 252, "badge": "Audio"},
    ],
}


def _annotate_explore_cached(items: list[dict]) -> list[dict]:
    from server.playlist_import import _norm_match
    existing_ids, title_to_vid, lib_tmap = _load_library_lookup()
    out = []
    for it in items:
        vid = str(it.get("video_id") or "")
        t = str(it.get("title") or "")
        a = str(it.get("artist") or "")
        is_c = is_song_duplicate_in_index(vid, t, a, existing_ids, lib_tmap)
        c_vid = vid if vid in existing_ids else (title_to_vid.get(_norm_match(t), "") if is_c else "")
        out.append({**it, "is_cached": bool(is_c), "cached_video_id": c_vid})
    return out


@app.get("/api/explore")
def get_explore_feed(category: str = "trending", refresh: bool = False):
    cat = category if category in ("trending", "vpop", "kpop", "pop") else "trending"
    now = time.time()
    cached = _EXPLORE_CACHE.get(cat)
    if not refresh and cached and (now - cached["ts"] < _EXPLORE_TTL):
        return {"category": cat, "items": _annotate_explore_cached(cached["items"]), "cached": True}

    items = fetch_explore_audio_tracks(category=cat, limit=16)

    if not items:
        items = [
            {
                **row,
                "url": f"https://www.youtube.com/watch?v={row['video_id']}",
                "thumbnail": f"/api/thumb/{row['video_id']}",
            }
            for row in _EXPLORE_FALLBACK.get(cat, [])
        ]

    _EXPLORE_CACHE[cat] = {"ts": now, "items": items}
    return {"category": cat, "items": _annotate_explore_cached(items), "cached": False}


# ================= PROCESS & STATUS =================

@app.post("/api/process")
def start_process(req: ProcessRequest, background_tasks: BackgroundTasks):
    video_id = extract_video_id_from_url(req.url)

    if not video_id:
        try:
            ydl_opts = {**YDL_BASE_OPTS, "noplaylist": True, "extract_flat": True, "skip_download": True}
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(req.url, download=False)
                video_id = info.get("id")
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Link YouTube không hợp lệ hoặc không truy cập được: {e}")

    video_id = _require_safe_id(video_id or "")

    song_dir = CACHE_DIR / video_id
    meta_file = song_dir / "meta.json"
    if meta_file.exists():
        cached_data = json.loads(meta_file.read_text(encoding="utf-8"))
        enrich_meta_urls(song_dir, cached_data)
        return {"video_id": video_id, "status": "done", "data": cached_data}

    # Hybrid mode: nếu bài đã có sẵn trên kho chung (Roformer HQ) thì phát ngay 0 giây, không cần tách lại!
    if not req.prefer_engine:
        shared_song = _fetch_shared_library_song(video_id)
        if shared_song:
            return {"video_id": video_id, "status": "done", "data": shared_song}

    current = jobs_status.get(video_id, {})
    if current.get("status") not in _ACTIVE_JOB_STATES:
        cancelled_jobs.discard(video_id)
        jobs_status[video_id] = {"status": "starting", "engine": req.prefer_engine or "", "message": "Đang khởi tạo tác vụ..."}
        background_tasks.add_task(
            process_song_pipeline,
            video_id,
            req.url,
            req.custom_title,
            req.custom_artist,
            req.prefer_engine,
        )

    return {"video_id": video_id, "status": "processing"}


@app.post("/api/prefetch")
def start_prefetch(req: ProcessRequest, background_tasks: BackgroundTasks):
    """Tải trước nhạc nền gốc & chuẩn hóa âm lượng cho bài kế tiếp trong hàng chờ."""
    video_id = extract_video_id_from_url(req.url)
    if not video_id:
        return {"status": "skipped"}
    try:
        video_id = validate_video_id(video_id)
    except ValueError:
        return {"status": "skipped"}

    song_dir = CACHE_DIR / video_id
    if (song_dir / "meta.json").exists() or (song_dir / ".prefetch.json").exists():
        return {"status": "already_ready", "video_id": video_id}

    background_tasks.add_task(prefetch_song_task, video_id, req.url, req.custom_title, req.custom_artist)
    return {"status": "prefetching", "video_id": video_id}


@app.post("/api/cancel/{video_id}")
def cancel_job(video_id: str):
    vid = _require_safe_id(video_id)
    cancelled_jobs.add(vid)
    jobs_status[vid] = {"status": "cancelled", "message": "Đã hủy tác vụ."}
    return {"status": "cancelled", "video_id": vid}


@app.get("/api/status/{video_id}")
def get_status(video_id: str):
    vid = _require_safe_id(video_id)
    active = jobs_status.get(vid)
    if active and active.get("status") in _ACTIVE_JOB_STATES:
        return active
    if active and active.get("status") in ("error", "cancelled") and not (CACHE_DIR / vid / "meta.json").exists():
        return active

    song_dir = CACHE_DIR / vid
    meta_file = song_dir / "meta.json"
    if meta_file.exists():
        if not (song_dir / "instrumental.mp3").exists():
            ensure_song_audio_local(vid)
        data = json.loads(meta_file.read_text(encoding="utf-8"))
        enrich_meta_urls(song_dir, data)
        return {"status": "done", "data": data}
    shared_song = _fetch_shared_library_song(vid)
    if shared_song:
        return {"status": "done", "data": shared_song}
    return jobs_status.get(vid, {"status": "not_found", "message": "Không tìm thấy tác vụ."})


# ================= CLIENT-SIDE ONNX SEPARATION (WEBGPU / WASM) =================

@app.get("/api/client-ai/model-info")
def get_client_ai_model_info(mode: str = ""):
    sep_cfg = load_sep_config()
    target_mode = mode if mode in ("backing", "instrumental") else sep_cfg.get("karaoke_mode", "backing")
    return get_client_onnx_model_info(target_mode)


@app.get("/api/client-ai/model/{model_id}")
def serve_client_ai_model(model_id: str):
    try:
        model_path, mdx_params = ensure_client_onnx_model_file(model_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Không thể tải model ONNX ({model_id}): {e}")
    return FileResponse(
        str(model_path),
        media_type="application/octet-stream",
        filename=model_path.name,
        headers={
            "Cache-Control": "public, max-age=31536000, immutable",
            "X-MDX-Params": json.dumps(mdx_params, separators=(",", ":")),
        },
    )


@app.post("/api/client-sep/prepare")
def prepare_client_separation(req: ProcessRequest):
    """Chuẩn bị tách beat phía trình duyệt: tải nhạc gốc, kiểm tra Official Inst & tìm lời song song."""
    video_id = extract_video_id_from_url(req.url)
    if not video_id:
        try:
            ydl_opts = {**YDL_BASE_OPTS, "noplaylist": True, "extract_flat": True, "skip_download": True}
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(req.url, download=False)
                video_id = info.get("id")
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Link YouTube không hợp lệ hoặc không truy cập được: {e}")

    vid = _require_safe_id(video_id or "")
    song_dir = CACHE_DIR / vid
    song_dir.mkdir(exist_ok=True)
    meta_file = song_dir / "meta.json"

    if meta_file.exists():
        if not (song_dir / "instrumental.mp3").exists():
            ensure_song_audio_local(vid)
        cached_data = json.loads(meta_file.read_text(encoding="utf-8"))
        enrich_meta_urls(song_dir, cached_data)
        return {"video_id": vid, "status": "done", "data": cached_data}

    cancelled_jobs.discard(vid)
    try:
        final_title, final_artist, duration = _ensure_downloaded_and_normalized(
            vid, req.url, req.custom_title, req.custom_artist, update_status=False
        )
        check_cancelled(vid)

        sep_cfg = load_sep_config()
        karaoke_mode = sep_cfg.get("karaoke_mode") or "backing"
        official_hit: dict | None = None
        is_word_lrc = False

        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            lyrics_future = pool.submit(fetch_lyrics_with_meta, final_title, final_artist, duration, vid)
            if sep_cfg.get("prefer_official_inst", True):
                official_hit = _try_download_official_instrumental(
                    song_dir, vid, final_title, final_artist, duration
                )
            check_cancelled(vid)
            try:
                lrc_content, _, is_word_lrc = lyrics_future.result(timeout=20)
            except Exception as _le:
                log.warning(f"[ClientPrep Lyrics Warning]: {_le}")
                lrc_content = ""

        check_cancelled(vid)

        if official_hit:
            ttml_aligned = ""
            if (
                lrc_content
                and not is_word_lrc
                and not is_ttml_content(lrc_content)
                and sep_cfg.get("auto_align_lyrics", True)
                and is_aligner_ready()
            ):
                try:
                    ttml_aligned = align_song_lyrics_sync(song_dir, vid, lrc_content)
                except Exception as align_err:
                    log.warning(f"[ClientPrep AutoAlign Warning] {vid}: {align_err}")

            compress_song_dir_audio(song_dir)
            meta_data = {
                "video_id": vid,
                "title": final_title,
                "artist": final_artist,
                "duration": duration,
                "instrumental_url": f"/cache/{vid}/instrumental.mp3",
                "vocals_url": "",
                "original_url": f"/cache/{vid}/original.mp3" if (song_dir / "original.mp3").exists() else "",
                "lrc": lrc_content,
                **({"ttml": ttml_aligned} if ttml_aligned else {}),
                "official_inst_id": official_hit["video_id"],
                "offset_ms": 0,
                "pitch": 0,
                "approved": False,
                "play_count": 0,
                "karaoke_mode": "official_inst",
            }
            _attach_rap_sections_safe(song_dir, meta_data)
            _attach_jp_romanization_safe(meta_data)
            meta_file.write_text(json.dumps(meta_data, ensure_ascii=False, indent=2), encoding="utf-8")
            (song_dir / ".prefetch.json").unlink(missing_ok=True)
            upload_song_async(vid, "official")
            return {"video_id": vid, "status": "done", "data": meta_data}

        prep_data = {
            "title": final_title,
            "artist": final_artist,
            "duration": duration,
            "lrc": lrc_content,
            "is_word_lrc": is_word_lrc,
            "karaoke_mode": karaoke_mode,
        }
        (song_dir / ".client_prep.json").write_text(
            json.dumps(prep_data, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        return {
            "video_id": vid,
            "status": "ready_for_client",
            "audio_url": f"/cache/{vid}/original.mp3",
            "title": final_title,
            "artist": final_artist,
            "duration": duration,
            "karaoke_mode": karaoke_mode,
            "model": get_client_onnx_model_info(karaoke_mode),
        }
    except JobCancelledError:
        if not meta_file.exists():
            shutil.rmtree(song_dir, ignore_errors=True)
        return {"video_id": vid, "status": "cancelled", "message": "Đã hủy tác vụ."}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        cancelled_jobs.discard(vid)


@app.post("/api/client-sep/complete/{video_id}")
async def complete_client_separation(
    video_id: str,
    instrumental: UploadFile = File(...),
    vocals: UploadFile | None = File(None),
    karaoke_mode: str = Form("backing"),
    title: str = Form(""),
    artist: str = Form(""),
    duration: int = Form(0),
):
    """Nhận beat + giọng đã tách từ trình duyệt (WebGPU/WASM), nén 160k/96k MP3, căn lời & đồng bộ Cloud."""
    vid = _require_safe_id(video_id)
    song_dir = CACHE_DIR / vid
    song_dir.mkdir(exist_ok=True)

    inst_ext = Path(instrumental.filename or "inst.wav").suffix.lower() or ".wav"
    if inst_ext not in AUDIO_EXTS:
        inst_ext = ".wav"
    tmp_inst = song_dir / f".client_inst{inst_ext}"
    tmp_voc = song_dir / ".client_voc.wav"

    try:
        with tmp_inst.open("wb") as out_f:
            while True:
                chunk = await instrumental.read(1024 * 1024)
                if not chunk:
                    break
                out_f.write(chunk)
        if tmp_inst.stat().st_size < 10_000:
            raise HTTPException(status_code=400, detail="File instrumental tải lên rỗng hoặc lỗi.")

        has_voc_upload = False
        if vocals is not None:
            voc_ext = Path(vocals.filename or "voc.wav").suffix.lower() or ".wav"
            if voc_ext not in AUDIO_EXTS:
                voc_ext = ".wav"
            tmp_voc = song_dir / f".client_voc{voc_ext}"
            with tmp_voc.open("wb") as out_f:
                while True:
                    chunk = await vocals.read(1024 * 1024)
                    if not chunk:
                        break
                    out_f.write(chunk)
            has_voc_upload = tmp_voc.stat().st_size >= 10_000

        inst_dst = song_dir / "instrumental.mp3"
        if not encode_audio_to_mp3(tmp_inst, inst_dst, bitrate_kbps=256):
            raise HTTPException(status_code=500, detail="Không thể mã hóa instrumental.mp3 bằng ffmpeg.")

        voc_dst = song_dir / "vocals.mp3"
        if has_voc_upload:
            encode_audio_to_mp3(tmp_voc, voc_dst, bitrate_kbps=96)
    finally:
        tmp_inst.unlink(missing_ok=True)
        tmp_voc.unlink(missing_ok=True)

    prep_file = song_dir / ".client_prep.json"
    prep: dict = {}
    if prep_file.exists():
        try:
            prep = json.loads(prep_file.read_text(encoding="utf-8"))
        except Exception:
            prep = {}

    final_title = title.strip() or prep.get("title") or vid
    final_artist = artist.strip() or prep.get("artist") or "YouTube"
    final_duration = int(duration or prep.get("duration") or 0)
    lrc_content = str(prep.get("lrc") or "")
    is_word_lrc = bool(prep.get("is_word_lrc", False))
    norm_mode = "instrumental" if karaoke_mode == "instrumental" else "backing"

    sep_cfg = load_sep_config()
    ttml_aligned = ""
    if (
        lrc_content
        and not is_word_lrc
        and not is_ttml_content(lrc_content)
        and sep_cfg.get("auto_align_lyrics", True)
        and is_aligner_ready()
    ):
        try:
            ttml_aligned = align_song_lyrics_sync(song_dir, vid, lrc_content)
        except Exception as align_err:
            log.warning(f"[ClientComplete AutoAlign Warning] {vid}: {align_err}")

    cleanup_redundant_original(song_dir)
    meta_data = {
        "video_id": vid,
        "title": final_title,
        "artist": final_artist,
        "duration": final_duration,
        "instrumental_url": f"/cache/{vid}/instrumental.mp3",
        "vocals_url": f"/cache/{vid}/vocals.mp3" if (song_dir / "vocals.mp3").exists() else "",
        "original_url": f"/cache/{vid}/original.mp3" if (song_dir / "original.mp3").exists() else "",
        "lrc": lrc_content,
        **({"ttml": ttml_aligned} if ttml_aligned else {}),
        "offset_ms": 0,
        "pitch": 0,
        "approved": False,
        "play_count": 0,
        "karaoke_mode": norm_mode,
        "separated_by": "client_onnx",
    }
    _attach_rap_sections_safe(song_dir, meta_data)
    _attach_jp_romanization_safe(meta_data)
    (song_dir / "meta.json").write_text(json.dumps(meta_data, ensure_ascii=False, indent=2), encoding="utf-8")
    prep_file.unlink(missing_ok=True)
    (song_dir / ".prefetch.json").unlink(missing_ok=True)
    upload_song_async(vid, "client-sep")
    return {"status": "done", "video_id": vid, "data": meta_data}


# ================= LIBRARY =================

_CAT_HANGUL_RE = re.compile(r"[\uAC00-\uD7A3]")
_CAT_KANA_RE = re.compile(r"[\u3040-\u30FF]")
_CAT_HANZI_RE = re.compile(r"[\u3400-\u4DBF\u4E00-\u9FFF]")


def _detect_song_category(title: str, artist: str, lrc_sample: str = "", saved_category: str = "") -> str:
    """Phân loại chính xác bài hát theo ngôn ngữ (vi / kr / jp / cn / en) dùng chung logic với /admin."""
    return detect_song_category(title, artist, lrc_sample=lrc_sample, saved_category=saved_category)


@app.get("/api/library")
def list_cached_songs(
    offset: int = Query(0, ge=0),
    limit: int | None = Query(None, ge=1, le=2000),
    q: str = "",
    category: str = "",
):
    """Full library by default; add limit/offset/q/category for a paged slice."""
    if limit is None and offset == 0 and not q.strip() and not category.strip():
        return get_library_payload()
    return query_library_payload(
        offset=offset,
        limit=limit if limit is not None else 200,
        q=q,
        category=category,
    )


class ReviewSongRequest(BaseModel):
    approved: bool = True


@app.post("/api/song/{video_id}/review")
def review_song(video_id: str, req: ReviewSongRequest):
    """Đánh dấu bài hát đã hoàn thiện (đã duyệt) hoặc cần sửa lại (chưa duyệt) — đồng bộ lên HF."""
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))
    data["approved"] = bool(req.approved)
    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    upload_song_async(vid, "review")
    return {"status": "ok", "video_id": vid, "approved": data["approved"]}


@app.post("/api/library/{video_id}/favorite")
def toggle_favorite_song(video_id: str, req: UpdateFavoriteRequest | None = None):
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))
    if req is not None and req.favorite is not None:
        data["favorite"] = bool(req.favorite)
    else:
        data["favorite"] = not bool(data.get("favorite", False))
    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    upload_song_async(vid, "favorite")
    return {"status": "ok", "video_id": vid, "favorite": data["favorite"]}


@app.get("/api/library/audit")
def audit_library_songs():
    items = [inspect_song_dir(d) for d in iter_song_dirs()]
    incomplete = [x for x in items if x["is_incomplete"]]
    return {"total": len(items), "incomplete_count": len(incomplete), "songs": items, "incomplete": incomplete}


@app.post("/api/library/normalize")
def normalize_library_songs(video_id: str | None = None):
    if video_id:
        vid = _require_safe_id(video_id)
        d = CACHE_DIR / vid
        if not d.exists() or not d.is_dir():
            raise HTTPException(status_code=404, detail="Không tìm thấy thư mục bài hát.")
        target_dirs = [d]
    else:
        target_dirs = iter_song_dirs()

    normalized = [normalize_single_dir(d) for d in target_dirs]
    return {"status": "ok", "count": len(normalized), "songs": normalized}


@app.post("/api/library/recover")
def recover_incomplete_songs(background_tasks: BackgroundTasks, video_id: str | None = None):
    """Khôi phục bài thiếu tên/ca sĩ hoặc chưa tách beat theo đúng engine đang cấu hình (MVSep / Song song / Local)."""
    if video_id:
        vid = _require_safe_id(video_id)
        d = CACHE_DIR / vid
        if not d.exists() or not d.is_dir():
            raise HTTPException(status_code=404, detail="Không tìm thấy thư mục bài hát.")
        targets = [d]
    else:
        targets = [d for d in iter_song_dirs() if inspect_song_dir(d)["is_incomplete"]]

    if not targets:
        return {"status": "ok", "queued": 0, "video_ids": [], "items": [], "message": "✅ Tất cả bài hát trong Thư viện đều đã đầy đủ!"}

    items_meta = []
    for d in targets:
        vid = d.name
        cancelled_jobs.discard(vid)
        info = inspect_song_dir(d)
        # Lấy nhanh tên thật từ .prefetch.json nếu có để hiển thị đẹp ngay trên thanh tiến độ
        pf = d / ".prefetch.json"
        disp_title = info["title"]
        if disp_title == vid and pf.exists():
            try:
                disp_title = json.loads(pf.read_text(encoding="utf-8")).get("title") or vid
            except Exception:
                pass
        items_meta.append({"video_id": vid, "title": disp_title})
        jobs_status[vid] = {"status": "queued", "message": f"🔧 Chờ khôi phục & tách beat: {disp_title}..."}

    def _run_batch(dirs: list[Path]) -> None:
        for d in dirs:
            try:
                check_cancelled(d.name)
                recover_single_song_dir(d, prefer_engine="", sync_cloud=True)
            except JobCancelledError:
                jobs_status[d.name] = {"status": "cancelled", "message": "Đã hủy khôi phục."}
            except Exception as exc:
                log.warning(f"[Recover Error] {d.name}: {exc}")
                jobs_status[d.name] = {"status": "error", "message": str(exc)}

    background_tasks.add_task(_run_batch, targets)
    return {
        "status": "processing",
        "queued": len(items_meta),
        "video_ids": [x["video_id"] for x in items_meta],
        "items": items_meta,
        "message": f"🔧 Đang khôi phục & tách beat cho {len(items_meta)} bài thiếu thông tin...",
    }


@app.post("/api/library/import")
async def import_song_manual(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    title: str = Form(""),
    artist: str = Form("Imported"),
    use_as_instrumental: bool = Form(False),
    separate_now: bool = Form(False),
):
    orig_name = Path(file.filename or "audio.mp3").name
    ext = Path(orig_name).suffix.lower() or ".mp3"
    if ext not in AUDIO_EXTS:
        raise HTTPException(status_code=400, detail=f"Định dạng file không hỗ trợ: {ext}")

    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="File tải lên rỗng.")

    vid, meta_data = save_imported_audio(
        orig_name=orig_name,
        raw_bytes=raw_bytes,
        title=title,
        artist=artist,
        use_as_instrumental=use_as_instrumental,
        separate_now=separate_now,
    )

    if separate_now and not use_as_instrumental:
        jobs_status[vid] = {"status": "starting", "message": "Đang khởi tạo tác vụ tách beat..."}
        background_tasks.add_task(reseparate_song_pipeline, vid)
    else:
        compress_song_dir_audio(CACHE_DIR / vid)
        upload_song_async(vid, "import")

    return {"status": "ok", "video_id": vid, "data": meta_data, "separate_now": separate_now}


@app.post("/api/library/{video_id}/reseparate")
def reseparate_song(video_id: str, background_tasks: BackgroundTasks):
    vid = _require_safe_id(video_id)
    song_dir = CACHE_DIR / vid
    if not song_dir.exists() or not (song_dir / "meta.json").exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")

    current = jobs_status.get(vid, {})
    if current.get("status") not in _ACTIVE_JOB_STATES:
        cancelled_jobs.discard(vid)
        jobs_status[vid] = {"status": "starting", "message": "Đang khởi tạo tách beat lại..."}
        background_tasks.add_task(reseparate_song_pipeline, vid)

    return {"status": "processing", "video_id": vid}


@app.patch("/api/library/{video_id}")
def update_song_meta(video_id: str, req: UpdateSongMetaRequest):
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))
    if req.title.strip():
        data["title"] = req.title.strip()
    if req.artist.strip():
        data["artist"] = req.artist.strip()
    if req.category is not None:
        cat_clean = req.category.strip().lower()
        if cat_clean in ("vi", "jp", "kr", "cn", "en"):
            data["category"] = cat_clean
        elif cat_clean == "":
            data.pop("category", None)
    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    upload_song_async(vid, "meta")
    return {"status": "ok", "data": data}


@app.delete("/api/library/{video_id}")
def delete_song(video_id: str):
    vid = _require_safe_id(video_id)
    song_dir = CACHE_DIR / vid
    if not song_dir.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    shutil.rmtree(song_dir, ignore_errors=True)
    jobs_status.pop(vid, None)
    remove_songs_from_playlists_and_history([vid])
    delete_song_async(vid)
    return {"status": "ok", "deleted": vid}


# ================= STUDIO ADMIN (PC ONLY) =================

def _require_pc_admin() -> None:
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Tính năng quản trị kho chỉ dành cho máy tính PC chủ shop.")


class AdminBatchIdsRequest(BaseModel):
    video_ids: list[str] = []


class AdminBatchUpdateRequest(BaseModel):
    video_ids: list[str] = []
    action: str = "approve"  # "approve" | "unapprove" | "swap_title_artist" | "clean_titles"


class AdminBatchArtworkRequest(BaseModel):
    video_ids: list[str] = []
    mode: str = "store_then_crop"  # "store_then_crop" | "store_only" | "crop_existing"


class SongArtworkRequest(BaseModel):
    cover_url: str = ""
    mode: str = "store_then_crop"  # "store_then_crop" | "store_only" | "crop_existing"


@app.get("/api/admin/library")
def admin_list_library():
    """Quét toàn bộ kho nhạc chi tiết (bao gồm bài thiếu lời, trùng lặp, tên rác, thư mục lỗi)."""
    _require_pc_admin()
    return scan_admin_library()


@app.get("/api/admin/song/{video_id}")
def admin_get_song_detail(video_id: str):
    """Lấy đầy đủ meta.json + URL phát nhạc thử của 1 bài trong Trang Quản Trị."""
    _require_pc_admin()
    vid = _require_safe_id(video_id)
    song_dir = CACHE_DIR / vid
    mf = song_dir / "meta.json"
    if not mf.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(mf.read_text(encoding="utf-8"))
    enrich_meta_urls(song_dir, data)
    return data


@app.post("/api/admin/batch-delete")
def admin_batch_delete(req: AdminBatchIdsRequest):
    """Xóa hàng loạt nhiều bài khỏi máy local + Playlist/History + 1 commit nguyên tử trên Hugging Face."""
    _require_pc_admin()
    vids: list[str] = []
    for raw in req.video_ids or []:
        try:
            vids.append(_require_safe_id(str(raw).strip()))
        except HTTPException:
            continue
    vids = list(dict.fromkeys(vids))
    if not vids:
        return {"status": "ok", "deleted": [], "count": 0}

    deleted: list[str] = []
    for vid in vids:
        song_dir = CACHE_DIR / vid
        if song_dir.exists() and song_dir.is_dir():
            shutil.rmtree(song_dir, ignore_errors=True)
            deleted.append(vid)
        jobs_status.pop(vid, None)

    remove_songs_from_playlists_and_history(vids)
    # Đánh dấu pending_delete ngay lập tức (chặn sync 2 phút hồi sinh bài) & đẩy 1 commit xóa HF ở nền -> phản hồi tức thì <50ms!
    delete_songs_batch_async(vids)
    return {
        "status": "ok",
        "deleted": deleted,
        "count": len(deleted) or len(vids),
        "hf_ok": True,
        "hf_queued": True,
    }


@app.post("/api/admin/clean-garbage")
def admin_clean_garbage():
    """Dọn sạch các thư mục rác trong songs_cache/ thiếu meta.json hoặc JSON hỏng."""
    _require_pc_admin()
    scan = scan_admin_library()
    removed: list[str] = []
    for g in scan.get("garbage_dirs") or []:
        vid = str(g.get("video_id") or "")
        try:
            safe_vid = _require_safe_id(vid)
        except HTTPException:
            continue
        d = CACHE_DIR / safe_vid
        if d.exists() and d.is_dir():
            shutil.rmtree(d, ignore_errors=True)
            removed.append(safe_vid)
    if removed:
        delete_songs_batch_async(removed)
    return {"status": "ok", "removed": removed, "count": len(removed), "hf_ok": True}


@app.post("/api/admin/batch-update")
def admin_batch_update(req: AdminBatchUpdateRequest):
    """Cập nhật hàng loạt (duyệt / bỏ duyệt / đảo Tên↔Ca sĩ / dọn tên rác MV-Official) và đồng bộ 1 commit HF."""
    _require_pc_admin()
    action = (req.action or "").strip()
    if action not in ("approve", "unapprove", "swap_title_artist", "clean_titles"):
        raise HTTPException(status_code=400, detail="Hành động không hợp lệ.")

    updated: list[dict] = []
    updated_vids: list[str] = []
    now = round(time.time(), 3)

    for raw in dict.fromkeys(req.video_ids or []):
        try:
            vid = _require_safe_id(str(raw).strip())
        except HTTPException:
            continue
        mf = CACHE_DIR / vid / "meta.json"
        if not mf.exists():
            continue
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            continue

        changed = False
        if action == "approve":
            if not data.get("approved"):
                data["approved"] = True
                changed = True
        elif action == "unapprove":
            if data.get("approved") is not False:
                data["approved"] = False
                changed = True
        elif action == "swap_title_artist":
            old_t = str(data.get("title") or "").strip()
            old_a = str(data.get("artist") or "").strip()
            if old_t and old_a and old_a.lower() != "youtube":
                data["title"], data["artist"] = old_a, old_t
                changed = True
        elif action == "clean_titles":
            old_t = str(data.get("title") or "")
            old_a = str(data.get("artist") or "")
            new_t, new_a = clean_song_title_pro(old_t, old_a)
            if new_t != old_t or new_a != old_a:
                data["title"] = new_t
                data["artist"] = new_a
                changed = True

        if changed:
            data["updated_at"] = now
            mf.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            updated_vids.append(vid)
            updated.append({"video_id": vid, "title": data.get("title"), "artist": data.get("artist"), "approved": bool(data.get("approved"))})

    if updated_vids:
        upload_meta_batch_async(updated_vids, f"admin-{action}")
    return {"status": "ok", "action": action, "count": len(updated_vids), "updated": updated}


@app.post("/api/admin/batch-refetch-lyrics")
def admin_batch_refetch_lyrics(req: AdminBatchIdsRequest):
    """Tìm lại lời bài hát online hàng loạt (tối đa 40 bài/lượt) + tự cập nhật Romaji Nhật & đồng bộ 1 commit HF."""
    _require_pc_admin()
    vids = list(dict.fromkeys(str(x).strip() for x in (req.video_ids or []) if str(x).strip()))[:40]
    found_vids: list[str] = []
    results: list[dict] = []
    now = round(time.time(), 3)

    for raw in vids:
        try:
            vid = _require_safe_id(raw)
        except HTTPException:
            continue
        mf = CACHE_DIR / vid / "meta.json"
        if not mf.exists():
            continue
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            continue
        title = str(data.get("title") or "")
        artist = str(data.get("artist") or "")
        dur = int(data.get("duration") or 0)
        lrc_found, src, is_word = fetch_lyrics_with_meta(title, artist, dur, video_id=vid)
        if not lrc_found:
            results.append({"video_id": vid, "ok": False, "title": title})
            continue
        new_is_word = bool(is_word) or (
            is_ttml_content(lrc_found) and ttml_has_word_spans(lrc_found)
        )
        # Do not silently downgrade a Word-by-Word song in a batch.
        if ttml_has_word_spans(data.get("ttml") or "") and not new_is_word:
            results.append({
                "video_id": vid,
                "ok": False,
                "skipped": True,
                "source": src,
                "title": title,
            })
            continue
        preserve_original_lyrics(data)
        data["lrc"] = lrc_found
        if is_ttml_content(lrc_found):
            data["ttml"] = lrc_found
        else:
            data.pop("ttml", None)
        data["lyrics_source"] = src
        try:
            from server.lyrics_verify import verify_lyrics_match
            data["lyrics_verify"] = verify_lyrics_match(
                lrc=data.get("lrc") or "",
                ttml=data.get("ttml") or "",
                title=title,
                artist=artist,
                duration=dur,
            )
        except Exception:
            pass
        _attach_jp_romanization_safe(data, force=False, try_online=True)
        data["updated_at"] = now
        mf.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        found_vids.append(vid)
        results.append({
            "video_id": vid,
            "ok": True,
            "source": src,
            "is_word": new_is_word,
            "title": title,
            "verify_status": (data.get("lyrics_verify") or {}).get("status", ""),
        })

    if found_vids:
        upload_meta_batch_async(found_vids, "admin-batch-lyrics")
    return {"status": "ok", "found": len(found_vids), "total": len(vids), "results": results}


@app.post("/api/admin/batch-itunes-meta")
def admin_batch_itunes_meta(req: AdminBatchIdsRequest):
    """Tìm và áp dụng metadata chuẩn (Tên bài, Ca sĩ, Album, Năm, Thể loại & Ảnh bìa vuông) từ Spotify/iTunes/Deezer hàng loạt (tối đa 50 bài/lượt)."""
    _require_pc_admin()
    from concurrent.futures import ThreadPoolExecutor
    from server.itunes_meta import lookup_itunes_metadata

    vids = list(dict.fromkeys(str(x).strip() for x in (req.video_ids or []) if str(x).strip()))[:50]
    targets: list[tuple[str, Path, dict]] = []
    for raw in vids:
        try:
            vid = _require_safe_id(raw)
        except HTTPException:
            continue
        mf = CACHE_DIR / vid / "meta.json"
        if not mf.exists():
            continue
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            continue
        targets.append((vid, mf, data))

    def _lookup_one(entry: tuple[str, Path, dict]):
        vid, mf, data = entry
        title = str(data.get("title") or "")
        artist = str(data.get("artist") or "")
        dur = int(data.get("duration") or 0)
        found = lookup_itunes_metadata(title, artist, duration_sec=dur)
        art_saved = None
        if found and found.get("cover_url"):
            art_saved = save_artwork_from_url(mf.parent, str(found["cover_url"]), square_size=600)
        return vid, mf, data, found, art_saved

    updated_vids: list[str] = []
    art_updated_count = 0
    results: list[dict] = []
    now = round(time.time(), 3)

    if targets:
        with ThreadPoolExecutor(max_workers=4, thread_name_prefix="itunes") as pool:
            for vid, mf, data, found, art_saved in pool.map(_lookup_one, targets):
                if not found:
                    results.append({"video_id": vid, "ok": False, "title": str(data.get("title") or "")})
                    continue
                old_t = str(data.get("title") or "")
                old_a = str(data.get("artist") or "")
                data["title"] = found["title"] or old_t
                data["artist"] = found["artist"] or old_a
                if found.get("album"):
                    data["album"] = found["album"]
                if found.get("year"):
                    data["year"] = found["year"]
                if found.get("genre"):
                    data["genre"] = found["genre"]
                if art_saved:
                    data["artwork_source"] = str(found.get("source") or "itunes")
                    art_updated_count += 1
                new_cat = detect_song_category(
                    data["title"],
                    data["artist"],
                    lrc_sample=str(data.get("ttml") or data.get("lrc") or ""),
                    saved_category="",
                    genre=str(data.get("genre") or ""),
                    album=str(data.get("album") or ""),
                )
                data["category"] = new_cat
                data["updated_at"] = now
                mf.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
                updated_vids.append(vid)
                results.append({
                    "video_id": vid,
                    "ok": True,
                    "old_title": old_t,
                    "title": data["title"],
                    "artist": data["artist"],
                    "album": data.get("album", ""),
                    "year": data.get("year", 0),
                    "artwork_updated": bool(art_saved),
                    "source": found.get("source") or "itunes",
                })

    if updated_vids:
        upload_meta_batch_async(updated_vids, "admin-batch-itunes", include_thumb=bool(art_updated_count))
    return {
        "status": "ok",
        "updated": len(updated_vids),
        "artwork_updated": art_updated_count,
        "total": len(targets),
        "results": results,
    }


@app.post("/api/admin/batch-update-artwork")
def admin_batch_update_artwork(req: AdminBatchArtworkRequest):
    """Cập nhật CHỈ ảnh bìa vuông 1:1 (Spotify -> iTunes -> Deezer -> fallback cắt vuông) mà không ghi đè tên/ca sĩ đã sửa."""
    _require_pc_admin()
    from concurrent.futures import ThreadPoolExecutor
    from server.itunes_meta import lookup_itunes_metadata

    mode = (req.mode or "store_then_crop").strip().lower()
    if mode not in ("store_then_crop", "store_only", "crop_existing"):
        raise HTTPException(status_code=400, detail="Chế độ cập nhật ảnh bìa không hợp lệ.")

    vids = list(dict.fromkeys(str(x).strip() for x in (req.video_ids or []) if str(x).strip()))[:50]
    targets: list[tuple[str, Path, dict]] = []
    for raw in vids:
        try:
            vid = _require_safe_id(raw)
        except HTTPException:
            continue
        mf = CACHE_DIR / vid / "meta.json"
        if not mf.exists():
            continue
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            continue
        targets.append((vid, mf, data))

    def _fix_one(entry: tuple[str, Path, dict]):
        vid, mf, data = entry
        song_dir = mf.parent
        art_saved = None
        art_src = ""

        if mode in ("store_then_crop", "store_only"):
            title = str(data.get("title") or "")
            artist = str(data.get("artist") or "")
            dur = int(data.get("duration") or 0)
            found = lookup_itunes_metadata(title, artist, duration_sec=dur, strict_artist=True)
            if found and found.get("cover_url"):
                art_saved = save_artwork_from_url(song_dir, str(found["cover_url"]), square_size=600)
                if art_saved:
                    art_src = str(found.get("source") or "itunes")

        if not art_saved and mode in ("store_then_crop", "crop_existing"):
            thumb = song_dir / "thumb.jpg"
            if thumb.exists() and thumb.stat().st_size > 1000:
                try:
                    art_saved = save_artwork_bytes(song_dir, thumb.read_bytes(), square_size=600)
                    if art_saved:
                        art_src = "cropped_yt"
                except OSError:
                    pass
            elif mode == "store_then_crop":
                ensured = ensure_song_thumbnail(vid, song_dir, force=True)
                if ensured and ensured.exists():
                    art_saved = {"bytes": ensured.stat().st_size}
                    art_src = "cropped_yt"

        return vid, mf, data, art_saved, art_src

    updated_vids: list[str] = []
    store_count = 0
    cropped_count = 0
    results: list[dict] = []
    now = round(time.time(), 3)

    if targets:
        workers = 2 if mode == "crop_existing" else 4
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="artwork") as pool:
            for vid, mf, data, art_saved, art_src in pool.map(_fix_one, targets):
                if not art_saved:
                    results.append({"video_id": vid, "ok": False, "source": ""})
                    continue
                data["artwork_source"] = art_src
                data["updated_at"] = now
                mf.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
                updated_vids.append(vid)
                if art_src == "cropped_yt":
                    cropped_count += 1
                else:
                    store_count += 1
                results.append({"video_id": vid, "ok": True, "source": art_src})

    if updated_vids:
        upload_meta_batch_async(updated_vids, "admin-batch-artwork", include_thumb=True)
    return {
        "status": "ok",
        "updated": len(updated_vids),
        "store_updated": store_count,
        "cropped_updated": cropped_count,
        "total": len(targets),
        "results": results,
    }


@app.post("/api/admin/batch-romanize")
def admin_batch_romanize(req: AdminBatchIdsRequest):
    """Lấy Romaji chính chủ (Lyrical Nonsense -> MeCab) hàng loạt cho các bài tiếng Nhật đã chọn."""
    _require_pc_admin()
    vids = list(dict.fromkeys(str(x).strip() for x in (req.video_ids or []) if str(x).strip()))[:50]
    updated_vids: list[str] = []
    ln_count = 0
    now = round(time.time(), 3)

    for raw in vids:
        try:
            vid = _require_safe_id(raw)
        except HTTPException:
            continue
        mf = CACHE_DIR / vid / "meta.json"
        if not mf.exists():
            continue
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            continue
        res = _attach_jp_romanization_safe(data, force=True, try_online=True)
        if res.get("roman_lines"):
            data["updated_at"] = now
            mf.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            updated_vids.append(vid)
            if data.get("roman_source") == "lyrical_nonsense":
                ln_count += 1

    if updated_vids:
        upload_meta_batch_async(updated_vids, "admin-batch-romaji")
    return {"status": "ok", "updated": len(updated_vids), "lyrical_nonsense": ln_count}


@app.post("/api/admin/batch-requeue-kaggle")
def admin_batch_requeue_kaggle(req: AdminBatchIdsRequest):
    """Đẩy các bài đã chọn vào hàng chờ Kaggle GPU để tách lại beat (đồng thời giữ hoặc xóa bản cũ tùy user)."""
    _require_pc_admin()
    items: list[dict] = []
    for raw in dict.fromkeys(req.video_ids or []):
        try:
            vid = _require_safe_id(str(raw).strip())
        except HTTPException:
            continue
        mf = CACHE_DIR / vid / "meta.json"
        title, artist = vid, "YouTube"
        if mf.exists():
            try:
                d = json.loads(mf.read_text(encoding="utf-8"))
                title = str(d.get("title") or vid)
                artist = str(d.get("artist") or "YouTube")
            except Exception:
                pass
        items.append({
            "video_id": vid,
            "url": f"https://www.youtube.com/watch?v={vid}",
            "title": title,
            "artist": artist,
            "source": "admin-requeue",
        })
    if not items:
        return {"status": "ok", "added": 0}
    res = enqueue_kaggle_batch_items(items)
    return {"status": "ok", **res}


def _attach_rap_sections_safe(song_dir: Path, meta: dict, force: bool = False) -> None:
    """Chạy bộ phát hiện đoạn Rap đa phương thức và gắn rap_sections/rap_meta vào meta.json.
    Không ghi đè nếu chủ shop đã chỉnh sửa đoạn Rap thủ công (source == 'manual'), trừ khi force=True."""
    if not force:
        existing = meta.get("rap_sections") or []
        if any((s or {}).get("source") == "manual" for s in existing if isinstance(s, dict)):
            return
    try:
        res = detect_rap_sections(
            song_dir,
            ttml=str(meta.get("ttml") or ""),
            lrc=str(meta.get("lrc") or ""),
            title=str(meta.get("title") or ""),
            artist=str(meta.get("artist") or ""),
            duration=float(meta.get("duration") or 0),
        )
        meta["rap_sections"] = res.get("rap_sections") or []
        meta["rap_meta"] = res.get("rap_meta") or {}
    except Exception as e:
        log.warning(f"[RapDetector Warning] {song_dir.name}: {e}")


def _attach_jp_romanization_safe(meta: dict, force: bool = False, try_online: bool = True) -> dict:
    """Ưu tiên lấy sẵn Romaji tiếng Nhật chuẩn từ Lyrical Nonsense (UtaTime), fallback MeCab (Cutlet).
    Không ghi đè nếu chủ shop đã chỉnh tay (roman_source == 'manual'), trừ khi force=True."""
    if not force and meta.get("roman_source") == "manual" and meta.get("roman_lines"):
        return {
            "roman_lines": meta.get("roman_lines") or [],
            "roman_source": "manual",
            "matched_rate": 1.0,
            "source_url": "",
        }
    try:
        res = fetch_or_build_japanese_romanization(
            title=str(meta.get("title") or ""),
            artist=str(meta.get("artist") or ""),
            ttml=str(meta.get("ttml") or ""),
            lrc=str(meta.get("lrc") or ""),
            try_online=try_online,
        )
        lines = res.get("roman_lines") or []
        if lines:
            meta["roman_lines"] = lines
            meta["roman_source"] = res.get("roman_source") or "cutlet"
            if res.get("source_url"):
                meta["roman_url"] = res["source_url"]
            else:
                meta.pop("roman_url", None)
        elif force:
            meta.pop("roman_lines", None)
            meta.pop("roman_source", None)
            meta.pop("roman_url", None)
        return res
    except Exception as e:
        log.warning(f"[JPRomanizer Warning] {meta.get('video_id', '')}: {e}")
        return {"roman_lines": [], "roman_source": "", "matched_rate": 0.0, "source_url": ""}


class UpdateRapSectionsRequest(BaseModel):
    action: str = "save"  # "save" | "reanalyze"
    rap_sections: list[dict] = []


class UpdateSongRomanRequest(BaseModel):
    action: str = "fetch_online"  # "fetch_online" | "auto" | "save"
    roman_lines: list[str] = []


# ================= LYRICS, OFFSET, ROMANIZE =================

@app.post("/api/song/{video_id}/romanize")
def update_song_romanization(video_id: str, req: UpdateSongRomanRequest):
    """Lấy Romaji chính chủ (Lyrical Nonsense), tạo lại bằng MeCab (Cutlet), hoặc lưu Romaji sửa tay."""
    vid = _require_safe_id(video_id)
    song_dir = CACHE_DIR / vid
    meta_file = song_dir / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))

    matched_rate = 0.0
    if req.action == "save":
        cleaned = [str(x or "").strip() for x in (req.roman_lines or [])]
        if any(cleaned):
            data["roman_lines"] = cleaned
            data["roman_source"] = "manual"
            data.pop("roman_url", None)
            matched_rate = 1.0
        else:
            data.pop("roman_lines", None)
            data.pop("roman_source", None)
            data.pop("roman_url", None)
    elif req.action == "auto":
        res = _attach_jp_romanization_safe(data, force=True, try_online=False)
        matched_rate = float(res.get("matched_rate") or 0.0)
    else:
        res = _attach_jp_romanization_safe(data, force=True, try_online=True)
        matched_rate = float(res.get("matched_rate") or 0.0)

    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    enrich_meta_urls(song_dir, data)
    upload_song_async(vid, "romanize")
    return {
        "status": "ok",
        "roman_source": data.get("roman_source") or "",
        "roman_url": data.get("roman_url") or "",
        "matched_rate": matched_rate,
        "count": len(data.get("roman_lines") or []),
        "data": data,
    }

@app.post("/api/song/{video_id}/rap-sections")
def update_song_rap_sections(video_id: str, req: UpdateRapSectionsRequest):
    """Lưu đoạn Rap thủ công (source='manual') hoặc phân tích lại đoạn Rap cho bài hát."""
    vid = _require_safe_id(video_id)
    song_dir = CACHE_DIR / vid
    meta_file = song_dir / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))

    if req.action == "reanalyze":
        # Nếu bài có vocals.mp3 trên Cloud nhưng chưa ở local, thử kéo về để phân tích âm học chuẩn nhất
        if data.get("vocals_url") and not (song_dir / "vocals.mp3").exists():
            try:
                ensure_song_file_local(vid, "vocals.mp3")
            except Exception:
                pass
        _attach_rap_sections_safe(song_dir, data, force=True)
    else:
        cleaned: list[dict] = []
        for idx, item in enumerate(req.rap_sections or []):
            if not isinstance(item, dict):
                continue
            try:
                st = round(max(0.0, float(item.get("start", 0))), 2)
                en = round(max(0.0, float(item.get("end", 0))), 2)
            except (TypeError, ValueError):
                continue
            if en <= st + 1.0:
                continue
            cleaned.append({
                "id": f"rap_{len(cleaned) + 1}",
                "start": st,
                "end": en,
                "confidence": 1.0,
                "source": "manual",
                "preview": str(item.get("preview") or "Đoạn Rap thủ công")[:60],
            })
        cleaned.sort(key=lambda x: x["start"])
        for i, c in enumerate(cleaned):
            c["id"] = f"rap_{i + 1}"
        data["rap_sections"] = cleaned
        dur = float(data.get("duration") or 0)
        total_rap = sum(c["end"] - c["start"] for c in cleaned)
        rap_ratio = round(min(1.0, total_rap / max(10.0, dur)), 3) if dur > 0 else 0.0
        data["rap_meta"] = {
            "mode": "manual",
            "is_full_rap": rap_ratio >= 0.72,
            "rap_ratio": rap_ratio,
        }

    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    enrich_meta_urls(song_dir, data)
    upload_song_async(vid, "rap-sections")
    return {"status": "ok", "data": data}


@app.post("/api/lyrics/{video_id}")
def update_lyrics(video_id: str, req: UpdateLyricsRequest):
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))

    raw_ttml = extract_ttml_from_input(req.ttml) or extract_ttml_from_input(req.lrc)
    preserve_original_lyrics(data)
    if raw_ttml:
        data["ttml"] = raw_ttml
        data["lrc"] = ""
    else:
        data["lrc"] = req.lrc or ""
        data.pop("ttml", None)

    _attach_rap_sections_safe(CACHE_DIR / vid, data, force=False)
    _attach_jp_romanization_safe(data, force=False, try_online=True)
    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    enrich_meta_urls(CACHE_DIR / vid, data)
    upload_song_async(vid, "lyrics")
    return {"status": "ok", "data": data}


@app.post("/api/lyrics/{video_id}/restore-original")
def restore_original_lyrics(video_id: str):
    """Khôi phục bản lời đầu tiên của bài (TTML hoặc LRC) trước khi bị sửa."""
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))
    orig_ttml = (data.get("original_ttml") or "").strip()
    orig_lrc = (data.get("original_lrc") or "").strip()
    if orig_ttml:
        data["ttml"] = orig_ttml
        data["lrc"] = ""
    elif orig_lrc:
        data["lrc"] = orig_lrc
        data.pop("ttml", None)
    else:
        raise HTTPException(status_code=400, detail="Bài này không có bản lời gốc dự phòng để khôi phục.")
    _attach_jp_romanization_safe(data, force=False, try_online=True)
    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    enrich_meta_urls(CACHE_DIR / vid, data)
    upload_song_async(vid, "restore-lyrics")
    return {"status": "ok", "data": data}


@app.post("/api/library/{video_id}/itunes-meta")
def api_lookup_itunes_meta(video_id: str, req: ItunesMetaRequest):
    """Tra cứu (và tùy chọn áp dụng) metadata chuẩn từ iTunes Search API."""
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))

    title = req.title.strip() or data.get("title", "")
    artist = req.artist.strip() or data.get("artist", "")
    duration = int(data.get("duration") or 0)

    from server.itunes_meta import lookup_itunes_metadata
    found = lookup_itunes_metadata(title, artist, duration_sec=duration)
    if not found:
        raise HTTPException(status_code=404, detail="Không tìm thấy metadata khớp trên iTunes.")

    if req.apply:
        song_dir = CACHE_DIR / vid
        art_saved = None
        if found.get("cover_url"):
            art_saved = save_artwork_from_url(song_dir, str(found["cover_url"]), square_size=600)
        data["title"] = found["title"] or data.get("title", "")
        data["artist"] = found["artist"] or data.get("artist", "")
        if found.get("album"):
            data["album"] = found["album"]
        if found.get("year"):
            data["year"] = found["year"]
        if found.get("genre"):
            data["genre"] = found["genre"]
        if art_saved:
            data["artwork_source"] = str(found.get("source") or "itunes")
        data["category"] = detect_song_category(
            data["title"],
            data["artist"],
            lrc_sample=str(data.get("ttml") or data.get("lrc") or ""),
            saved_category="",
            genre=str(data.get("genre") or ""),
            album=str(data.get("album") or ""),
        )
        data["updated_at"] = round(time.time(), 3)
        meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        enrich_meta_urls(song_dir, data)
        upload_song_async(vid, "itunes-meta")
        return {"status": "applied", "meta": found, "data": data, "artwork_updated": bool(art_saved)}

    return {"status": "ok", "meta": found}


@app.post("/api/library/{video_id}/artwork")
def api_update_song_artwork(video_id: str, req: SongArtworkRequest):
    """Cập nhật ảnh bìa vuông 1:1 cho 1 bài (từ URL tùy chọn, tự tìm Spotify/iTunes/Deezer, hoặc cắt vuông ảnh hiện có)."""
    vid = _require_safe_id(video_id)
    song_dir = CACHE_DIR / vid
    meta_file = song_dir / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))

    art_saved = None
    art_src = ""
    cover_url = (req.cover_url or "").strip()
    mode = (req.mode or "store_then_crop").strip().lower()

    if cover_url:
        art_saved = save_artwork_from_url(song_dir, cover_url, square_size=600)
        if not art_saved:
            raise HTTPException(status_code=400, detail="Không thể tải hoặc chuyển đổi ảnh bìa từ URL đã nhập.")
        art_src = "custom_url"
    else:
        if mode in ("store_then_crop", "store_only"):
            from server.itunes_meta import lookup_itunes_metadata
            found = lookup_itunes_metadata(
                str(data.get("title") or ""),
                str(data.get("artist") or ""),
                duration_sec=int(data.get("duration") or 0),
                strict_artist=True,
            )
            if found and found.get("cover_url"):
                art_saved = save_artwork_from_url(song_dir, str(found["cover_url"]), square_size=600)
                if art_saved:
                    art_src = str(found.get("source") or "itunes")
        if not art_saved and mode in ("store_then_crop", "crop_existing"):
            thumb = song_dir / "thumb.jpg"
            if thumb.exists() and thumb.stat().st_size > 1000:
                art_saved = save_artwork_bytes(song_dir, thumb.read_bytes(), square_size=600)
                if art_saved:
                    art_src = "cropped_yt"
            elif mode == "store_then_crop":
                ensured = ensure_song_thumbnail(vid, song_dir, force=True)
                if ensured and ensured.exists():
                    art_saved = {"bytes": ensured.stat().st_size}
                    art_src = "cropped_yt"

    if not art_saved:
        raise HTTPException(status_code=404, detail="Không tìm được ảnh bìa phù hợp.")

    data["artwork_source"] = art_src
    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    enrich_meta_urls(song_dir, data)
    upload_song_async(vid, "artwork-update")
    return {"status": "ok", "artwork_source": art_src, "thumbnail": data["thumbnail"], "data": data}


@app.post("/api/lyrics/{video_id}/candidates")
def list_lyrics_candidates(video_id: str, req: RefetchLyricsRequest):
    """Chỉ dành cho Admin/Local: tìm đồng thời mọi nguồn lời khả dụng để chọn và tinh chỉnh/AI sync."""
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Chỉ khả dụng trên chế độ Admin/Local.")
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))
    title = req.title.strip() or data.get("title", "")
    artist = req.artist.strip() or data.get("artist", "")
    duration = int(data.get("duration") or 0)
    candidates = fetch_all_lyrics_candidates(
        title,
        artist,
        duration,
        video_id=vid,
        album=str(data.get("album") or ""),
    )
    return {"status": "ok", "candidates": candidates}


@app.post("/api/lyrics/{video_id}/refetch")
def refetch_lyrics(video_id: str, req: RefetchLyricsRequest):
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))

    title = req.title.strip() or data.get("title", "")
    artist = req.artist.strip() or data.get("artist", "")
    duration = int(data.get("duration") or 0)

    found_lrc, source, is_word = fetch_lyrics_with_meta(
        title,
        artist,
        duration,
        video_id=vid,
        album=str(data.get("album") or ""),
        exclude_sources=req.exclude_sources,
    )

    if not found_lrc:
        if req.exclude_sources:
            raise HTTPException(
                status_code=404,
                detail="Không còn nguồn lời nào khác cho bài hát này.",
            )
        raise HTTPException(
            status_code=404,
            detail=f"Không tìm thấy lời cho '{title}' - '{artist}' trên Unison, KuGou (bài tiếng Trung), LyricsPlus, BetterLyrics, NetEase, BiniLyrics, lrc.red, Potato, YouTube Music và LRCLIB.",
        )

    current_is_word = ttml_has_word_spans(data.get("ttml") or "")
    new_is_word = bool(is_word) or (
        is_ttml_content(found_lrc) and ttml_has_word_spans(found_lrc)
    )
    if current_is_word and not new_is_word and not req.force:
        return JSONResponse(
            status_code=409,
            content={
                "status": "confirm_replace",
                "message": (
                    f"Bản lời hiện tại là Word-by-Word.\n"
                    f"Bản mới từ {source} là Line-by-Line.\n"
                    f"Bạn có muốn thay bằng bản kém hơn không?"
                ),
                "source": source,
            },
        )

    preserve_original_lyrics(data)
    if is_ttml_content(found_lrc):
        data["lrc"] = ""
        data["ttml"] = found_lrc
    else:
        data["lrc"] = found_lrc
        data.pop("ttml", None)
    data["lyrics_source"] = source
    try:
        from server.lyrics_verify import verify_lyrics_match
        data["lyrics_verify"] = verify_lyrics_match(
            lrc=data.get("lrc") or "",
            ttml=data.get("ttml") or "",
            title=title,
            artist=artist,
            duration=duration,
        )
    except Exception:
        pass
    _attach_jp_romanization_safe(data, force=False, try_online=True)
    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    enrich_meta_urls(CACHE_DIR / vid, data)
    upload_song_async(vid, "refetch-lyrics")
    return {"status": "ok", "source": source, "is_word": new_is_word, "data": data}


@app.post("/api/lyrics/{video_id}/auto-align")
def start_auto_align_lyrics(video_id: str, req: AutoAlignRequest, background_tasks: BackgroundTasks):
    """Tự động căn lời Line-by-Line / plain text thành Word-by-Word TTML bằng AI MMS_FA trên vocals.mp3."""
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    if not is_aligner_ready():
        raise HTTPException(status_code=503, detail="Chưa cài thư viện torchaudio để tự căn lời bằng AI.")

    cur = get_align_status(vid)
    if cur.get("status") == "aligning":
        return {"status": "aligning", "video_id": vid, "message": cur.get("message", "Đang căn lời...")}

    background_tasks.add_task(run_auto_align_job, vid, req.lyrics or "")
    return {"status": "aligning", "video_id": vid, "message": "✨ Đang khởi chạy AI căn lời từng chữ..."}


@app.get("/api/lyrics/{video_id}/align-status")
def auto_align_lyrics_status(video_id: str):
    vid = _require_safe_id(video_id)
    st = get_align_status(vid)
    if st.get("status") == "done" and isinstance(st.get("data"), dict):
        enrich_meta_urls(CACHE_DIR / vid, st["data"])
    return st


@app.post("/api/offset/{video_id}")
def update_offset(video_id: str, req: UpdateOffsetRequest):
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))
    data["offset_ms"] = int(req.offset_ms)
    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    upload_song_async(vid, "offset")
    return {"status": "ok", "offset_ms": data["offset_ms"]}


@app.post("/api/pitch/{video_id}")
def update_pitch(video_id: str, req: UpdatePitchRequest):
    vid = _require_safe_id(video_id)
    meta_file = CACHE_DIR / vid / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")
    data = json.loads(meta_file.read_text(encoding="utf-8"))
    data["pitch"] = max(-6, min(6, int(req.pitch)))
    data["updated_at"] = round(time.time(), 3)
    meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    upload_song_async(vid, "pitch")
    return {"status": "ok", "pitch": data["pitch"]}


@app.post("/api/romanize")
def romanize_lines(req: RomanizeRequest):
    return {"romanized": romanize_lines_list(req.lines)}


# ================= SEPARATOR CONFIG, THUMBNAILS, SHUTDOWN =================

@app.get("/api/separator-config")
def get_sep_config():
    return {**load_sep_config(), "local_ai": get_local_ai_status()}


@app.post("/api/separator-config")
def set_sep_config(req: SepConfigRequest):
    cfg = save_sep_config(
        req.engine,
        req.colab_url,
        req.local_model,
        req.karaoke_mode,
        req.auto_align_lyrics,
        req.prefer_official_inst,
    )
    return {"status": "ok", "config": cfg}


@app.get("/api/local-ai/status")
def local_ai_status():
    return get_local_ai_status()


@app.get("/api/healthz")
def healthz():
    """Health check nhẹ cho Docker / Hugging Face Spaces."""
    with _cache_fetch_lock:
        count = int(_cache_fetch_stats.get("count") or 0)
        total_ms = float(_cache_fetch_stats.get("total_ms") or 0.0)
        last_ms = _cache_fetch_stats.get("last_ms")
        last_file = _cache_fetch_stats.get("last_file") or ""
    return {
        "ok": True,
        "cloud_mode": CLOUD_MODE,
        "cache_fetch_last_ms": last_ms,
        "cache_fetch_avg_ms": round(total_ms / count, 1) if count else None,
        "cache_fetch_last_file": last_file,
    }


@app.get("/api/auth/status")
def auth_status(request: Request):
    return {
        "cloud_mode": CLOUD_MODE,
        "pin_required": is_pin_required(),
        "authenticated": is_request_authenticated(request),
    }


@app.post("/api/auth/login")
def auth_login(req: PinLoginRequest, request: Request, response: Response):
    if not is_pin_required():
        return {"status": "ok", "authenticated": True}
    ip = get_client_ip(request)
    limited, retry_after = check_rate_limited(ip)
    if limited:
        raise HTTPException(
            status_code=429,
            detail=f"Nhập sai quá nhiều lần. Vui lòng thử lại sau {retry_after} giây.",
        )
    if not verify_pin(req.pin):
        record_failed_attempt(ip)
        raise HTTPException(status_code=401, detail="Mã PIN không đúng.")
    clear_failed_attempts(ip)
    is_https = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=make_session_token(),
        max_age=SESSION_MAX_AGE_SECONDS,
        httponly=True,
        samesite="lax",
        secure=is_https,
        path="/",
    )
    return {"status": "ok", "authenticated": True}


@app.post("/api/auth/logout")
def auth_logout(response: Response):
    response.delete_cookie(key=SESSION_COOKIE_NAME, path="/")
    return {"status": "ok", "authenticated": False}


@app.post("/api/local-ai/install")
def local_ai_install():
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Chế độ Cloud không hỗ trợ cài đặt thư viện trực tiếp.")
    return start_local_ai_install()


@app.get("/api/system-health")
def system_health():
    return {**get_system_health(), "cloud_mode": CLOUD_MODE}


@app.post("/api/system/update-ytdlp")
def update_ytdlp():
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Chế độ Cloud không hỗ trợ cập nhật yt-dlp trực tiếp.")
    return start_ytdlp_update()


@app.post("/api/system/cloud-sync")
def trigger_cloud_sync():
    """Đồng bộ 2 chiều metadata thư viện, cấu hình & playlist với HF Private Dataset."""
    return sync_metadata_from_cloud()


class UpdateMvsepKeyRequest(BaseModel):
    api_key: str = ""


@app.post("/api/system/mvsep-key")
def update_local_mvsep_key(req: UpdateMvsepKeyRequest):
    """Lưu MVSep API key vào bộ nhớ Local (chỉ Local mode, không log, không đồng bộ Cloud)."""
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Chỉ hỗ trợ lưu MVSep API key ở chế độ Local.")
    key = (req.api_key or "").strip()
    if len(key) < 8 or len(key) > 256:
        raise HTTPException(status_code=400, detail="MVSep API key không hợp lệ.")
    key_file = CACHE_DIR / ".mvsep_key"
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = key_file.with_suffix(".tmp")
    tmp.write_text(key, encoding="utf-8")
    tmp.replace(key_file)
    try:
        import os as _os
        _os.chmod(key_file, 0o600)
    except OSError:
        pass
    os.environ["MVSEP_API_KEY"] = key
    import server.config as _cfg
    _cfg.MVSEP_API_KEY = key
    return {"status": "ok", "configured": True}


class CookiesBrowserRequest(BaseModel):
    browser: str = ""


@app.get("/api/system/youtube-auth-status")
def get_youtube_auth_status():
    """Trả trạng thái kết nối YouTube Music cục bộ (cookies.txt hoặc đọc từ trình duyệt)."""
    cookie_path = Path(YDL_BASE_OPTS.get("cookiefile") or COOKIE_FILE)
    has_file = False
    file_bytes = 0
    try:
        if cookie_path.exists() and cookie_path.stat().st_size > 20:
            has_file = True
            file_bytes = cookie_path.stat().st_size
    except OSError:
        pass
    browser = get_cookies_browser()
    method = "cookies_file" if has_file else (f"browser:{browser}" if browser else "none")
    return {
        "connected": bool(has_file or browser),
        "has_cookie_file": has_file,
        "cookie_file_bytes": file_bytes,
        "cookies_browser": browser,
        "method": method,
    }


@app.post("/api/system/cookies-browser")
def update_cookies_browser(req: CookiesBrowserRequest):
    """Bật/tắt chế độ yt-dlp tự đọc phiên đăng nhập YouTube từ trình duyệt cục bộ."""
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Chỉ hỗ trợ đọc cookie trình duyệt khi chạy trên máy cá nhân.")
    try:
        saved = set_cookies_browser(req.browser)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "status": "ok",
        "cookies_browser": saved,
        "message": (
            f"✅ Đã bật tự động dùng phiên YouTube từ trình duyệt {saved.title()}."
            if saved
            else "Đã tắt tự động đọc cookie từ trình duyệt."
        ),
    }


@app.post("/api/system/cookies")
def update_runtime_cookies(req: UpdateCookiesRequest):
    """Cập nhật cookies.txt trực tiếp từ giao diện web & lưu vào HF Private Dataset (đã bảo vệ bởi PIN)."""
    txt = (req.cookies_text or "").strip()
    if len(txt) < 30 or ("\t" not in txt and "Netscape" not in txt):
        raise HTTPException(
            status_code=400,
            detail="Nội dung không giống file cookies.txt chuẩn Netscape (cần xuất từ trình duyệt bằng tiện ích Get cookies.txt LOCALLY).",
        )
    saved_path = apply_runtime_cookies(txt + "\n")
    upload_cookies_to_cloud(txt + "\n")
    return {
        "status": "ok",
        "path": str(saved_path),
        "bytes": len(txt.encode("utf-8")),
        "message": "✅ Đã cập nhật cookies YouTube và tự động lưu lên kho riêng Cloud!",
    }


# ================= SHOP LYRICS REQUESTS (NHẮC CHỦ SHOP + AUTOPILOT + DISCORD) =================

@app.get("/api/shop-requests")
def api_list_shop_requests(refresh: bool = False):
    return list_shop_requests(force_refresh=refresh)


@app.get("/api/shop-requests/progress")
def api_shop_requests_progress():
    return get_autopilot_progress()


@app.post("/api/shop-requests")
def api_submit_shop_request(req: ShopRequestCreate):
    raw_vid = (req.video_id or "").strip() or (extract_video_id_from_url(req.url) or "")
    vid = _require_safe_id(raw_vid)
    entry = submit_shop_request(
        vid,
        req.title,
        req.artist,
        req.note,
        kind=req.kind,
        url=req.url,
    )
    return {"status": "ok", "request": entry}


@app.post("/api/shop-requests/process")
def api_process_shop_requests(req: ShopProcessRequest | None = None):
    vid = _require_safe_id(req.video_id) if (req and req.video_id.strip()) else ""
    return trigger_shop_requests_processing(vid)


@app.delete("/api/shop-requests/{video_id}")
def api_delete_shop_request(video_id: str):
    vid = _require_safe_id(video_id)
    ok = delete_shop_request(vid)
    return {"status": "ok" if ok else "not_found", "video_id": vid}


@app.post("/api/shop-requests/autopilot")
def api_toggle_shop_autopilot(req: ShopAutopilotRequest):
    cur = load_sep_config()
    cfg = save_sep_config(
        cur["engine"],
        cur["colab_url"],
        cur["local_model"],
        cur["karaoke_mode"],
        cur["auto_align_lyrics"],
        cur["prefer_official_inst"],
        shop_autopilot=bool(req.enabled),
    )
    if cfg.get("shop_autopilot"):
        start_shop_autopilot_loop()
    return {"status": "ok", "autopilot_enabled": cfg.get("shop_autopilot", True)}


@app.post("/api/shop-requests/test-discord")
def api_test_discord_webhook():
    ok, msg = send_discord_notification(
        title="Kiểm tra kết nối Discord",
        artist="Karaoke Studio",
        video_id="test",
        note="🔔 Tin nhắn thử nghiệm — nếu thấy dòng này nghĩa là Discord Bot đã kết nối thành công!",
        completed=False,
        blocking=True,
    )
    if not ok:
        raise HTTPException(status_code=400, detail=msg)
    return {"status": "ok", "detail": msg}


# ================= PLAYLISTS & RECENT HISTORY =================

@app.get("/api/playlists")
def api_get_playlists():
    return get_playlists_and_history()


@app.post("/api/playlists")
def api_save_playlist(req: PlaylistSaveRequest):
    try:
        pl = create_or_rename_playlist(req.name, req.icon, req.id)
        return {"status": "ok", "playlist": pl}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.delete("/api/playlists/{playlist_id}")
def api_delete_playlist(playlist_id: str):
    ok = delete_playlist(playlist_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Không tìm thấy playlist.")
    return {"status": "ok", "deleted": playlist_id}


@app.post("/api/playlists/{playlist_id}/songs")
def api_update_playlist_song(playlist_id: str, req: PlaylistSongRequest):
    vid = _require_safe_id(req.video_id)
    try:
        res = update_playlist_song(playlist_id, vid, req.action)
        return {"status": "ok", **res}
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.post("/api/history")
def api_record_history(req: HistoryRecordRequest):
    vid = _require_safe_id(req.video_id)
    hist = record_play_history(vid, req.title, req.artist)
    play_count = 0
    meta_file = CACHE_DIR / vid / "meta.json"
    if meta_file.exists():
        try:
            data = json.loads(meta_file.read_text(encoding="utf-8"))
            play_count = int(data.get("play_count") or 0) + 1
            data["play_count"] = play_count
            data["updated_at"] = round(time.time(), 3)
            meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            upload_song_async(vid, "play-count")
        except Exception:
            pass
    return {"status": "ok", "count": len(hist), "play_count": play_count}


@app.post("/api/system/cleanup-storage")
def cleanup_storage():
    """Dọn dung lượng: xóa original.mp3 thừa, nén MP3 (beat 160k / vocals 96k), xóa model thừa & ảnh preview tạm."""
    originals_freed = 0
    originals_count = 0
    compressed_freed = 0
    compressed_count = 0
    for song_dir in iter_song_dirs():
        freed = cleanup_redundant_original(song_dir)
        if freed > 0:
            originals_freed += freed
            originals_count += 1
        c_freed = compress_song_dir_audio(song_dir)
        if c_freed > 0:
            compressed_freed += c_freed
            compressed_count += 1

    models_res = cleanup_unused_models()

    thumbs_freed = 0
    thumbs_count = 0
    if THUMBS_DIR.exists():
        for f in THUMBS_DIR.iterdir():
            if f.is_file():
                try:
                    thumbs_freed += f.stat().st_size
                    f.unlink()
                    thumbs_count += 1
                except OSError:
                    pass

    total_freed = originals_freed + compressed_freed + models_res["freed_bytes"] + thumbs_freed
    return {
        "status": "ok",
        "originals_removed": originals_count,
        "originals_freed_mb": round(originals_freed / (1024 * 1024), 1),
        "compressed_songs": compressed_count,
        "compressed_freed_mb": round(compressed_freed / (1024 * 1024), 1),
        "models_removed": models_res["removed_files"],
        "models_freed_mb": round(models_res["freed_bytes"] / (1024 * 1024), 1),
        "thumbs_removed": thumbs_count,
        "thumbs_freed_mb": round(thumbs_freed / (1024 * 1024), 1),
        "total_freed_mb": round(total_freed / (1024 * 1024), 1),
    }


class CacheCleanRequest(BaseModel):
    clean_temp_and_orig: bool = True
    clean_old_models: bool = True
    clean_cloud_audio: bool = False


def _dir_size_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    if path.is_file():
        try:
            return path.stat().st_size
        except OSError:
            return 0
    total = 0
    for f in path.rglob("*"):
        if f.is_file():
            try:
                total += f.stat().st_size
            except OSError:
                pass
    return total


def _collect_cache_stats() -> dict:
    from server.cloud_sync import is_cloud_sync_enabled

    models_dir = BASE_DIR / "models_cache"
    songs_bytes = _dir_size_bytes(CACHE_DIR)
    models_bytes = _dir_size_bytes(models_dir)

    # 1. Model AI cũ không còn dùng (torch_cache MMS_FA ~1.2GB + aligner.onnx thừa)
    old_models_bytes = 0
    old_models_items: list[str] = []
    torch_cache_dir = models_dir / "torch_cache"
    if torch_cache_dir.exists():
        sz = _dir_size_bytes(torch_cache_dir)
        if sz > 0:
            old_models_bytes += sz
            old_models_items.append(f"MMS_FA cũ ({round(sz / (1024 * 1024), 1)} MB)")
    onnx_dup = models_dir / "tunestudio_aligner" / "aligner.onnx"
    if onnx_dup.exists() and (models_dir / "tunestudio_aligner" / "aligner_fp16.pt").exists():
        sz = _dir_size_bytes(onnx_dup)
        old_models_bytes += sz
        old_models_items.append(f"aligner.onnx thừa ({round(sz / (1024 * 1024), 1)} MB)")

    # 2. Tệp rác tạm + preview thumbs (giữ nguyên original.mp3 cho trình phát nhạc /music)
    temp_and_orig_bytes = 0
    temp_and_orig_count = 0
    cloud_audio_bytes = 0
    cloud_audio_songs = 0
    temp_exts = {".wav", ".webm", ".m4a", ".flac", ".part", ".ytdl", ".tmp"}

    for song_dir in iter_song_dirs():
        song_mp3_bytes = 0
        for fp in song_dir.iterdir():
            if not fp.is_file():
                continue
            if fp.suffix.lower() in temp_exts:
                temp_and_orig_bytes += fp.stat().st_size
                temp_and_orig_count += 1
            elif fp.name in ("instrumental.mp3", "vocals.mp3", "original.mp3", "source.mp3"):
                song_mp3_bytes += fp.stat().st_size
        if song_mp3_bytes > 0 and (song_dir / "meta.json").exists():
            cloud_audio_bytes += song_mp3_bytes
            cloud_audio_songs += 1

    if THUMBS_DIR.exists():
        for f in THUMBS_DIR.iterdir():
            if f.is_file():
                temp_and_orig_bytes += f.stat().st_size
                temp_and_orig_count += 1

    return {
        "songs_cache_mb": round(songs_bytes / (1024 * 1024), 1),
        "models_cache_mb": round(models_bytes / (1024 * 1024), 1),
        "total_mb": round((songs_bytes + models_bytes) / (1024 * 1024), 1),
        "old_models_mb": round(old_models_bytes / (1024 * 1024), 1),
        "old_models_items": old_models_items,
        "temp_and_orig_mb": round(temp_and_orig_bytes / (1024 * 1024), 1),
        "temp_and_orig_count": temp_and_orig_count,
        "cloud_audio_mb": round(cloud_audio_bytes / (1024 * 1024), 1),
        "cloud_audio_songs": cloud_audio_songs,
        "cloud_enabled": is_cloud_sync_enabled(),
    }


@app.get("/api/cache/stats")
def api_cache_stats():
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Chỉ hỗ trợ dọn bộ nhớ đệm trên bản cài đặt máy tính.")
    return {"status": "ok", **_collect_cache_stats()}


@app.post("/api/cache/clean")
def api_cache_clean(req: CacheCleanRequest):
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Chỉ hỗ trợ dọn bộ nhớ đệm trên bản cài đặt máy tính.")

    from server.cloud_sync import _get_hf_api, is_cloud_sync_enabled
    from server.config import HF_DATASET_REPO

    freed_temp = 0
    freed_models = 0
    freed_cloud = 0
    removed_temp_files = 0
    removed_model_items: list[str] = []
    evicted_cloud_songs = 0
    skipped_unbacked_songs = 0

    active_vids = {
        vid for vid, st in jobs_status.items()
        if isinstance(st, dict) and st.get("status") in ("downloading", "separating", "aligning", "queued")
    }

    # 1. Xóa tệp rác tạm + ảnh preview tạm (giữ nguyên original.mp3 cho trình phát nhạc /music)
    if req.clean_temp_and_orig:
        temp_exts = {".wav", ".webm", ".m4a", ".flac", ".part", ".ytdl", ".tmp"}
        for song_dir in iter_song_dirs():
            if song_dir.name in active_vids:
                continue
            freed_orig = cleanup_redundant_original(song_dir)
            if freed_orig > 0:
                freed_temp += freed_orig
                removed_temp_files += 1
            for fp in list(song_dir.iterdir()):
                if fp.is_file() and fp.suffix.lower() in temp_exts:
                    try:
                        freed_temp += fp.stat().st_size
                        fp.unlink()
                        removed_temp_files += 1
                    except OSError:
                        pass
            # Xóa thư mục rỗng hoàn toàn không có meta & không có nhạc
            if not any(song_dir.iterdir()):
                try:
                    song_dir.rmdir()
                except OSError:
                    pass
        if THUMBS_DIR.exists():
            for f in list(THUMBS_DIR.iterdir()):
                if f.is_file():
                    try:
                        freed_temp += f.stat().st_size
                        f.unlink()
                        removed_temp_files += 1
                    except OSError:
                        pass

    # 2. Xóa model AI cũ không còn dùng (MMS_FA torch_cache ~1.2GB + aligner.onnx thừa + unused separator models)
    if req.clean_old_models:
        models_dir = BASE_DIR / "models_cache"
        torch_cache_dir = models_dir / "torch_cache"
        if torch_cache_dir.exists():
            sz = _dir_size_bytes(torch_cache_dir)
            try:
                shutil.rmtree(torch_cache_dir)
                freed_models += sz
                if sz > 0:
                    removed_model_items.append("torch_cache (MMS_FA cũ)")
            except OSError:
                pass
        onnx_dup = models_dir / "tunestudio_aligner" / "aligner.onnx"
        if onnx_dup.exists() and (models_dir / "tunestudio_aligner" / "aligner_fp16.pt").exists():
            try:
                freed_models += onnx_dup.stat().st_size
                onnx_dup.unlink()
                removed_model_items.append("aligner.onnx (bản trùng)")
            except OSError:
                pass
        unused_res = cleanup_unused_models()
        freed_models += int(unused_res.get("freed_bytes") or 0)
        removed_model_items.extend(unused_res.get("removed_files") or [])

    # 3. Giải phóng MP3 cục bộ CHỈ cho các bài đã xác nhận sao lưu an toàn trên Hugging Face!
    if req.clean_cloud_audio:
        if not is_cloud_sync_enabled():
            raise HTTPException(status_code=400, detail="Chưa kết nối Hugging Face Cloud Sync nên không thể giải phóng MP3 cục bộ.")
        try:
            api = _get_hf_api()
            repo_files = set(api.list_repo_files(repo_id=HF_DATASET_REPO, repo_type="dataset"))
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Không thể xác minh danh sách bài trên Hugging Face: {exc}")

        backed_vids = {
            parts[1]
            for fpath in repo_files
            if fpath.startswith("songs_cache/") and fpath.endswith("/instrumental.mp3")
            for parts in (fpath.split("/"),)
            if len(parts) == 3
        }

        for song_dir in iter_song_dirs():
            vid = song_dir.name
            if vid in active_vids or not (song_dir / "meta.json").exists():
                continue
            if vid not in backed_vids:
                if any((song_dir / fn).exists() for fn in ("instrumental.mp3", "vocals.mp3", "original.mp3")):
                    skipped_unbacked_songs += 1
                continue
            removed_any = False
            for fn in ("instrumental.mp3", "vocals.mp3", "original.mp3", "source.mp3"):
                fp = song_dir / fn
                if fp.exists():
                    try:
                        freed_cloud += fp.stat().st_size
                        fp.unlink()
                        removed_any = True
                    except OSError:
                        pass
            if removed_any:
                evicted_cloud_songs += 1

    total_freed = freed_temp + freed_models + freed_cloud
    return {
        "status": "ok",
        "freed_temp_mb": round(freed_temp / (1024 * 1024), 1),
        "freed_models_mb": round(freed_models / (1024 * 1024), 1),
        "freed_cloud_mb": round(freed_cloud / (1024 * 1024), 1),
        "total_freed_mb": round(total_freed / (1024 * 1024), 1),
        "removed_temp_files": removed_temp_files,
        "removed_model_items": removed_model_items,
        "evicted_cloud_songs": evicted_cloud_songs,
        "skipped_unbacked_songs": skipped_unbacked_songs,
        "stats": _collect_cache_stats(),
    }


@app.get("/api/thumb/{video_id}")
def get_thumbnail(video_id: str, v: str = Query("")):
    safe_id = "".join(ch for ch in str(video_id) if ch.isalnum() or ch in ("-", "_"))
    if not safe_id:
        raise HTTPException(status_code=400, detail="ID ảnh bìa không hợp lệ.")

    cache_hdr = "private, max-age=604800" if v else "private, max-age=3600, must-revalidate"
    song_dir = CACHE_DIR / safe_id
    if song_dir.is_dir():
        saved = ensure_song_thumbnail(safe_id, song_dir)
        if saved and saved.exists():
            return FileResponse(
                str(saved),
                media_type="image/jpeg",
                headers={"Cache-Control": cache_hdr},
            )

    THUMBS_DIR.mkdir(parents=True, exist_ok=True)
    thumb_path = THUMBS_DIR / f"{safe_id}.jpg"
    if not thumb_path.exists():
        for quality in ("maxresdefault.jpg", "hqdefault.jpg"):
            try:
                r = requests.get(f"https://i.ytimg.com/vi/{safe_id}/{quality}", timeout=4)
                if r.status_code == 200 and len(r.content) > 1000:
                    thumb_path.write_bytes(r.content)
                    break
            except Exception:
                continue
    if thumb_path.exists():
        return FileResponse(
            str(thumb_path),
            media_type="image/jpeg",
            headers={"Cache-Control": cache_hdr},
        )
    raise HTTPException(status_code=404, detail="Không tải được ảnh bìa.")


# ================= KAGGLE BATCH QUEUE (NHẬP PLAYLIST SPOTIFY / YOUTUBE TỪ APP) =================

class BatchImportRequest(BaseModel):
    text: str
    prefer_audio_over_mv: bool = True


@app.get("/api/batch-queue")
def api_get_batch_queue(refresh: bool = False):
    items = list_kaggle_batch_queue(force_refresh=refresh)
    pending = sum(1 for x in items if x.get("status") == "pending")
    return {"items": items, "pending": pending, "total": len(items)}


@app.post("/api/batch-queue/import")
def api_import_batch_queue(req: BatchImportRequest):
    if not (req.text or "").strip():
        raise HTTPException(status_code=400, detail="Vui lòng dán ít nhất 1 link Spotify, Playlist YouTube hoặc tên bài hát.")
    existing_ids: set[str] = set()
    existing_songs: list[dict] = []
    for d in iter_song_dirs():
        mf = d / "meta.json"
        if not mf.exists():
            continue
        existing_ids.add(d.name)
        try:
            meta = json.loads(mf.read_text(encoding="utf-8"))
            existing_songs.append({"video_id": d.name, "title": meta.get("title", ""), "artist": meta.get("artist", "")})
        except Exception:
            pass
    # Lọc luôn các bài đang nằm sẵn ở trạng thái pending trong hàng chờ Kaggle
    for q_it in list_kaggle_batch_queue(force_refresh=False):
        if q_it.get("status") == "pending" and q_it.get("video_id"):
            existing_ids.add(str(q_it["video_id"]))
            existing_songs.append({
                "video_id": str(q_it["video_id"]),
                "title": q_it.get("title", ""),
                "artist": q_it.get("artist", ""),
            })
    resolved = resolve_batch_input_text(
        req.text,
        prefer_audio_over_mv=req.prefer_audio_over_mv,
        existing_ids=existing_ids,
        existing_songs=existing_songs,
        max_items=120,
    )
    enq = enqueue_kaggle_batch_items(resolved["items"]) if resolved["items"] else {"added": 0, "pending_total": 0, "synced_hf": False}
    kaggle_auto = None
    if enq["added"] > 0 and not CLOUD_MODE:
        kaggle_auto = maybe_auto_trigger_kaggle(enq["pending_total"])
    return {
        "status": "ok",
        "added": enq["added"],
        "pending_total": enq["pending_total"],
        "synced_hf": enq["synced_hf"],
        "skipped_existing": resolved["skipped_existing"],
        "upgraded_mv": resolved["upgraded_mv"],
        "errors": resolved["errors"],
        "kaggle_auto": kaggle_auto,
        "items": list_kaggle_batch_queue(force_refresh=False),
    }


class KaggleConfigRequest(BaseModel):
    username: str = ""
    api_token: str = ""
    api_key: str = ""
    kernel_slug: str = ""
    auto_trigger: bool | None = None
    min_batch_size: int | None = None


@app.get("/api/kaggle-config")
def api_get_kaggle_config(check_live: bool = False):
    cfg = load_kaggle_config()
    live = get_kaggle_kernel_live_status() if (check_live and cfg.get("configured") and not CLOUD_MODE) else None
    return {"config": cfg, "live": live}


@app.post("/api/kaggle-config")
def api_save_kaggle_config(req: KaggleConfigRequest):
    try:
        cfg = save_kaggle_config(
            username=req.username,
            api_token=req.api_token or req.api_key,
            kernel_slug=req.kernel_slug,
            auto_trigger=req.auto_trigger,
            min_batch_size=req.min_batch_size,
        )
        return {"status": "ok", "config": cfg}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/kaggle/trigger")
def api_trigger_kaggle_gpu():
    try:
        res = trigger_kaggle_gpu_run(reason="manual_ui")
        return {"status": "ok", **res}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.delete("/api/batch-queue/{video_id}")
def api_delete_batch_queue_item(video_id: str):
    if video_id not in ("__clear_pending__", "__clear_done__"):
        video_id = _require_safe_id(video_id)
    ok = remove_kaggle_batch_item(video_id)
    return {"status": "ok", "removed": ok, "items": list_kaggle_batch_queue(force_refresh=False)}


# ================= PHÒNG HÁT KARAOKE QR SYNC (ĐỢT 3) =================

class CreateRoomRequest(BaseModel):
    host_name: str = "Màn hình chính"


class HostSyncRoomRequest(BaseModel):
    host_token: str
    now_playing: dict | None = None
    queue_preview: list[dict] = []
    since_cmd: int = 0


class GuestRoomCommandRequest(BaseModel):
    action: str
    payload: dict = {}
    sender: str = "Khách"


class CloseRoomRequest(BaseModel):
    host_token: str


@app.get("/api/songs/{video_id}/pitch")
def api_get_song_pitch_track(video_id: str):
    """Trả về đường cao độ mẫu pitch.json (ưu tiên local, sau đó tải từ Gateway / Hugging Face, cuối cùng trích từ vocals.mp3)."""
    vid = _require_safe_id(video_id)
    song_dir = CACHE_DIR / vid
    local_pitch = song_dir / "pitch.json"

    # 1) Dùng ngay pitch.json local nếu đã có
    if local_pitch.exists() and local_pitch.stat().st_size > 10:
        try:
            data = json.loads(local_pitch.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("points"):
                return data
        except Exception as exc:
            log.debug("invalid local pitch.json for %s: %s", vid, exc)

    # 2) Thử tải pitch.json từ Shared Gateway (khi chạy Desktop / Local Hybrid)
    if SHARED_GATEWAY_URL:
        try:
            gw_url = f"{SHARED_GATEWAY_URL.rstrip('/')}/api/songs/{vid}/pitch"
            resp = requests.get(gw_url, timeout=8.0)
            if resp.ok:
                data = resp.json()
                if isinstance(data, dict) and data.get("points"):
                    if song_dir.exists():
                        try:
                            local_pitch.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
                        except Exception as write_exc:
                            log.debug("cache remote pitch.json failed for %s: %s", vid, write_exc)
                    return data
        except Exception as gw_exc:
            log.debug("gateway pitch fallback skipped for %s: %s", vid, gw_exc)

    # 3) Thử tải trực tiếp từ Hugging Face nếu có cấu hình repo + token
    try:
        from server.config import HF_DATASET_REPO, HF_TOKEN
        if HF_DATASET_REPO and HF_TOKEN:
            import tempfile
            from huggingface_hub import hf_hub_download
            with tempfile.TemporaryDirectory(prefix=f"pitch_dl_{vid}_") as td:
                dl_path = Path(
                    hf_hub_download(
                        repo_id=HF_DATASET_REPO,
                        repo_type="dataset",
                        filename=f"songs_cache/{vid}/pitch.json",
                        token=HF_TOKEN,
                        local_dir=td,
                    )
                )
                data = json.loads(dl_path.read_text(encoding="utf-8"))
                if isinstance(data, dict) and data.get("points"):
                    if song_dir.exists():
                        try:
                            local_pitch.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
                        except Exception as write_exc:
                            log.debug("cache hf pitch.json failed for %s: %s", vid, write_exc)
                    return data
    except Exception as hf_exc:
        log.debug("hf pitch fallback skipped for %s: %s", vid, hf_exc)

    # 4) Fallback cục bộ: tự trích từ vocals.mp3 / original.mp3 nếu thư mục bài tồn tại
    if not song_dir.exists():
        raise HTTPException(status_code=404, detail="Bài này chưa có dữ liệu cao độ.")
    try:
        if not (song_dir / "vocals.mp3").exists() and not local_pitch.exists():
            try:
                from server.cloud_sync import ensure_song_audio_local
                ensure_song_audio_local(vid, include_vocals=True)
            except Exception as sync_exc:
                log.debug("ensure_song_audio_local for pitch %s skipped: %s", vid, sync_exc)
        from server.pitch_track import get_or_create_pitch_track
        return get_or_create_pitch_track(song_dir)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except Exception as exc:
        log.warning("pitch track failed for %s: %s", vid, exc)
        raise HTTPException(status_code=500, detail=f"Không thể tạo dữ liệu cao độ cho bài hát: {exc}")


@app.post("/api/rooms/create")
def api_create_room(req: CreateRoomRequest | None = None):
    name = req.host_name if req else "Màn hình chính"
    info = create_room(host_name=name)
    return {"status": "ok", **info}


@app.post("/api/rooms/{code}/sync")
def api_sync_room_host(code: str, req: HostSyncRoomRequest):
    res = update_host_state(code, req.host_token, req.now_playing, req.queue_preview, since_cmd=req.since_cmd)
    if res is None:
        raise HTTPException(status_code=404, detail="Phòng hát đã đóng hoặc token không hợp lệ.")
    return {"status": "ok", **res}


@app.get("/api/rooms/{code}/state")
def api_get_room_state(code: str, guest_id: str = "", guest_name: str = "Khách"):
    res = get_guest_state(code, guest_id=guest_id, guest_name=guest_name)
    if res is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy phòng hát này (có thể chủ phòng đã đóng).")
    return {"status": "ok", **res}


@app.post("/api/rooms/{code}/command")
def api_send_room_command(code: str, req: GuestRoomCommandRequest):
    try:
        cmd = push_guest_command(code, req.action, req.payload, sender=req.sender)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    if cmd is None:
        raise HTTPException(status_code=404, detail="Phòng hát không tồn tại hoặc đã đóng.")
    return {"status": "ok", "command": cmd}


@app.delete("/api/rooms/{code}")
def api_close_room(code: str, req: CloseRoomRequest):
    ok = close_room(code, req.host_token)
    return {"status": "ok", "closed": ok}


# ================= EXPORT VIDEO =================

class ExportVideoRequest(BaseModel):
    video_id: str
    include_vocals: bool = False
    include_guide_vocal: bool = False
    background_image: str = ""  # custom image URL, defaults to thumbnail
    quality: str = "1080p"  # "1080p" | "720p" | "9:16"
    fps: int = 30  # 30 | 60
    include_romanization: bool = True
    start_sec: float = 0.0
    end_sec: float | None = None


_video_export_lock = threading.Lock()
_video_export_jobs: dict[str, dict] = {}
_VIDEO_EXPORT_TTL_SEC = 900.0


def _cleanup_video_export_job(job_id: str) -> None:
    with _video_export_lock:
        job = _video_export_jobs.pop(job_id, None)
    if not job:
        return
    for key in ("output_path", "tmp_bg"):
        p = job.get(key)
        if p:
            try:
                Path(p).unlink(missing_ok=True)
            except OSError:
                pass


def _prune_old_video_export_jobs() -> None:
    now = time.time()
    stale: list[str] = []
    with _video_export_lock:
        for jid, info in _video_export_jobs.items():
            if info.get("status") != "running" and (now - float(info.get("updated_at") or 0)) > _VIDEO_EXPORT_TTL_SEC:
                stale.append(jid)
    for jid in stale:
        _cleanup_video_export_job(jid)


def _prepare_video_export(req: ExportVideoRequest) -> tuple[str, Path, dict, Path | None, Path | None]:
    vid = _require_safe_id(req.video_id)
    song_dir = CACHE_DIR / vid
    meta_file = song_dir / "meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy bài hát.")

    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    if not (song_dir / "instrumental.mp3").exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy file nhạc nền (instrumental.mp3).")

    if not (meta.get("ttml") or meta.get("lrc")):
        raise HTTPException(status_code=400, detail="Bài hát không có lời để xuất video.")

    bg_path: Path | None = None
    tmp_bg: Path | None = None
    if req.background_image and req.background_image.startswith(("http://", "https://")):
        try:
            resp = requests.get(req.background_image, timeout=10)
            if resp.ok and len(resp.content) > 1000:
                tmp_bg = song_dir / f".export_bg_{int(time.time() * 1000)}.jpg"
                tmp_bg.write_bytes(resp.content)
                bg_path = tmp_bg
        except Exception:
            pass
    return vid, song_dir, meta, bg_path, tmp_bg


@app.post("/api/export/video/start")
def start_export_video(req: ExportVideoRequest):
    """Khởi chạy tác vụ xuất video MP4 ở nền (Local Only) để giao diện hiển thị thanh tiến độ theo thời gian thực."""
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Tính năng xuất video chỉ hỗ trợ trên bản Local.")

    _prune_old_video_export_jobs()
    vid, song_dir, meta, bg_path, tmp_bg = _prepare_video_export(req)

    import uuid
    job_id = uuid.uuid4().hex[:12]
    output_path = song_dir / f".export_{vid}_{job_id}.mp4"
    safe_title = re.sub(r'[\\/:*?"<>|]+', "_", str(meta.get("title") or vid)).strip() or vid
    filename = f"{safe_title}_karaoke.mp4"
    cancel_event = threading.Event()
    now = time.time()

    with _video_export_lock:
        _video_export_jobs[job_id] = {
            "job_id": job_id,
            "video_id": vid,
            "status": "running",
            "progress": 1,
            "message": "Đang khởi tạo tác vụ xuất video...",
            "error": "",
            "filename": filename,
            "output_path": str(output_path),
            "tmp_bg": str(tmp_bg) if tmp_bg else "",
            "cancel_event": cancel_event,
            "started_at": now,
            "updated_at": now,
        }

    def _on_progress(pct: int, msg: str) -> None:
        with _video_export_lock:
            j = _video_export_jobs.get(job_id)
            if j and j["status"] == "running":
                j["progress"] = pct
                j["message"] = msg
                j["updated_at"] = time.time()

    def _worker() -> None:
        from server.video_export import ExportCancelledError, render_karaoke_video
        try:
            render_karaoke_video(
                song_dir=song_dir,
                meta=meta,
                output_path=output_path,
                include_vocals=req.include_vocals,
                include_guide_vocal=req.include_guide_vocal,
                background_path=bg_path,
                quality=req.quality,
                fps=req.fps,
                include_romanization=req.include_romanization,
                start_sec=req.start_sec,
                end_sec=req.end_sec,
                on_progress=_on_progress,
                cancel_event=cancel_event,
            )
            with _video_export_lock:
                j = _video_export_jobs.get(job_id)
                if j:
                    j["status"] = "done"
                    j["progress"] = 100
                    j["message"] = "Xuất video hoàn tất!"
                    j["updated_at"] = time.time()
        except ExportCancelledError:
            output_path.unlink(missing_ok=True)
            with _video_export_lock:
                j = _video_export_jobs.get(job_id)
                if j:
                    j["status"] = "cancelled"
                    j["message"] = "Đã hủy xuất video."
                    j["updated_at"] = time.time()
        except Exception as exc:
            output_path.unlink(missing_ok=True)
            log.warning(f"[Video Export Error] {vid}: {exc}")
            with _video_export_lock:
                j = _video_export_jobs.get(job_id)
                if j:
                    j["status"] = "error"
                    j["error"] = str(exc)
                    j["message"] = f"Lỗi: {exc}"
                    j["updated_at"] = time.time()
        finally:
            if tmp_bg:
                tmp_bg.unlink(missing_ok=True)

    threading.Thread(target=_worker, daemon=True, name=f"video-export-{job_id}").start()
    return {"job_id": job_id, "filename": filename}


@app.get("/api/export/video/status/{job_id}")
def get_export_video_status(job_id: str):
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Tính năng xuất video chỉ hỗ trợ trên bản Local.")
    with _video_export_lock:
        j = _video_export_jobs.get(job_id)
        if not j:
            raise HTTPException(status_code=404, detail="Không tìm thấy tác vụ xuất video.")
        return {
            "job_id": j["job_id"],
            "status": j["status"],
            "progress": int(j.get("progress") or 0),
            "message": str(j.get("message") or ""),
            "error": str(j.get("error") or ""),
            "filename": str(j.get("filename") or ""),
            "elapsed_sec": round(max(0.0, time.time() - float(j.get("started_at") or time.time())), 1),
        }


@app.post("/api/export/video/cancel/{job_id}")
def cancel_export_video(job_id: str):
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Tính năng xuất video chỉ hỗ trợ trên bản Local.")
    with _video_export_lock:
        j = _video_export_jobs.get(job_id)
        if not j:
            return {"status": "missing"}
        ev = j.get("cancel_event")
        if ev is not None:
            ev.set()
        return {"status": "cancelling"}


@app.get("/api/export/video/download/{job_id}")
def download_export_video(job_id: str, background_tasks: BackgroundTasks):
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Tính năng xuất video chỉ hỗ trợ trên bản Local.")
    with _video_export_lock:
        j = _video_export_jobs.get(job_id)
        if not j:
            raise HTTPException(status_code=404, detail="File video đã hết hạn hoặc không tồn tại.")
        if j.get("status") != "done":
            raise HTTPException(status_code=409, detail="Video chưa xuất xong.")
        out_path = Path(str(j.get("output_path") or ""))
        filename = str(j.get("filename") or "karaoke.mp4")
    if not out_path.exists():
        _cleanup_video_export_job(job_id)
        raise HTTPException(status_code=404, detail="Không tìm thấy file video đã xuất.")
    background_tasks.add_task(_cleanup_video_export_job, job_id)
    return FileResponse(
        str(out_path),
        media_type="video/mp4",
        filename=filename,
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/export/video")
def export_video(req: ExportVideoRequest, background_tasks: BackgroundTasks):
    """Xuất video karaoke MP4 trực tiếp (Local Only): nền ảnh bìa mờ + nhạc nền + chữ chạy karaoke."""
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Tính năng xuất video chỉ hỗ trợ trên bản Local.")

    from server.video_export import render_karaoke_video

    vid, song_dir, meta, bg_path, tmp_bg = _prepare_video_export(req)
    output_path = song_dir / f".export_{vid}.mp4"
    try:
        render_karaoke_video(
            song_dir=song_dir,
            meta=meta,
            output_path=output_path,
            include_vocals=req.include_vocals,
            include_guide_vocal=req.include_guide_vocal,
            background_path=bg_path,
            quality=req.quality,
            fps=req.fps,
            include_romanization=req.include_romanization,
            start_sec=req.start_sec,
            end_sec=req.end_sec,
        )
    except FileNotFoundError as exc:
        output_path.unlink(missing_ok=True)
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        output_path.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        output_path.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail=str(exc))
    finally:
        if tmp_bg:
            tmp_bg.unlink(missing_ok=True)

    safe_title = re.sub(r'[\\/:*?"<>|]+', "_", str(meta.get("title") or vid)).strip() or vid
    background_tasks.add_task(lambda p: p.unlink(missing_ok=True), output_path)
    return FileResponse(
        str(output_path),
        media_type="video/mp4",
        filename=f"{safe_title}_karaoke.mp4",
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/shutdown")
def shutdown_server():
    """Tắt an toàn tiến trình Uvicorn khi người dùng bấm nút trên máy Local (khóa khi chạy Cloud)."""
    if CLOUD_MODE:
        raise HTTPException(status_code=403, detail="Chế độ Cloud không cho phép tắt server từ trình duyệt.")

    def kill_soon():
        time.sleep(0.5)
        try:
            os.kill(os.getpid(), signal.SIGTERM)
        except Exception:
            pass
        time.sleep(0.35)
        os._exit(0)

    threading.Thread(target=kill_soon, daemon=True).start()
    return {"status": "shutting_down", "message": "Server đang tắt..."}
