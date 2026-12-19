"""Trích xuất đường cao độ mẫu (pitch track) nhẹ từ vocals.mp3 để chấm điểm trên QR Remote Mic.
Đầu ra `pitch.json`: {"step_ms": 100, "points": [[decisec, hz], ...]} (~5-15 KB/bài).
"""
from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
from pathlib import Path

import numpy as np

logger = logging.getLogger(__name__)

_SAMPLE_RATE = 16000
_STEP_MS = 100
_HOP = int(_SAMPLE_RATE * (_STEP_MS / 1000.0))  # 1600 samples
_WIN = 2048
_MIN_HZ = 80.0
_MAX_HZ = 1050.0
_MIN_LAG = int(_SAMPLE_RATE / _MAX_HZ)
_MAX_LAG = int(_SAMPLE_RATE / _MIN_HZ)


def _find_ffmpeg() -> str:
    found = shutil.which("ffmpeg")
    if found:
        return found
    for candidate in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    raise RuntimeError("Không tìm thấy ffmpeg để phân tích cao độ.")


def estimate_frame_pitch(frame: np.ndarray, sample_rate: int = _SAMPLE_RATE) -> float | None:
    """Ước lượng tần số cơ bản (Hz) của 1 khung âm thanh bằng normalized autocorrelation."""
    if frame.size < _MAX_LAG + 16:
        return None
    x = frame - np.mean(frame)
    rms = float(np.sqrt(np.mean(x * x)))
    if rms < 0.018:
        return None

    # FFT autocorrelation nhanh hơn hẳn vòng lặp Python
    n_fft = 1
    while n_fft < x.size * 2:
        n_fft <<= 1
    spec = np.fft.rfft(x, n=n_fft)
    ac = np.fft.irfft(spec * np.conj(spec), n=n_fft)[: _MAX_LAG + 2]
    if ac[0] <= 1e-8:
        return None
    ac_norm = ac / ac[0]

    min_lag = max(2, int(sample_rate / _MAX_HZ))
    max_lag = min(ac_norm.size - 2, int(sample_rate / _MIN_HZ))
    if max_lag <= min_lag:
        return None

    window = ac_norm[min_lag : max_lag + 1]
    peak_offset = int(np.argmax(window))
    peak_val = float(window[peak_offset])
    if peak_val < 0.42:
        return None

    lag = min_lag + peak_offset
    # Parabolic interpolation để mượt tần số giữa 2 mẫu
    y0, y1, y2 = float(ac_norm[lag - 1]), float(ac_norm[lag]), float(ac_norm[lag + 1])
    denom = 2.0 * (y0 - 2.0 * y1 + y2)
    shift = 0.0
    if abs(denom) > 1e-6:
        shift = (y0 - y2) / denom
        shift = max(-0.5, min(0.5, shift))
    refined_lag = lag + shift
    if refined_lag <= 0:
        return None
    hz = float(sample_rate / refined_lag)
    if hz < _MIN_HZ or hz > _MAX_HZ:
        return None
    return round(hz, 1)


def extract_pitch_track(audio_path: Path, is_approx: bool = False) -> dict:
    """Giải mã audio sang PCM mono 16kHz bằng ffmpeg và trích các điểm [decisec, hz].
    Nếu is_approx=True (fallback từ original.mp3), lọc dải giữa (120-900 Hz) & center-channel."""
    ffmpeg = _find_ffmpeg()
    cmd = [ffmpeg, "-v", "error", "-i", str(audio_path)]
    if is_approx:
        cmd.extend(["-af", "pan=mono|c0=0.5*c0+0.5*c1,highpass=f=120,lowpass=f=900"])
    else:
        cmd.extend(["-ac", "1"])
    cmd.extend(["-ar", str(_SAMPLE_RATE), "-f", "s16le", "pipe:1"])
    proc = subprocess.run(cmd, capture_output=True, timeout=60, check=False)
    if proc.returncode != 0 or not proc.stdout:
        stderr = (proc.stderr or b"").decode("utf-8", errors="ignore").strip()
        raise RuntimeError(f"ffmpeg lỗi khi đọc {audio_path.name}: {stderr[:200]}")

    samples = np.frombuffer(proc.stdout, dtype=np.int16).astype(np.float32) / 32768.0
    points: list[list[float]] = []
    if samples.size < _WIN:
        return {"step_ms": _STEP_MS, "source": "original_approx" if is_approx else "vocals", "points": points}

    # Chuẩn hóa năng lượng nhẹ để ngưỡng im lặng hoạt động đều giữa các bài
    peak = float(np.max(np.abs(samples)))
    if peak > 0.01:
        samples = samples * (0.8 / peak)

    total_frames = (samples.size - _WIN) // _HOP + 1
    for i in range(total_frames):
        start = i * _HOP
        hz = estimate_frame_pitch(samples[start : start + _WIN], _SAMPLE_RATE)
        if hz is not None:
            points.append([i, hz])

    return {"step_ms": _STEP_MS, "source": "original_approx" if is_approx else "vocals", "points": points}


def get_or_create_pitch_track(song_dir: Path) -> dict:
    """Trả về pitch.json từ cache hoặc tạo mới từ vocals.mp3 (fallback sang original.mp3 nếu thiếu)."""
    pitch_file = song_dir / "pitch.json"
    vocals_file = song_dir / "vocals.mp3"
    original_file = song_dir / "original.mp3"
    if pitch_file.exists():
        try:
            data = json.loads(pitch_file.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("points"), list):
                return data
        except Exception as exc:
            logger.debug("rebuilding invalid pitch.json in %s: %s", song_dir.name, exc)

    if vocals_file.exists() and vocals_file.stat().st_size >= 10_000:
        data = extract_pitch_track(vocals_file, is_approx=False)
    elif original_file.exists() and original_file.stat().st_size >= 10_000:
        logger.info("[PitchTrack] vocals.mp3 missing for %s; falling back to original.mp3", song_dir.name)
        data = extract_pitch_track(original_file, is_approx=True)
    else:
        raise FileNotFoundError("Bài hát chưa có file vocals.mp3 hoặc original.mp3 để tạo đường cao độ.")

    tmp_file = pitch_file.with_suffix(".json.tmp")
    tmp_file.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp_file, pitch_file)
    logger.info("[PitchTrack] Generated %s (%s, %d voiced points)", song_dir.name, data["source"], len(data["points"]))
    return data
