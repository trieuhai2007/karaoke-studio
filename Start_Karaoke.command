#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

if [ ! -x "venv/bin/python" ]; then
  echo "📦 Lần đầu chạy: Đang tạo môi trường ảo Python (venv) & cài thư viện..."
  python3 -m venv venv
  ./venv/bin/python -m pip install --upgrade pip
  ./venv/bin/python -m pip install -r requirements.txt
fi

exec ./venv/bin/python run.py
