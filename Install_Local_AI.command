#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

echo "=================================================================="
echo "  ⚡ Cài đặt Local AI (Tách Beat + TuneStudio Singing AI) — macOS"
echo "=================================================================="
echo "Đang cài audio-separator & PyTorch (hỗ trợ Apple M1/M2/M3/M4 MPS)..."
echo "(Quá trình tải khoảng 1–3 phút tùy tốc độ mạng)"
echo ""

if [ ! -x "venv/bin/python" ]; then
  python3 -m venv venv
  ./venv/bin/python -m pip install --upgrade pip
  ./venv/bin/python -m pip install -r requirements.txt
fi

./venv/bin/python -m pip install --upgrade pip
./venv/bin/python -m pip install --upgrade "audio-separator[cpu]" audioread torchaudio librosa onnx onnxruntime

echo ""
echo "✅ Kiểm tra phần cứng AI:"
./venv/bin/python -c "
import torch
from audio_separator.separator import Separator
print('  - PyTorch:', torch.__version__)
print('  - Apple Silicon MPS GPU:', torch.backends.mps.is_available())
print('  - audio-separator & TuneStudio AI: Sẵn sàng!')
"
echo ""
echo "🎉 Hoàn tất! Mở Karaoke Studio → ☰ → Bộ tách beat → chọn '⚡ Local AI' và bấm Lưu!"
read -n 1 -s -r -p "Nhấn phím bất kỳ để đóng cửa sổ này..."
echo ""
