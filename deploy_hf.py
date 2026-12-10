#!/usr/bin/env python3
"""
Triển khai & cập nhật Karaoke Studio lên Hugging Face Spaces (Docker Free)
kèm đồng bộ kho bài hát lên Hugging Face Private Dataset (100 GB miễn phí).

Cách dùng:
  1. Đặt HF_TOKEN (quyền Write) và KARAOKE_PIN (tuỳ chọn) vào file .env
  2. Chạy lần đầu (tạo Space + Dataset + đẩy nhạc + đẩy code):
       ./venv/bin/python deploy_hf.py
  3. Các lần sau chỉ cập nhật code (nhanh ~3 giây):
       ./venv/bin/python deploy_hf.py --code-only
  4. Chỉ đẩy thêm bài hát mới lên Dataset:
       ./venv/bin/python deploy_hf.py --songs-only
"""
from __future__ import annotations

import argparse
import base64
import os
import shutil
import sys
import tempfile
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")


def _build_clean_code_staging(stage_dir: Path) -> None:
    """Chỉ đóng gói đúng mã nguồn sạch cần thiết cho Docker Space (0 bí mật, 0 cache)."""
    single_files = ("Dockerfile", "README.md", "requirements.txt", ".dockerignore", "app.py")
    for name in single_files:
        src = BASE_DIR / name
        if src.exists():
            shutil.copy2(src, stage_dir / name)

    ignore_fn = shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo", ".DS_Store", "*.map")
    for folder in ("server", "static"):
        src_dir = BASE_DIR / folder
        if src_dir.exists():
            shutil.copytree(src_dir, stage_dir / folder, ignore=ignore_fn)


def main() -> int:
    parser = argparse.ArgumentParser(description="Deploy Karaoke Studio lên Hugging Face Spaces")
    parser.add_argument("--space-name", default=os.getenv("HF_SPACE_NAME", "karaoke-studio"), help="Tên Space (mặc định: karaoke-studio)")
    parser.add_argument("--dataset-name", default=os.getenv("HF_DATASET_NAME", "karaoke-studio-library"), help="Tên Private Dataset lưu nhạc")
    parser.add_argument("--private-space", action="store_true", help="Đặt Space ở chế độ Private (mặc định Public + khóa bằng PIN)")
    parser.add_argument("--pin", default=os.getenv("KARAOKE_PIN", ""), help="Mã PIN bảo vệ phòng hát trên web")
    parser.add_argument("--code-only", action="store_true", help="Chỉ đẩy mã nguồn cập nhật lên Space (bỏ qua đồng bộ nhạc)")
    parser.add_argument("--songs-only", action="store_true", help="Chỉ đẩy kho nhạc songs_cache/ lên Dataset")
    parser.add_argument("--skip-secrets", action="store_true", help="Không ghi đè Secrets trên Space")
    args = parser.parse_args()

    token = os.getenv("HF_TOKEN", "").strip()
    if not token:
        print("❌ Chưa tìm thấy HF_TOKEN! Hãy thêm HF_TOKEN=hf_... vào file .env rồi chạy lại.")
        return 1

    try:
        from huggingface_hub import HfApi
    except ImportError:
        print("❌ Chưa cài huggingface_hub. Chạy: ./venv/bin/pip install huggingface_hub")
        return 1

    api = HfApi(token=token)
    me = api.whoami()
    username = me.get("name")
    if not username:
        print("❌ Không xác thực được tài khoản Hugging Face từ HF_TOKEN.")
        return 1

    space_repo = os.getenv("HF_SPACE_REPO", "").strip() or f"{username}/{args.space_name}"
    dataset_repo = os.getenv("HF_DATASET_REPO", "").strip() or f"{username}/{args.dataset_name}"

    print(f"👤 Tài khoản Hugging Face: {username}")
    print(f"📦 Private Dataset (kho nhạc): {dataset_repo}")
    print(f"🚀 Docker Space (web app):     {space_repo}")

    # 1. Tạo Private Dataset & đồng bộ kho nhạc
    if not args.code_only:
        print("\n[1/3] Kiểm tra / tạo Private Dataset lưu nhạc...")
        api.create_repo(repo_id=dataset_repo, repo_type="dataset", private=True, exist_ok=True)

        songs_dir = BASE_DIR / "songs_cache"
        song_folders = [
            d for d in sorted(songs_dir.iterdir())
            if d.is_dir() and not d.name.startswith("_") and (d / "meta.json").exists()
        ]
        total_mb = sum(
            f.stat().st_size for d in song_folders for f in d.rglob("*") if f.is_file()
        ) / (1024 * 1024)
        print(f"⬆️  Đang đẩy {len(song_folders)} bài hát (~{total_mb:.1f} MB) lên {dataset_repo}...")
        api.upload_folder(
            folder_path=str(songs_dir),
            path_in_repo="songs_cache",
            repo_id=dataset_repo,
            repo_type="dataset",
            allow_patterns=[
                "*/meta.json",
                "*/instrumental.mp3",
                "*/vocals.mp3",
                "*/original.mp3",
                "*/thumb.jpg",
            ],
            ignore_patterns=["_thumbs/*", "*/.*", "*.tmp*", "*.wav"],
            commit_message=f"Sync {len(song_folders)} karaoke songs from local library",
        )
        print("✅ Đã đồng bộ xong kho nhạc lên Private Dataset!")
        if args.songs_only:
            return 0

    # 2. Tạo Docker Space & cài Secrets
    print("\n[2/3] Kiểm tra / tạo Docker Space...")
    api.create_repo(
        repo_id=space_repo,
        repo_type="space",
        space_sdk="docker",
        private=bool(args.private_space),
        exist_ok=True,
    )

    if not args.skip_secrets:
        print("🔐 Đang cấu hình Space Secrets...")
        api.add_space_secret(repo_id=space_repo, key="HF_TOKEN", value=token)
        api.add_space_variable(repo_id=space_repo, key="HF_DATASET_REPO", value=dataset_repo)

        mvsep_key = os.getenv("MVSEP_API_KEY", "").strip()
        if mvsep_key and mvsep_key != "API_KEY_CUA_BAN":
            api.add_space_secret(repo_id=space_repo, key="MVSEP_API_KEY", value=mvsep_key)
            print("   • Đã nạp MVSEP_API_KEY")

        pin_val = args.pin.strip()
        if pin_val:
            api.add_space_secret(repo_id=space_repo, key="KARAOKE_PIN", value=pin_val)
            print("   • Đã bật khóa mã PIN (KARAOKE_PIN)")

        cookies_path = BASE_DIR / "cookies.txt"
        if cookies_path.exists() and cookies_path.stat().st_size > 20:
            b64 = base64.b64encode(cookies_path.read_bytes()).decode("ascii")
            api.add_space_secret(repo_id=space_repo, key="YOUTUBE_COOKIES_B64", value=b64)
            print("   • Đã nạp YOUTUBE_COOKIES_B64 từ cookies.txt")

    # 3. Đẩy mã nguồn sạch lên Space
    print("\n[3/3] Đang đóng gói & đẩy mã nguồn lên Docker Space...")
    with tempfile.TemporaryDirectory(prefix="karaoke_hf_stage_") as tmp:
        stage_dir = Path(tmp)
        _build_clean_code_staging(stage_dir)
        api.upload_folder(
            folder_path=str(stage_dir),
            repo_id=space_repo,
            repo_type="space",
            delete_patterns=["*.py", "server/**", "static/**"],
            commit_message="Deploy Karaoke Studio (Cloud + HF Dataset + Client ONNX)",
        )

    hf_slug = space_repo.replace("/", "-").lower()
    print("\n🎉 TRIỂN KHAI THÀNH CÔNG!")
    print(f"🔗 Trang quản lý Space: https://huggingface.co/spaces/{space_repo}")
    print(f"🌐 Đường dẫn web app:   https://{hf_slug}.hf.space")
    print("⏳ Lần đầu tiên Docker Space sẽ build khoảng 3–5 phút (theo dõi mục Logs trên trang Space).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
