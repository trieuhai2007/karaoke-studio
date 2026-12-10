from __future__ import annotations

import concurrent.futures
import importlib.util
import json
import shutil
import sys
import threading
import time
from pathlib import Path

from server.config import CACHE_DIR, HF_DATASET_REPO, HF_TOKEN

_SYNC_ALLOWED_FILES = ("meta.json", "thumb.jpg", "instrumental.mp3", "vocals.mp3", "original.mp3")
_REMOTE_PREFIX = "songs_cache"

_state_lock = threading.Lock()
_sync_state: dict = {
    "last_sync_at": 0.0,
    "last_sync_ok": False,
    "synced_songs": 0,
    "last_error": "",
    "syncing": False,
}
_remote_song_files: dict[str, set[str]] = {}

_file_locks_guard = threading.Lock()
_file_locks: dict[str, threading.Lock] = {}
_upload_queue_lock = threading.Lock()


def _get_file_lock(key: str) -> threading.Lock:
    with _file_locks_guard:
        if key not in _file_locks:
            _file_locks[key] = threading.Lock()
        return _file_locks[key]


def is_cloud_sync_enabled() -> bool:
    return bool(HF_TOKEN and HF_DATASET_REPO and importlib.util.find_spec("huggingface_hub") is not None)


def get_cloud_sync_status() -> dict:
    with _state_lock:
        return {
            "enabled": is_cloud_sync_enabled(),
            "configured": bool(HF_TOKEN and HF_DATASET_REPO),
            "repo": HF_DATASET_REPO,
            "syncing": _sync_state["syncing"],
            "last_sync_ok": _sync_state["last_sync_ok"],
            "synced_songs": _sync_state["synced_songs"],
            "last_error": _sync_state["last_error"],
        }


def _get_hf_api():
    from huggingface_hub import HfApi
    return HfApi(token=HF_TOKEN)


def ensure_repo_exists() -> None:
    if not is_cloud_sync_enabled():
        return
    api = _get_hf_api()
    api.create_repo(repo_id=HF_DATASET_REPO, repo_type="dataset", private=True, exist_ok=True)


def _download_single_remote_file(remote_path: str, dest_path: Path) -> bool:
    from huggingface_hub import hf_hub_download

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest_path.with_suffix(dest_path.suffix + ".hfdl")
    try:
        cached = hf_hub_download(
            repo_id=HF_DATASET_REPO,
            filename=remote_path,
            repo_type="dataset",
            token=HF_TOKEN,
        )
        shutil.copy2(cached, tmp_path)
        if tmp_path.exists() and tmp_path.stat().st_size > 10:
            tmp_path.replace(dest_path)
            return True
    except Exception as exc:
        print(f"[CloudSync Download Warning] {remote_path}: {exc}", flush=True)
    finally:
        tmp_path.unlink(missing_ok=True)
    return False


def sync_metadata_from_cloud() -> dict:
    """Lazy Sync lúc khởi động: chỉ tải nhanh meta.json & thumb.jpg để hiển thị đủ Thư viện ngay lập tức."""
    if not is_cloud_sync_enabled():
        return {"skipped": True}

    with _state_lock:
        if _sync_state["syncing"]:
            return {"skipped": True, "reason": "already_syncing"}
        _sync_state["syncing"] = True
        _sync_state["last_error"] = ""

    try:
        ensure_repo_exists()
        api = _get_hf_api()
        all_files = api.list_repo_files(repo_id=HF_DATASET_REPO, repo_type="dataset")

        by_song: dict[str, set[str]] = {}
        to_download: list[tuple[str, Path]] = []
        for fpath in all_files:
            if not fpath.startswith(f"{_REMOTE_PREFIX}/"):
                continue
            parts = fpath.split("/")
            if len(parts) != 3:
                continue
            _, vid, fname = parts
            if not vid or vid.startswith("_") or fname not in _SYNC_ALLOWED_FILES:
                continue
            by_song.setdefault(vid, set()).add(fname)
            if fname in ("meta.json", "thumb.jpg"):
                dest = CACHE_DIR / vid / fname
                if not dest.exists() or dest.stat().st_size < 10:
                    to_download.append((fpath, dest))

        _remote_song_files.clear()
        _remote_song_files.update(by_song)

        if to_download:
            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                list(pool.map(lambda pair: _download_single_remote_file(pair[0], pair[1]), to_download))

        with _state_lock:
            _sync_state["last_sync_at"] = time.time()
            _sync_state["last_sync_ok"] = True
            _sync_state["synced_songs"] = len(by_song)
            _sync_state["last_error"] = ""
        print(f"[CloudSync Startup OK] {len(by_song)} songs indexed, {len(to_download)} metadata/thumb files fetched.", flush=True)
        return {"ok": True, "songs": len(by_song), "downloaded": len(to_download)}
    except Exception as exc:
        print(f"[CloudSync Startup Error]: {exc}", flush=True)
        with _state_lock:
            _sync_state["last_sync_ok"] = False
            _sync_state["last_error"] = str(exc)
        return {"ok": False, "error": str(exc)}
    finally:
        with _state_lock:
            _sync_state["syncing"] = False


def sync_metadata_async() -> None:
    if not is_cloud_sync_enabled():
        return
    threading.Thread(target=sync_metadata_from_cloud, daemon=True).start()


def ensure_song_file_local(video_id: str, filename: str) -> Path | None:
    """Tải theo yêu cầu (on-demand) 1 file của bài hát từ HF Private Dataset nếu chưa có trên đĩa tạm."""
    if filename not in _SYNC_ALLOWED_FILES:
        return None
    dest = CACHE_DIR / video_id / filename
    if dest.exists() and dest.stat().st_size > 10:
        return dest
    if not is_cloud_sync_enabled():
        return None

    remote_known = _remote_song_files.get(video_id)
    if remote_known is not None and filename not in remote_known:
        return None

    lock = _get_file_lock(f"dl:{video_id}:{filename}")
    with lock:
        if dest.exists() and dest.stat().st_size > 10:
            return dest
        ok = _download_single_remote_file(f"{_REMOTE_PREFIX}/{video_id}/{filename}", dest)
        return dest if ok and dest.exists() else None


def ensure_song_audio_local(video_id: str) -> None:
    """Đảm bảo các file audio cần thiết của bài hát đã tải sẵn về đĩa trước khi phát."""
    if not is_cloud_sync_enabled():
        return
    song_dir = CACHE_DIR / video_id
    meta_file = song_dir / "meta.json"
    needed = ["instrumental.mp3"]
    if meta_file.exists():
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            if meta.get("vocals_url"):
                needed.append("vocals.mp3")
            if meta.get("original_url"):
                needed.append("original.mp3")
        except Exception:
            pass
    else:
        needed.extend(["meta.json", "thumb.jpg", "vocals.mp3", "original.mp3"])

    missing = [fn for fn in needed if not (song_dir / fn).exists()]
    if not missing:
        return

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda fn: ensure_song_file_local(video_id, fn), missing))


def upload_song_sync(video_id: str, reason: str = "update") -> bool:
    """Đẩy gọn 1 thư mục bài hát lên HF Private Dataset trong 1 commit duy nhất."""
    if not is_cloud_sync_enabled():
        return False
    song_dir = CACHE_DIR / video_id
    if not song_dir.exists() or not (song_dir / "meta.json").exists():
        return False

    with _upload_queue_lock:
        try:
            ensure_repo_exists()
            api = _get_hf_api()
            api.upload_folder(
                folder_path=str(song_dir),
                path_in_repo=f"{_REMOTE_PREFIX}/{video_id}",
                repo_id=HF_DATASET_REPO,
                repo_type="dataset",
                allow_patterns=list(_SYNC_ALLOWED_FILES),
                commit_message=f"Sync {video_id} ({reason})",
            )
            present = {fn for fn in _SYNC_ALLOWED_FILES if (song_dir / fn).exists()}
            _remote_song_files[video_id] = present
            with _state_lock:
                _sync_state["synced_songs"] = max(_sync_state["synced_songs"], len(_remote_song_files))
                _sync_state["last_sync_ok"] = True
            print(f"[CloudSync Upload OK] {video_id} ({reason})", flush=True)
            return True
        except Exception as exc:
            print(f"[CloudSync Upload Error] {video_id}: {exc}", flush=True)
            with _state_lock:
                _sync_state["last_error"] = str(exc)
            return False


def upload_song_async(video_id: str, reason: str = "update") -> None:
    if not is_cloud_sync_enabled():
        return
    threading.Thread(target=upload_song_sync, args=(video_id, reason), daemon=True).start()


def delete_song_async(video_id: str) -> None:
    if not is_cloud_sync_enabled():
        return

    def _run() -> None:
        with _upload_queue_lock:
            try:
                api = _get_hf_api()
                api.delete_folder(
                    path_in_repo=f"{_REMOTE_PREFIX}/{video_id}",
                    repo_id=HF_DATASET_REPO,
                    repo_type="dataset",
                    commit_message=f"Delete {video_id}",
                )
                _remote_song_files.pop(video_id, None)
                print(f"[CloudSync Delete OK] {video_id}", flush=True)
            except Exception as exc:
                print(f"[CloudSync Delete Warning] {video_id}: {exc}", flush=True)

    threading.Thread(target=_run, daemon=True).start()


def push_all_local_songs() -> dict:
    """Đẩy toàn bộ thư viện hiện có trên máy lên HF Private Dataset trong 1 commit duy nhất."""
    if not is_cloud_sync_enabled():
        raise RuntimeError("Thiếu HF_TOKEN, HF_DATASET_REPO hoặc thư viện huggingface_hub.")
    ensure_repo_exists()
    api = _get_hf_api()
    allow = [f"*/{fn}" for fn in _SYNC_ALLOWED_FILES]
    api.upload_folder(
        folder_path=str(CACHE_DIR),
        path_in_repo=_REMOTE_PREFIX,
        repo_id=HF_DATASET_REPO,
        repo_type="dataset",
        allow_patterns=allow,
        ignore_patterns=["_thumbs/*", "*/.*", "*/*.tmp"],
        commit_message="Sync full Karaoke Studio library",
    )
    return {"ok": True, "repo": HF_DATASET_REPO}


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "push-all":
        res = push_all_local_songs()
        print("PUSH_ALL_OK:", res)
    elif len(sys.argv) >= 2 and sys.argv[1] == "pull-meta":
        res = sync_metadata_from_cloud()
        print("PULL_META_OK:", res)
    else:
        print("Usage: python -m server.cloud_sync [push-all | pull-meta]")
