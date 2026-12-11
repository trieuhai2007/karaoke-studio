#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "=================================================================="
echo "  ⚡ Cài đặt Local AI (Tách Beat + TuneStudio Singing AI) — Linux"
echo "=================================================================="

if [ ! -x "venv/bin/python" ]; then
  echo "📦 Đang tạo venv & cài thư viện cơ bản..."
  python3 -m venv venv
  ./venv/bin/python -m pip install --upgrade pip
  ./venv/bin/python -m pip install -r requirements.txt
fi

if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1; then
  echo "🚀 Phát hiện GPU NVIDIA! Đang cài PyTorch CUDA + audio-separator[gpu]..."
  ./venv/bin/python -m pip install --upgrade torch torchaudio --index-url https://download.pytorch.org/whl/cu124
  ./venv/bin/python -m pip install --upgrade "audio-separator[gpu]" audioread librosa onnx
else
  echo "💻 Không phát hiện GPU NVIDIA → Đang cài bản CPU/ONNX..."
  ./venv/bin/python -m pip install --upgrade torch torchaudio
  ./venv/bin/python -m pip install --upgrade "audio-separator[cpu]" audioread librosa onnx onnxruntime
fi

echo ""
echo "✅ Kiểm tra phần cứng AI:"
./venv/bin/python -c "
import torch
from audio_separator.separator import Separator
print('  - PyTorch:', torch.__version__)
print('  - CUDA GPU:', torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else '')
print('  - audio-separator & TuneStudio AI: Sẵn sàng!')
"
echo ""
echo "🎉 Hoàn tất! Chạy ./start_linux.sh để mở Karaoke Studio!"
