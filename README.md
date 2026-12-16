---
title: Karaoke Studio
emoji: 🎤
colorFrom: pink
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
---

# 🎤 Karaoke Studio — Home-Brewed AI Karaoke

> **🇬🇧 English** | **[🇻🇳 Tiếng Việt](README.vi.md)**

A cross-platform AI Karaoke web application (**Windows 10/11 • Linux • macOS • Web Cloud • Smart TV • Mobile**) that automatically fetches high-quality Official Audio, normalizes loudness to `-14 LUFS`, separates studio-grade instrumentals using a **3-Engine AI Architecture** (**MVSep Cloud + Local GPU CUDA/MPS + Free Kaggle GPU T4 x2**), synchronizes **Word-by-Word** lyrics (**Apple Music style + TuneStudio Singing AI v3**), generates Korean/Japanese/Chinese romanization, and supports real-time pitch & tempo shifting.

---

> [!IMPORTANT]
> ### 🎓 Educational & Research Purpose Disclaimer
>
> **Karaoke Studio** is a **non-commercial, open-source project** created strictly for **educational, academic research, and personal entertainment purposes** — exploring AI audio source separation (Roformer / MDX-Net), forced lyric-to-audio alignment, WebAudio DSP (`AudioWorklet` real-time pitch/tempo shifting), and responsive multi-device web interfaces.
>
> - This project does **not** host, distribute, or monetize copyrighted music or video files.
> - All media processing is performed locally or on the user's own private environment/cloud instance.
> - Users are solely responsible for complying with applicable copyright laws and the Terms of Service of any third-party services they interact with.

---

## ✨ Key Features

- **🎛️ 3-Engine Parallel AI Vocal Separation**:
  - **MVSep Cloud** (Priority #1), **Local AI GPU** (NVIDIA CUDA on Windows/Linux & Apple Silicon MPS on macOS — Priority #2), and **Kaggle GPU T4 x2** (30 free hours/week, dual-GPU batch processing at ~16–20s/song via [Karaoke_Batch_GPU.ipynb](Karaoke_Batch_GPU.ipynb)).
  - Choose between **🎤 Keep Backing Vocals** (`Mel-Band-Roformer Karaoke` / `UVR_MDXNET_KARA_2`) or **🎹 Pure Instrumental** (`BS-Roformer` / `Inst_HQ_5`), with automated **Official Instrumental** lookup verified by 2-band STFT spectral analysis (for international tracks).
- **🎵 8 Word-by-Word Lyric Sources + TuneStudio Singing AI v3**:
  - Fetches syllable/word-level synced lyrics from Unison → KuGou KRC (Chinese songs only) → LyricsPlus → BetterLyrics → BetterLyrics Potato → BiniLyrics → `lrc.red` → YouTube Music → LRCLIB.
  - Line-by-line LRC files are automatically word-aligned using **TuneStudio Singing AI v3 + Boundary Head**.
  - Automatic **Korean (Romanization) / Japanese (Romaji) / Chinese (Pinyin)** transliteration.
- **📱 Responsive UI (Phone / Desktop / Smart TV) & QR Room Remote**:
  - Auto-detects device profile (`ui-phone`, `ui-pc`, `ui-tv` with TV D-Pad/remote support) and generates a **QR Code Room** so guests can scan with their phones to queue songs, change pitch, skip intro, or trigger **✨ Guide Vocal (3s)**.
- **🎚️ Real-time Pitch (`-6` → `+6` semitones) & Tempo (`0.85x – 1.15x`)**: Powered by WebAudio `AudioWorklet` directly in the browser.
- **🌐 Bilingual UI (English / Tiếng Việt)**: Switch interface language anytime from the menu (`🌐 Language`) or PIN screen.
- **☁️ 2-Way Library Sync (Free 100 GB Hugging Face Private Dataset)** & **🧹 Clean Cache** to keep local storage lightweight.

---

## 💻 Installation & Running Locally

Prerequisites: **Python 3.10 – 3.12** and **FFmpeg**.

### 🪟 Windows 10 / 11

1. Install **Python 3.10+** from [python.org](https://www.python.org/downloads/) *(check **"Add Python to PATH"**)*.
2. Install **FFmpeg** (run in PowerShell / Command Prompt):
   ```powershell
   winget install Gyan.FFmpeg
   ```
   *(Open a new terminal window afterwards so Windows recognizes `ffmpeg`.)*
3. Clone the repository:
   ```powershell
   git clone https://github.com/trieuhai2007/karaoke-studio.git
   cd karaoke-studio
   ```
4. **1-Click Launch**: Double-click **`Start_Windows.bat`** (first run creates `venv`, installs dependencies, and opens `http://localhost:8000`).
5. *(Optional — offline AI separation & alignment on PC)*: Double-click **`Install_Local_AI_Windows.bat`** — automatically detects **NVIDIA CUDA GPU** or falls back to CPU/ONNX.

---

### 🐧 Linux (Ubuntu / Debian / Fedora / Arch)

1. Install Python 3, `venv`, and `ffmpeg`:
   - **Ubuntu / Debian**:
     ```bash
     sudo apt update && sudo apt install -y python3 python3-venv python3-pip ffmpeg
     ```
   - **Fedora**:
     ```bash
     sudo dnf install -y python3 ffmpeg
     ```
   - **Arch Linux**:
     ```bash
     sudo pacman -S --needed python ffmpeg
     ```
2. Clone and run:
   ```bash
   git clone https://github.com/trieuhai2007/karaoke-studio.git
   cd karaoke-studio
   chmod +x start_linux.sh install_ai_linux.sh
   ./start_linux.sh
   ```
3. *(Optional — offline AI separation & alignment)*:
   ```bash
   ./install_ai_linux.sh
   ```
   *(Automatically detects NVIDIA GPU via `nvidia-smi` to install PyTorch CUDA + `audio-separator[gpu]`.)*

---

### 🍎 macOS (Apple Silicon M1/M2/M3/M4 & Intel)

1. Install FFmpeg via Homebrew:
   ```bash
   brew install ffmpeg
   ```
2. Clone and run:
   ```bash
   git clone https://github.com/trieuhai2007/karaoke-studio.git
   cd karaoke-studio
   ```
   - Double-click **`Start_Karaoke.command`** (or run `python3 run.py`).
3. *(Optional — offline AI separation & alignment on Apple Silicon MPS)*: Double-click **`Install_Local_AI.command`**.

---

### 🐳 Docker (All OS)

```bash
docker build -t karaoke-studio .
docker run -p 7860:7860 --env-file .env karaoke-studio
```
Open `http://localhost:7860` in your browser.

---

## ⚙️ Optional Configuration (`.env`)

Copy `.env.example` to `.env` and fill in the values you need (all optional):

```env
# MVSep Cloud beat separation (free daily quota at mvsep.com)
MVSEP_API_KEY=

# Optional: BetterLyrics API key for songs not in the BetterLyrics cache (cached songs need no key)
BETTERLYRICS_API_KEY=

# 2-way library sync with Hugging Face Private Dataset (100 GB free)
HF_TOKEN=
HF_DATASET_REPO=username/karaoke-studio-library

# Web Cloud Mode (Render / HF Spaces) + PIN Lock
CLOUD_MODE=0
KARAOKE_PIN=
```

*(Optional: place a browser-exported `cookies.txt` file in the root directory for more reliable `yt-dlp` fetching.)*

---

## ⌨️ Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Space` | Play / Pause |
| `←` / `→` | Seek backward / forward 5 seconds |
| `↑` / `↓` | Increase / Decrease guide vocal volume (±10%) |
| `G` | ✨ Instant Guide Vocal (auto-mutes after 3s) |
| `S` | Skip Intro |
| `[` / `]` | Adjust lyric sync offset (-0.25s / +0.25s) |
| `F` | Toggle Fullscreen |
| `N` | Next song in queue |
| `?` | Show Keyboard Shortcuts |
| `Esc` | Close active modal / panel |
