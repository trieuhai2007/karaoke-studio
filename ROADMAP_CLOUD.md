# Kế hoạch mở rộng Cloud & Tách beat phía Client (Thực hiện sau khi hoàn thiện bản Local)

> Tài liệu này lưu lại lộ trình đưa **Karaoke Studio** lên web miễn phí 24/7 sau khi đã hoàn thiện và ổn định các tính năng trên bản Local macOS.

## 1. Kiến trúc mục tiêu (0 đồng — 24/7 — Không mất thư viện)

| Thành phần | Nơi chạy | Ghi chú |
| --- | --- | --- |
| **Web Server + `yt-dlp` + Lyrics** | Hugging Face Spaces (Docker Free: 2 vCPU, 16 GB RAM) | Chạy 24/7 kể cả khi tắt máy Mac |
| **Kho lưu bài đã tách (`songs_cache`)** | **Google Drive cá nhân** (15 GB free) hoặc HF Private Dataset | Tránh mất bài khi HF Space ngủ / khởi động lại |
| **Tách beat (Khách dùng PC/Mac)** | Trình duyệt khách (`onnxruntime-web` WebGPU / WASM) | Dùng model `UVR_MDXNET_KARA_2.onnx` (~50 MB, cache sẵn ở trình duyệt) |
| **Tách beat (Khách dùng Điện thoại / Dự phòng)** | Server CPU (HF Space 16 GB RAM) + MVSep API | Tránh tràn RAM trên trình duyệt di động |

## 2. Lộ trình triển khai khi sẵn sàng

### Bước 1 — Bảo mật & Đóng gói Docker cho Hugging Face Spaces
- [ ] Thêm cơ chế bảo vệ bằng **mã PIN / mật khẩu** (`KARAOKE_PIN` trong `.env` / HF Secrets), miễn hỏi khi chạy ở `localhost`.
- [ ] Khóa endpoint `/api/shutdown` (và tuỳ chọn hạn chế xóa bài) khi chạy ở chế độ Cloud (`CLOUD_MODE=1`).
- [ ] Tạo `Dockerfile` (cài Python 3.12, `ffmpeg`, `requirements.txt`, `audio-separator[cpu]`, `audioread`, cấu hình port `7860` chuẩn HF Spaces).

### Bước 2 — Đồng bộ kho nhạc lên Google Drive (Lazy Sync)
- [ ] Tích hợp đồng bộ thư mục `KaraokeStudio_Cache/` trên Google Drive (dùng `rclone` hoặc Google Drive API với OAuth2 Refresh Token lưu trong HF Secrets).
- [ ] **Startup sync**: Chỉ tải nhanh các file `meta.json` để hiển thị toàn bộ thư viện ngay lập tức.
- [ ] **On-demand download**: Khi người dùng chọn phát 1 bài đã lưu trên Drive, tự tải `instrumental.mp3` & `vocals.mp3` về cache tạm rồi phát.
- [ ] **Background upload**: Sau khi tách xong bài mới, tự tải lên Google Drive ở chế độ nền.
- [ ] *(Tuỳ chọn thay thế)*: Hỗ trợ đồng bộ bằng **Hugging Face Private Dataset** (`HF_TOKEN`) hoặc **Cloudflare R2** nếu muốn tốc độ stream nhanh hơn.

### Bước 3 — Tách beat phía Máy tính khách (Client-side ONNX WebGPU / WASM)
- [ ] Đóng gói bộ xử lý âm thanh trên trình duyệt: giải mã MP3 → STFT → chạy `UVR_MDXNET_KARA_2.onnx` bằng `onnxruntime-web` (ưu tiên WebGPU, fallback WASM) → iSTFT → xuất audio.
- [ ] Lưu cache model `UVR_MDXNET_KARA_2.onnx` (50 MB) vào `Cache Storage` / `IndexedDB` của trình duyệt (chỉ tải 1 lần).
- [ ] Tự nhận diện thiết bị: bật Client-side AI cho PC/Mac có đủ RAM/WebGPU; tự động chuyển về Server/MVSep cho thiết bị di động.
- [ ] Cho phép trình duyệt upload ngược `instrumental.mp3` (và `vocals.mp3`) sau khi tách xong lên server để lưu vào Google Drive dùng chung cho các lần sau.

### Bước 4 — Tính năng phụ trợ để lại từ trước
- [ ] Mở lại & cải tiến **Colab GPU Worker** (`COLAB_AVAILABLE = True`) nếu cần.
- [ ] Cải tiến lại **Điều khiển từ điện thoại** (qua Cloudflare Tunnel / HTTPS để không bị lỗi tường lửa mạng LAN).
