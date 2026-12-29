#!/usr/bin/env python3
"""Validate featured_playlists.json against local songs_cache/ and optionally upload to HF Dataset root.

Usage:
  ./venv/bin/python scripts/upload_featured_playlists.py --dry-run
  ./venv/bin/python scripts/upload_featured_playlists.py --upload
"""
from __future__ import annotations

import argparse
import json
import os
import time
import urllib.request
from pathlib import Path

from dotenv import load_dotenv

REPO = Path(__file__).resolve().parent.parent
load_dotenv(REPO / ".env")

DEFAULT_WORKER_REFRESH_URL = "https://karaoke-media-gateway.karaohyeah.workers.dev/api/featured-playlists?refresh=1"


def dedupe_preserve_order(items: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for raw in items:
        s = str(raw or "").strip()
        if not s or s in seen:
            continue
        seen.add(s)
        out.append(s)
    return out


def validate_and_normalize(data: dict, cache_dir: Path) -> tuple[dict, int]:
    if not isinstance(data, dict):
        raise SystemExit("featured_playlists.json must be a JSON object")
    playlists = data.get("playlists")
    if not isinstance(playlists, list):
        raise SystemExit("featured_playlists.json must contain a 'playlists' array")

    total_missing = 0
    normalized_playlists: list[dict] = []
    for idx, pl in enumerate(playlists):
        if not isinstance(pl, dict):
            raise SystemExit(f"playlists[{idx}] must be an object")
        pid = str(pl.get("id") or "").strip()
        title = str(pl.get("title") or "").strip()
        if not pid or not title:
            raise SystemExit(f"playlists[{idx}] missing required 'id' or 'title'")
        song_ids = dedupe_preserve_order(pl.get("song_ids") if isinstance(pl.get("song_ids"), list) else [])
        missing = [vid for vid in song_ids if not (cache_dir / vid / "meta.json").exists()]
        total_missing += len(missing)
        entry = {
            "id": pid,
            "title": title,
            "subtitle": str(pl.get("subtitle") or "").strip(),
            "cover_key": str(pl.get("cover_key") or "default").strip().lower(),
            "cover_url": str(pl.get("cover_url") or "").strip(),
            "kicker": str(pl.get("kicker") or "").strip(),
            "accent_hex": str(pl.get("accent_hex") or "").strip(),
            "accent_hex_2": str(pl.get("accent_hex_2") or "").strip(),
            "song_ids": song_ids,
        }
        if pl.get("instrumental_default"):
            entry["instrumental_default"] = True
        normalized_playlists.append(entry)
        warn = f" | MISSING={len(missing)} {missing[:5]}" if missing else " | missing=0"
        print(f"  - {pid} | '{title}' | cover={entry['cover_key']} | songs={len(song_ids)}{warn}")

    out = {
        "version": int(data.get("version") or 1),
        "updated_at": int(data.get("updated_at") or int(time.time())),
        "section_kicker": str(data.get("section_kicker") or "PLAYLIST NỔI BẬT").strip(),
        "section_title": str(data.get("section_title") or "Tuyển chọn nổi bật").strip(),
        "playlists": normalized_playlists,
    }
    return out, total_missing


def main() -> None:
    parser = argparse.ArgumentParser(description="Validate & upload featured_playlists.json to HF Dataset root")
    parser.add_argument("--file", default=str(REPO / "featured_playlists.json"))
    parser.add_argument("--cache-dir", default=str(REPO / "songs_cache"))
    parser.add_argument("--upload", action="store_true", help="Upload featured_playlists.json to HF Dataset root")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--refresh-url", default=DEFAULT_WORKER_REFRESH_URL)
    args = parser.parse_args()

    json_path = Path(args.file)
    cache_dir = Path(args.cache_dir)
    if not json_path.exists():
        raise SystemExit(f"File not found: {json_path}")

    with open(json_path, "r", encoding="utf-8") as f:
        raw_data = json.load(f)

    print(f"VALIDATING {json_path.name} against {cache_dir} ...")
    normalized, total_missing = validate_and_normalize(raw_data, cache_dir)
    print(f"SUMMARY: playlists={len(normalized['playlists'])} | total_missing={total_missing}")

    if not args.upload or args.dry_run:
        print("DRY-RUN complete (pass --upload to push featured_playlists.json to HF root).")
        return

    normalized["updated_at"] = int(time.time())
    payload = json.dumps(normalized, ensure_ascii=False, indent=2).encode("utf-8")

    token = os.environ.get("HF_TOKEN", "").strip()
    repo_id = os.environ.get("HF_DATASET_REPO", "").strip()
    if not token or not repo_id:
        raise SystemExit("Missing HF_TOKEN or HF_DATASET_REPO in .env")

    from huggingface_hub import HfApi

    api = HfApi(token=token)
    api.upload_file(
        path_or_fileobj=payload,
        path_in_repo="featured_playlists.json",
        repo_id=repo_id,
        repo_type="dataset",
        commit_message=f"Update featured_playlists.json ({len(normalized['playlists'])} playlists)",
    )
    print(f"UPLOADED featured_playlists.json ({len(payload)} bytes) -> {repo_id}")

    if args.refresh_url:
        try:
            req = urllib.request.Request(args.refresh_url, headers={"User-Agent": "ZunniMusic-Uploader/1.0"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                print(f"EDGE REFRESH {args.refresh_url} -> HTTP {resp.status}")
        except Exception as exc:
            print(f"EDGE REFRESH WARN: {exc}")


if __name__ == "__main__":
    main()
