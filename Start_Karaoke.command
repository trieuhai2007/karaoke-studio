#!/bin/bash
cd ~/Documents/karaoke-local
source venv/bin/activate

# Đợi 2 giây cho server khởi động rồi mở bằng Cốc Cốc
(sleep 2 && open -a "CocCoc" "http://localhost:8000") &

uvicorn app:app --host 0.0.0.0 --port 8000
