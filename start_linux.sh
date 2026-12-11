#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "========================================================"
echo "  🎤 Karaoke Studio — Khởi động trên Linux"
echo "========================================================"

# 1. Tìm Python 3
if command -v python3 >/dev/null 2>&1; then
  PY_BIN="python3"
elif command -v python >/dev/null 2>&1; then
  PY_BIN="python"
else
  echo "❌ Chưa cài Python 3! Cài bằng:"
  echo "   Ubuntu/Debian: sudo apt update && sudo apt install -y python3 python3-venv python3-pip ffmpeg"
  echo "   Fedora:        sudo dnf install -y python3 ffmpeg"
  echo "   Arch:          sudo pacman -S python ffmpeg"
  exit 1
fi

# 2. Kiểm tra FFmpeg
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "⚠️  Chưa tìm thấy FFmpeg! Cài nhanh:"
  echo "   Ubuntu/Debian: sudo apt update && sudo apt install -y ffmpeg"
  echo "   Fedora:        sudo dnf install -y ffmpeg"
  echo "   Arch:          sudo pacman -S ffmpeg"
  echo ""
fi

# 3. Tự tạo venv & cài requirements.txt lần đầu
if [ ! -x "venv/bin/python" ]; then
  echo "📦 Lần đầu chạy: Đang tạo môi trường ảo Python (venv)..."
  "$PY_BIN" -m venv venv
  ./venv/bin/python -m pip install --upgrade pip
  ./venv/bin/python -m pip install -r requirements.txt
fi

# 4. Chạy server & tự mở trình duyệt (xdg-open qua run.py)
exec ./venv/bin/python run.py "$@"
