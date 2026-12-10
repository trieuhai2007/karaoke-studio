FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    CLOUD_MODE=1 \
    PORT=7860 \
    TORCH_HOME=/app/models_cache/torch_cache \
    HF_HOME=/app/models_cache/hf_cache

# Cài đặt ffmpeg, libsndfile1 & nodejs (cần cho yt-dlp, chuẩn hóa âm thanh, kiểm chứng Official Inst & AI)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libsndfile1 \
    nodejs \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Tạo user UID 1000 theo chuẩn bắt buộc của Hugging Face Spaces
RUN useradd -m -u 1000 user
WORKDIR /app

# Cài Python dependencies (cài PyTorch CPU trước bằng --index-url để đảm bảo 100% không tải CUDA 3GB+)
COPY requirements.txt /app/requirements.txt
RUN pip install --upgrade pip \
    && pip install --index-url https://download.pytorch.org/whl/cpu torch torchaudio \
    && pip install -r /app/requirements.txt "audio-separator[cpu]" audioread

# Chép mã nguồn ứng dụng
COPY --chown=user:user app.py /app/app.py
COPY --chown=user:user server /app/server
COPY --chown=user:user static /app/static

RUN mkdir -p /app/songs_cache/_thumbs /app/models_cache/torch_cache \
    && chown -R user:user /app

USER user
EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD sh -c 'curl -fsS "http://127.0.0.1:${PORT:-7860}/api/healthz" || exit 1'

CMD ["sh", "-c", "uvicorn app:app --host 0.0.0.0 --port ${PORT:-7860}"]
