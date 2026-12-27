#!/usr/bin/env python3
"""Backfill missing album/year/genre/track_number/disc_number in songs_cache/*/meta.json.

Only fills missing/zero fields; never overwrites existing non-empty metadata.
Uses server.itunes_meta.lookup_itunes_metadata (Spotify -> iTunes -> Deezer).
Tracks missed video_ids in songs_cache/.backfill_full_meta_missed.json.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from dotenv import load_dotenv

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))
load_dotenv(REPO / ".env")

from server.config import CACHE_DIR
from server.itunes_meta import lookup_itunes_metadata


def _write_json_atomic(path: Path, data: dict) -> None:
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def _needs_fill(data: dict) -> bool:
    if not str(data.get("album") or "").strip():
        return True
    if int(data.get("year") or 0) <= 0:
        return True
    if not str(data.get("genre") or "").strip():
        return True
    if int(data.get("track_number") or 0) <= 0:
        return True
    if int(data.get("disc_number") or 0) <= 0:
        return True
    return False


def main() -> None:
    parser = argparse.ArgumentParser(description="Backfill missing year/genre/track_number/disc_number/album")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--delay", type=float, default=0.05)
    parser.add_argument("--retry-missed", action="store_true")
    args = parser.parse_args()

    missed_file = CACHE_DIR / ".backfill_full_meta_missed.json"
    missed_ids: set[str] = set()
    if missed_file.is_file() and not args.retry_missed:
        try:
            raw = json.loads(missed_file.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                missed_ids = set(str(x) for x in raw)
        except Exception:
            pass

    targets: list[tuple[str, Path, dict]] = []
    skipped_complete = 0
    skipped_missed = 0

    for d in sorted(CACHE_DIR.iterdir()):
        if not d.is_dir() or d.name.startswith(("_", ".")):
            continue
        mf = d / "meta.json"
        if not mf.is_file():
            continue
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not _needs_fill(data):
            skipped_complete += 1
            continue
        vid = str(data.get("video_id") or d.name)
        if vid in missed_ids:
            skipped_missed += 1
            continue
        if not str(data.get("title") or "").strip():
            continue
        targets.append((vid, mf, data))

    if args.limit > 0:
        targets = targets[: args.limit]

    print(
        f"SCAN: complete={skipped_complete}, prev_missed={skipped_missed}, to_lookup={len(targets)}, "
        f"dry_run={args.dry_run}, workers={args.workers}",
        flush=True,
    )
    if not targets:
        return

    updated = 0
    missed = 0
    done = 0

    def _job(item: tuple[str, Path, dict]) -> tuple[str, Path, dict, dict | None]:
        vid, mf, data = item
        title = str(data.get("title") or "").strip()
        artist = str(data.get("artist") or "").strip()
        dur = int(data.get("duration") or 0)
        res = lookup_itunes_metadata(title, artist, dur)
        if args.delay > 0:
            time.sleep(args.delay)
        return vid, mf, data, res

    with ThreadPoolExecutor(max_workers=max(1, min(args.workers, 10))) as pool:
        futs = [pool.submit(_job, t) for t in targets]
        for fut in as_completed(futs):
            done += 1
            try:
                vid, mf, data, res = fut.result()
            except Exception as exc:
                missed += 1
                print(f"[{done}/{len(targets)}] ERR: {exc}", flush=True)
                continue
            if not res:
                missed += 1
                missed_ids.add(vid)
                continue
            changed = False
            if not str(data.get("album") or "").strip() and str(res.get("album") or "").strip():
                data["album"] = str(res["album"]).strip()
                changed = True
            if int(data.get("year") or 0) <= 0 and int(res.get("year") or 0) > 0:
                data["year"] = int(res["year"])
                changed = True
            if not str(data.get("genre") or "").strip() and str(res.get("genre") or "").strip():
                data["genre"] = str(res["genre"]).strip()
                changed = True
            if int(data.get("track_number") or 0) <= 0 and int(res.get("track_number") or 0) > 0:
                data["track_number"] = int(res["track_number"])
                changed = True
            if int(data.get("disc_number") or 0) <= 0 and int(res.get("disc_number") or 0) > 0:
                data["disc_number"] = int(res["disc_number"])
                changed = True
            if changed:
                updated += 1
                if not args.dry_run:
                    _write_json_atomic(mf, data)
            else:
                missed += 1
                missed_ids.add(vid)
            if done % 200 == 0 or done == len(targets):
                print(f"[{done}/{len(targets)}] updated={updated}, missed={missed}", flush=True)
                if not args.dry_run:
                    missed_file.write_text(json.dumps(sorted(missed_ids), ensure_ascii=False), encoding="utf-8")

    print(f"DONE: updated={updated}, missed={missed}, dry_run={args.dry_run}", flush=True)


if __name__ == "__main__":
    main()
