#!/usr/bin/env python3
"""Universal Cross-Platform Launcher for Karaoke Studio (Windows / Linux / macOS).
Usage: python run.py [--port 8000] [--no-browser]
"""
from __future__ import annotations

import argparse
import os
import sys
import threading
import time
import webbrowser
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent


def _ensure_utf8_console() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def _open_browser_soon(url: str, delay: float = 2.0) -> None:
    def _worker() -> None:
        time.sleep(delay)
        try:
            webbrowser.open(url)
        except Exception:
            pass

    threading.Thread(target=_worker, daemon=True).start()


def main() -> int:
    _ensure_utf8_console()
    os.chdir(BASE_DIR)

    parser = argparse.ArgumentParser(description="Karaoke Studio — Cross-platform Launcher")
    parser.add_argument("--host", default="0.0.0.0", help="Bind host (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=int(os.getenv("PORT", "8000")), help="Port (default: 8000)")
    parser.add_argument("--no-browser", action="store_true", help="Do not open browser automatically")
    args = parser.parse_args()

    try:
        import uvicorn
    except ImportError:
        print("❌ Chưa cài thư viện Python! Hãy chạy: pip install -r requirements.txt", file=sys.stderr)
        return 1

    # Kiểm tra nhanh ffmpeg & báo hướng dẫn theo từng HĐH
    from server.audio_utils import find_ffmpeg
    if not find_ffmpeg():
        print("⚠️  Cảnh báo: Chưa tìm thấy FFmpeg trong hệ thống!", flush=True)
        if sys.platform == "win32":
            print("    👉 Cài nhanh trên Windows (PowerShell/CMD): winget install Gyan.FFmpeg", flush=True)
        elif sys.platform == "darwin":
            print("    👉 Cài nhanh trên macOS: brew install ffmpeg", flush=True)
        else:
            print("    👉 Cài nhanh trên Linux: sudo apt install ffmpeg  (hoặc dnf/pacman)", flush=True)

    url = f"http://localhost:{args.port}"
    print("=" * 56, flush=True)
    print("  🎤 Karaoke Studio — Karaoke nhà nấu, không lo bể beat", flush=True)
    print(f"  🌐 Đang mở tại: {url}", flush=True)
    print("  🛑 Nhấn Ctrl+C hoặc nút Nguồn trên web để tắt app.", flush=True)
    print("=" * 56, flush=True)

    if not args.no_browser:
        _open_browser_soon(url, delay=2.2)

    uvicorn.run("app:app", host=args.host, port=args.port, log_level="info")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
