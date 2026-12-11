"""Điều khiển tự động Kaggle GPU (30h GPU miễn phí/tuần) trực tiếp từ App PC qua Kaggle REST API / CLI.
Hoạt động như 'cây thứ 3' chuyên cày hàng chờ Playlist / nhiều bài liên tục bên cạnh MVSep (#1) & Local AI (#2)."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import requests

from server.config import BASE_DIR, CACHE_DIR, CLOUD_MODE

_KAGGLE_CRED_PATH = Path.home() / ".kaggle" / "kaggle.json"
_KAGGLE_CFG_PATH = CACHE_DIR / ".kaggle_runner_config.json"
_NOTEBOOK_SRC_PATH = BASE_DIR / "Karaoke_Batch_GPU.ipynb"

_kaggle_lock = threading.Lock()
_last_push_state: dict = {
    "last_pushed_at": 0.0,
    "last_url": "",
    "last_error": "",
    "pushing": False,
}


def _read_kaggle_creds() -> tuple[str, str]:
    env_u = os.getenv("KAGGLE_USERNAME", "").strip()
    env_k = os.getenv("KAGGLE_KEY", "").strip()
    if env_u and env_k:
        return env_u, env_k
    if _KAGGLE_CRED_PATH.exists():
        try:
            d = json.loads(_KAGGLE_CRED_PATH.read_text(encoding="utf-8"))
            u = str(d.get("username") or "").strip()
            k = str(d.get("key") or "").strip()
            if u and k:
                return u, k
        except Exception:
            pass
    return "", ""


def load_kaggle_config() -> dict:
    username, key = _read_kaggle_creds()
    cfg: dict = {}
    if _KAGGLE_CFG_PATH.exists():
        try:
            d = json.loads(_KAGGLE_CFG_PATH.read_text(encoding="utf-8"))
            if isinstance(d, dict):
                cfg = d
        except Exception:
            pass
    default_slug = f"{username}/karaoke-studio-gpu-batch" if username else ""
    slug = str(cfg.get("kernel_slug") or default_slug).strip()
    return {
        "configured": bool(username and key),
        "username": username,
        "has_key": bool(key),
        "key_masked": (key[:4] + "••••" + key[-4:]) if len(key) >= 10 else ("••••" if key else ""),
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
    api_key: str = "",
    kernel_slug: str = "",
    auto_trigger: bool | None = None,
    min_batch_size: int | None = None,
) -> dict:
    if CLOUD_MODE:
        raise RuntimeError("Chỉ cấu hình Kaggle API trên máy tính App PC (không lưu trên Cloud).")
    cur_u, cur_k = _read_kaggle_creds()
    new_u = username.strip() or cur_u
    new_k = api_key.strip() or cur_k

    if new_u and new_k and (username.strip() or api_key.strip()):
        _KAGGLE_CRED_PATH.parent.mkdir(parents=True, exist_ok=True)
        _KAGGLE_CRED_PATH.write_text(
            json.dumps({"username": new_u, "key": new_k}, indent=2),
            encoding="utf-8",
        )
        try:
            os.chmod(_KAGGLE_CRED_PATH, 0o600)
        except OSError:
            pass

    cur = load_kaggle_config()
    slug = kernel_slug.strip() or cur.get("kernel_slug") or (f"{new_u}/karaoke-studio-gpu-batch" if new_u else "")
    if slug and "/" not in slug and new_u:
        slug = f"{new_u}/{slug}"

    saved = {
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
    """Hỏi trạng thái chạy thực tế của Notebook Kaggle GPU qua Kaggle REST API."""
    username, key = _read_kaggle_creds()
    cfg = load_kaggle_config()
    slug = cfg.get("kernel_slug") or ""
    if not username or not key or "/" not in slug:
        return {"ok": False, "status": "unconfigured", "message": "Chưa cấu hình Kaggle API."}
    owner, kslug = slug.split("/", 1)
    try:
        r = requests.get(
            "https://www.kaggle.com/api/v1/kernels/status",
            params={"userName": owner, "kernelSlug": kslug},
            auth=(username, key),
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
        return {"ok": False, "status": "not_found" if r.status_code == 404 else f"http_{r.status_code}", "message": r.text[:160]}
    except Exception as exc:
        return {"ok": False, "status": "error", "message": str(exc)}


def trigger_kaggle_gpu_run(reason: str = "manual") -> dict:
    """Đẩy & kích hoạt chạy ngầm Karaoke_Batch_GPU.ipynb trên Kaggle GPU (tự kéo hàng chờ từ Hugging Face)."""
    if CLOUD_MODE:
        raise RuntimeError("Tính năng kích hoạt Kaggle GPU chỉ chạy trên App PC.")
    username, key = _read_kaggle_creds()
    if not username or not key:
        raise RuntimeError("Chưa nhập Kaggle Username & API Key! Vào Kaggle -> Settings -> Create New Token rồi dán vào đây.")
    if not _NOTEBOOK_SRC_PATH.exists():
        raise RuntimeError("Không tìm thấy file Karaoke_Batch_GPU.ipynb trong thư mục dự án.")

    cfg = load_kaggle_config()
    slug = cfg.get("kernel_slug") or f"{username}/karaoke-studio-gpu-batch"
    if "/" not in slug:
        slug = f"{username}/{slug}"
    owner, kslug = slug.split("/", 1)

    with _kaggle_lock:
        if _last_push_state["pushing"]:
            return {"ok": False, "message": "Đang gửi lệnh kích hoạt Kaggle GPU, đợi xíu nhé..."}
        _last_push_state["pushing"] = True
        _last_push_state["last_error"] = ""

    try:
        nb_text = _NOTEBOOK_SRC_PATH.read_text(encoding="utf-8")
        kaggle_cli = shutil.which("kaggle") or str(BASE_DIR / "venv" / "bin" / "kaggle")
        pushed_url = f"https://www.kaggle.com/code/{owner}/{kslug}"

        if Path(kaggle_cli).is_file():
            with tempfile.TemporaryDirectory() as td:
                td_p = Path(td)
                nb_dst = td_p / "Karaoke_Batch_GPU.ipynb"
                nb_dst.write_text(nb_text, encoding="utf-8")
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
                proc = subprocess.run(
                    [kaggle_cli, "kernels", "push", "-p", str(td_p)],
                    capture_output=True,
                    text=True,
                    timeout=45,
                )
                if proc.returncode != 0:
                    raise RuntimeError((proc.stderr or proc.stdout or "Kaggle CLI push lỗi").strip()[:300])
        else:
            # Gọi trực tiếp Kaggle Official REST API (không cần cài thêm package kaggle!)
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
                auth=(username, key),
                json=payload,
                timeout=30,
            )
            if r.status_code not in (200, 201):
                raise RuntimeError(f"Kaggle API trả HTTP {r.status_code}: {r.text[:240]}")
            d = r.json()
            if d.get("error"):
                raise RuntimeError(str(d["error"]))
            if d.get("url"):
                pushed_url = str(d["url"])

        now = time.time()
        _last_push_state["last_pushed_at"] = now
        _last_push_state["last_url"] = pushed_url
        _last_push_state["last_error"] = ""
        # Lưu mốc chạy gần nhất
        save_kaggle_config(kernel_slug=slug)
        try:
            cur_f = json.loads(_KAGGLE_CFG_PATH.read_text(encoding="utf-8"))
            cur_f["last_pushed_at"] = now
            cur_f["last_url"] = pushed_url
            _KAGGLE_CFG_PATH.write_text(json.dumps(cur_f, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass
        print(f"[KaggleRunner] Triggered GPU Commit ({reason}): {pushed_url}", flush=True)
        return {
            "ok": True,
            "url": pushed_url,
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
    # Chống bấm trùng liên tục trong vòng 5 phút
    if (time.time() - float(cfg.get("last_pushed_at") or 0.0)) < 300:
        return None
    # Kiểm tra xem Kaggle có đang chạy sẵn chưa
    live = get_kaggle_kernel_live_status()
    if live.get("status") in ("running", "queued"):
        return {"skipped": True, "status": live["status"]}
    try:
        return trigger_kaggle_gpu_run(reason=f"auto_batch_{pending_count}")
    except Exception as exc:
        print(f"[KaggleRunner AutoTrigger Warn]: {exc}", flush=True)
        return {"ok": False, "error": str(exc)}
