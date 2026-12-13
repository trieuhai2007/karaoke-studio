# 🎤 Karaoke Studio — Karaoke nhà nấu, không lo bể beat

> **[🇬🇧 English](README.md)** | **🇻🇳 Tiếng Việt**

Ứng dụng Karaoke đa nền tảng (**Windows 10/11 • Linux • macOS • Web Cloud • Smart TV • Điện thoại**) tự động tìm bản Official Audio chất lượng cao, chuẩn hóa âm lượng `-14 LUFS`, tách nhạc nền chuẩn phòng thu bằng **Kiến trúc 3 động cơ AI** (**MVSep Cloud + Local GPU CUDA/MPS + Kaggle GPU T4 x2 miễn phí**), đồng bộ lời chạy từng chữ (**Word-by-Word** chuẩn Apple Music + **TuneStudio Singing AI v3**), phiên âm Hàn/Nhật/Trung và đổi Tone thời gian thực.

---

> [!IMPORTANT]
> ### 🎓 Tuyên bố miễn trừ trách nhiệm (Mục đích học tập & nghiên cứu)
>
> **Karaoke Studio** là **dự án mã nguồn mở phi thương mại**, được phát triển thuần túy cho **mục đích học tập, nghiên cứu kỹ thuật AI xử lý âm thanh và giải trí cá nhân** — bao gồm tách nguồn âm thanh (Roformer / MDX-Net), căn khớp lời bài hát tự động (Forced Alignment), xử lý tín hiệu số WebAudio (`AudioWorklet` đổi tone/tốc độ thời gian thực) và giao diện web đa thiết bị.
>
> - Dự án **không** lưu trữ, phân phối hay thương mại hóa bất kỳ tệp nhạc/video có bản quyền nào.
> - Toàn bộ quá trình xử lý âm thanh diễn ra cục bộ hoặc trên môi trường đám mây riêng của chính người dùng.
> - Người dùng tự chịu trách nhiệm tuân thủ luật bản quyền và Điều khoản dịch vụ của các nền tảng bên thứ ba khi sử dụng.

---

## ✨ Tính năng nổi bật

- **🎛️ 3 động cơ tách beat AI song song**:
  - **MVSep Cloud** (ưu tiên #1), **Local AI GPU** (NVIDIA CUDA trên Windows/Linux & Apple Silicon MPS trên macOS — ưu tiên #2), và **Kaggle GPU T4 x2** (30 giờ/tuần miễn phí, chạy song song 2 GPU ~16–20s/bài với [Karaoke_Batch_GPU.ipynb](Karaoke_Batch_GPU.ipynb)).
  - Tự chọn phong cách **🎤 Giữ lời bè** (`Mel-Band-Roformer Karaoke` / `UVR_MDXNET_KARA_2`) hoặc **🎹 Thuần Instrumental** (`BS-Roformer` / `Inst_HQ_5`), kèm tìm bản **Official Instrumental** có kiểm chứng sóng âm STFT 2 dải (cho nhạc quốc tế).
- **🎵 8 nguồn lời Studio Word-by-Word + TuneStudio Singing AI v3**:
  - Lấy lời chuẩn chạy từng chữ từ LyricsPlus → BetterLyrics → BiniLyrics → `lrc.red` → BetterLyrics Potato → KuGou KRC → YouTube Music → LRCLIB.
  - Bài chỉ có LRC từng dòng sẽ tự căn từng chữ chuẩn từng nhịp bằng **TuneStudio Singing AI v3 + Boundary Head**.
  - Tự động hiển thị phiên âm **Hàn (Romanization) / Nhật (Romaji) / Trung (Pinyin)**.
- **📱 Giao diện thích ứng Điện thoại / Máy tính / Smart TV & Phòng hát QR**:
  - Tự nhận diện thiết bị (`ui-phone`, `ui-pc`, `ui-tv` hỗ trợ D-Pad/remote TV) và tạo **Mã QR Phòng hát** để khách dùng điện thoại chọn bài, đổi tone, bỏ qua nhạc dạo, bấm **✨ Nhắc giọng (3s)**.
- **🎚️ Đổi Tone (`-6` → `+6`) & Tốc độ (`0.85x – 1.15x`) thời gian thực**: Xử lý mượt bằng `AudioWorklet` ngay trên trình duyệt.
- **🌐 Giao diện song ngữ (Tiếng Việt / English)**: Chuyển đổi ngôn ngữ linh hoạt trong menu (`🌐 Ngôn ngữ`) hoặc ngay tại màn hình khóa PIN.
- **☁️ Đồng bộ kho nhạc 2 chiều (Hugging Face Private Dataset 100 GB miễn phí)** & **🧹 Dọn bộ nhớ đệm (Clean Cache)** giúp máy tính luôn siêu nhẹ.

---

## 💻 Cài đặt & Chạy trên Máy tính

Yêu cầu chung: **Python 3.10 – 3.12** và **FFmpeg**.

### 🪟 Windows 10 / 11

1. Cài **Python 3.10+** từ [python.org](https://www.python.org/downloads/) *(nhớ tích chọn **"Add Python to PATH"**)*.
2. Cài **FFmpeg** (mở PowerShell / Command Prompt và chạy):
   ```powershell
   winget install Gyan.FFmpeg
   ```
   *(Sau khi cài xong, mở lại cửa sổ mới để Windows nhận `ffmpeg`.)*
3. Tải mã nguồn về máy:
   ```powershell
   git clone https://github.com/trieuhai2007/karaoke-studio.git
   cd karaoke-studio
   ```
4. **Chạy app (1 chạm)**: Nhấp đúp **`Start_Windows.bat`** (lần đầu sẽ tự tạo `venv`, cài thư viện và tự mở trình duyệt tại `http://localhost:8000`).
5. *(Tuỳ chọn — tách beat & căn lời AI offline trên PC)*: Nhấp đúp **`Install_Local_AI_Windows.bat`** — tự nhận diện **GPU NVIDIA CUDA** để cài bản tăng tốc GPU, hoặc bản CPU/ONNX nếu không có card rời.

---

### 🐧 Linux (Ubuntu / Debian / Fedora / Arch)

1. Cài Python 3, `venv` và `ffmpeg`:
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
2. Tải mã nguồn và chạy:
   ```bash
   git clone https://github.com/trieuhai2007/karaoke-studio.git
   cd karaoke-studio
   chmod +x start_linux.sh install_ai_linux.sh
   ./start_linux.sh
   ```
3. *(Tuỳ chọn — tách beat & căn lời AI offline)*:
   ```bash
   ./install_ai_linux.sh
   ```
   *(Tự động phát hiện GPU NVIDIA qua `nvidia-smi` để cài PyTorch CUDA + `audio-separator[gpu]`.)*

---

### 🍎 macOS (Apple Silicon M1/M2/M3/M4 & Intel)

1. Cài FFmpeg bằng Homebrew:
   ```bash
   brew install ffmpeg
   ```
2. Tải mã nguồn và chạy:
   ```bash
   git clone https://github.com/trieuhai2007/karaoke-studio.git
   cd karaoke-studio
   ```
   - Nhấp đúp **`Start_Karaoke.command`** (hoặc chạy `python3 run.py`).
3. *(Tuỳ chọn — tách beat & căn lời AI trên GPU Apple Silicon MPS)*: Nhấp đúp **`Install_Local_AI.command`**.

---

### 🐳 Chạy bằng Docker (mọi HĐH)

```bash
docker build -t karaoke-studio .
docker run -p 7860:7860 --env-file .env karaoke-studio
```
Mở trình duyệt tại `http://localhost:7860`.

---

## ⚙️ Cấu hình tuỳ chọn (`.env`)

Sao chép `.env.example` thành `.env` và điền các mục bạn cần (tất cả đều tuỳ chọn):

```env
# Tách beat MVSep Cloud (miễn phí mỗi ngày tại mvsep.com)
MVSEP_API_KEY=

# Đồng bộ kho nhạc 2 chiều với Hugging Face Private Dataset (100 GB miễn phí)
HF_TOKEN=
HF_DATASET_REPO=username/karaoke-studio-library

# Chế độ Web Cloud (Render / HF Spaces) + Khóa mã PIN
CLOUD_MODE=0
KARAOKE_PIN=
```

*(Tuỳ chọn: đặt file `cookies.txt` xuất từ trình duyệt tại thư mục gốc để `yt-dlp` tải YouTube ổn định hơn.)*

---

## ⌨️ Phím tắt

| Phím | Chức năng |
| --- | --- |
| `Space` | Phát / Tạm dừng |
| `←` / `→` | Tua lùi / tới 5 giây |
| `↑` / `↓` | Tăng / Giảm âm lượng giọng ca sĩ (±10%) |
| `G` | ✨ Nhắc giọng ca sĩ tức thời (3 giây tự tắt) |
| `S` | Bỏ qua nhạc dạo (Skip Intro) |
| `[` / `]` | Chỉnh lệch lời (-0.25s / +0.25s) |
| `F` | Toàn màn hình |
| `N` | Chuyển bài tiếp theo trong hàng chờ |
| `?` | Xem bảng phím tắt |
| `Esc` | Đóng hộp thoại / bảng đang mở |
