#!/usr/bin/env python3
"""Build library_index.json and sync local songs_cache/ to Cloudflare R2 (0đ egress).

Default mode is --dry-run (safe, no uploads). Set env vars to upload:
  R2_ENDPOINT_URL=https://<account_id>.r2.cloudflarestorage.com
  R2_ACCESS_KEY_ID=...
  R2_SECRET_ACCESS_KEY=...
  R2_BUCKET=karaoke-studio-library

Usage:
  ./venv/bin/python scripts/sync_to_r2.py --dry-run
  ./venv/bin/python scripts/sync_to_r2.py --upload
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))

ALLOWED_FILES = ("meta.json", "thumb.jpg", "instrumental.mp3", "vocals.mp3", "original.mp3", "pitch.json")
CONTENT_TYPES = {
    "meta.json": "application/json; charset=utf-8",
    "pitch.json": "application/json; charset=utf-8",
    "thumb.jpg": "image/jpeg",
    "instrumental.mp3": "audio/mpeg",
    "vocals.mp3": "audio/mpeg",
    "original.mp3": "audio/mpeg",
}


def build_index(cache_dir: Path) -> dict:
    from server.admin_tools import detect_song_category

    songs: list[dict] = []
    total_bytes = 0
    for d in sorted(cache_dir.iterdir()):
        if not d.is_dir() or d.name.startswith(("_", ".")):
            continue
        mf = d / "meta.json"
        if not mf.is_file():
            continue
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            continue
        for fn in ALLOWED_FILES:
            fp = d / fn
            if fp.is_file():
                total_bytes += fp.stat().st_size
        vid = str(data.get("video_id") or d.name)
        title = str(data.get("title") or vid)
        artist = str(data.get("artist") or "YouTube")
        lrc_sample = str(data.get("ttml") or data.get("lrc") or "")
        songs.append({
            "video_id": vid,
            "title": title,
            "artist": artist,
            "album": str(data.get("album") or "").strip(),
            "year": int(data.get("year") or 0),
            "genre": str(data.get("genre") or "").strip(),
            "track_number": int(data.get("track_number") or 0),
            "disc_number": int(data.get("disc_number") or 0),
            "duration": int(data.get("duration") or 0),
            "has_lyrics": bool(lrc_sample),
            "has_vocals": (d / "vocals.mp3").is_file() or bool(data.get("vocals_url")),
            "play_count": int(data.get("play_count") or 0),
            "approved": bool(data.get("approved", int(data.get("play_count") or 0) > 0)),
            "pitch": int(data.get("pitch") or 0),
            "karaoke_mode": str(data.get("karaoke_mode") or ""),
            "updated_at": float(data.get("updated_at") or 0.0),
            "category": detect_song_category(
                title,
                artist,
                lrc_sample=lrc_sample,
                saved_category=str(data.get("category") or ""),
                genre=str(data.get("genre") or ""),
                album=str(data.get("album") or ""),
            ),
        })
    return {
        "songs": songs,
        "total": len(songs),
        "total_size_mb": round(total_bytes / (1024 * 1024), 1),
        "generated_at": round(time.time(), 3),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Sync Karaoke Studio library to Cloudflare R2")
    parser.add_argument("--cache-dir", default=str(REPO / "songs_cache"))
    parser.add_argument("--upload", action="store_true", help="Actually upload files to R2 (default is dry-run)")
    parser.add_argument("--dry-run", action="store_true", help="Only scan and report totals")
    parser.add_argument("--index-out", default="", help="Optional path to write library_index.json")
    args = parser.parse_args()

    cache_dir = Path(args.cache_dir)
    if not cache_dir.is_dir():
        raise SystemExit(f"Cache dir not found: {cache_dir}")

    index = build_index(cache_dir)
    files_to_sync: list[tuple[Path, str, str]] = []
    for s in index["songs"]:
        vid = s["video_id"]
        d = cache_dir / vid
        for fn in ALLOWED_FILES:
            fp = d / fn
            if fp.is_file():
                files_to_sync.append((fp, f"songs_cache/{vid}/{fn}", CONTENT_TYPES[fn]))

    print(
        f"R2 SCAN: songs={index['total']} | files={len(files_to_sync)} | "
        f"total_size={index['total_size_mb']} MB ({index['total_size_mb']/1024:.2f} GB)"
    )
    if args.index_out:
        out_p = Path(args.index_out)
        out_p.write_text(json.dumps(index, ensure_ascii=False), encoding="utf-8")
        print(f"Wrote index to {out_p}")

    if not args.upload or args.dry_run:
        print("DRY-RUN complete (pass --upload with R2_* env vars to push).")
        return

    try:
        import boto3
    except ImportError as exc:
        raise SystemExit("Install boto3 first: ./venv/bin/pip install boto3") from exc

    endpoint = os.environ.get("R2_ENDPOINT_URL", "").strip()
    key_id = os.environ.get("R2_ACCESS_KEY_ID", "").strip()
    secret = os.environ.get("R2_SECRET_ACCESS_KEY", "").strip()
    bucket = os.environ.get("R2_BUCKET", "karaoke-studio-library").strip()
    if not (endpoint and key_id and secret and bucket):
        raise SystemExit("Missing R2_ENDPOINT_URL, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, or R2_BUCKET.")

    s3 = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=key_id,
        aws_secret_access_key=secret,
        region_name="auto",
    )

    # Skip files whose remote size matches local size to keep re-syncs fast.
    existing: dict[str, int] = {}
    paginator = s3.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket, Prefix="songs_cache/"):
        for obj in page.get("Contents") or []:
            existing[obj["Key"]] = int(obj["Size"])

    uploaded = 0
    skipped = 0
    for fp, key, ctype in files_to_sync:
        sz = fp.stat().st_size
        if existing.get(key) == sz:
            skipped += 1
            continue
        s3.upload_file(str(fp), bucket, key, ExtraArgs={"ContentType": ctype})
        uploaded += 1
        if uploaded % 100 == 0:
            print(f"  uploaded {uploaded} (skipped {skipped})...", flush=True)

    s3.put_object(
        Bucket=bucket,
        Key="library_index.json",
        Body=json.dumps(index, ensure_ascii=False).encode("utf-8"),
        ContentType="application/json; charset=utf-8",
    )
    print(f"R2 SYNC DONE: uploaded={uploaded}, skipped={skipped}, index=library_index.json")


if __name__ == "__main__":
    main()
