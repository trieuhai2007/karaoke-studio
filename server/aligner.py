from __future__ import annotations

import logging

import importlib.util
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from server.cloud_sync import upload_song_async
from server.config import BASE_DIR, CACHE_DIR
from server.lyrics import preserve_original_lyrics
logger = logging.getLogger(__name__)

MODELS_CACHE_DIR = BASE_DIR / "models_cache"
MODELS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
TORCH_CACHE_DIR = MODELS_CACHE_DIR / "torch_cache"
TORCH_CACHE_DIR.mkdir(parents=True, exist_ok=True)

_align_lock = threading.Lock()
_align_jobs_guard = threading.Lock()
align_jobs_status: dict[str, dict] = {}


def is_aligner_ready() -> bool:
    return (
        importlib.util.find_spec("torchaudio") is not None
        and importlib.util.find_spec("librosa") is not None
    )


def get_align_status(video_id: str) -> dict:
    with _align_jobs_guard:
        return dict(align_jobs_status.get(video_id) or {"status": "idle", "message": ""})


def _set_align_status(video_id: str, payload: dict) -> None:
    with _align_jobs_guard:
        align_jobs_status[video_id] = payload


def _resolve_align_audio(song_dir: Path) -> tuple[Path, str]:
    vocals = song_dir / "vocals.mp3"
    if vocals.exists() and vocals.stat().st_size > 10_000:
        return vocals, "vocals.mp3"
    for name in ("original.mp3", "source.mp3"):
        p = song_dir / name
        if p.exists() and p.stat().st_size > 10_000:
            return p, name
    raise Exception("Không tìm thấy file giọng hát (vocals.mp3 hoặc original.mp3) để căn lời.")


def align_song_lyrics_sync(song_dir: Path, video_id: str, lyrics_text: str) -> str:
    """Chạy tiến trình con align_worker (TuneStudio Singing AI + Boundary Head) trên vocals.mp3 -> trả về chuỗi TTML word-by-word."""
    if not is_aligner_ready():
        raise Exception("Chưa cài thư viện torchaudio để tự căn lời bằng AI.")

    audio_path, audio_label = _resolve_align_audio(song_dir)
    if not (lyrics_text or "").strip():
        raise Exception("Bài hát chưa có lời để căn chỉnh từng chữ.")

    _set_align_status(video_id, {
        "status": "aligning",
        "message": f"Đang khởi chạy TuneStudio Singing AI trên {audio_label}...",
    })

    with _align_lock:
        with tempfile.TemporaryDirectory(prefix="karaoke_align_") as tmp_dir:
            tmp_path = Path(tmp_dir)
            in_file = tmp_path / "lyrics_in.txt"
            out_file = tmp_path / "lyrics_out.ttml"
            in_file.write_text(lyrics_text, encoding="utf-8")

            env = os.environ.copy()
            env["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"
            env["PYTHONUNBUFFERED"] = "1"
            env["PYTHONIOENCODING"] = "utf-8"

            cmd = [
                sys.executable,
                "-m",
                "server.align_worker",
                str(audio_path),
                str(in_file),
                str(out_file),
                str(MODELS_CACHE_DIR),
            ]
            proc = subprocess.Popen(
                cmd,
                cwd=str(BASE_DIR),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=env,
            )

            last_lines: list[str] = []
            assert proc.stdout is not None
            line_q: queue.Queue[str | None] = queue.Queue()

            def _reader() -> None:
                try:
                    for raw_ln in proc.stdout:
                        line_q.put(raw_ln)
                finally:
                    line_q.put(None)

            t_read = threading.Thread(target=_reader, daemon=True)
            t_read.start()

            eof_seen = False
            while True:
                try:
                    line = line_q.get(timeout=0.5)
                except queue.Empty:
                    if eof_seen or proc.poll() is not None:
                        if line_q.empty():
                            break
                    continue
                if line is None:
                    eof_seen = True
                    if proc.poll() is not None:
                        break
                    continue
                clean = line.strip()
                if not clean:
                    continue
                last_lines.append(clean)
                if len(last_lines) > 20:
                    last_lines.pop(0)
                if clean.startswith("PROGRESS:"):
                    msg = clean[len("PROGRESS:"):].strip()
                    _set_align_status(video_id, {"status": "aligning", "message": f"✨ {msg}"})

            t_read.join(timeout=2)
            rc = proc.wait()
            if rc != 0:
                err_tail = " | ".join(last_lines[-3:]) if last_lines else f"exit code {rc}"
                raise Exception(f"AI căn lời gặp lỗi ({rc}): {err_tail}")
            if not out_file.exists():
                raise Exception("AI căn lời chạy xong nhưng không xuất ra file TTML.")
            ttml_out = out_file.read_text(encoding="utf-8")
            if not ttml_out.strip() or "<p " not in ttml_out:
                raise Exception("AI căn lời trả về TTML rỗng (không có dòng lời nào) — đã giữ nguyên lời gốc.")
            return ttml_out


def run_auto_align_job(video_id: str, lyrics_override: str = "") -> None:
    """Job nền căn lời word-by-word và tự động lưu vào meta.json."""
    song_dir = CACHE_DIR / video_id
    meta_file = song_dir / "meta.json"
    try:
        if not meta_file.exists():
            raise Exception("Không tìm thấy bài hát trong thư viện.")
        data = json.loads(meta_file.read_text(encoding="utf-8"))
        src_lyrics = (lyrics_override or "").strip() or (data.get("lrc") or "").strip() or (data.get("ttml") or "").strip()
        if not src_lyrics:
            raise Exception("Chưa có nội dung lời bài hát để căn từng chữ.")

        ttml = align_song_lyrics_sync(song_dir, video_id, src_lyrics)
        preserve_original_lyrics(data)
        data["ttml"] = ttml
        data["updated_at"] = round(time.time(), 3)
        meta_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        upload_song_async(video_id, "auto-align")
        _set_align_status(video_id, {
            "status": "done",
            "message": "✅ Đã tự động đồng bộ lời từng chữ (Word-by-Word)!",
            "ttml": ttml,
            "data": data,
        })
    except Exception as exc:
        logger.warning(f"[AutoAlign Error] {video_id}: {exc}")
        _set_align_status(video_id, {
            "status": "error",
            "message": str(exc),
        })
