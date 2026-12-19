"""Điều khiển tự động Kaggle GPU (30h GPU miễn phí/tuần) trực tiếp từ App PC qua Kaggle API Token mới (KGAT_... Bearer)
hoặc Legacy Credential (kaggle.json). Hoạt động như 'cây thứ 3' chuyên cày hàng chờ Playlist / nhiều bài liên tục."""
from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import requests

from server.config import BASE_DIR, CACHE_DIR, CLOUD_MODE

logger = logging.getLogger(__name__)

_KAGGLE_DIR = Path.home() / ".kaggle"
_KAGGLE_TOKEN_PATH = _KAGGLE_DIR / "access_token"
_KAGGLE_LEGACY_PATH = _KAGGLE_DIR / "kaggle.json"
_KAGGLE_CFG_PATH = CACHE_DIR / ".kaggle_runner_config.json"
_NOTEBOOK_SRC_PATH = BASE_DIR / "Karaoke_Batch_GPU.ipynb"

_kaggle_lock = threading.Lock()
_last_push_state: dict = {
    "last_pushed_at": 0.0,
    "last_url": "",
    "last_error": "",
    "pushing": False,
}


def _read_saved_cfg_dict() -> dict:
    if _KAGGLE_CFG_PATH.exists():
        try:
            d = json.loads(_KAGGLE_CFG_PATH.read_text(encoding="utf-8"))
            if isinstance(d, dict):
                return d
        except Exception:
            pass
    return {}


def _read_kaggle_auth() -> tuple[str, str, str, str]:
    """Trả về (mode, username, api_token, legacy_key).
    mode ∈ {'bearer', 'legacy', 'none'}.
    Ưu tiên Kaggle API Token mới (KAGGLE_API_TOKEN / ~/.kaggle/access_token, thường bắt đầu bằng KGAT_).
    """
    cfg = _read_saved_cfg_dict()
    saved_u = str(cfg.get("username") or "").strip()

    # 1) API Token mới (Bearer: KGAT_...)
    token = os.getenv("KAGGLE_API_TOKEN", "").strip()
    if not token and _KAGGLE_TOKEN_PATH.exists():
        try:
            token = _KAGGLE_TOKEN_PATH.read_text(encoding="utf-8").strip()
        except Exception:
            token = ""

    # 2) Legacy credential (nếu có)
    leg_u = os.getenv("KAGGLE_USERNAME", "").strip()
    leg_k = os.getenv("KAGGLE_KEY", "").strip()
    if (not leg_u or not leg_k) and _KAGGLE_LEGACY_PATH.exists():
        try:
            d = json.loads(_KAGGLE_LEGACY_PATH.read_text(encoding="utf-8"))
            leg_u = leg_u or str(d.get("username") or "").strip()
            leg_k = leg_k or str(d.get("key") or "").strip()
        except Exception:
            pass

    username = saved_u or leg_u
    if token:
        return "bearer", username, token, leg_k
    if leg_u and leg_k:
        if leg_k.startswith("KGAT_"):
            return "bearer", username, leg_k, ""
        return "legacy", username, "", leg_k
    return "none", username, "", ""


def _build_request_auth() -> tuple[dict, tuple[str, str] | None, str]:
    """Trả về (headers, basic_auth_or_none, mode) sẵn sàng truyền vào requests.*."""
    mode, username, token, leg_k = _read_kaggle_auth()
    headers = {"Accept": "application/json"}
    if mode == "bearer" and token:
        headers["Authorization"] = f"Bearer {token}"
        return headers, None, "bearer"
    if mode == "legacy" and username and leg_k:
        return headers, (username, leg_k), "legacy"
    return headers, None, "none"


def load_kaggle_config() -> dict:
    mode, username, token, leg_k = _read_kaggle_auth()
    cfg = _read_saved_cfg_dict()
    secret_val = token or leg_k
    default_slug = f"{username}/karaoke-studio-gpu-batch" if username else ""
    slug = str(cfg.get("kernel_slug") or default_slug).strip()
    if not username and "/" in slug:
        username = slug.split("/", 1)[0].strip()
    return {
        "configured": bool(mode != "none" and (username or "/" in slug)),
        "auth_mode": mode,
        "username": username,
        "has_token": bool(secret_val),
        "token_masked": (secret_val[:8] + "••••" + secret_val[-4:]) if len(secret_val) >= 14 else ("••••" if secret_val else ""),
        "kernel_slug": slug,
        "auto_trigger": bool(cfg.get("auto_trigger", False)),
        "min_batch_size": max(1, int(cfg.get("min_batch_size") or 3)),
        "enable_gpu": bool(cfg.get("enable_gpu", True)),
        "last_pushed_at": float(_last_push_state["last_pushed_at"] or cfg.get("last_pushed_at") or 0.0),
        "last_url": str(_last_push_state["last_url"] or cfg.get("last_url") or ""),
        "last_error": str(_last_push_state["last_error"] or ""),
        "pushing": bool(_last_push_state["pushing"]),
        "cloud_disabled": bool(CLOUD_MODE),
    }


def save_kaggle_config(
    username: str = "",
    api_token: str = "",
    kernel_slug: str = "",
    auto_trigger: bool | None = None,
    min_batch_size: int | None = None,
) -> dict:
    if CLOUD_MODE:
        raise RuntimeError("Chỉ cấu hình Kaggle API trên máy tính App PC (không lưu trên Cloud).")

    cur = load_kaggle_config()
    raw_token = api_token.strip()
    if raw_token.lower().startswith("bearer "):
        raw_token = raw_token[7:].strip()

    new_u = username.strip() or cur.get("username") or ""
    slug = kernel_slug.strip() or cur.get("kernel_slug") or (f"{new_u}/karaoke-studio-gpu-batch" if new_u else "")
    if slug and "/" not in slug and new_u:
        slug = f"{new_u}/{slug}"
    if not new_u and "/" in slug:
        new_u = slug.split("/", 1)[0].strip()

    if raw_token:
        _KAGGLE_DIR.mkdir(parents=True, exist_ok=True)
        # Hỗ trợ chuẩn mới API Token (KGAT_...) lưu vào ~/.kaggle/access_token (chmod 600)
        if raw_token.startswith("KGAT_") or not new_u:
            _KAGGLE_TOKEN_PATH.write_text(raw_token + "\n", encoding="utf-8")
            try:
                os.chmod(_KAGGLE_TOKEN_PATH, 0o600)
            except OSError:
                pass
        else:
            # Nếu người dùng dán token không có tiền tố KGAT_, vẫn lưu vào access_token (chuẩn Bearer mới)
            _KAGGLE_TOKEN_PATH.write_text(raw_token + "\n", encoding="utf-8")
            try:
                os.chmod(_KAGGLE_TOKEN_PATH, 0o600)
            except OSError:
                pass

    saved = {
        "username": new_u,
        "kernel_slug": slug,
        "auto_trigger": bool(cur.get("auto_trigger", False)) if auto_trigger is None else bool(auto_trigger),
        "min_batch_size": max(1, int(cur.get("min_batch_size", 3) if min_batch_size is None else min_batch_size)),
        "enable_gpu": True,
        "last_pushed_at": cur.get("last_pushed_at", 0.0),
        "last_url": cur.get("last_url", ""),
    }
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    _KAGGLE_CFG_PATH.write_text(json.dumps(saved, ensure_ascii=False, indent=2), encoding="utf-8")
    return load_kaggle_config()


def get_kaggle_kernel_live_status() -> dict:
    """Hỏi trạng thái chạy thực tế của Notebook Kaggle GPU qua Kaggle REST API (Bearer KGAT_ hoặc Legacy)."""
    headers, basic_auth, mode = _build_request_auth()
    cfg = load_kaggle_config()
    slug = cfg.get("kernel_slug") or ""
    if mode == "none" or "/" not in slug:
        return {"ok": False, "status": "unconfigured", "message": "Chưa cấu hình Kaggle API Token & Kernel Slug."}
    owner, kslug = slug.split("/", 1)
    try:
        r = requests.get(
            "https://www.kaggle.com/api/v1/kernels/status",
            params={"userName": owner, "kernelSlug": kslug},
            headers=headers,
            auth=basic_auth,
            timeout=8,
        )
        if r.status_code == 200:
            d = r.json()
            return {
                "ok": True,
                "status": str(d.get("status") or "unknown").lower(),
                "failure_message": str(d.get("failureMessage") or ""),
                "url": f"https://www.kaggle.com/code/{owner}/{kslug}",
            }
        return {
            "ok": False,
            "status": "not_found" if r.status_code == 404 else f"http_{r.status_code}",
            "message": r.text[:160],
        }
    except Exception as exc:
        return {"ok": False, "status": "error", "message": str(exc)}


def trigger_kaggle_gpu_run(reason: str = "manual") -> dict:
    """Đẩy & kích hoạt chạy ngầm Karaoke_Batch_GPU.ipynb trên Kaggle GPU bằng Kaggle API Token (Bearer KGAT_...)."""
    if CLOUD_MODE:
        raise RuntimeError("Tính năng kích hoạt Kaggle GPU chỉ chạy trên App PC.")
    headers, basic_auth, mode = _build_request_auth()
    _, username, token, _ = _read_kaggle_auth()
    if mode == "none":
        raise RuntimeError("Chưa nhập Kaggle API Token! Vào kaggle.com → Settings → API → Generate New Token (KGAT_...) rồi dán vào đây.")
    if not _NOTEBOOK_SRC_PATH.exists():
        raise RuntimeError("Không tìm thấy file Karaoke_Batch_GPU.ipynb trong thư mục dự án.")

    cfg = load_kaggle_config()
    slug = cfg.get("kernel_slug") or (f"{username}/karaoke-studio-gpu-batch" if username else "")
    if "/" not in slug:
        raise RuntimeError("Vui lòng nhập Kaggle Username (hoặc Kernel Slug dạng username/karaoke-studio-gpu-batch).")
    owner, kslug = slug.split("/", 1)

    with _kaggle_lock:
        if _last_push_state["pushing"]:
            return {"ok": False, "message": "Đang gửi lệnh kích hoạt Kaggle GPU, đợi xíu nhé..."}
        _last_push_state["pushing"] = True
        _last_push_state["last_error"] = ""

    try:
        nb_text = _NOTEBOOK_SRC_PATH.read_text(encoding="utf-8")
        pushed_url = f"https://www.kaggle.com/code/{owner}/{kslug}"

        # Gọi trực tiếp Kaggle Official REST API v1 với Authorization: Bearer KGAT_... (hoặc Basic legacy)
        payload = {
            "newTitle": "Karaoke Studio GPU Batch",
            "slug": slug,
            "text": nb_text,
            "language": "python",
            "kernelType": "notebook",
            "isPrivate": True,
            "enableGpu": True,
            "enableTpu": False,
            "enableInternet": True,
            "datasetDataSources": [],
            "competitionDataSources": [],
            "kernelDataSources": [],
            "categoryIds": [],
        }
        r = requests.post(
            "https://www.kaggle.com/api/v1/kernels/push",
            headers={**headers, "Content-Type": "application/json"},
            auth=basic_auth,
            json=payload,
            timeout=30,
        )
        if r.status_code not in (200, 201):
            # Nếu REST lỗi mà máy có cài sẵn kaggle CLI -> thử fallback CLI với KAGGLE_API_TOKEN
            kaggle_cli = shutil.which("kaggle") or str(BASE_DIR / "venv" / "bin" / "kaggle")
            if Path(kaggle_cli).is_file():
                with tempfile.TemporaryDirectory() as td:
                    td_p = Path(td)
                    (td_p / "Karaoke_Batch_GPU.ipynb").write_text(nb_text, encoding="utf-8")
                    meta = {
                        "id": slug,
                        "title": "Karaoke Studio GPU Batch",
                        "code_file": "Karaoke_Batch_GPU.ipynb",
                        "language": "python",
                        "kernel_type": "notebook",
                        "is_private": "true",
                        "enable_gpu": "true",
                        "enable_tpu": "false",
                        "enable_internet": "true",
                        "dataset_sources": [],
                        "competition_sources": [],
                        "kernel_sources": [],
                        "model_sources": [],
                    }
                    (td_p / "kernel-metadata.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
                    env = dict(os.environ)
                    if token:
                        env["KAGGLE_API_TOKEN"] = token
                    proc = subprocess.run([kaggle_cli, "kernels", "push", "-p", str(td_p)], env=env, capture_output=True, text=True, timeout=45)
                    if proc.returncode != 0:
                        raise RuntimeError(f"Kaggle API HTTP {r.status_code}: {(proc.stderr or proc.stdout or r.text)[:240]}")
            else:
                raise RuntimeError(f"Kaggle API trả HTTP {r.status_code}: {r.text[:240]}")
        else:
            d = r.json()
            if d.get("error"):
                raise RuntimeError(str(d["error"]))
            if d.get("url"):
                pushed_url = str(d["url"])

        now = time.time()
        _last_push_state["last_pushed_at"] = now
        _last_push_state["last_url"] = pushed_url
        _last_push_state["last_error"] = ""
        save_kaggle_config(username=owner, kernel_slug=slug)
        try:
            cur_f = _read_saved_cfg_dict()
            cur_f["last_pushed_at"] = now
            cur_f["last_url"] = pushed_url
            _KAGGLE_CFG_PATH.write_text(json.dumps(cur_f, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass
        logger.info(f"[KaggleRunner] Triggered GPU Commit ({reason}, auth={mode}): {pushed_url}")
        return {
            "ok": True,
            "url": pushed_url,
            "auth_mode": mode,
            "message": f"🔥 Đã kích hoạt Kaggle GPU chạy ngầm! ({pushed_url})",
        }
    except Exception as exc:
        _last_push_state["last_error"] = str(exc)
        raise
    finally:
        _last_push_state["pushing"] = False


def maybe_auto_trigger_kaggle(pending_count: int) -> dict | None:
    """Tự động kích hoạt Kaggle GPU trong nền nếu người dùng bật Auto-Trigger và số bài chờ >= ngưỡng."""
    if CLOUD_MODE:
        return None
    cfg = load_kaggle_config()
    if not cfg.get("configured") or not cfg.get("auto_trigger"):
        return None
    if pending_count < int(cfg.get("min_batch_size") or 3):
        return None
    if (time.time() - float(cfg.get("last_pushed_at") or 0.0)) < 300:
        return None
    live = get_kaggle_kernel_live_status()
    if live.get("status") in ("running", "queued"):
        return {"skipped": True, "status": live["status"]}
    try:
        return trigger_kaggle_gpu_run(reason=f"auto_batch_{pending_count}")
    except Exception as exc:
        logger.warning(f"[KaggleRunner AutoTrigger Warn]: {exc}")
        return {"ok": False, "error": str(exc)}
