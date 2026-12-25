#!/usr/bin/env python3
"""Build compact library_index.json from local songs_cache/ and optionally upload to HF Dataset root.

Usage:
  ./venv/bin/python scripts/upload_hf_index.py --dry-run
  ./venv/bin/python scripts/upload_hf_index.py --upload
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from dotenv import load_dotenv

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))
load_dotenv(REPO / ".env")

from scripts.sync_to_r2 import build_index


def main() -> None:
    parser = argparse.ArgumentParser(description="Build & upload library_index.json to HF Private Dataset")
    parser.add_argument("--cache-dir", default=str(REPO / "songs_cache"))
    parser.add_argument("--upload", action="store_true", help="Upload library_index.json to HF Dataset root")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    cache_dir = Path(args.cache_dir)
    index = build_index(cache_dir)
    payload = json.dumps(index, ensure_ascii=False).encode("utf-8")
    cats: dict[str, int] = {}
    for s in index["songs"]:
        c = s.get("category") or "unknown"
        cats[c] = cats.get(c, 0) + 1
    print(f"INDEX READY: songs={index['total']} | size_bytes={len(payload)} ({len(payload)/1024:.1f} KB) | total_media={index['total_size_mb']} MB | cats={cats}")

    if not args.upload or args.dry_run:
        print("DRY-RUN complete (pass --upload to push library_index.json to HF root).")
        return

    token = os.environ.get("HF_TOKEN", "").strip()
    repo_id = os.environ.get("HF_DATASET_REPO", "").strip()
    if not token or not repo_id:
        raise SystemExit("Missing HF_TOKEN or HF_DATASET_REPO in .env")

    from huggingface_hub import HfApi
    api = HfApi(token=token)
    api.upload_file(
        path_or_fileobj=payload,
        path_in_repo="library_index.json",
        repo_id=repo_id,
        repo_type="dataset",
        commit_message=f"Update library_index.json ({index['total']} songs)",
    )
    print(f"UPLOADED library_index.json ({index['total']} songs) -> {repo_id}")


if __name__ == "__main__":
    main()
