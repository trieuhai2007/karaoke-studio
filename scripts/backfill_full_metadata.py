#!/usr/bin/env python3
"""Fast, rate-limit-safe metadata backfill for songs_cache/*/meta.json.

Three-stage strategy:
  Stage 0 (Instant, local, 0 network calls):
    Infers track_number=1, disc_number=1 for unmistakable single releases (album ends with "- Single"/"(Single)"
    OR norm(album) == norm(title) with only 1 track in that album). Instantly lifts track_number coverage ~43% -> ~75%!
  Stage 1 (Album-batching — 8x–12x faster):
    Groups multi-track albums (>= 2 songs) and queries Deezer Album API first, then iTunes Album Lookup API.
    Fills year, genre, track_number, disc_number for ALL tracks in an album in 2 HTTP requests.
  Stage 2 (Per-track fallback):
    Calls lookup_itunes_metadata() with per-provider throttling (skip with --skip-singles).
    NEVER blacklists rate-limited / transient errors into .backfill_full_meta_missed.json!
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from dotenv import load_dotenv

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))
load_dotenv(REPO / ".env")

from server.config import CACHE_DIR
from server.itunes_meta import (
    _norm,
    lookup_deezer_album_tracks,
    lookup_itunes_album_tracks,
    lookup_itunes_metadata,
)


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


def _apply_fields(data: dict, res: dict) -> bool:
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
    return changed


def _primary_artist(raw: str) -> str:
    return re.split(r"[,&/;]|(?:\b(?:feat\.?|ft\.?|x)\b)", raw or "", flags=re.I)[0].strip()


def _is_explicit_single(title: str, album: str, album_counts: Counter[str]) -> bool:
    alb = album.strip()
    if not alb:
        return False
    na = _norm(alb)
    if album_counts.get(na, 0) != 1:
        return False
    if re.search(r"(?i)(?:-\s*single\b|\(single\)$|\[single\]$)", alb):
        return True
    nt = _norm(title)
    if nt and na == nt:
        return True
    return False


def _match_track_in_album(title: str, tracks_map: dict[str, dict]) -> dict | None:
    tn = _norm(title)
    if not tn:
        return None
    if tn in tracks_map:
        return tracks_map[tn]
    for k_tn, tv in tracks_map.items():
        if k_tn and (tn in k_tn or k_tn in tn):
            return tv
    return None


def main() -> None:
    parser = argparse.ArgumentParser(description="Fast 3-stage metadata backfill (singles -> album-batch -> per-track)")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--workers", type=int, default=2)
    parser.add_argument("--delay", type=float, default=0.25)
    parser.add_argument("--retry-missed", action="store_true")
    parser.add_argument("--infer-only", action="store_true", help="Only run instant local Stage 0 (0 network calls)")
    parser.add_argument("--skip-singles", action="store_true", help="Skip Stage 2 per-track fallback")
    parser.add_argument("--reset-missed", action="store_true", help="Delete legacy .backfill_full_meta_missed.json first")
    args = parser.parse_args()

    missed_file = CACHE_DIR / ".backfill_full_meta_missed.json"
    if args.reset_missed and missed_file.is_file() and not args.dry_run:
        missed_file.unlink()
    missed_ids: set[str] = set()
    if missed_file.is_file() and not args.retry_missed and not args.reset_missed:
        try:
            raw = json.loads(missed_file.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                missed_ids = set(str(x) for x in raw)
        except Exception:
            pass

    all_rows: list[tuple[str, Path, dict]] = []
    album_counts: Counter[str] = Counter()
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
        vid = str(data.get("video_id") or d.name)
        all_rows.append((vid, mf, data))
        na = _norm(str(data.get("album") or ""))
        if na:
            album_counts[na] += 1

    # Stage 0: Instant local single-release inference (0 HTTP calls!)
    inferred_singles = 0
    for vid, mf, data in all_rows:
        if int(data.get("track_number") or 0) > 0:
            continue
        if _is_explicit_single(str(data.get("title") or ""), str(data.get("album") or ""), album_counts):
            data["track_number"] = 1
            if int(data.get("disc_number") or 0) <= 0:
                data["disc_number"] = 1
            inferred_singles += 1
            if not args.dry_run:
                _write_json_atomic(mf, data)

    print(f"STAGE 0 (local singles): inferred={inferred_singles} (dry_run={args.dry_run})", flush=True)
    if args.infer_only:
        return

    targets: list[tuple[str, Path, dict]] = []
    skipped_complete = 0
    skipped_missed = 0
    for vid, mf, data in all_rows:
        if not _needs_fill(data):
            skipped_complete += 1
            continue
        if vid in missed_ids:
            skipped_missed += 1
            continue
        if not str(data.get("title") or "").strip():
            continue
        targets.append((vid, mf, data))

    if args.limit > 0:
        targets = targets[: args.limit]

    # Stage 1: Group multi-track albums for Deezer + iTunes batch lookup
    album_buckets: dict[tuple[str, str], list[tuple[str, Path, dict]]] = defaultdict(list)
    singles: list[tuple[str, Path, dict]] = []
    for item in targets:
        vid, mf, data = item
        alb = str(data.get("album") or "").strip()
        art = _primary_artist(str(data.get("artist") or ""))
        if alb and art:
            album_buckets[(_norm(art), _norm(alb))].append(item)
        else:
            singles.append(item)

    batch_albums = [(k, items) for k, items in album_buckets.items() if len(items) >= 2]
    for k, items in album_buckets.items():
        if len(items) < 2:
            singles.extend(items)

    print(
        f"SCAN: complete={skipped_complete}, prev_missed={skipped_missed}, to_lookup={len(targets)}, "
        f"batch_albums={len(batch_albums)}, fallback_singles={len(singles)}, dry_run={args.dry_run}",
        flush=True,
    )

    updated = inferred_singles
    missed = 0
    transient = 0
    remaining: list[tuple[str, Path, dict]] = list(singles)

    # Execute Stage 1 (Deezer -> iTunes album batching)
    for idx, (_key, items) in enumerate(batch_albums, start=1):
        sample = items[0][2]
        art_s = str(sample.get("artist") or "")
        alb_s = str(sample.get("album") or "")
        alb_res = lookup_deezer_album_tracks(art_s, alb_s)
        if not alb_res or not alb_res.get("tracks"):
            itunes_res = lookup_itunes_album_tracks(art_s, alb_s)
            if itunes_res:
                alb_res = itunes_res
        if not alb_res:
            remaining.extend(items)
            continue
        tracks_map = alb_res.get("tracks") or {}
        for vid, mf, data in items:
            tmatch = _match_track_in_album(str(data.get("title") or ""), tracks_map)
            payload = {
                "album": alb_res.get("album", ""),
                "year": alb_res.get("year", 0),
                "genre": alb_res.get("genre", ""),
                "track_number": int(tmatch["track_number"]) if tmatch else 0,
                "disc_number": int(tmatch["disc_number"]) if tmatch else 0,
            }
            if _apply_fields(data, payload):
                updated += 1
                if not args.dry_run:
                    _write_json_atomic(mf, data)
            if _needs_fill(data):
                remaining.append((vid, mf, data))
        if idx % 20 == 0 or idx == len(batch_albums):
            print(f"[ALBUM {idx}/{len(batch_albums)}] updated={updated}, queued_fallback={len(remaining)}", flush=True)

    if args.skip_singles or not remaining:
        print(f"DONE (stage0+1): updated={updated}, remaining={len(remaining)}, dry_run={args.dry_run}", flush=True)
        return

    # Stage 2: Per-track fallback (never blacklists rate-limited/transient errors!)
    def _job(item: tuple[str, Path, dict]) -> tuple[str, Path, dict, dict | None, bool]:
        vid, mf, data = item
        status: dict = {}
        res = lookup_itunes_metadata(
            str(data.get("title") or "").strip(),
            str(data.get("artist") or "").strip(),
            int(data.get("duration") or 0),
            out_status=status,
        )
        if args.delay > 0:
            time.sleep(args.delay)
        return vid, mf, data, res, bool(status.get("transient_error"))

    done = 0
    with ThreadPoolExecutor(max_workers=max(1, min(args.workers, 4))) as pool:
        futs = [pool.submit(_job, t) for t in remaining]
        for fut in as_completed(futs):
            done += 1
            try:
                vid, mf, data, res, is_transient = fut.result()
            except Exception as exc:
                transient += 1
                print(f"[{done}/{len(remaining)}] ERR: {exc}", flush=True)
                continue
            if not res:
                if is_transient:
                    transient += 1
                else:
                    missed += 1
                    missed_ids.add(vid)
                continue
            if _apply_fields(data, res):
                updated += 1
                if not args.dry_run:
                    _write_json_atomic(mf, data)
            elif not is_transient:
                missed += 1
                missed_ids.add(vid)
            else:
                transient += 1
            if done % 100 == 0 or done == len(remaining):
                print(f"[{done}/{len(remaining)}] updated={updated}, missed={missed}, transient_skipped={transient}", flush=True)
                if not args.dry_run:
                    missed_file.write_text(json.dumps(sorted(missed_ids), ensure_ascii=False), encoding="utf-8")

    print(f"DONE: updated={updated}, missed={missed}, transient_skipped={transient}, dry_run={args.dry_run}", flush=True)


if __name__ == "__main__":
    main()
