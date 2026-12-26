from __future__ import annotations

import inspect
import os
import shutil
import subprocess
import sys
import tempfile
import types
from pathlib import Path


def _ensure_audioread_shim() -> None:
    """Tương thích với audio-separator khi librosa mới bỏ phụ thuộc audioread."""
    try:
        import audioread  # noqa: F401
        return
    except ImportError:
        pass

    class _AudioFileCtx:
        def __init__(self, audio_file: str) -> None:
            self.duration = 0.0
            try:
                import soundfile as sf
                info = sf.info(str(audio_file))
                self.duration = float(info.duration or 0.0)
            except Exception:
                try:
                    from mutagen import File as MutagenFile
                    m = MutagenFile(str(audio_file))
                    if m and m.info and getattr(m.info, "length", None):
                        self.duration = float(m.info.length)
                except Exception:
                    pass

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    shim = types.ModuleType("audioread")
    shim.audio_open = lambda path: _AudioFileCtx(path)  # type: ignore[attr-defined]
    sys.modules["audioread"] = shim


def emit(msg: str) -> None:
    print(f"PROGRESS:{msg}", flush=True)


_LOSSLESS_EXTS = {".wav", ".flac", ".alac", ".aiff", ".aif"}
_MP3_BITRATES = (96, 112, 128, 160, 192, 224, 256, 320)


def _resolve_inst_bitrate(audio_path: Path, cap_kbps: int = 256, min_kbps: int = 96) -> str:
    """Giữ bitrate sát nguồn gốc cho instrumental.mp3, tối đa cap_kbps, không upscale nguồn lossy thấp hơn."""
    if audio_path.suffix.lower() in _LOSSLESS_EXTS:
        return f"{cap_kbps}k"
    src_kbps = 0
    if audio_path.suffix.lower() == ".mp3":
        try:
            from mutagen.mp3 import MP3
            info = MP3(str(audio_path)).info
            if info and getattr(info, "bitrate", None):
                src_kbps = int(round(info.bitrate / 1000.0))
        except Exception:
            pass
    if src_kbps <= 0:
        ffprobe = shutil.which("ffprobe")
        if not ffprobe:
            for cand in ("/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe", "/usr/bin/ffprobe", "/snap/bin/ffprobe"):
                if os.path.isfile(cand) and os.access(cand, os.X_OK):
                    ffprobe = cand
                    break
        if ffprobe:
            for entry in ("stream=bit_rate", "format=bit_rate"):
                try:
                    cmd = [ffprobe, "-v", "error"]
                    if entry.startswith("stream="):
                        cmd.extend(["-select_streams", "a:0"])
                    cmd.extend(["-show_entries", entry, "-of", "default=noprint_wrappers=1:nokey=1", str(audio_path)])
                    raw = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=10).decode("utf-8", errors="ignore").strip()
                    for line in raw.splitlines():
                        line = line.strip()
                        if line.isdigit() and int(line) > 0:
                            src_kbps = int(round(int(line) / 1000.0))
                            break
                except Exception:
                    continue
                if src_kbps > 0:
                    break
    if src_kbps <= 0:
        try:
            from mutagen import File as MutagenFile
            m = MutagenFile(str(audio_path))
            if m and m.info and getattr(m.info, "bitrate", None):
                src_kbps = int(round(m.info.bitrate / 1000.0))
        except Exception:
            pass
    if src_kbps <= 0 or src_kbps >= cap_kbps:
        return f"{cap_kbps}k"
    allowed = [b for b in _MP3_BITRATES if min_kbps <= b <= cap_kbps]
    chosen = min(allowed, key=lambda b: (abs(b - src_kbps), -b)) if allowed else cap_kbps
    return f"{chosen}k"


def _convert_to_mp3(src: Path, dst: Path, bitrate: str = "256k") -> None:
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(src), "-vn", "-c:a", "libmp3lame", "-b:a", bitrate, str(dst)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
        )
    except Exception:
        shutil.copy2(src, dst)


def _classify_stems(files: list[Path]) -> tuple[Path | None, Path | None]:
    inst_file: Path | None = None
    vocal_file: Path | None = None

    # Pass 1: Ưu tiên tag stem nằm trong ngoặc đơn do audio-separator sinh ra, tránh nhầm tên model
    for p in files:
        name = p.name.lower()
        if any(tag in name for tag in ("(instrumental)", "(no_vocals)", "(no vocals)", "(karaoke)", "(other)")):
            inst_file = p
        elif any(tag in name for tag in ("(vocals)", "(lead_vocals)", "(lead vocals)", "(vocal)")):
            vocal_file = p

    # Pass 2: Fallback kiểm tra từ khóa nếu model dùng quy ước đặt tên khác
    if not inst_file or not vocal_file:
        for p in files:
            if p in (inst_file, vocal_file):
                continue
            name = p.name.lower()
            if not inst_file and any(k in name for k in ("instrum", "no_lead", "no_vocal", "backing")):
                inst_file = p
            elif not vocal_file and any(k in name for k in ("vocal", "lead")):
                vocal_file = p

    # Fallback heuristic if model uses custom stem tags
    if not inst_file and len(files) >= 2:
        for p in files:
            if p != vocal_file:
                inst_file = p
                break
    elif not inst_file and len(files) == 1:
        inst_file = files[0]

    return inst_file, vocal_file


_UMXHQ_MODEL_ID = "umxhq_vocals.onnx"
_UMXHQ_MODEL_URL = "https://huggingface.co/MixDirective/open-unmix-umxhq-vocals-onnx/resolve/main/model.onnx"


def _run_umxhq_mask_stft(mix_stereo, infer_fn, sr: int = 44100, n_fft: int = 4096, hop: int = 1024, chunk_frames: int = 256, overlap_frames: int = 64):
    """Run Open-Unmix HQ magnitude ratio-mask separation on stereo float32 array shape (2, N)."""
    import numpy as np
    from scipy.signal import istft, stft

    n_samples = mix_stereo.shape[1]
    _, _, Z = stft(mix_stereo, fs=sr, window="hann", nperseg=n_fft, noverlap=n_fft - hop, boundary="even", padded=True, axis=-1)
    mag = np.abs(Z).astype(np.float32)
    total_frames = mag.shape[2]
    pred_mag = np.zeros_like(mag, dtype=np.float32)
    weight = np.zeros((1, 1, total_frames), dtype=np.float32)

    step = max(1, chunk_frames - overlap_frames)
    starts = list(range(0, total_frames, step)) or [0]

    for idx, start in enumerate(starts):
        end = min(start + chunk_frames, total_frames)
        chunk = mag[:, :, start:end]
        inp = chunk[np.newaxis, :, :, :]  # (1, 2, 2049, frames)
        out = infer_fn(inp)
        if out.ndim == 4:
            out = out[0]
        frames_len = end - start
        win = np.hanning(frames_len).astype(np.float32) if frames_len > 2 else np.ones(frames_len, dtype=np.float32)
        if idx == 0:
            win[: max(1, frames_len // 2)] = 1.0
        if end == total_frames:
            win[frames_len // 2 :] = 1.0
        w3 = win[np.newaxis, np.newaxis, :]
        pred_mag[:, :, start:end] += np.maximum(0.0, out[:, :, :frames_len]) * w3
        weight[:, :, start:end] += w3

    pred_mag /= np.maximum(weight, 1e-8)
    ratio = np.clip(pred_mag / (mag + 1e-10), 0.0, 1.0)
    Z_voc = Z * ratio
    Z_inst = Z * (1.0 - ratio)
    _, voc = istft(Z_voc, fs=sr, window="hann", nperseg=n_fft, noverlap=n_fft - hop, boundary=True, time_axis=-1)
    _, inst = istft(Z_inst, fs=sr, window="hann", nperseg=n_fft, noverlap=n_fft - hop, boundary=True, time_axis=-1)
    voc = np.clip(voc[:, :n_samples], -1.0, 1.0).astype(np.float32)
    inst = np.clip(inst[:, :n_samples], -1.0, 1.0).astype(np.float32)
    return inst, voc


def _separate_umxhq_onnx(input_audio: Path, song_dir: Path, models_dir: Path, model_filename: str) -> int:
    """Lightweight Open-Unmix HQ ONNX separation (no PyTorch or audio-separator required)."""
    import numpy as np
    import onnxruntime as ort
    import requests

    model_path = models_dir / model_filename
    if not (model_path.exists() and model_path.stat().st_size > 1_000_000):
        emit("Đang tải model siêu nhẹ Open-Unmix HQ (~34MB, lưu cache 1 lần)...")
        tmp_dl = models_dir / f".{model_filename}.downloading"
        try:
            with requests.get(_UMXHQ_MODEL_URL, stream=True, timeout=(15, 180)) as resp:
                resp.raise_for_status()
                with tmp_dl.open("wb") as out_f:
                    for chunk in resp.iter_content(chunk_size=512 * 1024):
                        if chunk:
                            out_f.write(chunk)
            if tmp_dl.stat().st_size < 1_000_000:
                raise RuntimeError("File model umxhq_vocals.onnx tải về bị lỗi.")
            tmp_dl.replace(model_path)
        except Exception:
            tmp_dl.unlink(missing_ok=True)
            raise

    avail = ort.get_available_providers()
    providers = [p for p in ("CoreMLExecutionProvider", "CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider") if p in avail] or ["CPUExecutionProvider"]
    hw_label = providers[0].replace("ExecutionProvider", "")
    emit(f"Đang nạp model siêu nhẹ {model_filename} trên ONNX ({hw_label})...")
    sess = ort.InferenceSession(str(model_path), providers=providers)
    in_name = sess.get_inputs()[0].name
    out_name = sess.get_outputs()[0].name

    emit("Đang giải mã âm thanh 44.1kHz stereo...")
    pcm_raw = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-i", str(input_audio), "-f", "f32le", "-acodec", "pcm_f32le", "-ac", "2", "-ar", "44100", "pipe:1"],
        stderr=subprocess.DEVNULL,
    )
    mix = np.frombuffer(pcm_raw, dtype=np.float32).reshape(-1, 2).T.copy()

    emit(f"Đang tách beat siêu tốc Open-Unmix HQ ({hw_label})...")
    inst, voc = _run_umxhq_mask_stft(mix, lambda x: sess.run([out_name], {in_name: x})[0])

    inst_bitrate = _resolve_inst_bitrate(input_audio, cap_kbps=256, min_kbps=96)
    emit(f"Đang lưu instrumental.mp3 ({inst_bitrate}) & vocals.mp3 (96k)...")
    for arr, out_mp3, br in ((inst, song_dir / "instrumental.mp3", inst_bitrate), (voc, song_dir / "vocals.mp3", "96k")):
        interleaved = np.ascontiguousarray(arr.T, dtype=np.float32).tobytes()
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-f", "f32le", "-ar", "44100", "-ac", "2", "-i", "pipe:0", "-c:a", "libmp3lame", "-b:a", br, str(out_mp3)],
            input=interleaved,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
        )

    emit("Tách beat siêu tốc Open-Unmix HQ hoàn tất!")
    return 0


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    if len(sys.argv) < 4:
        print("Usage: python -m server.local_sep_worker <input_audio> <song_dir> <model_filename> [models_dir]", file=sys.stderr)
        return 2

    input_audio = Path(sys.argv[1]).resolve()
    song_dir = Path(sys.argv[2]).resolve()
    model_filename = sys.argv[3].strip()
    models_dir = Path(sys.argv[4]).resolve() if len(sys.argv) >= 5 else (song_dir.parent.parent / "models_cache")
    models_dir.mkdir(parents=True, exist_ok=True)

    # Đảm bảo PATH luôn tìm thấy ffmpeg trên macOS, Linux & Windows
    cur_path = os.environ.get("PATH", "")
    path_parts = cur_path.split(os.pathsep) if cur_path else []
    if os.name != "nt":
        extra_bins = [p for p in ("/opt/homebrew/bin", "/usr/local/bin") if p not in path_parts]
        if extra_bins:
            os.environ["PATH"] = os.pathsep.join(extra_bins + path_parts)
    else:
        local_app = os.environ.get("LOCALAPPDATA", "")
        win_bins = [p for p in (r"C:\ffmpeg\bin", os.path.join(local_app, r"Microsoft\WinGet\Links") if local_app else "") if p and os.path.isdir(p) and p not in path_parts]
        if win_bins:
            os.environ["PATH"] = os.pathsep.join(win_bins + path_parts)

    if model_filename == _UMXHQ_MODEL_ID:
        return _separate_umxhq_onnx(input_audio, song_dir, models_dir, model_filename)

    # Bật fallback CPU cho các op PyTorch chưa hỗ trợ trên Apple Silicon MPS
    os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
    _ensure_audioread_shim()

    has_cuda = False
    try:
        import torch
        if torch.cuda.is_available():
            has_cuda = True
            hw_label = f"NVIDIA CUDA GPU ({torch.cuda.get_device_name(0)})"
        elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            hw_label = "Apple Silicon GPU (MPS)"
        else:
            hw_label = "CPU"
    except Exception:
        hw_label = "ONNX / CPU"

    try:
        from audio_separator.separator import Separator
    except ImportError as imp_err:
        print(f"Thiếu thư viện Local AI ({imp_err}). Vào ☰ → Bộ tách beat → Bấm 'Cài đặt AI Local'.", file=sys.stderr)
        return 3

    model_cached = (models_dir / model_filename).exists()
    if model_cached:
        emit(f"Đang nạp model {model_filename} trên {hw_label}...")
    else:
        emit(f"Đang tải model {model_filename} lần đầu (tự lưu cache cho các lần sau)...")

    inst_bitrate = _resolve_inst_bitrate(input_audio, cap_kbps=256, min_kbps=96)
    with tempfile.TemporaryDirectory(prefix="karaoke_local_sep_") as tmp_dir:
        tmp_path = Path(tmp_dir)
        sig = inspect.signature(Separator.__init__)
        kwargs: dict = {
            "model_file_dir": str(models_dir),
            "output_dir": str(tmp_path),
            "output_format": "MP3",
            "output_bitrate": inst_bitrate,
        }
        if "use_autocast" in sig.parameters:
            kwargs["use_autocast"] = has_cuda
        if "mdx_params" in sig.parameters and model_filename.lower().endswith(".onnx"):
            kwargs["mdx_params"] = {"hop_length": 1024, "segment_size": 256, "overlap": 0.25, "batch_size": 1, "enable_denoise": False}

        # Chỉ giữ lại tham số thực sự được phiên bản audio-separator hiện tại hỗ trợ
        filtered_kwargs = {k: v for k, v in kwargs.items() if k in sig.parameters}
        sep = Separator(**filtered_kwargs)
        sep.load_model(model_filename=model_filename)

        emit(f"Đang tách beat offline trên {hw_label}...")
        raw_outputs = sep.separate(str(input_audio))

        out_paths: list[Path] = []
        for item in raw_outputs or []:
            p = Path(item)
            if not p.is_absolute():
                p = tmp_path / p
            if p.exists():
                out_paths.append(p)

        if not out_paths:
            out_paths = [p for p in tmp_path.iterdir() if p.is_file()]

        inst_file, vocal_file = _classify_stems(out_paths)
        if not inst_file:
            print(f"Không tìm thấy file instrumental sau khi tách (files={out_paths})", file=sys.stderr)
            return 4

        emit(f"Đang lưu instrumental.mp3 ({inst_bitrate}) & vocals.mp3 (96k)...")
        if inst_file.suffix.lower() == ".mp3":
            shutil.copy2(inst_file, song_dir / "instrumental.mp3")
        else:
            _convert_to_mp3(inst_file, song_dir / "instrumental.mp3", inst_bitrate)
        if vocal_file and vocal_file.exists():
            _convert_to_mp3(vocal_file, song_dir / "vocals.mp3", "96k")

    emit("Tách beat Local hoàn tất!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
