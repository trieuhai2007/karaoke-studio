#!/usr/bin/env python3
"""Backfill missing album (plus year/genre) in songs_cache/*/meta.json via Spotify/iTunes/Deezer.

Uses server.itunes_meta.lookup_itunes_metadata (read-only lookup, atomic meta.json write).
Tracks missed video_ids in songs_cache/.backfill_album_missed.json so re-runs skip known misses.

Usage:
  ./venv/bin/python scripts/backfill_album_metadata.py --dry-run --limit 20
  ./venv/bin/python scripts/backfill_album_metadata.py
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


def main() -> None:
    parser = argparse.ArgumentParser(description="Backfill missing album metadata in songs_cache/*/meta.json")
    parser.add_argument("--dry-run", action="store_true", help="Lookup only, do not write meta.json")
    parser.add_argument("--limit", type=int, default=0, help="Max missing songs to process (0 = all)")
    parser.add_argument("--workers", type=int, default=4, help="Parallel lookup workers")
    parser.add_argument("--delay", type=float, default=0.12, help="Per-task delay in seconds")
    parser.add_argument("--retry-missed", action="store_true", help="Re-check previously missed video_ids")
    args = parser.parse_args()

    missed_file = CACHE_DIR / ".backfill_album_missed.json"
    missed_ids: set[str] = set()
    if missed_file.is_file() and not args.retry_missed:
        try:
            raw = json.loads(missed_file.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                missed_ids = set(str(x) for x in raw)
        except Exception:
            pass

    targets: list[tuple[str, Path, dict]] = []
    skipped_has_album = 0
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
        if str(data.get("album") or "").strip():
            skipped_has_album += 1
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
        f"SCAN: has_album={skipped_has_album}, prev_missed={skipped_missed}, to_lookup={len(targets)}, "
        f"dry_run={args.dry_run}, workers={args.workers}",
        flush=True,
    )
    if not targets:
        return

    updated = 0
    failed = 0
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

    with ThreadPoolExecutor(max_workers=max(1, min(args.workers, 8))) as pool:
        futs = [pool.submit(_job, t) for t in targets]
        for fut in as_completed(futs):
            done += 1
            try:
                vid, mf, data, res = fut.result()
            except Exception as exc:
                failed += 1
                print(f"[{done}/{len(targets)}] ERR: {exc}", flush=True)
                continue
            album = str((res or {}).get("album") or "").strip()
            if not album:
                failed += 1
                missed_ids.add(vid)
                continue
            if not args.dry_run:
                data["album"] = album
                if res.get("year") and not data.get("year"):
                    data["year"] = res["year"]
                if res.get("genre") and not data.get("genre"):
                    data["genre"] = res["genre"]
                data["updated_at"] = round(time.time(), 3)
                _write_json_atomic(mf, data)
            updated += 1
            if done % 50 == 0 or done == len(targets):
                print(f"[{done}/{len(targets)}] updated={updated}, missing={failed}", flush=True)

    if not args.dry_run:
        missed_file.write_text(json.dumps(sorted(missed_ids), ensure_ascii=False), encoding="utf-8")

    print(
        f"DONE: updated={updated}, skipped_has_album={skipped_has_album}, missing={failed}, dry_run={args.dry_run}",
        flush=True,
    )


if __name__ == "__main__":
    main()
