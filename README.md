---
title: Karaoke Studio
emoji: 🎤
colorFrom: pink
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
---

# Karaoke Studio — Karaoke nhà nấu, không lo bể beat

Ứng dụng Karaoke chạy trực tiếp trên máy (Local) tự động tải bản studio, chuẩn hóa âm lượng `-14 LUFS` và tách nhạc nền chuẩn nét bằng AI (Apple Silicon GPU cục bộ song song cùng MVSep) — nói không với beat karaoke chất lượng thấp, hỗ trợ chọn tách giữ bè hoặc thuần Instrumental, đồng bộ lời từng chữ (Word-by-Word), phiên âm Hàn/Nhật và đổi Tone thời gian thực.

## Tính năng nổi bật

- **Tự xử lý nhạc karaoke chất lượng cao**: Tìm bản Official Audio / YouTube Music khớp lời chuẩn, ưu tiên bài đã có trong Thư viện, hỗ trợ nhập file âm thanh từ máy (`.mp3`, `.wav`, `.flac`, `.m4a`...) và chuẩn hóa âm lượng `-14 LUFS` để mọi bài đều tiếng.
- **Tách beat AI song song & chọn phong cách tách**: Chạy song song Local Apple Silicon GPU (`audio-separator` MPS/CoreML, 0 giây chờ) và MVSep Cloud; tùy chọn **🎤 Giữ lời bè** (`KARA_2` / `Mel-Karaoke` / `sep_type=49`) hoặc **🎹 Thuần Instrumental không bè** (`Inst_HQ_5` / `BS-Roformer` / `sep_type=40`).
- **Lời bài hát đồng bộ từng chữ (Word-by-Word)**: Tự động lấy song song từ LyricsPlus → lrc.red → LRCLIB; hỗ trợ nhập file `.ttml` / `.lrc`, chỉnh lệch thời gian lời (offset), cỡ chữ và phiên âm tự động tiếng Hàn/Nhật.
- **Đổi Tone (`-6` đến `+6` nửa cung, lưu theo bài) & Tempo (`0.85x – 1.15x`)**: Đổi cao độ thời gian thực bằng `AudioWorklet` không đổi nhịp bài hát.
- **Pha giọng ca sĩ dẫn (0–100%)**: Trượt mượt giữa beat karaoke và vocal tách riêng hoặc bản gốc.
- **Quản lý Thư viện Yêu thích (`❤️`) & Hàng chờ thông minh**: Lưu hàng chờ (`localStorage`), tự tải trước bài kế tiếp, hủy tức thì tiến trình đang tách, nút **Tách beat lại** và màn hình **Kiểm tra hệ thống**.
- **Ứng dụng macOS (`Karaoke Studio.app`) & Phím tắt**: Mở như app Mac độc lập không hiện Terminal, hỗ trợ toàn màn hình (`F`), bỏ qua nhạc dạo (Skip Intro) và banner Up Next.

## Phím tắt

| Phím | Chức năng |
| --- | --- |
| `Space` | Phát / Tạm dừng |
| `←` / `→` | Tua lùi / tới 5 giây |
| `↑` / `↓` | Tăng / Giảm giọng ca sĩ (±10%) |
| `[` / `]` | Chỉnh lệch lời (-0.25s / +0.25s) |
| `F` | Toàn màn hình |
| `N` | Chuyển bài tiếp theo trong hàng chờ |
| `?` | Xem bảng phím tắt |
| `Esc` | Đóng hộp thoại / bảng đang mở |

## Cài đặt & Chạy

1. Cài đặt `ffmpeg` (macOS: `brew install ffmpeg`).
2. Tạo virtual environment và cài thư viện:
   ```bash
   python3 -m venv venv
   source venv/bin/activate
   pip install -r requirements.txt
   ```
3. Tạo file `.env` chứa API key của MVSep:
   ```env
   MVSEP_API_KEY=your_mvsep_api_key
   ```
4. (Tuỳ chọn) Xuất file `cookies.txt` từ trình duyệt đặt tại thư mục gốc để `yt-dlp` tải YouTube ổn định hơn.
5. Chạy server:
   - Trên macOS: nhấp đúp [Start_Karaoke.command](Start_Karaoke.command)
   - Hoặc bằng dòng lệnh:
     ```bash
     uvicorn app:app --host 0.0.0.0 --port 8000
     ```
6. Mở trình duyệt tại `http://localhost:8000`.
