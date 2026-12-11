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


def _convert_to_mp3(src: Path, dst: Path, bitrate: str = "160k") -> None:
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

    with tempfile.TemporaryDirectory(prefix="karaoke_local_sep_") as tmp_dir:
        tmp_path = Path(tmp_dir)
        sig = inspect.signature(Separator.__init__)
        kwargs: dict = {
            "model_file_dir": str(models_dir),
            "output_dir": str(tmp_path),
            "output_format": "MP3",
            "output_bitrate": "160k",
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

        emit("Đang lưu instrumental.mp3 (160k) & vocals.mp3 (96k)...")
        if inst_file.suffix.lower() == ".mp3":
            shutil.copy2(inst_file, song_dir / "instrumental.mp3")
        else:
            _convert_to_mp3(inst_file, song_dir / "instrumental.mp3", "160k")
        if vocal_file and vocal_file.exists():
            _convert_to_mp3(vocal_file, song_dir / "vocals.mp3", "96k")

    emit("Tách beat Local hoàn tất!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
