from __future__ import annotations

import concurrent.futures
import importlib.util
import json
import logging
import shutil
import sys
import threading
import time
from pathlib import Path

from server.config import (
    CACHE_DIR,
    CLOUD_MODE,
    HF_DATASET_REPO,
    HF_TOKEN,
    SEP_CFG_FILE,
    apply_runtime_cookies,
)

logger = logging.getLogger(__name__)

_SYNC_ALLOWED_FILES = ("meta.json", "thumb.jpg", "instrumental.mp3", "vocals.mp3", "original.mp3", "pitch.json")
_REMOTE_PREFIX = "songs_cache"
_REMOTE_SEP_CFG_PATH = "config/separator_config.json"
_REMOTE_COOKIES_PATH = "config/cookies.txt"
_REMOTE_PLAYLISTS_PATH = "config/playlists.json"
_MANIFEST_FILE = CACHE_DIR / ".cloud_sync_manifest.json"
_LOCAL_PLAYLISTS_FILE = CACHE_DIR / ".playlists.json"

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
_pending_deleted_lock = threading.Lock()
_pending_deleted_ts: dict[str, float] = {}
_PENDING_DELETE_GRACE_SEC = 600.0


def _mark_vids_pending_delete(vids: list[str]) -> None:
    now = time.time()
    with _pending_deleted_lock:
        for v in vids:
            if v:
                _pending_deleted_ts[v] = now


def _is_vid_pending_delete(vid: str) -> bool:
    now = time.time()
    with _pending_deleted_lock:
        ts = _pending_deleted_ts.get(vid)
        if ts is None:
            return False
        if now - ts > _PENDING_DELETE_GRACE_SEC:
            _pending_deleted_ts.pop(vid, None)
            return False
        return True


def _clear_vids_pending_delete(vids: list[str]) -> None:
    with _pending_deleted_lock:
        for v in vids:
            _pending_deleted_ts.pop(v, None)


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
            "last_sync_at": _sync_state["last_sync_at"],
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


def _load_manifest() -> dict:
    if _MANIFEST_FILE.exists():
        try:
            d = json.loads(_MANIFEST_FILE.read_text(encoding="utf-8"))
            if isinstance(d, dict):
                return d
        except Exception:
            pass
    return {"blobs": {}, "songs": []}


def _save_manifest(manifest: dict) -> None:
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = _MANIFEST_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
        tmp.replace(_MANIFEST_FILE)
    except Exception:
        pass


def upload_remote_bytes(remote_path: str, data: bytes, commit_message: str) -> bool:
    """Đẩy 1 file nhỏ (JSON/cookies/config) lên HF Private Dataset an toàn theo tuần tự."""
    if not is_cloud_sync_enabled():
        return False
    with _upload_queue_lock:
        try:
            ensure_repo_exists()
            api = _get_hf_api()
            api.upload_file(
                path_or_fileobj=data,
                path_in_repo=remote_path,
                repo_id=HF_DATASET_REPO,
                repo_type="dataset",
                commit_message=commit_message,
            )
            return True
        except Exception as exc:
            logger.warning(f"[CloudSync UploadFile Error] {remote_path}: {exc}")
            return False


def upload_remote_bytes_async(remote_path: str, data: bytes, commit_message: str) -> None:
    if not is_cloud_sync_enabled():
        return
    threading.Thread(
        target=upload_remote_bytes, args=(remote_path, data, commit_message), daemon=True
    ).start()


def download_remote_bytes(remote_path: str) -> bytes | None:
    """Tải nội dung 1 file từ HF Private Dataset (trả về None nếu không tồn tại)."""
    if not is_cloud_sync_enabled():
        return None
    from huggingface_hub import hf_hub_download

    try:
        cached = hf_hub_download(
            repo_id=HF_DATASET_REPO,
            filename=remote_path,
            repo_type="dataset",
            token=HF_TOKEN,
        )
        return Path(cached).read_bytes()
    except Exception as exc:
        logger.debug("cannot download remote file %s: %s", remote_path, exc)
        return None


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
        logger.warning("[CloudSync Download Warning] %s: %s", remote_path, exc)
    finally:
        tmp_path.unlink(missing_ok=True)
    return False


def _merge_remote_meta_file(remote_path: str, dest_path: Path) -> bool:
    """Tải meta.json từ Cloud và chỉ ghi đè nếu local chưa có hoặc bản Cloud mới hơn (updated_at >= local)."""
    raw = download_remote_bytes(remote_path)
    if not raw:
        return False
    try:
        remote_meta = json.loads(raw.decode("utf-8"))
        if not isinstance(remote_meta, dict):
            return False
    except Exception:
        return False

    if dest_path.exists():
        try:
            local_meta = json.loads(dest_path.read_text(encoding="utf-8"))
            local_ts = float(local_meta.get("updated_at") or 0.0)
            remote_ts = float(remote_meta.get("updated_at") or 0.0)
            # Chỉ giữ local nếu local thực sự mới hơn hẳn (> 1s)
            if local_ts > remote_ts + 1.0:
                return False
        except Exception:
            pass

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest_path.with_suffix(".meta.tmp")
    tmp.write_text(json.dumps(remote_meta, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(dest_path)
    return True


def sync_sep_config_to_cloud(cfg: dict) -> None:
    """Đẩy các tùy chọn chung trong separator_config.json lên HF Dataset (để Render ngủ dậy không bị reset)."""
    if not is_cloud_sync_enabled():
        return
    payload = {
        "karaoke_mode": cfg.get("karaoke_mode", "backing"),
        "prefer_official_inst": bool(cfg.get("prefer_official_inst", True)),
        "auto_align_lyrics": bool(cfg.get("auto_align_lyrics", True)),
        "shop_autopilot": bool(cfg.get("shop_autopilot", True)),
        "updated_at": float(cfg.get("updated_at") or time.time()),
    }
    upload_remote_bytes_async(
        _REMOTE_SEP_CFG_PATH,
        json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"),
        "Sync shared separator config",
    )


def _pull_shared_sep_config() -> None:
    raw = download_remote_bytes(_REMOTE_SEP_CFG_PATH)
    if not raw:
        return
    try:
        remote_cfg = json.loads(raw.decode("utf-8"))
        if not isinstance(remote_cfg, dict):
            return
    except Exception:
        return

    local_cfg: dict = {}
    if SEP_CFG_FILE.exists():
        try:
            local_cfg = json.loads(SEP_CFG_FILE.read_text(encoding="utf-8"))
        except Exception:
            local_cfg = {}

    local_ts = float(local_cfg.get("updated_at") or 0.0)
    remote_ts = float(remote_cfg.get("updated_at") or 0.0)
    if local_cfg and local_ts > remote_ts + 1.0:
        return

    merged = dict(local_cfg)
    for k in ("karaoke_mode", "prefer_official_inst", "auto_align_lyrics", "shop_autopilot", "updated_at"):
        if k in remote_cfg:
            merged[k] = remote_cfg[k]
    try:
        SEP_CFG_FILE.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def upload_cookies_to_cloud(cookies_text: str) -> None:
    """Lưu cookies.txt vào kho HF Private Dataset để bản Cloud tự nạp lại sau khi restart."""
    if not is_cloud_sync_enabled() or not cookies_text.strip():
        return
    upload_remote_bytes_async(
        _REMOTE_COOKIES_PATH,
        cookies_text.encode("utf-8"),
        "Update YouTube runtime cookies",
    )


def _pull_runtime_cookies() -> None:
    if not CLOUD_MODE:
        return
    raw = download_remote_bytes(_REMOTE_COOKIES_PATH)
    if not raw:
        return
    try:
        txt = raw.decode("utf-8", errors="ignore")
        if txt.strip():
            apply_runtime_cookies(txt)
            logger.info("[CloudSync] Restored YouTube cookies from HF Private Dataset.")
    except Exception as exc:
        logger.debug("cannot restore cookies: %s", exc)


def _pull_playlists() -> None:
    raw = download_remote_bytes(_REMOTE_PLAYLISTS_PATH)
    if not raw:
        return
    try:
        remote_data = json.loads(raw.decode("utf-8"))
        if not isinstance(remote_data, dict):
            return
    except Exception as exc:
        logger.warning("cannot parse remote playlists: %s", exc)
        return

    if _LOCAL_PLAYLISTS_FILE.exists():
        try:
            local_data = json.loads(_LOCAL_PLAYLISTS_FILE.read_text(encoding="utf-8"))
            if float(local_data.get("updated_at") or 0.0) > float(remote_data.get("updated_at") or 0.0) + 1.0:
                return
        except Exception as exc:
            logger.debug("cannot compare local playlists: %s", exc)
    try:
        tmp = _LOCAL_PLAYLISTS_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(remote_data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(_LOCAL_PLAYLISTS_FILE)
    except Exception as exc:
        logger.warning("cannot write remote playlists: %s", exc)


def sync_metadata_from_cloud() -> dict:
    """Đồng bộ 2 chiều thông minh: kéo bài mới, cập nhật meta/audio đã sửa ở máy khác, dọn bài đã xóa, đồng bộ config & playlist."""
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

        manifest = _load_manifest()
        prev_blobs: dict[str, str] = manifest.get("blobs") if isinstance(manifest.get("blobs"), dict) else {}
        prev_songs: set[str] = set(manifest.get("songs") or [])

        by_song: dict[str, set[str]] = {}
        new_blobs: dict[str, str] = {}
        meta_to_sync: list[tuple[str, Path]] = []
        thumb_to_sync: list[tuple[str, Path]] = []
        has_sep_cfg = False
        has_cookies = False
        has_playlists = False

        # Dùng list_repo_tree 1 lần duy nhất để lấy cả danh sách file lẫn blob_id (SHA) phát hiện thay đổi!
        for entry in api.list_repo_tree(repo_id=HF_DATASET_REPO, repo_type="dataset", recursive=True):
            fpath = getattr(entry, "path", "") or ""
            blob_id = getattr(entry, "blob_id", "") or ""
            if not fpath or not blob_id:
                continue

            if fpath == _REMOTE_SEP_CFG_PATH:
                has_sep_cfg = True
                new_blobs[fpath] = blob_id
                continue
            if fpath == _REMOTE_COOKIES_PATH:
                has_cookies = True
                new_blobs[fpath] = blob_id
                continue
            if fpath == _REMOTE_PLAYLISTS_PATH:
                has_playlists = True
                new_blobs[fpath] = blob_id
                continue

            if not fpath.startswith(f"{_REMOTE_PREFIX}/"):
                continue
            parts = fpath.split("/")
            if len(parts) != 3:
                continue
            _, vid, fname = parts
            if not vid or vid.startswith("_") or fname not in _SYNC_ALLOWED_FILES:
                continue
            if _is_vid_pending_delete(vid):
                # Bỏ qua bài người dùng vừa xóa trên máy để sync định kỳ không tải ngược "hồi sinh" lại!
                continue

            by_song.setdefault(vid, set()).add(fname)
            new_blobs[fpath] = blob_id
            changed = prev_blobs.get(fpath) != blob_id
            dest = CACHE_DIR / vid / fname

            if fname == "meta.json":
                if not dest.exists() or dest.stat().st_size < 10 or changed:
                    meta_to_sync.append((fpath, dest))
            elif fname == "thumb.jpg":
                if not dest.exists() or dest.stat().st_size < 10 or changed:
                    thumb_to_sync.append((fpath, dest))
            elif fname in ("instrumental.mp3", "vocals.mp3", "original.mp3"):
                # Nếu audio trên Cloud vừa bị thay đổi (tách beat lại ở thiết bị khác), xóa bản cũ trên đĩa để phát lại bản mới
                if changed and prev_blobs.get(fpath) and dest.exists():
                    try:
                        dest.unlink(missing_ok=True)
                    except OSError:
                        pass

        # Dọn bài đã bị xóa ở thiết bị khác (chỉ xóa những bài từng có trong manifest trước đó)
        removed_count = 0
        for old_vid in prev_songs:
            if old_vid not in by_song:
                local_dir = CACHE_DIR / old_vid
                if local_dir.exists() and local_dir.is_dir():
                    try:
                        meta_f = local_dir / "meta.json"
                        if meta_f.exists() and (time.time() - meta_f.stat().st_mtime) < 60:
                            continue
                        shutil.rmtree(local_dir, ignore_errors=True)
                        removed_count += 1
                    except Exception:
                        pass

        _remote_song_files.clear()
        _remote_song_files.update(by_song)

        updated_meta_count = 0
        if meta_to_sync:
            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                results = list(pool.map(lambda pair: _merge_remote_meta_file(pair[0], pair[1]), meta_to_sync))
                updated_meta_count = sum(1 for r in results if r)

        if thumb_to_sync:
            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                list(pool.map(lambda pair: _download_single_remote_file(pair[0], pair[1]), thumb_to_sync))

        # Đồng bộ cấu hình chung, cookies & playlist nếu thay đổi hoặc chưa có
        if has_sep_cfg and (not SEP_CFG_FILE.exists() or prev_blobs.get(_REMOTE_SEP_CFG_PATH) != new_blobs.get(_REMOTE_SEP_CFG_PATH)):
            _pull_shared_sep_config()
        if has_cookies and (CLOUD_MODE and prev_blobs.get(_REMOTE_COOKIES_PATH) != new_blobs.get(_REMOTE_COOKIES_PATH)):
            _pull_runtime_cookies()
        if has_playlists and (not _LOCAL_PLAYLISTS_FILE.exists() or prev_blobs.get(_REMOTE_PLAYLISTS_PATH) != new_blobs.get(_REMOTE_PLAYLISTS_PATH)):
            _pull_playlists()

        _save_manifest({"blobs": new_blobs, "songs": sorted(by_song.keys()), "synced_at": time.time()})

        with _state_lock:
            _sync_state["last_sync_at"] = time.time()
            _sync_state["last_sync_ok"] = True
            _sync_state["synced_songs"] = len(by_song)
            _sync_state["last_error"] = ""
        logger.info(
            "[CloudSync 2-Way OK] %d songs indexed, %d meta updated, %d thumbs, %d deleted.",
            len(by_song),
            updated_meta_count,
            len(thumb_to_sync),
            removed_count,
        )
        return {
            "ok": True,
            "songs": len(by_song),
            "downloaded": updated_meta_count + len(thumb_to_sync),
            "updated_meta": updated_meta_count,
            "removed": removed_count,
        }
    except Exception as exc:
        logger.warning(f"[CloudSync Startup Error]: {exc}")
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


_periodic_sync_started = False


def start_periodic_cloud_sync_loop(interval_sec: int = 120) -> None:
    """Chạy đồng bộ 2 chiều định kỳ mỗi 2 phút trong nền để máy Mac tự kéo bài mới từ Kaggle/Colab/Web về."""
    global _periodic_sync_started
    if _periodic_sync_started or not is_cloud_sync_enabled():
        return
    _periodic_sync_started = True

    def _loop() -> None:
        while True:
            time.sleep(max(30, int(interval_sec)))
            try:
                sync_metadata_from_cloud()
            except Exception as exc:
                logger.warning(f"[CloudSync Periodic Warning]: {exc}")

    threading.Thread(target=_loop, daemon=True, name="cloud-sync-periodic").start()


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


def ensure_song_audio_local(video_id: str, include_vocals: bool | None = None) -> None:
    """Đảm bảo file audio cần thiết đã sẵn trên đĩa (trên Cloud mặc định chỉ tải trước instrumental.mp3 để tiết kiệm băng thông & nhanh hơn)."""
    if not is_cloud_sync_enabled():
        return
    if include_vocals is None:
        include_vocals = not CLOUD_MODE
    song_dir = CACHE_DIR / video_id
    meta_file = song_dir / "meta.json"
    needed = ["instrumental.mp3"]
    if meta_file.exists():
        if include_vocals:
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                if meta.get("vocals_url"):
                    needed.append("vocals.mp3")
                if meta.get("original_url"):
                    needed.append("original.mp3")
            except Exception:
                pass
    else:
        needed.extend(["meta.json", "thumb.jpg"])
        if include_vocals:
            needed.extend(["vocals.mp3", "original.mp3"])

    missing = [fn for fn in needed if not (song_dir / fn).exists()]
    if not missing:
        return

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda fn: ensure_song_file_local(video_id, fn), missing))


def upload_song_sync(video_id: str, reason: str = "update") -> bool:
    """Đẩy gọn 1 thư mục bài hát lên HF Private Dataset trong 1 commit duy nhất (tự gắn updated_at)."""
    if not is_cloud_sync_enabled():
        return False
    song_dir = CACHE_DIR / video_id
    meta_file = song_dir / "meta.json"
    if not song_dir.exists() or not meta_file.exists():
        return False

    # Đảm bảo meta.json luôn có mốc updated_at mới nhất trước khi đẩy lên Cloud
    try:
        meta_obj = json.loads(meta_file.read_text(encoding="utf-8"))
        if isinstance(meta_obj, dict) and not meta_obj.get("updated_at"):
            meta_obj["updated_at"] = round(time.time(), 3)
            meta_file.write_text(json.dumps(meta_obj, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass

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
            manifest = _load_manifest()
            songs_set = set(manifest.get("songs") or [])
            songs_set.add(video_id)
            manifest["songs"] = sorted(songs_set)
            _save_manifest(manifest)
            with _state_lock:
                _sync_state["synced_songs"] = max(_sync_state["synced_songs"], len(_remote_song_files))
                _sync_state["last_sync_ok"] = True
            logger.info(f"[CloudSync Upload OK] {video_id} ({reason})")
            return True
        except Exception as exc:
            logger.warning(f"[CloudSync Upload Error] {video_id}: {exc}")
            with _state_lock:
                _sync_state["last_error"] = str(exc)
            return False


def upload_song_async(video_id: str, reason: str = "update") -> None:
    if not is_cloud_sync_enabled():
        return
    threading.Thread(target=upload_song_sync, args=(video_id, reason), daemon=True).start()


def delete_song_async(video_id: str) -> None:
    if not video_id:
        return
    _mark_vids_pending_delete([video_id])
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
                manifest = _load_manifest()
                manifest["songs"] = [s for s in (manifest.get("songs") or []) if s != video_id]
                _save_manifest(manifest)
                _clear_vids_pending_delete([video_id])
                logger.info(f"[CloudSync Delete OK] {video_id}")
            except Exception as exc:
                logger.warning(f"[CloudSync Delete Warning] {video_id}: {exc}")

    threading.Thread(target=_run, daemon=True).start()


def delete_songs_batch_sync(video_ids: list[str]) -> dict:
    """Xóa hàng loạt nhiều bài trên HF Private Dataset ĐỒNG BỘ trong 1 commit nguyên tử duy nhất.
    Đánh dấu pending_delete ngay lập tức để sync nền 2 phút không bao giờ hồi sinh bài vừa xóa."""
    vids = [v for v in dict.fromkeys(video_ids) if v]
    if not vids:
        return {"hf_ok": True, "hf_deleted": 0, "hf_error": ""}
    _mark_vids_pending_delete(vids)
    if not is_cloud_sync_enabled():
        return {"hf_ok": True, "hf_deleted": 0, "hf_error": ""}

    with _upload_queue_lock:
        try:
            from huggingface_hub import CommitOperationDelete

            api = _get_hf_api()
            # Dùng cache _remote_song_files trong RAM (0ms) thay vì list_repo_files (~3s cho 4400+ file)
            if _remote_song_files:
                target_vids = [vid for vid in vids if vid in _remote_song_files]
            else:
                repo_files = set(api.list_repo_files(repo_id=HF_DATASET_REPO, repo_type="dataset"))
                target_vids = [vid for vid in vids if any(f.startswith(f"{_REMOTE_PREFIX}/{vid}/") for f in repo_files)]

            ops = [
                CommitOperationDelete(path_in_repo=f"{_REMOTE_PREFIX}/{vid}", is_folder=True)
                for vid in target_vids
            ]

            if ops:
                try:
                    api.create_commit(
                        repo_id=HF_DATASET_REPO,
                        repo_type="dataset",
                        operations=ops,
                        commit_message=f"Batch delete {len(ops)} songs via Studio Admin",
                    )
                except Exception:
                    # Fallback nếu cache RAM lệch với HF -> đối chiếu lại list_repo_files 1 lần
                    repo_files = set(api.list_repo_files(repo_id=HF_DATASET_REPO, repo_type="dataset"))
                    ops = [
                        CommitOperationDelete(path_in_repo=f"{_REMOTE_PREFIX}/{vid}", is_folder=True)
                        for vid in vids
                        if any(f.startswith(f"{_REMOTE_PREFIX}/{vid}/") for f in repo_files)
                    ]
                    if ops:
                        api.create_commit(
                            repo_id=HF_DATASET_REPO,
                            repo_type="dataset",
                            operations=ops,
                            commit_message=f"Batch delete {len(ops)} songs via Studio Admin",
                        )

            vid_set = set(vids)
            for vid in vids:
                _remote_song_files.pop(vid, None)
            manifest = _load_manifest()
            manifest["songs"] = [s for s in (manifest.get("songs") or []) if s not in vid_set]
            blobs = manifest.get("blobs")
            if isinstance(blobs, dict):
                for vid in vids:
                    pfx = f"{_REMOTE_PREFIX}/{vid}/"
                    for k in [k for k in blobs if k.startswith(pfx)]:
                        blobs.pop(k, None)
            _save_manifest(manifest)
            _clear_vids_pending_delete(vids)
            logger.info(f"[CloudSync Batch Delete OK] {len(ops)}/{len(vids)} folders removed")
            return {"hf_ok": True, "hf_deleted": len(ops), "hf_error": ""}
        except Exception as exc:
            logger.warning(f"[CloudSync Batch Delete Warning]: {exc}")
            return {"hf_ok": False, "hf_deleted": 0, "hf_error": str(exc)}


def delete_songs_batch_async(video_ids: list[str]) -> None:
    """Wrapper chạy nền cho delete_songs_batch_sync."""
    vids = [v for v in dict.fromkeys(video_ids) if v]
    if not vids:
        return
    _mark_vids_pending_delete(vids)
    threading.Thread(target=delete_songs_batch_sync, args=(vids,), daemon=True).start()


def upload_meta_batch_async(
    video_ids: list[str],
    reason: str = "admin-batch",
    include_thumb: bool = False,
) -> None:
    """Đẩy hàng loạt meta.json (và tùy chọn thumb.jpg) đã sửa lên HF Private Dataset trong 1 commit nguyên tử duy nhất."""
    vids = [v for v in dict.fromkeys(video_ids) if v]
    if not vids or not is_cloud_sync_enabled():
        return

    def _run() -> None:
        with _upload_queue_lock:
            try:
                from huggingface_hub import CommitOperationAdd

                api = _get_hf_api()
                ops = []
                fnames = ("meta.json", "thumb.jpg") if include_thumb else ("meta.json",)
                for vid in vids:
                    for fn in fnames:
                        fp = CACHE_DIR / vid / fn
                        if fp.is_file():
                            ops.append(
                                CommitOperationAdd(
                                    path_in_repo=f"{_REMOTE_PREFIX}/{vid}/{fn}",
                                    path_or_fileobj=str(fp),
                                )
                            )
                if not ops:
                    return
                api.create_commit(
                    repo_id=HF_DATASET_REPO,
                    repo_type="dataset",
                    operations=ops,
                    commit_message=f"Batch update {len(vids)} songs ({reason})",
                )
                logger.info(f"[CloudSync Batch Meta OK] {len(ops)} files for {len(vids)} songs ({reason})")
            except Exception as exc:
                logger.warning(f"[CloudSync Batch Meta Warning] ({reason}): {exc}")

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
        logger.info("PUSH_ALL_OK: %s", res)
    elif len(sys.argv) >= 2 and sys.argv[1] == "pull-meta":
        res = sync_metadata_from_cloud()
        logger.info("PULL_META_OK: %s", res)
    else:
        logger.info("Usage: python -m server.cloud_sync [push-all | pull-meta]")
