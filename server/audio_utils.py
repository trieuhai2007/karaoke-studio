from __future__ import annotations

import logging

import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

from server.aligner import is_aligner_ready
from server.cloud_sync import get_cloud_sync_status
from server.config import BASE_DIR, CACHE_DIR, COOKIE_FILE, get_mvsep_api_key
from server.library import get_cache_size_bytes, iter_song_dirs
from server.separator import get_local_ai_status, load_sep_config

logger = logging.getLogger(__name__)

def find_ffmpeg() -> str | None:
    """Tìm đường dẫn ffmpeg đáng tin cậy trên macOS, Linux và Windows."""
    found = shutil.which("ffmpeg")
    if found:
        return found

    if sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA", "")
        prog_data = os.environ.get("ProgramData", "")
        user_prof = os.environ.get("USERPROFILE", "")
        win_candidates = [
            r"C:\ffmpeg\bin\ffmpeg.exe",
            r"C:\Program Files\ffmpeg\bin\ffmpeg.exe",
            os.path.join(local_app, r"Microsoft\WinGet\Links\ffmpeg.exe") if local_app else "",
            os.path.join(local_app, r"Programs\ffmpeg\bin\ffmpeg.exe") if local_app else "",
            os.path.join(prog_data, r"chocolatey\bin\ffmpeg.exe") if prog_data else "",
            os.path.join(user_prof, r"scoop\shims\ffmpeg.exe") if user_prof else "",
        ]
        for candidate in win_candidates:
            if candidate and os.path.isfile(candidate):
                return candidate
        return None

    for candidate in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg", "/snap/bin/ffmpeg"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


LOSSLESS_AUDIO_EXTS = {".wav", ".flac", ".alac", ".aiff", ".aif"}
MP3_STANDARD_BITRATES_KBPS = (96, 112, 128, 160, 192, 224, 256, 320)
_RAW_AUDIO_EXTS = (".webm", ".m4a", ".opus", ".ogg", ".aac", ".flac", ".wav", ".alac", ".aiff", ".aif", ".mp3")
_TEMP_SUFFIXES = (".part", ".ytdl", ".tmp", ".norm.mp3", ".enc.mp3", ".cmp.mp3", ".aligned.mp3")


def find_ffprobe() -> str | None:
    """Tìm đường dẫn ffprobe đáng tin cậy trên macOS, Linux và Windows."""
    found = shutil.which("ffprobe")
    if found:
        return found

    ffmpeg = find_ffmpeg()
    if ffmpeg:
        sibling = Path(ffmpeg).with_name("ffprobe.exe" if sys.platform == "win32" else "ffprobe")
        if sibling.is_file():
            return str(sibling)

    for candidate in ("/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe", "/usr/bin/ffprobe", "/snap/bin/ffprobe"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def _probe_mp3_bitrate_kbps(audio_path: Path) -> int:
    try:
        from mutagen.mp3 import MP3
        info = MP3(str(audio_path)).info
        if info and getattr(info, "bitrate", None):
            return int(round(info.bitrate / 1000.0))
    except Exception:
        pass
    return 0


def probe_audio_bitrate_kbps(audio_path: Path) -> int:
    """Đọc bitrate thực tế (kbps) của file audio bất kỳ (MP3/M4A/Opus/WebM/OGG/AAC...)."""
    if not audio_path.exists():
        return 0
    if audio_path.suffix.lower() == ".mp3":
        mp3_kbps = _probe_mp3_bitrate_kbps(audio_path)
        if mp3_kbps > 0:
            return mp3_kbps

    ffprobe = find_ffprobe()
    if ffprobe:
        for entry in ("stream=bit_rate", "format=bit_rate"):
            try:
                cmd = [ffprobe, "-v", "error"]
                if entry.startswith("stream="):
                    cmd.extend(["-select_streams", "a:0"])
                cmd.extend(["-show_entries", entry, "-of", "default=noprint_wrappers=1:nokey=1", str(audio_path)])
                raw = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=10).decode("utf-8", errors="ignore").strip()
                for line in raw.splitlines():
                    line = line.strip()
                    if line.isdigit():
                        bps = int(line)
                        if bps > 0:
                            return int(round(bps / 1000.0))
            except Exception:
                continue

    try:
        from mutagen import File as MutagenFile
        m = MutagenFile(str(audio_path))
        if m and m.info and getattr(m.info, "bitrate", None):
            return int(round(m.info.bitrate / 1000.0))
    except Exception:
        pass
    return 0


def snap_mp3_bitrate_kbps(src_kbps: int, cap_kbps: int = 256, min_kbps: int = 96) -> int:
    """Làm tròn về mức bitrate CBR chuẩn MP3 gần nhất, không vượt cap_kbps (tránh upscale phí dung lượng)."""
    allowed = [b for b in MP3_STANDARD_BITRATES_KBPS if min_kbps <= b <= cap_kbps]
    if not allowed:
        return max(min_kbps, cap_kbps)
    return min(allowed, key=lambda b: (abs(b - src_kbps), -b))


def resolve_target_bitrate_kbps(src_path: Path, cap_kbps: int = 256, min_kbps: int = 96) -> int:
    """Chọn bitrate MP3 đích: lossless/nguồn cao -> cap_kbps (256k); nguồn lossy thấp hơn -> giữ sát nguồn, KHÔNG upscale."""
    if src_path.suffix.lower() in LOSSLESS_AUDIO_EXTS:
        return cap_kbps
    src_kbps = probe_audio_bitrate_kbps(src_path)
    if src_kbps <= 0 or src_kbps >= cap_kbps:
        return cap_kbps
    return snap_mp3_bitrate_kbps(src_kbps, cap_kbps=cap_kbps, min_kbps=min_kbps)


def find_downloaded_raw_audio(song_dir: Path, stem: str) -> Path | None:
    """Tìm file audio thô yt-dlp vừa tải (ví dụ original.webm / original.m4a / original.opus / original.mp3)."""
    matches: list[Path] = []
    for p in song_dir.glob(f"{stem}.*"):
        if not p.is_file():
            continue
        low = p.name.lower()
        if any(low.endswith(sfx) for sfx in _TEMP_SUFFIXES):
            continue
        if p.suffix.lower() in _RAW_AUDIO_EXTS and p.stat().st_size > 10_000:
            matches.append(p)
    if not matches:
        return None
    matches.sort(key=lambda f: (f.suffix.lower() != ".mp3", f.stat().st_mtime), reverse=True)
    return matches[0]


def normalize_audio_loudness(
    audio_path: Path,
    target_i: float = -14.0,
    target_tp: float = -1.5,
    bitrate: str | None = None,
) -> bool:
    """Chuẩn hóa âm lượng MP3 về -14 LUFS, giữ nguyên bitrate nguồn (tối đa 256k, không upscale)."""
    ffmpeg = find_ffmpeg()
    if not ffmpeg or not audio_path.exists():
        return False

    effective_bitrate = bitrate or f"{resolve_target_bitrate_kbps(audio_path, cap_kbps=256)}k"
    tmp_out = audio_path.with_suffix(".norm.mp3")
    try:
        cmd = [
            ffmpeg,
            "-y",
            "-i", str(audio_path),
            "-af", f"loudnorm=I={target_i}:TP={target_tp}:LRA=11",
            "-c:a", "libmp3lame",
            "-b:a", effective_bitrate,
            str(tmp_out),
        ]
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90)
        if res.returncode == 0 and tmp_out.exists() and tmp_out.stat().st_size > 10_000:
            tmp_out.replace(audio_path)
            return True
    except Exception as exc:
        logger.warning(f"[Loudnorm Warning]: {exc}")
    finally:
        tmp_out.unlink(missing_ok=True)
    return False


def compress_audio_mp3(audio_path: Path, target_kbps: int = 160, threshold_kbps: int | None = None) -> int:
    """Nén MP3 về bitrate mục tiêu nếu file hiện tại vượt ngưỡng (tránh nén chồng nhiều lần). Trả về số byte tiết kiệm."""
    if not audio_path.exists() or audio_path.stat().st_size < 20_000:
        return 0
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        return 0

    cur_kbps = _probe_mp3_bitrate_kbps(audio_path)
    cutoff = threshold_kbps if threshold_kbps is not None else (target_kbps + 18)
    if cur_kbps > 0 and cur_kbps <= cutoff:
        return 0

    orig_size = audio_path.stat().st_size
    tmp_out = audio_path.with_suffix(".cmp.mp3")
    try:
        cmd = [
            ffmpeg, "-y",
            "-i", str(audio_path),
            "-vn",
            "-c:a", "libmp3lame",
            "-b:a", f"{target_kbps}k",
            str(tmp_out),
        ]
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90)
        if res.returncode == 0 and tmp_out.exists() and tmp_out.stat().st_size > 10_000:
            new_size = tmp_out.stat().st_size
            if new_size < orig_size:
                tmp_out.replace(audio_path)
                return orig_size - new_size
    except Exception as exc:
        logger.warning(f"[Compress MP3 Warning] {audio_path.name}: {exc}")
    finally:
        tmp_out.unlink(missing_ok=True)
    return 0


def compress_song_dir_audio(song_dir: Path) -> int:
    """Giữ chất lượng cao cho instrumental.mp3 (chỉ hạ nhẹ về 256k nếu > 272k, tránh nén lại làm méo âm sắc).
    Nén gọn vocals.mp3 -> 96k (nhắc giọng / căn lời) và original.mp3 -> 160k."""
    freed = 0
    freed += compress_audio_mp3(song_dir / "instrumental.mp3", target_kbps=256, threshold_kbps=272)
    freed += compress_audio_mp3(song_dir / "vocals.mp3", target_kbps=96, threshold_kbps=112)
    freed += compress_audio_mp3(song_dir / "original.mp3", target_kbps=160, threshold_kbps=178)
    return freed


def encode_audio_to_mp3(src_path: Path, dst_path: Path, bitrate_kbps: int = 256) -> bool:
    """Chuyển đổi file WAV/WebM/M4A/MP3 sang MP3 bằng ffmpeg (atomic replace), không upscale nguồn lossy thấp hơn."""
    ffmpeg = find_ffmpeg()
    if not ffmpeg or not src_path.exists():
        return False
    target_kbps = resolve_target_bitrate_kbps(src_path, cap_kbps=bitrate_kbps, min_kbps=min(96, bitrate_kbps))
    tmp_out = dst_path.with_suffix(".enc.mp3")
    try:
        cmd = [
            ffmpeg, "-y",
            "-i", str(src_path),
            "-vn",
            "-ar", "44100",
            "-c:a", "libmp3lame",
            "-b:a", f"{target_kbps}k",
            str(tmp_out),
        ]
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        if res.returncode == 0 and tmp_out.exists() and tmp_out.stat().st_size > 8_000:
            tmp_out.replace(dst_path)
            return True
    except Exception as exc:
        logger.warning(f"[Encode MP3 Error] {src_path.name} -> {dst_path.name}: {exc}")
    finally:
        tmp_out.unlink(missing_ok=True)
    return False


def _load_pcm_8k_segment(ffmpeg: str, audio_path: Path, start_s: float, dur_s: float):
    import numpy as np
    cmd = [
        ffmpeg, "-v", "error",
        "-ss", f"{max(0.0, start_s):.3f}",
        "-t", f"{dur_s:.3f}",
        "-i", str(audio_path),
        "-ac", "1", "-ar", "8000",
        "-f", "f32le", "pipe:1",
    ]
    raw = subprocess.check_output(cmd, timeout=25)
    return np.frombuffer(raw, dtype=np.float32)


def verify_and_align_instrumental(
    orig_path: Path,
    inst_path: Path,
    max_lag_sec: float = 5.0,
) -> dict:
    """Kiểm chứng âm học (STFT cross-correlation dải bass/nhạc cụ 47Hz–1400Hz) xem inst_path có đúng
    là bản beat gốc của orig_path không, đồng thời tự cắt/chèn im lặng đầu bài để khớp nhịp chính xác ~20ms."""
    ffmpeg = find_ffmpeg()
    if not ffmpeg or not orig_path.exists() or not inst_path.exists():
        return {"matched": False, "reason": "Thiếu ffmpeg hoặc file âm thanh"}

    try:
        import numpy as np
        from scipy.signal import stft
    except ImportError as exc:
        return {"matched": False, "reason": f"Thiếu scipy/numpy: {exc}"}

    try:
        # Thử lấy đoạn 75s từ giây thứ 15 (nếu bài ngắn hơn 50s thì lấy từ 0s)
        y1 = _load_pcm_8k_segment(ffmpeg, orig_path, 15.0, 75.0)
        y2 = _load_pcm_8k_segment(ffmpeg, inst_path, 15.0, 75.0)
        if len(y1) < 8000 * 15 or len(y2) < 8000 * 15:
            y1 = _load_pcm_8k_segment(ffmpeg, orig_path, 0.0, 75.0)
            y2 = _load_pcm_8k_segment(ffmpeg, inst_path, 0.0, 75.0)
        if len(y1) < 8000 * 8 or len(y2) < 8000 * 8:
            return {"matched": False, "reason": "Đoạn audio quá ngắn để đối chiếu"}

        # STFT: cửa sổ 64ms, bước nhảy 20ms (50 khung/giây), chỉ lấy dải 47Hz–1400Hz (bass/trống/hòa âm)
        _, _, z1 = stft(y1, fs=8000, nperseg=512, noverlap=352)
        _, _, z2 = stft(y2, fs=8000, nperseg=512, noverlap=352)
        s1 = np.log1p(np.abs(z1[3:90, :]) * 10.0)
        s2 = np.log1p(np.abs(z2[3:90, :]) * 10.0)
        s1 = s1 - s1.mean(axis=0, keepdims=True)
        s2 = s2 - s2.mean(axis=0, keepdims=True)
        s1 /= (np.linalg.norm(s1, axis=0, keepdims=True) + 1e-8)
        s2 /= (np.linalg.norm(s2, axis=0, keepdims=True) + 1e-8)

        n = min(s1.shape[1], s2.shape[1])
        max_lag = min(int(round(max_lag_sec / 0.02)), n // 4)
        best_s = -1.0
        best_lag = 0
        all_scores: list[float] = []

        for lag in range(-max_lag, max_lag + 1):
            if lag >= 0:
                a, b = s1[:, : n - lag], s2[:, lag:n]
            else:
                a, b = s1[:, -lag:n], s2[:, : n + lag]
            if a.shape[1] < 120:
                continue
            sc = float(np.mean(np.sum(a * b, axis=0)))
            all_scores.append(sc)
            if sc > best_s:
                best_s = sc
                best_lag = lag

        if not all_scores:
            return {"matched": False, "reason": "Không đủ khung STFT"}

        med = float(np.median(all_scores))
        std = float(np.std(all_scores)) + 1e-8
        margin = best_s - med
        z_peak = margin / std
        lag_sec = best_lag * 0.02

        # Ngưỡng nghiêm ngặt: loại sạch cover/karaoke làm lại, chỉ nhận bản studio master thật!
        matched = bool(best_s >= 0.40 and margin >= 0.16 and z_peak >= 4.5)
        aligned = False

        if matched and abs(lag_sec) >= 0.04:
            align_bitrate = f"{resolve_target_bitrate_kbps(inst_path, cap_kbps=256)}k"
            tmp_aligned = inst_path.with_suffix(".aligned.mp3")
            try:
                if lag_sec > 0:
                    # Instrumental bị trễ hơn bản gốc lag_sec -> cắt bớt đầu
                    cmd = [
                        ffmpeg, "-y",
                        "-ss", f"{lag_sec:.3f}",
                        "-i", str(inst_path),
                        "-c:a", "libmp3lame", "-b:a", align_bitrate,
                        str(tmp_aligned),
                    ]
                else:
                    # Instrumental chạy sớm hơn bản gốc |lag_sec| -> chèn im lặng đầu bài
                    delay_ms = int(round(abs(lag_sec) * 1000))
                    cmd = [
                        ffmpeg, "-y",
                        "-i", str(inst_path),
                        "-af", f"adelay={delay_ms}|{delay_ms}",
                        "-c:a", "libmp3lame", "-b:a", align_bitrate,
                        str(tmp_aligned),
                    ]
                res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90)
                if res.returncode == 0 and tmp_aligned.exists() and tmp_aligned.stat().st_size > 10_000:
                    tmp_aligned.replace(inst_path)
                    aligned = True
            finally:
                tmp_aligned.unlink(missing_ok=True)

        return {
            "matched": matched,
            "score": round(best_s, 3),
            "margin": round(margin, 3),
            "z_peak": round(z_peak, 1),
            "lag_sec": round(lag_sec, 3),
            "aligned": aligned,
        }
    except Exception as exc:
        return {"matched": False, "reason": str(exc)}


_ytdlp_update_lock = threading.Lock()
_ytdlp_update_state: dict = {
    "updating": False,
    "status": "idle",
    "message": "",
}


def get_system_health() -> dict:
    ffmpeg = find_ffmpeg()
    ffmpeg_ver = ""
    if ffmpeg:
        try:
            out = subprocess.check_output([ffmpeg, "-version"], text=True, timeout=5)
            ffmpeg_ver = out.splitlines()[0].strip() if out else "Installed"
        except Exception:
            ffmpeg_ver = "Installed"

    ytdlp_ver = ""
    try:
        import yt_dlp
        ytdlp_ver = getattr(yt_dlp.version, "__version__", "Installed")
    except Exception:
        ytdlp_ver = "Chưa cài"

    cookie_exists = COOKIE_FILE.exists()
    cookie_age_days = None
    if cookie_exists:
        try:
            cookie_age_days = round((time.time() - COOKIE_FILE.stat().st_mtime) / 86400.0, 1)
        except Exception:
            pass

    local_ai = get_local_ai_status()
    sep_cfg = load_sep_config()
    songs_count = len(iter_song_dirs())
    cache_mb = round(get_cache_size_bytes() / (1024 * 1024), 1)

    models_dir = BASE_DIR / "models_cache"
    models_mb = 0.0
    if models_dir.exists():
        total_m = sum(p.stat().st_size for p in models_dir.rglob("*") if p.is_file())
        models_mb = round(total_m / (1024 * 1024), 1)

    return {
        "ffmpeg": {"ok": bool(ffmpeg), "version": ffmpeg_ver or "Chưa tìm thấy ffmpeg"},
        "yt_dlp": {
            "version": ytdlp_ver,
            "updating": _ytdlp_update_state["updating"],
            "update_status": _ytdlp_update_state["status"],
            "update_message": _ytdlp_update_state["message"],
        },
        "cookies": {
            "exists": cookie_exists,
            "age_days": cookie_age_days,
        },
        "mvsep": {
            "configured": bool(get_mvsep_api_key() and get_mvsep_api_key() != "API_KEY_CUA_BAN"),
        },
        "separator": {
            "engine": sep_cfg.get("engine", "mvsep"),
            "local_model": sep_cfg.get("local_model", ""),
            "karaoke_mode": sep_cfg.get("karaoke_mode", "backing"),
            "prefer_official_inst": bool(sep_cfg.get("prefer_official_inst", True)),
        },
        "local_ai": {
            "installed": local_ai["installed"],
            "device": local_ai["device"],
            "models_downloaded": local_ai["models_downloaded"],
            "models_mb": models_mb,
        },
        "auto_align": {
            "installed": is_aligner_ready(),
            "enabled": bool(sep_cfg.get("auto_align_lyrics", True)),
        },
        "cloud_sync": get_cloud_sync_status(),
        "library": {
            "songs_count": songs_count,
            "cache_mb": cache_mb,
        },
    }


def start_ytdlp_update() -> dict:
    with _ytdlp_update_lock:
        if _ytdlp_update_state["updating"]:
            return {"status": "updating", "message": _ytdlp_update_state["message"]}
        _ytdlp_update_state["updating"] = True
        _ytdlp_update_state["status"] = "updating"
        _ytdlp_update_state["message"] = "Đang cập nhật yt-dlp lên bản mới nhất..."

    def _run() -> None:
        try:
            proc = subprocess.run(
                [sys.executable, "-m", "pip", "install", "--upgrade", "yt-dlp"],
                capture_output=True,
                text=True,
                timeout=180,
            )
            if proc.returncode == 0:
                _ytdlp_update_state["status"] = "done"
                _ytdlp_update_state["message"] = "Đã cập nhật yt-dlp thành công! Khởi động lại app để áp dụng."
            else:
                tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-1:]
                _ytdlp_update_state["status"] = "error"
                _ytdlp_update_state["message"] = f"Cập nhật thất bại: {' '.join(tail)}"
        except Exception as exc:
            _ytdlp_update_state["status"] = "error"
            _ytdlp_update_state["message"] = f"Lỗi cập nhật: {exc}"
        finally:
            _ytdlp_update_state["updating"] = False

    threading.Thread(target=_run, daemon=True).start()
    return {"status": "updating", "message": _ytdlp_update_state["message"]}
