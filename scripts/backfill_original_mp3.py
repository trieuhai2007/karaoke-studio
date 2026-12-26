#!/usr/bin/env python3
"""Batch-download missing original.mp3 (160 kbps) from YouTube and optionally upload
ONLY original.mp3 to the separate Zunni Music HF Private Dataset (MUSIC_HF_TOKEN / MUSIC_HF_DATASET_REPO).

Separation guarantee:
- Karaoke Studio repo (HF_TOKEN / HF_DATASET_REPO) holds meta.json, thumb.jpg, instrumental.mp3, vocals.mp3, pitch.json, cookies.txt.
- Zunni Music repo (MUSIC_HF_TOKEN / MUSIC_HF_DATASET_REPO) holds ONLY songs_cache/{vid}/original.mp3.

Examples:
    # Preview counts
    ./venv/bin/python scripts/backfill_original_mp3.py --dry-run

    # Download 10 songs locally (no upload)
    ./venv/bin/python scripts/backfill_original_mp3.py --limit 10 --workers 2 --delay 1.0

    # Download ALL missing songs locally AND batch-upload ONLY original.mp3 to Zunni Music HF
    ./venv/bin/python scripts/backfill_original_mp3.py --workers 2 --delay 1.0 --upload-music-hf

    # Upload already-downloaded local original.mp3 files to Zunni Music HF (no YouTube downloads)
    ./venv/bin/python scripts/backfill_original_mp3.py --upload-only --upload-music-hf
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.config import CACHE_DIR, MUSIC_HF_DATASET_REPO, MUSIC_HF_TOKEN  # noqa: E402


def _failed_state_path(cache_dir: Path) -> Path:
    return cache_dir / ".backfill_original_failed.json"


def _uploaded_state_path(cache_dir: Path) -> Path:
    return cache_dir / ".backfill_music_hf_uploaded.json"


def _load_json_dict(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return {str(k): str(v) for k, v in data.items()}
    except Exception:
        pass
    return {}


def _save_json_dict(path: Path, data: dict[str, str]) -> None:
    tmp = path.parent / (path.name + ".tmp")
    try:
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)
    except Exception:
        pass


def find_missing_original_dirs(
    cache_dir: Path,
    skip_ids: set[str] | None = None,
) -> list[tuple[str, Path]]:
    missing: list[tuple[str, Path]] = []
    if not cache_dir.exists():
        return missing
    skip = skip_ids or set()
    for song_dir in sorted(cache_dir.iterdir()):
        if not song_dir.is_dir():
            continue
        vid = song_dir.name
        if vid in skip:
            continue
        if not (song_dir / "meta.json").exists():
            continue
        orig = song_dir / "original.mp3"
        if orig.exists() and orig.stat().st_size > 10_000:
            continue
        missing.append((vid, song_dir))
    return missing


def find_local_originals(
    cache_dir: Path,
    skip_ids: set[str] | None = None,
) -> list[tuple[str, Path]]:
    items: list[tuple[str, Path]] = []
    if not cache_dir.exists():
        return items
    skip = skip_ids or set()
    for song_dir in sorted(cache_dir.iterdir()):
        if not song_dir.is_dir():
            continue
        vid = song_dir.name
        if vid in skip:
            continue
        orig = song_dir / "original.mp3"
        if orig.exists() and orig.stat().st_size > 10_000:
            items.append((vid, orig))
    return items


def _fmt_eta(seconds: float) -> str:
    if seconds <= 0 or seconds != seconds:
        return "?"
    s = int(seconds)
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    if h > 0:
        return f"{h}h{m:02d}m"
    if m > 0:
        return f"{m}m{sec:02d}s"
    return f"{sec}s"


def _commit_music_batch(api, repo_id: str, chunk: list[tuple[str, Path]]) -> tuple[bool, str]:
    from huggingface_hub import CommitOperationAdd

    ops = [
        CommitOperationAdd(
            path_in_repo=f"songs_cache/{vid}/original.mp3",
            path_or_fileobj=str(mp3_path),
        )
        for vid, mp3_path in chunk
    ]
    if not ops:
        return True, "empty"
    try:
        api.create_commit(
            repo_id=repo_id,
            repo_type="dataset",
            operations=ops,
            commit_message=f"Zunni Music batch: +{len(ops)} original.mp3",
        )
        return True, f"committed {len(ops)} file(s)"
    except Exception as exc:
        return False, str(exc)


def main() -> int:
    parser = argparse.ArgumentParser(description="Backfill original.mp3 for Zunni Music.")
    parser.add_argument("--dry-run", action="store_true", help="List counts only; do not download or upload.")
    parser.add_argument("--limit", type=int, default=0, help="Max songs to process (0 = all).")
    parser.add_argument("--workers", type=int, default=2, help="Parallel download workers (default: 2).")
    parser.add_argument("--delay", type=float, default=1.0, help="Delay in seconds per worker after each song.")
    parser.add_argument("--batch-size", type=int, default=10, help="Files per HF commit batch (default: 10).")
    parser.add_argument("--retry-failed", action="store_true", help="Retry IDs previously recorded as failed.")
    parser.add_argument("--upload-music-hf", action="store_true", help="Upload ONLY original.mp3 to Zunni Music HF (MUSIC_HF_*).")
    parser.add_argument("--upload-only", action="store_true", help="Skip YouTube downloads; upload existing local original.mp3 files.")
    args = parser.parse_args()

    if args.upload_music_hf and (not MUSIC_HF_TOKEN or not MUSIC_HF_DATASET_REPO):
        print("ERROR: --upload-music-hf requires MUSIC_HF_TOKEN and MUSIC_HF_DATASET_REPO in .env or environment.")
        return 2

    uploaded_path = _uploaded_state_path(CACHE_DIR)
    uploaded_map = _load_json_dict(uploaded_path)

    # Mode A: Upload-only existing local original.mp3 files to Zunni Music HF
    if args.upload_only:
        if not args.upload_music_hf:
            print("ERROR: --upload-only requires --upload-music-hf.")
            return 2
        items = find_local_originals(CACHE_DIR, skip_ids=set(uploaded_map.keys()))
        print(f"Found {len(items)} local original.mp3 file(s) not yet uploaded to {MUSIC_HF_DATASET_REPO}")
        if args.dry_run:
            return 0
        if args.limit and args.limit > 0:
            items = items[: args.limit]
        if not items:
            print("Nothing to upload.")
            return 0
        from huggingface_hub import HfApi

        api = HfApi(token=MUSIC_HF_TOKEN)
        api.create_repo(repo_id=MUSIC_HF_DATASET_REPO, repo_type="dataset", private=True, exist_ok=True)
        bs = max(1, min(50, int(args.batch_size or 10)))
        ok_cnt = 0
        fail_cnt = 0
        for i in range(0, len(items), bs):
            chunk = items[i : i + bs]
            ok, msg = _commit_music_batch(api, MUSIC_HF_DATASET_REPO, chunk)
            if ok:
                now_ts = str(round(time.time(), 1))
                for vid, _ in chunk:
                    uploaded_map[vid] = now_ts
                _save_json_dict(uploaded_path, uploaded_map)
                ok_cnt += len(chunk)
                print(f"[{min(i + bs, len(items))}/{len(items)}] OK: {msg}", flush=True)
            else:
                fail_cnt += len(chunk)
                print(f"[{min(i + bs, len(items))}/{len(items)}] FAIL: {msg}", flush=True)
        print(f"Upload complete. ok={ok_cnt}, fail={fail_cnt}")
        return 0 if fail_cnt == 0 else 1

    # Mode B: Download missing original.mp3 from YouTube (and optionally batch-upload to Zunni Music HF)
    failed_path = _failed_state_path(CACHE_DIR)
    failed_map = _load_json_dict(failed_path)
    skip_ids = set() if args.retry_failed else set(failed_map.keys())
    missing = find_missing_original_dirs(CACHE_DIR, skip_ids=skip_ids)

    print(
        f"Found {len(missing)} song(s) missing local original.mp3 in {CACHE_DIR}"
        + (f" (skipping {len(failed_map)} previously failed; pass --retry-failed to include)" if (failed_map and not args.retry_failed) else "")
    )
    if args.dry_run:
        for vid, _ in missing[:10]:
            print(f"  - {vid}")
        if len(missing) > 10:
            print(f"  ... and {len(missing) - 10} more")
        if args.upload_music_hf:
            local_ready = find_local_originals(CACHE_DIR, skip_ids=set(uploaded_map.keys()))
            print(f"Also {len(local_ready)} existing local original.mp3 file(s) ready for --upload-only --upload-music-hf")
        return 0

    targets = missing[: args.limit] if args.limit and args.limit > 0 else missing
    if not targets:
        print("Nothing to download.")
        return 0

    workers = max(1, min(6, int(args.workers or 2)))
    batch_size = max(1, min(50, int(args.batch_size or 10)))

    from app import _download_original_only_mp3, _get_download_lock

    hf_api = None
    if args.upload_music_hf:
        from huggingface_hub import HfApi

        hf_api = HfApi(token=MUSIC_HF_TOKEN)
        hf_api.create_repo(repo_id=MUSIC_HF_DATASET_REPO, repo_type="dataset", private=True, exist_ok=True)

    state_lock = threading.Lock()
    stop_event = threading.Event()
    pending_uploads: list[tuple[str, Path]] = []
    stats = {"done": 0, "ok": 0, "skip": 0, "fail": 0, "uploaded": 0}
    total = len(targets)
    started_at = time.monotonic()

    def _flush_uploads(force: bool = False) -> None:
        if not hf_api:
            return
        with state_lock:
            if not pending_uploads:
                return
            if not force and len(pending_uploads) < batch_size:
                return
            chunk = list(pending_uploads)
            pending_uploads.clear()
        ok, msg = _commit_music_batch(hf_api, MUSIC_HF_DATASET_REPO, chunk)
        with state_lock:
            if ok:
                now_ts = str(round(time.time(), 1))
                for vid, _ in chunk:
                    uploaded_map[vid] = now_ts
                _save_json_dict(uploaded_path, uploaded_map)
                stats["uploaded"] += len(chunk)
                print(f"  [Zunni Music HF] OK: {msg} (total uploaded={stats['uploaded']})", flush=True)
            else:
                print(f"  [Zunni Music HF] FAIL: {msg} (files kept locally — run --upload-only later)", flush=True)

    def _run_one(item: tuple[str, Path]) -> None:
        vid, song_dir = item
        if stop_event.is_set():
            return
        target_mp3 = song_dir / "original.mp3"
        meta_file = song_dir / "meta.json"
        status_msg = ""
        outcome = "fail"
        try:
            with _get_download_lock(vid):
                if target_mp3.exists() and target_mp3.stat().st_size > 10_000:
                    outcome = "skip"
                    status_msg = "already exists"
                else:
                    ok = _download_original_only_mp3(vid, song_dir, target_mp3)
                    if not ok:
                        outcome = "fail"
                        status_msg = "no valid audio"
                        with state_lock:
                            failed_map[vid] = "no valid audio"
                    else:
                        if meta_file.exists():
                            meta = json.loads(meta_file.read_text(encoding="utf-8"))
                            if isinstance(meta, dict):
                                meta["original_url"] = f"/cache/{vid}/original.mp3"
                                meta["updated_at"] = round(time.time(), 3)
                                tmp_meta = song_dir / ".meta.json.tmp"
                                tmp_meta.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
                                tmp_meta.replace(meta_file)
                        size_mb = target_mp3.stat().st_size / (1024 * 1024)
                        outcome = "ok"
                        status_msg = f"OK ({size_mb:.2f} MB)"
                        with state_lock:
                            failed_map.pop(vid, None)
                            if hf_api:
                                pending_uploads.append((vid, target_mp3))
        except Exception as exc:
            outcome = "fail"
            status_msg = f"ERROR: {exc}"
            with state_lock:
                failed_map[vid] = str(exc)[:300]

        with state_lock:
            stats["done"] += 1
            stats[outcome] += 1
            elapsed = max(0.001, time.monotonic() - started_at)
            rate = stats["done"] / elapsed
            eta = (total - stats["done"]) / rate if rate > 0 else 0.0
            print(
                f"[{stats['done']}/{total}] {vid}: {status_msg} "
                f"| ok={stats['ok']} fail={stats['fail']} skip={stats['skip']} | ETA {_fmt_eta(eta)}",
                flush=True,
            )
            if stats["done"] % 10 == 0 or outcome == "fail":
                _save_json_dict(failed_path, failed_map)

        _flush_uploads(force=False)
        if args.delay > 0 and not stop_event.is_set():
            time.sleep(args.delay)

    print(
        f"Starting backfill: total={total}, workers={workers}, delay={args.delay}s, "
        f"upload_music_hf={bool(args.upload_music_hf)}"
    )
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(_run_one, item) for item in targets]
            for fut in concurrent.futures.as_completed(futures):
                fut.result()
    except KeyboardInterrupt:
        stop_event.set()
        print("\nInterrupted by user — saving progress & flushing batch...", flush=True)
    finally:
        _flush_uploads(force=True)
        _save_json_dict(failed_path, failed_map)

    print(
        f"Done. ok={stats['ok']}, fail={stats['fail']}, skip={stats['skip']}, "
        f"uploaded={stats['uploaded']} (elapsed {_fmt_eta(time.monotonic() - started_at)})"
    )
    return 0 if stats["fail"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
