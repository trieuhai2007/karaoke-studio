#!/bin/bash
set -e
cd /Users/zunlogi/Documents/karaoke-local
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

echo "=================================================="
echo "  ⚡ Cài đặt AI Tách Beat Offline cho Apple Silicon"
echo "=================================================="
echo "Đang cài audio-separator & PyTorch (hỗ trợ Apple M1/M2/M3 MPS)..."
echo "(Quá trình tải khoảng 1–3 phút tuỳ tốc độ mạng)"
echo ""

./venv/bin/python -m pip install --upgrade pip
./venv/bin/python -m pip install --upgrade "audio-separator[cpu]" audioread torchaudio

echo ""
echo "✅ Kiểm tra phần cứng AI:"
./venv/bin/python -c "
import torch
from audio_separator.separator import Separator
print('  - PyTorch:', torch.__version__)
print('  - Apple Silicon MPS GPU:', torch.backends.mps.is_available())
print('  - audio-separator: Sẵn sàng!')
"
echo ""
echo "🎉 Hoàn tất! Mở Karaoke Studio → ☰ → Bộ tách beat → chọn '⚡ Local Mac' và bấm Lưu!"
read -n 1 -s -r -p "Nhấn phím bất kỳ để đóng cửa sổ này..."
echo ""
