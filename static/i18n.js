/* Karaoke Studio — Bilingual i18n (Tiếng Việt / English) */
(function () {
  const STORAGE_KEY = "ks_lang";

  const VI_TO_EN = {
    // Page & Brand
    "sít rịc của app đóooo": "this is app's secrectt",
    "Karaoke Studio — Karaoke nhà nấu, không lo bể beat": "Karaoke Studio — Home-Brewed AI Karaoke",
    "Karaoke nhà nấu, không lo bể beat": "Home-Brewed AI Karaoke, Crystal-Clear Beats",
    "Karaoke nhà nấu, không lo bể beat — chọn ngay một lối vào để bắt đầu hát nhé!":
      "Home-brewed AI Karaoke — pick a starting point below to start singing!",
    "Tự tách nhạc nền chuẩn nét bằng AI — đang khởi động phòng hát...":
      "AI vocal separation & word-by-word lyrics — starting your karaoke room...",
    "Nhấn để vào ngay": "Click to enter",

    // Educational Disclaimer
    "🎓 Dự án mã nguồn mở phục vụ mục đích học tập, nghiên cứu AI xử lý âm thanh & giải trí cá nhân phi thương mại.":
      "🎓 Open-source project for educational, AI audio research, and non-commercial personal entertainment purposes.",

    // Header & Search
    "Nhập từ khóa tìm kiếm hoặc dán link YouTube rồi nhấn Enter...":
      "Search songs or paste a YouTube link and press Enter...",
    "Dán link YouTube/YT Music vào hàng chờ": "Paste YouTube/YT Music link to queue",
    "Dán link": "Paste link",
    "Enter: Tìm kiếm (từ khóa) hoặc Tách beat (link YouTube)":
      "Enter: Search (keywords) or Separate vocals (YouTube link)",
    "Tìm hoặc tách beat": "Search or separate",
    "🧭 Khám phá": "🧭 Explore",
    "📚 Thư viện": "📚 Library",
    "📱 Phòng QR": "📱 QR Room",
    "Mở phòng hát QR để điện thoại quét chọn bài & điều khiển chung":
      "Open QR Room so guests can scan & control from their phones",
    "Toàn màn hình (Phím F)": "Fullscreen (Key F)",
    "Yêu cầu làm lời chạy chữ từ bản Web": "Synced-lyrics requests from Web",
    "Thêm tùy chọn": "More options",
    "Tắt Karaoke Studio & thoát": "Shut down Karaoke Studio & exit",
    "Tắt ứng dụng": "Shut down app",

    // More Menu
    "🎤 Hát & Hiển thị": "🎤 Sing & Display",
    "⚙️ Hệ thống": "⚙️ System",
    "🛠 Công cụ ▾": "🛠 Tools ▾",
    "🛠 Công cụ ▴": "🛠 Tools ▴",
    "Yêu thích bài đang phát": "Favorite current song",
    "Hát lại từ đầu": "Replay from start",
    "Xóa nhanh": "Clear",
    "🎛 Điều khiển ▴": "🎛 Controls ▴",
    "🎛 Điều khiển ▾": "🎛 Controls ▾",
    "👋 Đặt tên bạn để hiện trên TV khi chọn bài:": "👋 Set your name so it appears on TV when you pick a song:",
    "Ví dụ: Minh, Lan...": "e.g. Alex, Sam...",
    "Không biết hát bài nào? Quay ngẫu nhiên một bài trong thư viện nhé!": "Not sure what to sing? Spin the wheel for a random track from your library!",
    "Vòng quay chọn bài": "Song Roulette",
    "Mở/đóng công cụ quản lý kho nhạc": "Show/hide library management tools",
    "Chưa có bài nào trong mục này": "No songs in this category",
    "Hãy chọn danh mục khác hoặc thêm bài vào thư viện nhé!": "Try another category or add songs to your library!",
    "✨ Chúc mừng sinh nhật thật vui vẻ! ✨": "✨ Wishing you a wonderful birthday! ✨",
    "🎄 Merry Christmas! ❄️": "🎄 Merry Christmas! ❄️",
    "✨ Giáng sinh an lành & ấm áp! ✨": "✨ Wishing you a warm & peaceful Christmas! ✨",
    "🧧 Chúc Mừng Năm Mới! 🎆": "🧧 Happy New Year! 🎆",
    "✨ An khang thịnh vượng — Vạn sự như ý! ✨": "✨ Wishing you peace, luck & prosperity! ✨",
    "💍 Chúc Hạnh Phúc Trăm Năm! 💕": "💍 Wishing You Endless Happiness! 💕",
    "✨ Mãi mãi yêu thương & bên nhau! ✨": "✨ Love & joy forever together! ✨",
    "🎊 Hiệu ứng chủ đề: Bật": "🎊 Theme Effects: On",
    "🎊 Hiệu ứng chủ đề: Tắt": "🎊 Theme Effects: Off",
    "🎊 Đã bật Hiệu ứng chủ đề (Sinh nhật / Noel / Tết / Cưới)": "🎊 Theme Effects enabled (Birthday / Christmas / New Year / Wedding)",
    "🎊 Đã tắt Hiệu ứng chủ đề": "🎊 Theme Effects disabled",
    "🎤 Chuẩn bị chuyền mic!": "🎤 Pass the mic!",
    "⏭ Bỏ qua bài này": "⏭ Skip Song",
    "🎙 Chấm điểm": "🎙 Score Mic",
    "🎙 Mở mic chấm điểm": "🎙 Enable Scoring Mic",
    "🎙 Bạn có muốn mở mic chấm điểm không?": "🎙 Enable phone mic for live scoring?",
    "Dùng điện thoại làm mic để hát chuẩn nốt & lên BXH trực tiếp trên TV!": "Use your phone as a mic to score pitch & join the live TV leaderboard!",
    "🎙 Mở mic ngay": "🎙 Enable Mic",
    "Để sau": "Later",
    "🎧 Đang phát": "🎧 Now Playing",
    "🎵 Chọn nhạc": "🎵 Pick Music",
    "Đang phát trên TV": "Now Playing on TV",
    "Chuyển sang Chọn nhạc để đẩy bài nhé!": "Switch to Pick Music to queue a song!",
    "⏹ Tắt Mic": "⏹ Stop Mic",
    "🎙 Sẵn sàng chấm điểm": "🎙 Ready to score",
    "🥁 Đang tổng kết điểm...": "🥁 Calculating final score...",
    "ĐANG HÁT": "SINGING",
    "Độ trễ:": "Latency:",
    "▶ Bài tiếp theo": "▶ Next Song",
    "⟲ Hát lại": "⟲ Sing Again",
    "🏆 BẢNG XẾP HẠNG PHÒNG HÁT": "🏆 ROOM LEADERBOARD",
    "🔥 Hát đỉnh quá! Cả phòng vỗ tay nào!": "🔥 Amazing performance! Round of applause!",
    "✨ Quá hay! Chuẩn ca sĩ luôn rồi!": "✨ Awesome! Almost pro level!",
    "👏 Rất tốt! Thêm chút tự tin nữa là S nhé!": "👏 Great job! A little more and you'll hit S!",
    "🎤 Cháy hết mình là thắng rồi! Thử lại nhé!": "🎤 Singing your heart out always wins! Try again!",
    "🔁 Thử nguồn khác": "🔁 Try Another Source",
    "Đổi sang nguồn lời khác nếu bản hiện tại lệch nhịp hoặc thiếu câu": "Switch to another lyrics source if the current one is out of sync or incomplete",
    "Đã thử hết các nguồn lời khác. Bấm lại để quay vòng từ đầu.": "All other lyrics sources tried. Click again to cycle from the start.",
    "✨ Đã bật Nền nhịp theo bass": "✨ Bass Reactive Glow enabled",
    "✨ Đã tắt Nền nhịp theo bass": "✨ Bass Reactive Glow disabled",
    "⟲ Hát lại từ đầu!": "⟲ Replaying from start!",
    "Chưa có bài nào đang phát.": "No song is currently playing.",
    "Phòng QR": "QR Room",
    "Quét mã QR để chọn bài": "Scan QR to pick songs",
    "Thả tim": "Heart",
    "Cháy quá": "Fire",
    "Vỗ tay": "Clap",
    "Pháo hoa": "Fireworks",
    "Hát đỉnh": "Great singing",
    "Xuất sắc": "Amazing",
    "🎤 Trải nghiệm hát": "🎤 Singing Experience",
    "📝 Chỉnh / Nhập lời": "📝 Edit / Import Lyrics",
    "🎰 Vòng quay chọn bài": "🎰 Karaoke Roulette",
    "🎰 Vòng quay chọn bài (Roulette)": "🎰 Song Roulette",
    "🎰 Quay ngay!": "🎰 Spin Now!",
    "🎲 Đang quay...": "🎲 Spinning...",
    "🔄 Quay lại": "🔄 Spin Again",
    "▶ Hát ngay": "▶ Sing Now",
    "➕ Thêm hàng chờ": "➕ Add to Queue",
    "✨ Nền nhịp theo bass: Bật": "✨ Bass Reactive Glow: On",
    "✨ Nền nhịp theo bass: Tắt": "✨ Bass Reactive Glow: Off",
    "🖼 Màn hình chờ (Screensaver)": "🖼 Screensaver Mode",
    "✨ Gợi ý hát ngay": "✨ Suggested Next",
    "Chạm hoặc nhấn phím bất kỳ để quay lại phòng hát": "Tap or press any key to return to Karaoke Studio",
    "Phòng QR chưa bật": "QR Room is off",
    "Bật phòng QR để khách quét điện thoại chọn bài": "Open QR Room so guests can scan and pick songs",
    "Quét mã QR trên điện thoại để chọn bài & cổ vũ": "Scan QR on your phone to queue songs & cheer",
    "📱 Mở phòng QR": "📱 Open QR Room",
    "Gửi lời cổ vũ lên màn hình TV...": "Send a cheer message to the TV...",
    "Gửi": "Send",
    "⏱ Đồng bộ lời": "⏱ Lyric Sync",
    "Sớm hơn 0.25s (Phím [)": "Earlier 0.25s (Key [)",
    "Trễ hơn 0.25s (Phím ])": "Later 0.25s (Key ])",
    "Độ lệch lời bài hát": "Lyric timing offset",
    "⏩ Tốc độ bài hát": "⏩ Playback Speed",
    "Tốc độ phát nhạc": "Playback tempo",
    "0.85x (Chậm)": "0.85x (Slow)",
    "1.00x (Chuẩn)": "1.00x (Normal)",
    "1.15x (Nhanh)": "1.15x (Fast)",
    "🔠 Cỡ chữ lời": "🔠 Lyric Font Size",
    "Kích thước chữ lời bài hát": "Lyric text size",
    "Nhỏ": "Small",
    "Vừa (Mặc định)": "Medium (Default)",
    "Lớn": "Large",
    "Màn hình TV": "TV Screen",
    "🖥 Giao diện": "🖥 Layout",
    "Tự nhận diện Điện thoại / Máy tính / Smart TV hoặc chọn thủ công":
      "Auto-detect Phone / PC / Smart TV or choose manually",
    "Tự động": "Auto",
    "💻 Máy tính (PC)": "💻 Desktop (PC)",
    "📱 Điện thoại": "📱 Phone",
    "📺 Smart TV": "📺 Smart TV",
    "🌐 Ngôn ngữ": "🌐 Language",
    "Chọn ngôn ngữ giao diện / Interface language": "Choose interface language",
    "⚙️ Hệ thống": "⚙️ System",
    "🎛️ Quản lý kho (Pro)": "🎛️ Library Manager (Pro)",
    "Mở Trang Quản Trị Kho Nhạc toàn màn hình (xóa hàng loạt, lọc bài lỗi/trùng, sửa nhanh tên/lời)":
      "Open full-screen Library Admin (batch delete, filter broken/duplicates, quick edit)",
    "🚀 Nhập Playlist (Spotify/YT → Kaggle)": "🚀 Import Playlist (Spotify/YT → Kaggle)",
    "📩 Yêu cầu làm lời chạy chữ": "📩 Lyric Requests Inbox",
    "🪄 Thiết lập nhanh ban đầu": "🪄 Quick Setup Wizard",
    "☁️ Bộ tách beat": "☁️ Beat Separator",
    "Chọn Local Mac GPU hoặc MVSep": "Choose Local GPU or MVSep Cloud",
    "🧹 Dọn bộ nhớ đệm (Clean Cache)": "🧹 Clean Cache",
    "Xóa model cũ, tệp rác & giải phóng MP3 đã sao lưu lên Cloud để máy Mac siêu nhẹ":
      "Remove old models, temp files & offload backed-up MP3s to Cloud",
    "🩺 Kiểm tra hệ thống": "🩺 System Health",
    "⌨️ Phím tắt (?)": "⌨️ Shortcuts (?)",
    "🔒 Khóa phòng hát (PIN)": "🔒 Lock Room (PIN)",
    "Giảm hiệu ứng blur/WebGL/60fps để chạy siêu mượt trên máy cấu hình nhẹ hoặc điện thoại":
      "Reduce blur/WebGL/60fps for smoother playback on low-end devices or phones",

    // Home Hero
    "Khám phá": "Explore",
    "Tìm những bài mới nếu thư viện không đáp ứng bạn":
      "Discover new songs if they are not in your library yet",
    "Thư viện": "Library",
    "✨ Đề xuất • Sẵn sàng hát ngay": "✨ Recommended • Ready to Sing",
    "Tìm kiếm những bài karaoke tủ, chất lượng cao có sẵn":
      "Browse your ready-to-sing high-quality karaoke library",
    "Chọn ngẫu nhiên": "Random Song",
    "Nếu không biết hát bài nào, thì thử đại 1 bài ở trong thư viện nhé":
      "Not sure what to sing? Pick a random track from your library",

    // Side Panel & Library
    "Danh sách": "List",
    "Lọc theo tên bài hát hoặc ca sĩ...": "Filter by song title or artist...",
    "🚀 Nhập Playlist": "🚀 Import Playlist",
    "🔍 Kiểm tra file": "🔍 Audit Files",
    "📥 Import nhạc": "📥 Import Audio",
    "☁️ Đồng bộ": "☁️ Cloud Sync",
    "🔧 Khôi phục": "🔧 Recover",
    "🧹 Chuẩn hoá": "🧹 Normalize",
    "Đóng": "Close",
    "Hủy": "Cancel",
    "Lưu": "Save",
    "Xác nhận": "Confirm",

    // Player Bar & Mobile Nav
    "▶ Phát": "▶ Play",
    "⏸ Tạm dừng": "⏸ Pause",
    "Phát": "Play",
    "Tạm dừng": "Pause",
    "Gốc": "0",
    "⏭ Tiếp": "⏭ Next",
    "Chuyển sang bài tiếp theo (Phím N)": "Next song in queue (Key N)",
    "✨ Nhắc giọng": "✨ Guide Vocal",
    "✨ Nhắc giọng (3s)": "✨ Guide Vocal (3s)",
    "Bấm 1 lần (hoặc phím G) để nhắc giọng ca sĩ trong 3 giây rồi tự tắt":
      "Click (or press G) for a 3-second guide vocal",
    "⏭ Bỏ qua nhạc dạo": "⏭ Skip Intro",
    "🧐 Duyệt bài": "🧐 Review",
    "Chưa có bài hát": "No song selected",
    "Tìm kiếm hoặc chọn bài trong thư viện để bắt đầu":
      "Search or pick a song from the library to start",
    "Trang chủ": "Home",
    "Hàng chờ": "Queue",
    "Phòng QR": "QR Room",

    // Modals
    "Chỉnh sửa / Nhập lời bài hát (TTML & LRC)": "Edit / Import Lyrics (TTML & LRC)",
    "🥁 Chế độ Gõ nhịp nhanh (Tap-to-Sync)": "🥁 Quick Tap-to-Sync Mode",
    "☁️ Cấu hình bộ tách beat": "☁️ Beat Separator Settings",
    "🧭 Khám phá âm nhạc": "🧭 Explore Music",
    "🩺 Trạng thái hệ thống": "🩺 System Health",
    "⌨️ Phím tắt nhanh": "⌨️ Keyboard Shortcuts",
    "Tắt Karaoke Studio?": "Shut down Karaoke Studio?",
    "Chào mừng bạn đến với Karaoke nhà nấu!": "Welcome to Karaoke Studio!",
    "Phong cách tách beat & Tối ưu tốc độ": "Separation Style & Speed",
    "Giao diện trình diễn & Mẹo hát hay": "Display & Singing Tips",
    "🙋 Nhắc chủ shop làm lời chạy chữ": "🙋 Request Synced Lyrics",
    "📩 Hộp thư Chủ shop (Tách bài & Làm lời)": "📩 Host Inbox (Sep & Lyrics)",
    "📂 Thêm vào Playlist": "📂 Add to Playlist",
    "🚀 Nhập Playlist (Spotify / YouTube → Kaggle GPU)": "🚀 Import Playlist (Spotify / YouTube → Kaggle GPU)",
    "📱 Phòng hát QR (Điều khiển chung)": "📱 QR Karaoke Room (Remote Control)",
    "🧹 Dọn ngay": "🧹 Clean Now",
    "🤖 Xóa model AI cũ không dùng nữa": "🤖 Remove unused old AI models",
    "🗑 Xóa tệp tạm & bản gốc thừa": "🗑 Delete temp files & extra originals",
    "☁️ Giải phóng MP3 cục bộ (Chế độ Mac siêu nhẹ)": "☁️ Offload local MP3s (Lightweight Mode)",
    "Nhập mã PIN phòng hát": "Enter Room PIN",
    "Phiên bản web riêng tư được bảo vệ bằng mã PIN. Phiên đăng nhập sẽ được ghi nhớ trong 30 ngày.":
      "This private web instance is PIN-protected. Your session will be remembered for 30 days.",
    "Nhập mã PIN...": "Enter PIN...",
    "🔓 Mở khóa vào phòng hát": "🔓 Unlock & Enter Room",

    // Library panel
    "📚 Quản lý thư viện": "📚 Library Manager",
    "Đang tải thư viện...": "Loading library...",
    "Không có bài hát nào khớp.": "No songs match.",
    "Chưa có lịch sử hát gần đây.": "No recent play history.",
    "🔥 Chưa có bài nào trong Hot Pick — hát vài bài để bảng đề xuất tự cập nhật nhé!":
      "🔥 No Hot Pick songs yet — sing a few songs to fill this list!",
    "✅ Tuyệt vời! Tất cả bài hát trong thư viện đều đã được duyệt.":
      "✅ Great! All songs in the library are approved.",
    "Playlist này chưa có bài nào — bấm nút 📂 trên bài hát để thêm nhé!":
      "This playlist has no songs — press 📂 on a song to add it!",
    "❤️ Đã thêm vào Yêu thích": "❤️ Added to Favorites",
    "🤍 Đã bỏ Yêu thích": "🤍 Removed from Favorites",
    "⚠️ Chưa có bài nào được đánh dấu ❤️ Yêu thích.": "⚠️ No songs are marked ❤️ Favorite yet.",
    "Có lời": "Has lyrics",
    "Chưa có lời": "No lyrics",
    "💿 Official Inst": "💿 Official Inst",
    "🎹 Thuần Inst": "🎹 Instrumental Only",
    "🎤 Có bè": "🎤 Backing Vocals",
    "🏷️ Chưa gắn": "🏷️ Unset",
    "🆕 Chưa duyệt": "🆕 Unreviewed",
    "Hát ngay": "Play now",
    "Thêm vào hàng chờ": "Add to queue",
    "Thêm vào Playlist": "Add to Playlist",
    "Tách beat lại": "Separate again",
    "Sửa tên/ca sĩ": "Edit title/artist",
    "Xóa bài khỏi máy": "Delete song from this device",
    "📥 Đã import": "📥 Imported",
    "❌ Lỗi import: ": "❌ Import error: ",
    "❌ Lỗi kiểm tra thư viện: ": "❌ Library audit error: ",
    "❌ Lỗi chuẩn hoá: ": "❌ Normalize error: ",
    "✅ Đã cập nhật thông tin bài hát": "✅ Song info updated",
    "🎲 Đang mở ngẫu nhiên: ": "🎲 Opening random song: ",
    "📚 Thư viện chưa có bài nào — hãy vào Khám phá để chọn bài mới nhé!":
      "📚 The library is empty — open Explore to pick a new song!",
  };

  const REGEX_RULES = [
    [/^🎶 Hàng chờ \((\d+)\)$/, (_, n) => `🎶 Queue (${n})`],
    [/^🔁 Tự phát tiếp \(Autoplay\): (Bật|Tắt)$/, (_, s) => `🔁 Autoplay: ${s === "Bật" ? "On" : "Off"}`],
    [/^🔤 Phiên âm KR\/JP\/CN: (Bật|Tắt)$/, (_, s) => `🔤 KR/JP/CN Romanization: ${s === "Bật" ? "On" : "Off"}`],
    [/^✨ Nền động: (Bật|Tắt)$/, (_, s) => `✨ Dynamic Background: ${s === "Bật" ? "On" : "Off"}`],
    [/^⚡ Chế độ nhẹ: (Bật|Tắt)$/, (_, s) => `⚡ Lite Mode: ${s === "Bật" ? "On" : "Off"}`],
    [/^🧐 Duyệt bài: (Bật|Tắt)$/, (_, s) => `🧐 Review Mode: ${s === "Bật" ? "On" : "Off"}`],
    [/^Đang hiển thị (\d+)\/(\d+) bài — cuộn để xem thêm$/, (_, a, b) => `Showing ${a}/${b} songs — scroll for more`],
    [/^📚 Thư viện \((\d+) bài\)$/, (_, n) => `📚 Library (${n} songs)`],
    [/^✨ (\d+) bài chất lượng cao sẵn sàng hát$/, (_, n) => `✨ ${n} high-quality songs ready to sing`],
    [/^❤️ Đã nạp (\d+) bài tủ vào hàng chờ!$/, (_, n) => `❤️ Added ${n} favorite songs to the queue!`],
    [/^🔥 (\d+) lượt$/, (_, n) => `🔥 ${n} plays`],
    [/^🌐 Tất cả \((\d+)\)$/, (_, n) => `🌐 All (${n})`],
    [/^🇻🇳 Việt \((\d+)\)$/, (_, n) => `🇻🇳 Vietnamese (${n})`],
    [/^🌍 Âu Mỹ \((\d+)\)$/, (_, n) => `🌍 Western (${n})`],
    [/^🇰🇷 Hàn \((\d+)\)$/, (_, n) => `🇰🇷 Korean (${n})`],
    [/^🇯🇵 Nhật \((\d+)\)$/, (_, n) => `🇯🇵 Japanese (${n})`],
    [/^🇨🇳 Trung \((\d+)\)$/, (_, n) => `🇨🇳 Chinese (${n})`],
    [/^❤️ Yêu thích \((\d+)\)$/, (_, n) => `❤️ Favorites (${n})`],
    [/^Sẵn sàng quay • (\d+) bài$/, (_, n) => `Ready to spin • ${n} songs`],
    [/^Phòng ([A-Z0-9]+)$/, (_, code) => `Room ${code}`],
    [/^🎰 Roulette: đang phát "(.+)"!$/, (_, title) => `🎰 Roulette: now playing "${title}"!`],
    [/^👋 Xin chào (.+)! Tên của bạn sẽ hiện trên TV khi chọn bài\.$/, (_, name) => `👋 Hi ${name}! Your name will appear on TV when you pick a song.`],
    [/^🔁 Autoplay \((\d+)\/(\d+) • cùng ca sĩ\): đang phát "(.+)"(.*)$/, (_, a, b, title, tail) => `🔁 Autoplay (${a}/${b} • same artist): playing "${title}"${tail ? " — add songs to Queue to keep singing!" : ""}`],
    [/^🔁 Autoplay \((\d+)\/(\d+) • cùng gu\): đang phát "(.+)"(.*)$/, (_, a, b, title, tail) => `🔁 Autoplay (${a}/${b} • similar vibe): playing "${title}"${tail ? " — add songs to Queue to keep singing!" : ""}`],
    [/^🔁 Autoplay • cùng ca sĩ: đang phát "(.+)"$/, (_, title) => `🔁 Autoplay • same artist: playing "${title}"`],
    [/^🔁 Autoplay • cùng gu: đang phát "(.+)"$/, (_, title) => `🔁 Autoplay • similar vibe: playing "${title}"`],
    [/^👤 Của (.+)$/, (_, name) => `👤 Requested by ${name}`],
    [/^🔁 Đã đổi sang (.+) \((Word-by-Word|Line-by-Line)\)!$/, (_, src, kind) => `🔁 Switched to ${src} (${kind})!`],
    [/^⏳ Đang thử nguồn lời khác \(bỏ qua: (.+)\)\.\.\.$/, (_, list) => `⏳ Trying another source (skipping: ${list})...`],
    [/^🏆 BXH TRỰC TIẾP • (\d+) NGƯỜI$/, (_, n) => `🏆 LIVE BOARD • ${n} SINGERS`],
    [/^🎙 ĐANG HÁT • (\d+) NGƯỜI$/, (_, n) => `🎙 SINGING • ${n} SINGERS`],
    [/^🎤 KẾT QUẢ HÁT — (.+)$/, (_, name) => `🎤 FINAL SCORE — ${name}`],
  ];

  function translateViToEn(text) {
    if (!text || typeof text !== "string") return text;
    const trimmed = text.trim();
    if (!trimmed) return text;
    if (VI_TO_EN[trimmed]) {
      return text.replace(trimmed, VI_TO_EN[trimmed]);
    }
    for (const [re, fn] of REGEX_RULES) {
      const m = trimmed.match(re);
      if (m) {
        return text.replace(trimmed, fn(...m));
      }
    }
    return text;
  }

  let currentLang = localStorage.getItem(STORAGE_KEY) || "vi";
  if (currentLang !== "vi" && currentLang !== "en") currentLang = "vi";

  const ATTRS = ["placeholder", "title", "aria-label"];

  function processTextNode(node, lang) {
    if (!node || node.nodeType !== Node.TEXT_NODE) return;
    const parent = node.parentElement;
    if (!parent) return;
    const tag = parent.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "TEXTAREA" || tag === "CODE") return;

    const val = node.nodeValue;
    if (lang === "en") {
      if (node._ksLastEn === val) return;
      const translated = translateViToEn(val);
      if (translated !== val) {
        node._ksLastVi = val;
        node._ksLastEn = translated;
        node.nodeValue = translated;
      }
    } else {
      if (node._ksLastVi && val === node._ksLastEn) {
        node.nodeValue = node._ksLastVi;
      }
    }
  }

  function processElementAttrs(el, lang) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
    for (const attr of ATTRS) {
      if (!el.hasAttribute(attr)) continue;
      const val = el.getAttribute(attr);
      el._ksAttrs = el._ksAttrs || {};
      if (lang === "en") {
        if (el._ksAttrs[attr]?.en === val) continue;
        const translated = translateViToEn(val);
        if (translated !== val) {
          el._ksAttrs[attr] = { vi: val, en: translated };
          el.setAttribute(attr, translated);
        }
      } else {
        const saved = el._ksAttrs[attr];
        if (saved && val === saved.en) {
          el.setAttribute(attr, saved.vi);
        }
      }
    }
  }

  function walkAndApply(root, lang) {
    if (!root) return;
    if (root.nodeType === Node.TEXT_NODE) {
      processTextNode(root, lang);
      return;
    }
    if (root.nodeType === Node.ELEMENT_NODE) {
      processElementAttrs(root, lang);
      for (const child of root.childNodes) {
        walkAndApply(child, lang);
      }
    }
  }

  function syncLangSelectors(lang) {
    const sel = document.getElementById("lang-select");
    if (sel && sel.value !== lang) sel.value = lang;
    const pinBtn = document.getElementById("pin-lang-toggle");
    if (pinBtn) {
      pinBtn.textContent = lang === "en" ? "🇻🇳 Tiếng Việt" : "🇬🇧 English";
    }
  }

  function applyLanguage(lang) {
    currentLang = lang === "en" ? "en" : "vi";
    window.KS_LANG = currentLang;
    localStorage.setItem(STORAGE_KEY, currentLang);
    document.documentElement.lang = currentLang;

    // Title
    if (!document._ksTitleVi) document._ksTitleVi = document.title;
    document.title = currentLang === "en" ? translateViToEn(document._ksTitleVi) : document._ksTitleVi;

    syncLangSelectors(currentLang);
    walkAndApply(document.body, currentLang);
  }

  window.setLanguage = function (lang) {
    applyLanguage(lang);
  };

  window.toggleLanguage = function () {
    applyLanguage(currentLang === "en" ? "vi" : "en");
  };

  window.t = function (viText) {
    return currentLang === "en" ? translateViToEn(viText) : viText;
  };

  const observer = new MutationObserver((mutations) => {
    if (currentLang !== "en") return;
    for (const m of mutations) {
      if (m.type === "characterData") {
        processTextNode(m.target, "en");
      } else if (m.type === "childList") {
        for (const n of m.addedNodes) {
          walkAndApply(n, "en");
        }
      } else if (m.type === "attributes") {
        processElementAttrs(m.target, "en");
      }
    }
  });

  function init() {
    applyLanguage(currentLang);
    if (document.body) {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ATTRS,
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
