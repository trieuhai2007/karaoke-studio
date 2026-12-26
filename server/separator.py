from __future__ import annotations

import logging

import hashlib
import importlib.util
import io
import json
import os
import platform
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import zipfile
from pathlib import Path
import requests

from server.config import BASE_DIR, CLOUD_MODE, JobCancelledError, SEP_CFG_FILE, check_cancelled, get_mvsep_api_key, jobs_status, local_lock, mvsep_lock
from server.config import MVSepQuotaError
logger = logging.getLogger(__name__)

MODELS_DIR = Path(os.getenv("KARAOKE_MODELS_DIR", str(BASE_DIR / "models_cache"))).resolve()
MODELS_DIR.mkdir(parents=True, exist_ok=True)

UMXHQ_MODEL_ID = "umxhq_vocals.onnx"
UMXHQ_MODEL_URL = "https://huggingface.co/MixDirective/open-unmix-umxhq-vocals-onnx/resolve/main/model.onnx"
_LEGACY_MODEL_ALIASES: dict[str, str] = {
    "UVR_MDXNET_KARA_2.onnx": UMXHQ_MODEL_ID,
    "htdemucs": UMXHQ_MODEL_ID,
}

LOCAL_MODELS = [
    {
        "id": UMXHQ_MODEL_ID,
        "mode": "backing",
        "tier": "fast",
        "name": "⚡ Siêu nhẹ & Nhanh — Open-Unmix HQ (ONNX ~34MB, chạy mọi máy không cần GPU)",
        "desc": "Model ONNX siêu nhẹ chạy mượt bằng ONNX Runtime (không cần PyTorch/GPU rời), tách nhanh để hát ngay với YouTube Music.",
    },
    {
        "id": "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt",
        "mode": "backing",
        "tier": "hq",
        "name": "🏆 Siêu nét — Giữ lời bè (Mel-Roformer ~450MB, chuẩn MVSep)",
        "desc": "Chất lượng tách giọng chính & giữ lời bè cao nhất trên Apple Silicon GPU (MPS).",
    },
    {
        "id": "UVR-MDX-NET-Inst_HQ_5.onnx",
        "mode": "instrumental",
        "tier": "fast",
        "name": "⚡ Nhanh & Nhẹ — Thuần Instrumental không bè (ONNX ~55MB)",
        "desc": "Chạy nhanh bằng ONNX nhưng tách sạch cả giọng chính lẫn lời bè.",
    },
    {
        "id": "model_bs_roformer_ep_317_sdr_12.9755.ckpt",
        "mode": "instrumental",
        "tier": "hq",
        "name": "🏆 Siêu nét — Thuần Instrumental không bè (BS-Roformer ~640MB)",
        "desc": "Tách triệt để 100% toàn bộ giọng chính lẫn lời bè, chất lượng phòng thu.",
    },
]
KARAOKE_MODES = ("backing", "instrumental")
DEFAULT_KARAOKE_MODE = "backing"
DEFAULT_LOCAL_MODEL = LOCAL_MODELS[0]["id"]
COLAB_AVAILABLE = False  # Tạm đóng Colab trên UI để cải tiến sau (giữ nguyên mã nguồn separate_via_colab)
_VALID_ENGINES = ("hybrid", "local", "mvsep", "colab")
_MODEL_META_MAP = {m["id"]: m for m in LOCAL_MODELS}

_local_install_lock = threading.Lock()
_local_install_state: dict = {
    "installing": False,
    "status": "idle",  # idle | installing | done | error
    "message": "",
    "log": "",
}


def _mvsep_ready() -> bool:
    key = get_mvsep_api_key()
    return bool(key and key != "API_KEY_CUA_BAN")


def _umxhq_onnx_ready() -> bool:
    return (
        importlib.util.find_spec("onnxruntime") is not None
        and importlib.util.find_spec("numpy") is not None
        and importlib.util.find_spec("scipy") is not None
    )


def _local_ai_ready() -> bool:
    return importlib.util.find_spec("audio_separator") is not None or _umxhq_onnx_ready()


def _normalize_engine(eng: str) -> str:
    e = str(eng or "hybrid").strip().lower()
    if e not in _VALID_ENGINES:
        return "hybrid"
    if e == "colab" and not COLAB_AVAILABLE:
        return "hybrid" if (_local_ai_ready() and _mvsep_ready()) else ("local" if _local_ai_ready() else "mvsep")
    return e


def _normalize_karaoke_mode(mode: str | None) -> str:
    m = str(mode or DEFAULT_KARAOKE_MODE).strip().lower()
    return "instrumental" if m == "instrumental" else "backing"


def _default_model_for_mode(mode: str, tier: str = "fast") -> str:
    norm_mode = _normalize_karaoke_mode(mode)
    for m in LOCAL_MODELS:
        if m["mode"] == norm_mode and m["tier"] == tier:
            return m["id"]
    for m in LOCAL_MODELS:
        if m["mode"] == norm_mode:
            return m["id"]
    return DEFAULT_LOCAL_MODEL


def _resolve_model_for_mode(model_id: str | None, mode: str) -> str:
    """Đảm bảo Local AI model khớp với phong cách tách beat (giữ nguyên cấp tốc độ fast/hq nếu đổi mode)."""
    norm_mode = _normalize_karaoke_mode(mode)
    raw = str(model_id or "").strip()
    raw = _LEGACY_MODEL_ALIASES.get(raw, raw)
    if not raw:
        return _default_model_for_mode(norm_mode, "fast")
    meta = _MODEL_META_MAP.get(raw)
    if meta:
        if meta["mode"] == norm_mode:
            return raw
        return _default_model_for_mode(norm_mode, meta.get("tier", "fast"))
    return raw


def load_sep_config() -> dict:
    # Trên bản Web (CLOUD_MODE): luôn mặc định MVSEP có bè (backing); nếu lỗi sẽ tự đẩy sang yêu cầu PC Host xử lý!
    if CLOUD_MODE:
        return {
            "engine": "mvsep",
            "colab_url": "",
            "local_model": DEFAULT_LOCAL_MODEL,
            "karaoke_mode": "backing",
            "auto_align_lyrics": False,
            "prefer_official_inst": True,
            "shop_autopilot": False,
            "updated_at": 0.0,
            "colab_available": False,
            "max_concurrency": 1,
        }
    if SEP_CFG_FILE.exists():
        try:
            data = json.loads(SEP_CFG_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                eng = _normalize_engine(data.get("engine") or "hybrid")
                raw_model = str(data.get("local_model") or DEFAULT_LOCAL_MODEL).strip() or DEFAULT_LOCAL_MODEL
                raw_mode = data.get("karaoke_mode")
                if not raw_mode and raw_model in _MODEL_META_MAP:
                    raw_mode = _MODEL_META_MAP[raw_model]["mode"]
                karaoke_mode = _normalize_karaoke_mode(raw_mode)
                model = _resolve_model_for_mode(raw_model, karaoke_mode)
                return {
                    "engine": eng,
                    "colab_url": str(data.get("colab_url") or "").strip().rstrip("/"),
                    "local_model": model,
                    "karaoke_mode": karaoke_mode,
                    "auto_align_lyrics": bool(data.get("auto_align_lyrics", True)),
                    "prefer_official_inst": bool(data.get("prefer_official_inst", True)),
                    "shop_autopilot": bool(data.get("shop_autopilot", True)),
                    "updated_at": float(data.get("updated_at") or 0.0),
                    "colab_available": COLAB_AVAILABLE,
                    "max_concurrency": 2 if (eng == "hybrid" and _local_ai_ready() and _mvsep_ready()) else 1,
                }
        except Exception:
            pass
    default_eng = "hybrid" if (_local_ai_ready() and _mvsep_ready()) else ("local" if _local_ai_ready() else "mvsep")
    return {
        "engine": default_eng,
        "colab_url": "",
        "local_model": DEFAULT_LOCAL_MODEL,
        "karaoke_mode": DEFAULT_KARAOKE_MODE,
        "auto_align_lyrics": not CLOUD_MODE,
        "prefer_official_inst": True,
        "shop_autopilot": True,
        "updated_at": 0.0,
        "colab_available": COLAB_AVAILABLE,
        "max_concurrency": 2 if default_eng == "hybrid" else 1,
    }


def save_sep_config(
    engine: str,
    colab_url: str,
    local_model: str = "",
    karaoke_mode: str = "",
    auto_align_lyrics: bool | None = None,
    prefer_official_inst: bool | None = None,
    shop_autopilot: bool | None = None,
) -> dict:
    from server.cloud_sync import sync_sep_config_to_cloud

    cur = load_sep_config()
    eng = _normalize_engine(engine)
    k_mode = _normalize_karaoke_mode(karaoke_mode if karaoke_mode else cur.get("karaoke_mode"))
    model = _resolve_model_for_mode(local_model or cur.get("local_model"), k_mode)
    align_flag = bool(cur.get("auto_align_lyrics", True)) if auto_align_lyrics is None else bool(auto_align_lyrics)
    official_flag = bool(cur.get("prefer_official_inst", True)) if prefer_official_inst is None else bool(prefer_official_inst)
    autopilot_flag = bool(cur.get("shop_autopilot", True)) if shop_autopilot is None else bool(shop_autopilot)
    cfg = {
        "engine": eng,
        "colab_url": (colab_url or "").strip().rstrip("/"),
        "local_model": model,
        "karaoke_mode": k_mode,
        "auto_align_lyrics": align_flag,
        "prefer_official_inst": official_flag,
        "shop_autopilot": autopilot_flag,
        "updated_at": round(time.time(), 3),
    }
    SEP_CFG_FILE.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    sync_sep_config_to_cloud(cfg)
    return load_sep_config()


def _has_nvidia_gpu() -> bool:
    if sys.platform == "darwin":
        return False
    return bool(shutil.which("nvidia-smi"))


def get_local_ai_status() -> dict:
    installed = importlib.util.find_spec("audio_separator") is not None
    arch = platform.machine().lower()
    is_apple_silicon = sys.platform == "darwin" and ("arm" in arch or "aarch64" in arch)
    if _has_nvidia_gpu():
        device = "NVIDIA CUDA GPU (Windows/Linux)"
    elif is_apple_silicon:
        device = "Apple Silicon GPU (MPS + CoreML)"
    else:
        device = "CPU / ONNX"

    downloaded = [
        m["id"] for m in LOCAL_MODELS if (MODELS_DIR / m["id"]).exists()
    ]
    return {
        "installed": installed,
        "device": device,
        "models": LOCAL_MODELS,
        "models_downloaded": downloaded,
        "installing": _local_install_state["installing"],
        "install_status": _local_install_state["status"],
        "install_message": _local_install_state["message"],
        "install_log": _local_install_state["log"][-1200:],
    }


def cleanup_unused_models() -> dict:
    """Xóa các model tách beat trong models_cache/ không phải model đang chọn hiện tại."""
    cfg = load_sep_config()
    active_model = str(cfg.get("local_model") or DEFAULT_LOCAL_MODEL).strip()
    active_stem = Path(active_model).stem

    removed: list[str] = []
    freed_bytes = 0
    model_exts = {".ckpt", ".onnx", ".pth", ".th", ".yaml", ".yml"}

    if MODELS_DIR.exists():
        for p in sorted(MODELS_DIR.iterdir()):
            if not p.is_file():
                continue
            if p.suffix.lower() not in model_exts:
                continue
            if p.name == active_model or p.stem == active_stem or p.name.startswith(active_stem + "_"):
                continue
            try:
                sz = p.stat().st_size
                p.unlink()
                freed_bytes += sz
                removed.append(p.name)
            except OSError:
                pass

    return {
        "active_model": active_model,
        "removed_files": removed,
        "freed_bytes": freed_bytes,
    }


def start_local_ai_install() -> dict:
    has_nv = _has_nvidia_gpu()
    hw_hint = "NVIDIA CUDA GPU" if has_nv else ("Apple Silicon MPS" if sys.platform == "darwin" else "CPU / ONNX")
    with _local_install_lock:
        if _local_install_state["installing"]:
            return {"status": "installing", "message": _local_install_state["message"]}
        _local_install_state["installing"] = True
        _local_install_state["status"] = "installing"
        _local_install_state["message"] = f"Đang cài audio-separator & PyTorch (hỗ trợ {hw_hint})..."
        _local_install_state["log"] = ""

    def _run_pip() -> None:
        try:
            sep_pkg = "audio-separator[gpu]" if has_nv else "audio-separator[cpu]"
            cmd = [sys.executable, "-m", "pip", "install", "--upgrade", sep_pkg, "audioread", "torchaudio", "librosa", "onnx"]
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
            )
            lines: list[str] = []
            assert proc.stdout is not None
            for raw in proc.stdout:
                line = raw.rstrip()
                if line:
                    lines.append(line)
                    _local_install_state["log"] = "\n".join(lines[-25:])
                    if "Downloading" in line or "Installing" in line or "Collecting" in line:
                        _local_install_state["message"] = line[:110]
            rc = proc.wait()
            if rc == 0:
                _local_install_state["status"] = "done"
                _local_install_state["message"] = "Đã cài xong AI Local! Bạn có thể chọn Local GPU để tách beat offline ngay."
            else:
                _local_install_state["status"] = "error"
                _local_install_state["message"] = f"Cài đặt thất bại (exit code {rc}). Xem chi tiết log."
        except Exception as exc:
            _local_install_state["status"] = "error"
            _local_install_state["message"] = f"Lỗi cài đặt: {exc}"
        finally:
            _local_install_state["installing"] = False

    threading.Thread(target=_run_pip, daemon=True).start()
    return {"status": "installing", "message": _local_install_state["message"]}


def pick_karaoke_track(files: list, karaoke_mode: str = DEFAULT_KARAOKE_MODE) -> str | None:
    """Chọn đúng file nhạc nền từ MVSep theo phong cách tách (backing: sep_type=49 | instrumental: sep_type=40)."""
    if not files:
        return None

    mode = _normalize_karaoke_mode(karaoke_mode)
    logger.info(f"[MVSep Files Returned ({mode})]: {json.dumps(files, ensure_ascii=False)}")

    if mode == "backing":
        for item in files:
            t = str(item.get("type", "")).lower()
            if "back instrum" in t or "no_lead" in t:
                return item.get("url")
    else:
        for item in files:
            t = str(item.get("type", "")).lower()
            if ("instrum" in t or "no_vocal" in t or "minus" in t) and "back" not in t:
                return item.get("url")

    for item in files:
        t = str(item.get("type", "")).lower()
        if "instrum" in t or "minus" in t or "other" in t:
            return item.get("url")

    for item in files:
        t = str(item.get("type", "")).lower()
        if "vocal" not in t and "lead" not in t:
            return item.get("url")

    return files[-1].get("url")


def _extract_eta_seconds(payload: dict, msg: str = "") -> float:
    if isinstance(payload, dict):
        for k in ("eta_seconds", "eta", "estimated_seconds", "remaining_seconds", "time_left"):
            v = payload.get(k)
            if isinstance(v, (int, float)) and v > 0:
                return float(v)
            if isinstance(v, str):
                m = re.search(r"(\d+(?:\.\d+)?)", v)
                if m:
                    val = float(m.group(1))
                    if val > 0:
                        return val
    if msg:
        m_min = re.search(r"(?i)(?:eta|còn|khoảng)\s*(\d+(?:\.\d+)?)\s*(?:phút|min|m)\b", msg)
        if m_min:
            return float(m_min.group(1)) * 60.0
        m_sec = re.search(r"(?i)(?:eta|còn|khoảng)\s*(\d+(?:\.\d+)?)\s*(?:giây|sec|s)\b", msg)
        if m_sec:
            return float(m_sec.group(1))
    return 0.0


def _resolve_source_audio(song_dir: Path) -> Path:
    for name in ("original.mp3", "source.mp3"):
        p = song_dir / name
        if p.exists():
            return p
    mp3s = [p for p in song_dir.glob("*.mp3") if p.name not in ("instrumental.mp3", "vocals.mp3")]
    if mp3s:
        return mp3s[0]
    raise Exception("Không tìm thấy file mp3 nguồn để tách beat.")


def separate_via_colab(song_dir: Path, colab_url: str, video_id: str) -> None:
    src_file = _resolve_source_audio(song_dir)
    base_url = colab_url.rstrip("/")
    headers = {"ngrok-skip-browser-warning": "true"}

    jobs_status[video_id] = {"status": "separating", "message": "Đang kiểm tra kết nối phiên Google Colab..."}
    alive = False
    for probe_path in ("/health", "/"):
        try:
            p_resp = requests.get(f"{base_url}{probe_path}", headers=headers, timeout=5)
            if p_resp.status_code < 500:
                alive = True
                break
        except Exception:
            continue
    if not alive:
        raise Exception("Phiên Google Colab không phản hồi hoặc đã ngắt kết nối.")

    jobs_status[video_id] = {"status": "separating", "message": "Đang gửi audio sang Google Colab (GPU)..."}
    endpoint = f"{base_url}/separate"
    payload_bytes = src_file.read_bytes()
    logger.info(f"[Colab Out] POST {endpoint} | file={src_file.name} ({len(payload_bytes)} bytes)")
    resp = requests.post(
        endpoint,
        headers=headers,
        files={"file": ("original.mp3", payload_bytes, "audio/mpeg")},
        timeout=60,
    )
    logger.info(f"[Colab In] HTTP {resp.status_code} | body={resp.text[:200]}")
    if not resp.ok:
        raise Exception(f"Colab trả lỗi ({resp.status_code}): {resp.text[:200]}")

    data = resp.json()
    job_id = data.get("job_id")
    if not job_id:
        raise Exception("Colab không trả về job_id hợp lệ.")

    jobs_status[video_id] = {"status": "separating", "message": f"Đã xếp hàng trên Colab (Job {job_id})..."}
    now_init = time.time()
    init_eta = _extract_eta_seconds(data, str(data.get("message") or ""))
    deadline = now_init + max(900.0, init_eta + 30.0)
    max_deadline = now_init + 3600.0
    poll_timeout = 20.0
    last_eta = init_eta

    while True:
        check_cancelled(video_id)
        if time.time() > deadline:
            raise Exception("Hết thời gian chờ Colab tách beat (đã vượt hạn chót).")
        st_resp = requests.get(f"{base_url}/status/{job_id}", headers=headers, timeout=poll_timeout)
        check_cancelled(video_id)
        if not st_resp.ok:
            logger.info(f"[Colab Poll] Cảnh báo HTTP {st_resp.status_code} khi kiểm tra job {job_id}")
            deadline = min(max_deadline, deadline + 15.0)
            time.sleep(2.5)
            continue
        st_data = st_resp.json()
        inner = st_data.get("data") if isinstance(st_data.get("data"), dict) else st_data
        st_state = st_data.get("status") or inner.get("status") or "separating"
        st_msg = st_data.get("message") or inner.get("message") or "Colab GPU đang tách beat..."
        eta_sec = max(
            _extract_eta_seconds(st_data, st_msg),
            _extract_eta_seconds(inner, st_msg),
        )
        if eta_sec > 0:
            last_eta = eta_sec
            new_dl = min(max_deadline, time.time() + eta_sec + 30.0)
            if new_dl > deadline:
                deadline = new_dl
                logger.info(f"[Colab ETA] Gia hạn deadline thêm (ETA={eta_sec:.1f}s)")
            poll_timeout = min(60.0, max(20.0, eta_sec * 0.5 + 10.0))

        jobs_status[video_id] = {
            "status": "separating",
            "message": st_msg,
            **({"queue": {"status": st_state, "eta_seconds": eta_sec}} if eta_sec > 0 else {}),
        }
        if st_state == "done":
            break
        if st_state == "error":
            raise Exception(st_msg)
        time.sleep(2.5)

    dl_timeout = max(120.0, min(600.0, last_eta + 90.0))
    jobs_status[video_id] = {"status": "separating", "message": "Đang tải gói stems.zip từ Colab về máy..."}
    dl_resp = requests.get(f"{base_url}/download/{job_id}", headers=headers, timeout=dl_timeout)
    if not dl_resp.ok:
        raise Exception(f"Lỗi tải kết quả từ Colab ({dl_resp.status_code}): {dl_resp.text[:200]}")

    jobs_status[video_id] = {"status": "saving", "message": "Đang giải nén beat & vocal từ Colab..."}
    with zipfile.ZipFile(io.BytesIO(dl_resp.content)) as zf:
        names = zf.namelist()
        if "instrumental.mp3" not in names:
            raise Exception("Gói trả về từ Colab thiếu instrumental.mp3")
        (song_dir / "instrumental.mp3").write_bytes(zf.read("instrumental.mp3"))
        if "vocals.mp3" in names:
            (song_dir / "vocals.mp3").write_bytes(zf.read("vocals.mp3"))


def _download_file_with_retry(url: str, dest_path: Path, video_id: str, label: str, attempts: int = 4) -> None:
    """Tải file kết quả theo dạng stream kèm retry để tránh lỗi timeout/rớt mạng giữa chừng."""
    tmp_path = dest_path.with_suffix(dest_path.suffix + ".tmp")
    last_err: Exception | None = None

    for attempt in range(1, attempts + 1):
        check_cancelled(video_id)
        try:
            with requests.get(url, stream=True, timeout=(20, 300)) as resp:
                resp.raise_for_status()
                with open(tmp_path, "wb") as f:
                    for chunk in resp.iter_content(chunk_size=131072):
                        check_cancelled(video_id)
                        if chunk:
                            f.write(chunk)
            if tmp_path.exists() and tmp_path.stat().st_size > 1024:
                tmp_path.replace(dest_path)
                return
            raise Exception(f"File {label} tải về rỗng hoặc bị lỗi kích thước.")
        except JobCancelledError:
            tmp_path.unlink(missing_ok=True)
            raise
        except Exception as exc:
            last_err = exc
            tmp_path.unlink(missing_ok=True)
            logger.warning(f"[Download Retry {attempt}/{attempts}] {label}: {exc}")
            if attempt < attempts:
                for _ in range(min(10, attempt * 3)):
                    time.sleep(1)
                    check_cancelled(video_id)

    raise Exception(f"Không thể tải {label} sau {attempts} lần thử: {last_err}")


def separate_via_mvsep(song_dir: Path, video_id: str, karaoke_mode: str = DEFAULT_KARAOKE_MODE) -> None:
    mvsep_key = get_mvsep_api_key()
    if not mvsep_key or mvsep_key == "API_KEY_CUA_BAN":
        raise Exception("Chưa cấu hình MVSEP_API_KEY hợp lệ trong file .env")

    mode = _normalize_karaoke_mode(karaoke_mode)
    sep_type = "40" if mode == "instrumental" else "49"
    mode_label = "Thuần Instrumental (không bè)" if mode == "instrumental" else "Giữ lời bè"

    task_file = song_dir / ".mvsep_task.json"
    task_hash: str | None = None

    # Kiểm tra xem có task MVSep trước đó bị ngắt giữa chừng (trong vòng 45 phút) và cùng sep_type để nối tiếp không
    if task_file.exists():
        try:
            saved = json.loads(task_file.read_text(encoding="utf-8"))
            saved_hash = str(saved.get("hash") or "").strip()
            saved_sep_type = str(saved.get("sep_type") or "49").strip()
            age = time.time() - float(saved.get("created_at") or 0)
            if saved_hash and saved_sep_type == sep_type and age < 2700:
                probe = requests.get(
                    "https://mvsep.com/api/separation/get",
                    params={"hash": saved_hash},
                    timeout=(10, 20),
                )
                if probe.ok:
                    pdata = probe.json()
                    pstat = str(pdata.get("status", "")).lower()
                    if pstat in ("waiting", "queued", "distributing", "processing", "merging", "done"):
                        task_hash = saved_hash
                        logger.info(f"[MVSep Resume] Nối tiếp task cũ {task_hash} (sep_type={sep_type}, status={pstat})")
                        jobs_status[video_id] = {
                            "status": "separating",
                            "engine": "mvsep",
                            "message": f"♻️ Đã nối tiếp tiến trình MVSep cũ ({mode_label} • {pstat})...",
                        }
        except Exception as _re:
            logger.warning(f"[MVSep Resume Skip]: {_re}")

    if not task_hash:
        src_file = _resolve_source_audio(song_dir)
        audio_bytes = src_file.read_bytes()

        jobs_status[video_id] = {
            "status": "uploading",
            "engine": "mvsep",
            "message": f"Đang gửi file lên MVSep ({mode_label} • sep_type={sep_type})...",
        }
        create_resp = None
        last_create_err = None
        for attempt in range(1, 3):
            check_cancelled(video_id)
            try:
                multipart_payload = [
                    ("api_token", (None, mvsep_key)),
                    ("sep_type", (None, sep_type)),
                    ("output_format", (None, "0")),
                    ("audiofile", ("source.mp3", io.BytesIO(audio_bytes), "audio/mpeg")),
                ]
                create_resp = requests.post(
                    "https://mvsep.com/api/separation/create",
                    files=multipart_payload,
                    timeout=(20, 120),
                )
                break
            except Exception as exc:
                last_create_err = exc
                logger.warning(f"[MVSep Create Retry {attempt}/2]: {exc}")
                if attempt < 2:
                    for _ in range(3):
                        time.sleep(1)
                        check_cancelled(video_id)
        if create_resp is None:
            raise Exception(f"Không thể kết nối MVSep để tạo tác vụ: {last_create_err}")

        try:
            create_data = create_resp.json()
        except Exception:
            raise Exception(f"MVSep trả về phản hồi không hợp lệ ({create_resp.status_code}): {create_resp.text[:200]}")

        logger.info(f"[MVSep Create Response (sep_type={sep_type})]: {create_data}")
        if not create_data.get("success"):
            # Kiểm tra lỗi quota/hết hạn mức
            err_msg = str(create_data).lower()
            if any(kw in err_msg for kw in ("quota", "limit", "exceeded", "daily", "vượt", "hết hạn", "hết quota", "out of quota")):
                raise MVSepQuotaError(f"MVSep quota exceeded: {create_data}")
            raise Exception(f"MVSep từ chối yêu cầu: {create_data}")

        task_hash = create_data["data"]["hash"]
        try:
            task_file.write_text(
                json.dumps({"hash": task_hash, "sep_type": sep_type, "created_at": time.time()}),
                encoding="utf-8",
            )
        except Exception:
            pass
        jobs_status[video_id] = {
            "status": "separating",
            "engine": "mvsep",
            "message": f"MVSep đang tách beat ({mode_label})...",
        }

    instrumental_url = None
    vocals_dl_url = None
    poll_start = time.time()
    deadline = poll_start + 600.0       # Ban đầu chờ tối thiểu 10 phút
    max_deadline = poll_start + 2700.0  # Tối đa 45 phút nếu hàng đợi dài nhưng vẫn đang tiến triển
    consecutive_errors = 0

    while time.time() < deadline:
        check_cancelled(video_id)
        for _ in range(4):
            time.sleep(1)
            check_cancelled(video_id)

        try:
            status_resp = requests.get(
                "https://mvsep.com/api/separation/get",
                params={"hash": task_hash},
                timeout=(15, 35),
            )
            check_cancelled(video_id)
            if status_resp.status_code >= 500:
                raise Exception(f"HTTP {status_resp.status_code}")
            status_data = status_resp.json()
            consecutive_errors = 0
        except JobCancelledError:
            raise
        except Exception as poll_err:
            consecutive_errors += 1
            logger.warning(f"[MVSep Poll Warning {consecutive_errors}/12]: {poll_err}")
            if consecutive_errors >= 12:
                raise Exception(f"Mất kết nối liên tục với MVSep khi kiểm tra tiến độ: {poll_err}")
            deadline = min(max_deadline, max(deadline, time.time() + 120.0))
            continue

        q_src = status_data.get("data") if isinstance(status_data.get("data"), dict) else status_data
        cur_order = q_src.get("current_order")
        q_count = q_src.get("queue_count")
        eta_sec = q_src.get("eta_seconds")
        try:
            eta_val = float(eta_sec) if eta_sec is not None else 0.0
        except (TypeError, ValueError):
            eta_val = 0.0

        mv_msg = q_src.get("message") or ""
        mv_status = str(status_data.get("status", "")).lower()

        # Tự động gia hạn deadline chừng nào MVSep vẫn đang báo còn trong hàng chờ hoặc đang tách
        if eta_val > 0:
            deadline = min(max_deadline, max(deadline, time.time() + eta_val + 180.0))
        if mv_status in ("processing", "distributing", "merging"):
            deadline = min(max_deadline, max(deadline, time.time() + 360.0))
        elif mv_status in ("waiting", "queued") or cur_order is not None:
            deadline = min(max_deadline, max(deadline, time.time() + 300.0))

        if mv_status in ("waiting", "processing", "queued", "distributing", "merging") or cur_order is not None:
            if mv_status == "processing":
                msg = "MVSep đang tách beat (đang xử lý trên GPU)..."
            elif mv_status == "merging":
                msg = "MVSep đang ghép file kết quả..."
            elif cur_order is not None and q_count:
                msg = f"MVSep đang chờ: Vị trí {cur_order}/{q_count}"
            else:
                msg = f"MVSep đang xử lý ({mv_status or 'queued'})..."
            jobs_status[video_id] = {
                "status": "separating",
                "engine": "mvsep",
                "message": msg,
                "queue": {
                    "status": mv_status,
                    "current_order": cur_order,
                    "queue_count": q_count,
                    "eta_seconds": eta_sec,
                    "detail": mv_msg,
                },
            }

        if mv_status == "done":
            files = status_data.get("data", {}).get("files", [])
            instrumental_url = pick_karaoke_track(files, mode)
            vocals_dl_url = next(
                (f.get("url") for f in files if "vocals" in str(f.get("type", "")).lower() and "lead" in str(f.get("type", "")).lower()),
                None,
            ) or next(
                (f.get("url") for f in files if "vocals" in str(f.get("type", "")).lower()),
                None,
            )
            break
        elif mv_status in ("failed", "error"):
            task_file.unlink(missing_ok=True)
            err_msg = str(status_data).lower()
            if any(kw in err_msg for kw in ("quota", "limit", "exceeded", "daily", "vượt", "hết hạn", "hết quota", "out of quota")):
                raise MVSepQuotaError(f"MVSep quota exceeded: {status_data}")
            raise Exception(f"MVSep xử lý thất bại: {status_data}")

    if not instrumental_url:
        raise Exception("Hết thời gian chờ tối đa (45 phút) hoặc MVSep không trả về link nhạc nền.")

    jobs_status[video_id] = {"status": "saving", "message": "Đang tải file nhạc nền từ MVSep về máy..."}
    _download_file_with_retry(instrumental_url, song_dir / "instrumental.mp3", video_id, "nhạc nền (instrumental.mp3)")
    task_file.unlink(missing_ok=True)

    if vocals_dl_url:
        try:
            jobs_status[video_id] = {"status": "saving", "message": "Đang tải thêm track giọng ca sĩ (vocals.mp3)..."}
            _download_file_with_retry(vocals_dl_url, song_dir / "vocals.mp3", video_id, "giọng ca sĩ (vocals.mp3)", attempts=3)
        except JobCancelledError:
            raise
        except Exception as _ve:
            logger.warning(f"[MVSep Vocals Warning]: {_ve}")

    # Hạ nhẹ MVSep 320k về 256k (giữ trong vắt âm sắc, tiết kiệm ~20% dung lượng) & vocals -> 96k
    try:
        from server.audio_utils import compress_audio_mp3
        compress_audio_mp3(song_dir / "instrumental.mp3", target_kbps=256, threshold_kbps=272)
        compress_audio_mp3(song_dir / "vocals.mp3", target_kbps=96, threshold_kbps=112)
    except Exception as _ce:
        logger.warning(f"[MVSep Compress Warning]: {_ce}")


def separate_via_local(song_dir: Path, video_id: str, model_name: str) -> None:
    """Tách beat trực tiếp trên máy (ONNX Open-Unmix HQ nhẹ hoặc audio-separator) trong tiến trình con có thể hủy tức thì."""
    chosen_model = _LEGACY_MODEL_ALIASES.get((model_name or DEFAULT_LOCAL_MODEL).strip(), (model_name or DEFAULT_LOCAL_MODEL).strip())
    if chosen_model == UMXHQ_MODEL_ID:
        if not _umxhq_onnx_ready():
            raise Exception("Thiếu onnxruntime/numpy/scipy để chạy model nhẹ umxhq_vocals.onnx.")
    elif importlib.util.find_spec("audio_separator") is None:
        raise Exception("Chưa cài thư viện AI Local (audio-separator).")

    src_file = _resolve_source_audio(song_dir)
    jobs_status[video_id] = {
        "status": "separating",
        "message": f"Đang khởi chạy tách beat Local ({chosen_model})...",
    }

    env = os.environ.copy()
    env["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"
    env["PYTHONUNBUFFERED"] = "1"

    cmd = [
        sys.executable,
        "-m",
        "server.local_sep_worker",
        str(src_file),
        str(song_dir),
        chosen_model,
        str(MODELS_DIR),
    ]
    env["PYTHONIOENCODING"] = "utf-8"
    proc = subprocess.Popen(
        cmd,
        cwd=str(BASE_DIR),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        env=env,
    )

    last_lines: list[str] = []
    pct_re = re.compile(r"(\d{1,3})%\|")

    try:
        assert proc.stdout is not None
        line_q: queue.Queue[str | None] = queue.Queue()

        def _reader() -> None:
            try:
                for raw_ln in proc.stdout:
                    line_q.put(raw_ln)
            finally:
                line_q.put(None)

        t_read = threading.Thread(target=_reader, daemon=True)
        t_read.start()

        eof_seen = False
        while True:
            check_cancelled(video_id)
            try:
                line = line_q.get(timeout=0.5)
            except queue.Empty:
                if eof_seen or proc.poll() is not None:
                    if line_q.empty():
                        break
                continue
            if line is None:
                eof_seen = True
                if proc.poll() is not None:
                    break
                continue
            clean = line.strip()
            if not clean:
                continue
            last_lines.append(clean)
            if len(last_lines) > 20:
                last_lines.pop(0)
            if clean.startswith("PROGRESS:"):
                msg = clean[len("PROGRESS:"):].strip()
                jobs_status[video_id] = {"status": "separating", "engine": "local", "message": f"⚡ Local AI: {msg}"}
            else:
                m_pct = pct_re.search(clean)
                if m_pct:
                    pct = int(m_pct.group(1))
                    jobs_status[video_id] = {
                        "status": "separating",
                        "engine": "local",
                        "message": f"⚡ Local AI đang tách beat ({pct}%)...",
                        "queue": {"status": "processing", "detail": f"Model: {chosen_model} ({pct}%)"},
                    }

        t_read.join(timeout=2)
        rc = proc.wait()
        if rc != 0:
            err_tail = " | ".join(last_lines[-3:]) if last_lines else f"exit code {rc}"
            raise Exception(f"Local AI lỗi ({rc}): {err_tail}")
        if not (song_dir / "instrumental.mp3").exists():
            raise Exception("Local AI chạy xong nhưng không tạo được instrumental.mp3.")
    except JobCancelledError:
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        raise


def _run_local_locked(song_dir: Path, video_id: str, model_name: str) -> None:
    if local_lock.locked():
        jobs_status[video_id] = {
            "status": "queued",
            "engine": "local",
            "message": "⚡ Đang chờ lượt trên Local Mac GPU...",
        }
    with local_lock:
        check_cancelled(video_id)
        separate_via_local(song_dir, video_id, model_name)


def _run_mvsep_locked(song_dir: Path, video_id: str, karaoke_mode: str = DEFAULT_KARAOKE_MODE) -> None:
    if mvsep_lock.locked():
        jobs_status[video_id] = {
            "status": "queued",
            "engine": "mvsep",
            "message": "☁️ Đang chờ lượt trên MVSep API...",
        }
    with mvsep_lock:
        check_cancelled(video_id)
        separate_via_mvsep(song_dir, video_id, karaoke_mode=karaoke_mode)


def run_separation(song_dir: Path, video_id: str, prefer_engine: str = "") -> dict:
    """Chạy tách beat hỗ trợ song song 2 bài (Local Mac GPU + MVSep).
    Trả về metadata kiểu tách thực tế: {"karaoke_mode": ..., "engine": ...}.
    - Chế độ 'hybrid': Ưu tiên Local AI cho bài đang thực hiện; bài kế tiếp chạy song song trên MVSep.
    - Chế độ 'local': Chỉ tách trên Local Mac GPU (fallback MVSep nếu lỗi).
    - Chế độ 'mvsep': Chỉ tách trên MVSep API.
    - Chế độ 'colab': Giữ nguyên mã nguồn separate_via_colab() nhưng tạm đóng trên UI khi COLAB_AVAILABLE=False.
    """
    check_cancelled(video_id)
    sep_cfg = load_sep_config()
    engine = sep_cfg.get("engine", "hybrid")
    karaoke_mode = _normalize_karaoke_mode(sep_cfg.get("karaoke_mode"))
    model_name = _resolve_model_for_mode(sep_cfg.get("local_model"), karaoke_mode)
    pref = (prefer_engine or "").strip().lower()
    used_engine = engine

    if engine == "hybrid":
        can_local = _local_ai_ready()
        can_mvsep = _mvsep_ready()

        # Quyết định nhánh chạy song song (Ưu tiên #1 MVSep -> Song song #2 Local AI):
        # 1. Nếu được chỉ định rõ 'local' (slot 2) HOẶC MVSep đang bận mà Local đang rảnh -> đẩy sang Local AI song song!
        # 2. Ngược lại luôn ưu tiên MVSep (Roformer chuẩn phòng thu) cho bài đầu tiên / đang thực hiện!
        use_local_branch = False
        if not can_mvsep:
            use_local_branch = True
        elif pref == "local" and can_local:
            use_local_branch = True
        elif pref != "mvsep" and mvsep_lock.locked() and can_local and not local_lock.locked():
            use_local_branch = True

        if use_local_branch:
            try:
                used_engine = "local"
                _run_local_locked(song_dir, video_id, model_name)
            except JobCancelledError:
                raise
            except Exception as local_err:
                logger.info(f"[Hybrid Local Fallback -> MVSep]: {local_err}")
                if can_mvsep:
                    used_engine = "mvsep"
                    jobs_status[video_id] = {
                        "status": "separating",
                        "engine": "mvsep",
                        "message": f"Local AI gặp lỗi ({local_err}) — tự chuyển sang MVSep...",
                    }
                    _run_mvsep_locked(song_dir, video_id, karaoke_mode)
                else:
                    raise
        else:
            try:
                used_engine = "mvsep"
                _run_mvsep_locked(song_dir, video_id, karaoke_mode)
            except JobCancelledError:
                raise
            except MVSepQuotaError as quota_err:
                logger.info(f"[Hybrid MVSep Quota -> Local AI]: {quota_err}")
                if can_local:
                    used_engine = "local"
                    jobs_status[video_id] = {
                        "status": "separating",
                        "engine": "local",
                        "message": "☁️ MVSep hết hạn mức (quota) — tự động chuyển sang Local Mac GPU...",
                    }
                    _run_local_locked(song_dir, video_id, model_name)
                else:
                    raise
            except Exception as mvsep_err:
                logger.info(f"[Hybrid MVSep Fallback -> Local AI]: {mvsep_err}")
                if can_local:
                    used_engine = "local"
                    jobs_status[video_id] = {
                        "status": "separating",
                        "engine": "local",
                        "message": f"MVSep gặp lỗi ({mvsep_err}) — tự chuyển sang Local Mac GPU...",
                    }
                    _run_local_locked(song_dir, video_id, model_name)
                else:
                    raise

    elif engine == "local":
        try:
            used_engine = "local"
            _run_local_locked(song_dir, video_id, model_name)
        except JobCancelledError:
            raise
        except Exception as local_err:
            logger.info(f"[Local AI Fallback -> MVSep]: {local_err}")
            if _mvsep_ready():
                used_engine = "mvsep"
                jobs_status[video_id] = {
                    "status": "separating",
                    "engine": "mvsep",
                    "message": f"Local AI chưa sẵn sàng ({local_err}) — tự chuyển sang MVSep...",
                }
                _run_mvsep_locked(song_dir, video_id, karaoke_mode)
            else:
                raise

    elif engine == "colab" and COLAB_AVAILABLE and bool(sep_cfg.get("colab_url")):
        with mvsep_lock:
            check_cancelled(video_id)
            try:
                used_engine = "colab"
                separate_via_colab(song_dir, sep_cfg["colab_url"], video_id)
            except JobCancelledError:
                raise
            except Exception as colab_err:
                logger.info(f"[Colab Fallback -> MVSep]: {colab_err}")
                used_engine = "mvsep"
                jobs_status[video_id] = {
                    "status": "separating",
                    "engine": "mvsep",
                    "message": f"Colab chưa sẵn sàng ({colab_err}) — tự chuyển sang tách bằng MVSep...",
                }
                try:
                    separate_via_mvsep(song_dir, video_id, karaoke_mode=karaoke_mode)
                except MVSepQuotaError as quota_err:
                    logger.info(f"[Colab->MVSep Quota -> Local AI]: {quota_err}")
                    if _local_ai_ready():
                        used_engine = "local"
                        jobs_status[video_id] = {
                            "status": "separating",
                            "engine": "local",
                            "message": "☁️ MVSep hết hạn mức (quota) — tự động chuyển sang Local Mac GPU...",
                        }
                        _run_local_locked(song_dir, video_id, model_name)
                    else:
                        raise

    else:
        try:
            used_engine = "mvsep"
            _run_mvsep_locked(song_dir, video_id, karaoke_mode)
        except MVSepQuotaError as quota_err:
            logger.info(f"[MVSep-only Quota -> Local AI]: {quota_err}")
            if _local_ai_ready():
                used_engine = "local"
                jobs_status[video_id] = {
                    "status": "separating",
                    "engine": "local",
                    "message": "☁️ MVSep hết hạn mức (quota) — tự động chuyển sang Local Mac GPU...",
                }
                _run_local_locked(song_dir, video_id, model_name)
            else:
                raise

    if not (song_dir / "instrumental.mp3").exists():
        raise Exception("Tách beat hoàn tất nhưng không tìm thấy instrumental.mp3.")
    return {"karaoke_mode": karaoke_mode, "engine": used_engine}


# ================= CLIENT-SIDE ONNX MODEL SUPPORT (WEBGPU / WASM) =================

CLIENT_ONNX_MODELS: dict[str, str] = {
    "backing": UMXHQ_MODEL_ID,
    "instrumental": "UVR-MDX-NET-Inst_HQ_5.onnx",
}

_CLIENT_ONNX_FALLBACK_PARAMS: dict[str, dict] = {
    UMXHQ_MODEL_ID: {
        "arch": "umxhq",
        "n_fft": 4096,
        "hop_length": 1024,
        "dim_f": 2049,
        "dim_t": 256,
        "compensate": 1.0,
        "primary_stem": "Vocals",
    },
    "UVR-MDX-NET-Inst_HQ_5.onnx": {
        "arch": "mdx",
        "n_fft": 6144,
        "hop_length": 1024,
        "dim_f": 3072,
        "dim_t": 256,
        "compensate": 1.035,
        "primary_stem": "Instrumental",
    },
}

_CLIENT_ONNX_ALLOWED = set(CLIENT_ONNX_MODELS.values())
_CLIENT_ONNX_CUSTOM_URLS: dict[str, str] = {
    UMXHQ_MODEL_ID: UMXHQ_MODEL_URL,
}
_UVR_PUBLIC_MODEL_BASE = "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models"
_UVR_MDX_DATA_URL = "https://raw.githubusercontent.com/TRvlvr/application_data/main/mdx_model_data/model_data_new.json"
_client_model_dl_lock = threading.Lock()


def _compute_uvr_model_hash(model_path: Path) -> str:
    """Tính MD5 của 10MB cuối file .onnx (công thức chuẩn của UVR5 / audio-separator)."""
    try:
        file_size = model_path.stat().st_size
        chunk_bytes = 10_000_000
        with model_path.open("rb") as f:
            if file_size > chunk_bytes:
                f.seek(-chunk_bytes, os.SEEK_END)
            return hashlib.md5(f.read()).hexdigest()
    except OSError:
        return ""


def _lookup_mdx_params_for_file(model_id: str, model_path: Path) -> dict:
    fallback = dict(_CLIENT_ONNX_FALLBACK_PARAMS.get(model_id, _CLIENT_ONNX_FALLBACK_PARAMS[UMXHQ_MODEL_ID]))
    if fallback.get("arch") == "umxhq":
        return fallback
    mdx_json_path = MODELS_DIR / "mdx_model_data.json"
    if not model_path.exists() or not mdx_json_path.exists():
        return fallback
    try:
        h = _compute_uvr_model_hash(model_path)
        if not h:
            return fallback
        data = json.loads(mdx_json_path.read_text(encoding="utf-8"))
        entry = data.get(h)
        if isinstance(entry, dict) and entry.get("mdx_n_fft_scale_set"):
            return {
                "n_fft": int(entry["mdx_n_fft_scale_set"]),
                "hop_length": 1024,
                "dim_f": int(entry["mdx_dim_f_set"]),
                "dim_t": 2 ** int(entry["mdx_dim_t_set"]),
                "compensate": float(entry.get("compensate", fallback["compensate"])),
                "primary_stem": str(entry.get("primary_stem") or "Instrumental"),
            }
    except Exception as exc:
        logger.warning(f"[ClientONNX Params Lookup Warning] {model_id}: {exc}")
    return fallback


def get_client_onnx_model_info(mode: str = DEFAULT_KARAOKE_MODE) -> dict:
    norm_mode = _normalize_karaoke_mode(mode)
    model_id = CLIENT_ONNX_MODELS[norm_mode]
    model_path = MODELS_DIR / model_id
    cached = model_path.exists() and model_path.stat().st_size > 1_000_000
    size_bytes = model_path.stat().st_size if cached else 0
    return {
        "model_id": model_id,
        "mode": norm_mode,
        "model_url": f"/api/client-ai/model/{model_id}",
        "cached_on_server": cached,
        "size_bytes": size_bytes,
        "mdx_params": _lookup_mdx_params_for_file(model_id, model_path),
    }


def ensure_client_onnx_model_file(model_id: str) -> tuple[Path, dict]:
    """Đảm bảo file .onnx hợp lệ có sẵn trong models_cache/ (tự tải từ UVR repo nếu chưa có)."""
    clean_id = Path(str(model_id or "")).name
    if clean_id not in _CLIENT_ONNX_ALLOWED:
        raise ValueError(f"Model ONNX trình duyệt không hợp lệ: {clean_id}")

    model_path = MODELS_DIR / clean_id
    mdx_json_path = MODELS_DIR / "mdx_model_data.json"

    with _client_model_dl_lock:
        if not mdx_json_path.exists():
            try:
                r = requests.get(_UVR_MDX_DATA_URL, timeout=20)
                if r.ok and r.text.strip().startswith("{"):
                    mdx_json_path.write_text(r.text, encoding="utf-8")
            except Exception:
                pass

        if not (model_path.exists() and model_path.stat().st_size > 1_000_000):
            url = _CLIENT_ONNX_CUSTOM_URLS.get(clean_id) or f"{_UVR_PUBLIC_MODEL_BASE}/{clean_id}"
            tmp_path = MODELS_DIR / f".{clean_id}.downloading"
            logger.info(f"[ClientONNX] Downloading {clean_id} from {url}...")
            try:
                with requests.get(url, stream=True, timeout=(15, 180)) as resp:
                    resp.raise_for_status()
                    with tmp_path.open("wb") as out_f:
                        for chunk in resp.iter_content(chunk_size=1024 * 512):
                            if chunk:
                                out_f.write(chunk)
                if tmp_path.stat().st_size < 1_000_000:
                    raise RuntimeError("File model tải về bị lỗi hoặc quá nhỏ.")
                tmp_path.replace(model_path)
                logger.info(f"[ClientONNX] Downloaded {clean_id} ({model_path.stat().st_size / (1024 * 1024):.1f} MB)")
            except Exception:
                tmp_path.unlink(missing_ok=True)
                raise

    return model_path, _lookup_mdx_params_for_file(clean_id, model_path)
