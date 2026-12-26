/* Quản Trị Kho Nhạc Toàn Màn Hình (PC Studio Pro) */

let allSongs = [];
let garbageDirs = [];
let libraryStats = {};
let filteredSongs = [];

let selectedIds = new Set();
let lastClickedIndex = -1;
let activeLang = "all";
let activeIssue = "all";

let previewSong = null;
let previewLines = [];
let previewVocalOn = false;
let inspectSongData = null;

const dockInst = document.getElementById("dock-audio-inst");
const dockVoc = document.getElementById("dock-audio-voc");

const CAT_LABELS = {
  vi: "🇻🇳 Việt",
  jp: "🇯🇵 Nhật",
  kr: "🇰🇷 Hàn",
  cn: "🇨🇳 Trung",
  en: "🇺🇸 Âu Mỹ",
};

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtDur(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

let _toastTimer = null;
function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}

async function loadAdminLibrary(showNotice = false) {
  try {
    const res = await fetch("/api/admin/library");
    if (res.status === 403) {
      document.body.innerHTML = `<div style="padding:60px;text-align:center;"><h2>🔒 Trang Quản Trị chỉ khả dụng trên ứng dụng PC chủ shop</h2><p><a href="/" style="color:#818cf8;">← Quay về phòng hát</a></p></div>`;
      return;
    }
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Không thể tải danh sách kho nhạc.");
    allSongs = Array.isArray(data.songs) ? data.songs : [];
    garbageDirs = Array.isArray(data.garbage_dirs) ? data.garbage_dirs : [];
    libraryStats = data.stats || {};

    // Gỡ ID không còn tồn tại khỏi tập đang chọn
    const validSet = new Set(allSongs.map((s) => s.video_id));
    for (const id of Array.from(selectedIds)) {
      if (!validSet.has(id)) selectedIds.delete(id);
    }

    renderStats();
    renderGarbageBanner();
    renderTable();
    if (showNotice) showToast(`🔄 Đã làm mới kho nhạc (${allSongs.length} bài)!`);
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

function renderStats() {
  const st = libraryStats || {};
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(v ?? 0);
  };
  setVal("kpi-total", st.total || 0);
  setVal("kpi-unreviewed", st.unreviewed || 0);
  setVal("kpi-no-lyrics", st.no_lyrics || 0);
  setVal("kpi-line-only", st.line_only || 0);
  setVal("kpi-duplicates", st.duplicates || 0);
  setVal("kpi-messy", st.messy_titles || 0);
  setVal("kpi-bad-art", st.bad_artwork || 0);
  setVal("kpi-lyr-mismatch", st.lyrics_mismatch || 0);
  setVal("kpi-jp-rom", st.jp_no_official_romaji || 0);
  setVal("kpi-approved", st.approved || 0);

  const metaEl = document.getElementById("header-meta");
  if (metaEl) {
    metaEl.textContent = `${st.total || 0} bài • ${st.word_lyrics || 0} bài chạy từng chữ • ${(st.total_size_mb || 0).toFixed(1)} MB cục bộ`;
  }
}

function renderGarbageBanner() {
  const banner = document.getElementById("garbage-banner");
  if (!banner) return;
  if (!garbageDirs.length) {
    banner.classList.remove("open");
    return;
  }
  banner.classList.add("open");
  document.getElementById("garbage-count").textContent = String(garbageDirs.length);
  document.getElementById("garbage-names").textContent = garbageDirs
    .slice(0, 6)
    .map((g) => `${g.video_id} (${g.reason}, ${g.size_mb}MB)`)
    .join(" • ");
}

function setLangFilter(lang) {
  activeLang = lang;
  document.querySelectorAll("#lang-chips .chip").forEach((el) => {
    el.classList.toggle("active", el.dataset.lang === lang);
  });
  renderTable();
}

function setIssueFilter(issue) {
  activeIssue = (activeIssue === issue && issue !== "all") ? "all" : issue;
  document.querySelectorAll(".kpi-card").forEach((el) => {
    el.classList.toggle("active", el.dataset.issue === activeIssue);
  });
  document.querySelectorAll("#extra-chips .chip").forEach((el) => {
    el.classList.toggle("active", el.dataset.issue === activeIssue);
  });
  // Nếu chọn lọc trùng lặp, tự sắp theo nhóm trùng để so sánh cạnh nhau
  if (activeIssue === "duplicates") {
    const sortEl = document.getElementById("admin-sort");
    if (sortEl) sortEl.value = "dup_group";
  }
  renderTable();
}

function getFilteredSongs() {
  const q = (document.getElementById("admin-search")?.value || "").trim().toLowerCase();
  const sortBy = document.getElementById("admin-sort")?.value || "updated_desc";

  let list = allSongs.filter((s) => {
    if (activeLang !== "all" && s.category !== activeLang) return false;
    if (activeIssue === "unreviewed" && s.approved) return false;
    if (activeIssue === "approved" && !s.approved) return false;
    if (activeIssue === "no_lyrics" && s.lyrics_type !== "none") return false;
    if (activeIssue === "line_only" && s.lyrics_type !== "line") return false;
    if (activeIssue === "duplicates" && !s.duplicate_group) return false;
    if (activeIssue === "messy_title" && !s.messy_title) return false;
    if (activeIssue === "bad_artwork" && s.artwork_status === "ok") return false;
    if (activeIssue === "lyrics_mismatch" && !(s.lyrics_verify_status === "mismatch" || Boolean(s.lyrics_timing_issue))) return false;
    if (activeIssue === "missing_audio" && !s.missing_audio) return false;
    if (activeIssue === "has_rap" && !(s.rap_count > 0)) return false;
    if (activeIssue === "official_inst" && s.karaoke_mode !== "official_inst") return false;
    if (
      activeIssue === "jp_romaji" &&
      !(s.category === "jp" && s.has_lyrics && s.roman_source !== "lyrical_nonsense" && s.roman_source !== "manual")
    ) {
      return false;
    }

    if (q) {
      const hay = `${s.title} ${s.artist} ${s.video_id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  list.sort((a, b) => {
    if (sortBy === "title_asc") return (a.title || "").localeCompare(b.title || "", "vi");
    if (sortBy === "artist_asc") return (a.artist || "").localeCompare(b.artist || "", "vi");
    if (sortBy === "plays_desc") return (b.play_count || 0) - (a.play_count || 0);
    if (sortBy === "size_desc") return (b.size_mb || 0) - (a.size_mb || 0);
    if (sortBy === "dup_group") {
      const ga = a.duplicate_group || "zzz";
      const gb = b.duplicate_group || "zzz";
      if (ga !== gb) return ga.localeCompare(gb);
      // Trong cùng nhóm trùng: bài nào có Word lyrics / Official Inst xếp lên trên
      const score = (x) => (x.lyrics_type === "word" ? 4 : x.lyrics_type === "line" ? 2 : 0) + (x.karaoke_mode === "official_inst" ? 2 : 0) + (x.approved ? 1 : 0);
      return score(b) - score(a);
    }
    return (b.updated_at || 0) - (a.updated_at || 0);
  });

  return list;
}

function renderTable() {
  filteredSongs = getFilteredSongs();
  const tbody = document.getElementById("song-tbody");
  const sumEl = document.getElementById("filter-summary");
  if (sumEl) {
    sumEl.innerHTML = `Hiển thị <strong>${filteredSongs.length}</strong> / ${allSongs.length} bài • Mẹo: Giữ <strong>Shift + Click</strong> ô tick để chọn hàng loạt!`;
  }

  if (!filteredSongs.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="empty-state">🎉 Không có bài nào khớp bộ lọc hiện tại!</td></tr>`;
    syncBatchBarUI();
    return;
  }

  const rowsHtml = filteredSongs.map((s, idx) => {
    const vid = escapeHtml(s.video_id);
    const isSel = selectedIds.has(s.video_id);
    const isPlay = previewSong && previewSong.video_id === s.video_id;

    const beatTag = s.missing_audio
      ? `<span class="tag none">⚠️ Thiếu beat</span>`
      : s.karaoke_mode === "official_inst"
        ? `<span class="tag official">💿 Official</span>`
        : s.karaoke_mode === "instrumental"
          ? `<span class="tag inst">🎹 Thuần</span>`
          : `<span class="tag backing">🎤 Có bè</span>`;

    const vocNote = s.has_vocals ? `<span style="font-size:10.5px;color:var(--muted);margin-left:3px;" title="Có file vocals.mp3 nhắc giọng">+v</span>` : "";

    const lyrTag = s.lyrics_type === "word"
      ? `<span class="tag word" onclick="openInspectModal('${vid}')" title="Bấm để xem/sửa lời">✨ Word</span>`
      : s.lyrics_type === "line"
        ? `<span class="tag line" onclick="openInspectModal('${vid}')" title="Bấm để xem/sửa lời">📝 Line</span>`
        : `<span class="tag none" onclick="openInspectModal('${vid}')" title="Bấm để tìm/nhập lời">❌ Thiếu</span>`;

    const romTag = s.roman_source === "lyrical_nonsense"
      ? `<span class="tag ln" title="Romaji chính chủ Lyrical Nonsense">🌐 LN</span>`
      : s.roman_source === "manual"
        ? `<span class="tag manual" title="Romaji đã chỉnh tay">✏️ Tay</span>`
        : s.roman_source === "cutlet"
          ? `<span class="tag cutlet" title="Romaji tạo bằng MeCab (Cutlet)">🤖 MeCab</span>`
          : (s.category === "jp" && s.has_lyrics ? `<span class="tag none">Chưa có</span>` : "");

    const rapTag = s.rap_count > 0 ? `<span class="tag rap">🔥 ${s.rap_count}</span>` : "";

    const artBadge = s.artwork_status === "missing"
      ? `<span class="tag none" title="Thiếu ảnh bìa hoặc ảnh lỗi">🖼️ Thiếu bìa</span>`
      : s.artwork_status === "wide"
        ? `<span class="tag messy" title="Ảnh bìa đang không vuông (${escapeHtml(s.artwork_size || "16:9")})">🖼️ ${escapeHtml(s.artwork_size || "16:9")}</span>`
        : s.artwork_status === "low_res"
          ? `<span class="tag line" title="Ảnh bìa độ phân giải thấp (${escapeHtml(s.artwork_size || "")})">🖼️ Mờ</span>`
          : "";
    const thumbVer = Math.floor(Number(s.updated_at) || 0);
    const thumbSrc = `/api/thumb/${vid}${thumbVer > 0 ? `?v=${thumbVer}` : ""}`;

    const lyrMismatchBadge = s.lyrics_verify_status === "mismatch"
      ? `<span class="tag none" title="Nghi lệch lời (${s.lyrics_verify_score != null ? Math.round(s.lyrics_verify_score * 100) + '%' : '?'})">⚠️ Lệch ${s.lyrics_verify_score != null ? Math.round(s.lyrics_verify_score * 100) + "%" : "lời"}</span>`
      : s.lyrics_timing_issue
        ? `<span class="tag messy" title="Timing bất thường: ${escapeHtml(s.lyrics_timing_issue)}">⏱️ Timing</span>`
        : "";

    const extraBadges = [
      s.duplicate_group ? `<span class="tag dup">👯 ${escapeHtml(s.duplicate_group)} (${s.duplicate_count})</span>` : "",
      s.messy_title ? `<span class="tag messy">🏷️ Tên rác</span>` : "",
      artBadge,
      lyrMismatchBadge,
    ].filter(Boolean).join(" ");

    const statusBtn = s.approved
      ? `<button type="button" class="status-pill approved" onclick="toggleSingleApprove('${vid}', false)" title="Bấm để bỏ duyệt">✅ Đã duyệt</button>`
      : `<button type="button" class="status-pill unreviewed" onclick="toggleSingleApprove('${vid}', true)" title="Bấm để đánh dấu Đã duyệt">🆕 Chưa duyệt</button>`;

    return `
      <tr data-vid="${vid}" data-idx="${idx}" class="${isSel ? "selected" : ""} ${isPlay ? "playing" : ""}">
        <td class="chk-cell">
          <input type="checkbox" ${isSel ? "checked" : ""} onclick="onRowCheckboxClick(event, ${idx}, '${vid}')" />
        </td>
        <td>
          <div class="song-cell">
            <button type="button" class="thumb-btn" onclick="startPreviewSong('${vid}')" title="Nghe thử ngay">
              <img src="${thumbSrc}" loading="lazy" alt="" onerror="this.style.opacity=0.2" />
              <span class="thumb-play">${isPlay ? "🔊" : "▶"}</span>
            </button>
            <div class="meta-stack">
              <input class="inline-input title-inp" value="${escapeHtml(s.title)}" data-orig="${escapeHtml(s.title)}"
                onkeydown="if(event.key==='Enter'){this.blur();}"
                onblur="saveInlineField('${vid}', 'title', this)" />
              <div class="sub-meta">
                <span class="vid-code" onclick="copyText('${vid}')" title="Bấm để chép video_id">${vid}</span>
                <span>• ${fmtDur(s.duration)}</span>
                ${extraBadges}
              </div>
            </div>
          </div>
        </td>
        <td>
          <div class="artist-wrap">
            <input class="inline-input artist-inp" value="${escapeHtml(s.artist)}" data-orig="${escapeHtml(s.artist)}"
              onkeydown="if(event.key==='Enter'){this.blur();}"
              onblur="saveInlineField('${vid}', 'artist', this)" />
            <button type="button" class="swap-mini" onclick="swapSingleRow('${vid}')" title="Đảo Tên bài ↔ Ca sĩ">⇄</button>
          </div>
        </td>
        <td>
          <select class="select-ctrl" style="padding:3px 6px;font-size:11.5px;border-radius:8px;" onchange="changeSongCategory('${vid}', this.value)" title="Đổi thể loại / ngôn ngữ thủ công">
            ${["vi", "kr", "jp", "cn", "en"].map((c) => `<option value="${c}" ${s.category === c ? "selected" : ""}>${CAT_LABELS[c]}</option>`).join("")}
          </select>
        </td>
        <td>${beatTag}${vocNote}</td>
        <td>${lyrTag}</td>
        <td><div style="display:flex;gap:4px;flex-wrap:wrap;">${romTag}${rapTag || (!romTag ? '<span style="color:var(--muted);">—</span>' : "")}</div></td>
        <td>${statusBtn}</td>
        <td style="font-size:12px;color:var(--muted);white-space:nowrap;">
          <div>🔥 ${s.play_count || 0} lượt</div>
          <div style="font-size:11px;">${(s.size_mb || 0).toFixed(1)} MB</div>
        </td>
        <td>
          <div class="row-actions">
            <button type="button" onclick="startPreviewSong('${vid}')" title="Nghe thử nhanh">▶</button>
            <button type="button" onclick="openInspectModal('${vid}')" title="Xem / Sửa Lời & Romaji">📝</button>
            <button type="button" onclick="openSongInPlayer('${vid}')" title="Mở hát trong phòng Karaoke">🎤</button>
            <button type="button" class="danger" onclick="openSingleDelete('${vid}')" title="Xóa bài này">🗑️</button>
          </div>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = rowsHtml.join("");
  syncBatchBarUI();
}

function onRowCheckboxClick(ev, idx, vid) {
  const checked = ev.target.checked;
  if (ev.shiftKey && lastClickedIndex >= 0 && lastClickedIndex < filteredSongs.length) {
    const start = Math.min(lastClickedIndex, idx);
    const end = Math.max(lastClickedIndex, idx);
    for (let i = start; i <= end; i++) {
      const id = filteredSongs[i].video_id;
      if (checked) selectedIds.add(id);
      else selectedIds.delete(id);
    }
    lastClickedIndex = idx;
    renderTable();
    return;
  }
  lastClickedIndex = idx;
  if (checked) selectedIds.add(vid);
  else selectedIds.delete(vid);
  const tr = ev.target.closest("tr");
  if (tr) tr.classList.toggle("selected", checked);
  syncBatchBarUI();
}

function toggleHeaderCheckbox(checked) {
  for (const s of filteredSongs) {
    if (checked) selectedIds.add(s.video_id);
    else selectedIds.delete(s.video_id);
  }
  renderTable();
}

function selectAllFiltered() {
  for (const s of filteredSongs) selectedIds.add(s.video_id);
  renderTable();
}

function clearSelection() {
  selectedIds.clear();
  lastClickedIndex = -1;
  renderTable();
}

function syncBatchBarUI() {
  const bar = document.getElementById("batch-bar");
  const cnt = selectedIds.size;
  if (bar) bar.classList.toggle("open", cnt > 0);
  const lbl = document.getElementById("batch-count-label");
  if (lbl) lbl.textContent = `Đã chọn ${cnt} bài`;

  const hdrChk = document.getElementById("chk-select-all");
  if (hdrChk) {
    const allFilteredSelected = filteredSongs.length > 0 && filteredSongs.every((s) => selectedIds.has(s.video_id));
    hdrChk.checked = allFilteredSelected;
  }
}

function copyText(txt) {
  navigator.clipboard?.writeText(txt).then(() => showToast(`📋 Đã chép: ${txt}`)).catch(() => {});
}

// ================= INLINE EDIT & SINGLE ACTIONS =================
async function saveInlineField(vid, field, inputEl) {
  const val = inputEl.value.trim();
  const orig = (inputEl.dataset.orig || "").trim();
  if (!val || val === orig) {
    inputEl.value = orig;
    return;
  }
  const song = allSongs.find((s) => s.video_id === vid);
  if (!song) return;
  const payload = {
    title: field === "title" ? val : song.title,
    artist: field === "artist" ? val : song.artist,
  };
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(vid)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi lưu thông tin.");
    song[field] = val;
    inputEl.dataset.orig = val;
    inputEl.classList.add("saved-flash");
    setTimeout(() => inputEl.classList.remove("saved-flash"), 900);
    showToast(`💾 Đã lưu "${song.title}"`);
  } catch (e) {
    inputEl.value = orig;
    showToast("❌ " + e.message);
  }
}

async function changeSongCategory(vid, category) {
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(vid)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ category }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi đổi thể loại.");
    const s = allSongs.find((x) => x.video_id === vid);
    if (s) s.category = category;
    showToast(`🏷️ Đã chuyển sang ${CAT_LABELS[category] || category} (đồng bộ Cloud)!`);
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

async function swapSingleRow(vid) {
  try {
    const res = await fetch("/api/admin/batch-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ video_ids: [vid], action: "swap_title_artist" }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không thể đảo tên.");
    if (d.count > 0) {
      showToast("⇄ Đã đảo Tên bài ↔ Ca sĩ!");
      await loadAdminLibrary();
    } else {
      showToast("ℹ️ Ca sĩ đang trống hoặc mặc định YouTube nên không đảo.");
    }
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

async function toggleSingleApprove(vid, approved) {
  try {
    const res = await fetch(`/api/song/${encodeURIComponent(vid)}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi cập nhật trạng thái duyệt.");
    const s = allSongs.find((x) => x.video_id === vid);
    if (s) s.approved = Boolean(d.approved);
    libraryStats.approved = allSongs.filter((x) => x.approved).length;
    libraryStats.unreviewed = allSongs.length - libraryStats.approved;
    renderStats();
    renderTable();
    showToast(approved ? "✅ Đã duyệt bài hát!" : "↩️ Đã chuyển về Chưa duyệt.");
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

// ================= BATCH ACTIONS =================
async function runBatchUpdate(action) {
  const vids = Array.from(selectedIds);
  if (!vids.length) return;
  try {
    const res = await fetch("/api/admin/batch-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ video_ids: vids, action }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi cập nhật hàng loạt.");
    const labelMap = {
      approve: "✅ Đã duyệt",
      unapprove: "↩️ Đã bỏ duyệt",
      swap_title_artist: "⇄ Đã đảo Tên/Ca sĩ cho",
      clean_titles: "✨ Đã dọn tên rác cho",
    };
    showToast(`${labelMap[action] || "Đã cập nhật"} ${d.count} bài (đồng bộ 1 commit HF)!`);
    await loadAdminLibrary();
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

async function runBatchRefetchLyrics() {
  const vids = Array.from(selectedIds);
  if (!vids.length) return;
  const btn = document.getElementById("btn-batch-lyrics");
  if (btn) { btn.disabled = true; btn.textContent = `⏳ Đang tìm lời (${Math.min(vids.length, 40)} bài)...`; }
  try {
    const res = await fetch("/api/admin/batch-refetch-lyrics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ video_ids: vids }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi tìm lời hàng loạt.");
    showToast(`🔍 Tìm được lời cho ${d.found} / ${d.total} bài (đồng bộ 1 commit HF)!`);
    await loadAdminLibrary();
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🔍 Tìm lại lời"; }
  }
}

async function runBatchItunesMeta() {
  const vids = Array.from(selectedIds);
  if (!vids.length) return;
  const total = vids.length;
  const CHUNK_SIZE = 50;
  const ok = await (window.uiConfirm
    ? window.uiConfirm(`Tìm và áp dụng tên bài, ca sĩ, album, năm & ảnh bìa vuông chuẩn (Spotify → iTunes → Deezer) cho ${total} bài đã chọn? (Tự chia từng lô ${CHUNK_SIZE} bài để không timeout)`, { title: "🍎 Chuẩn hoá Meta + Bìa" })
    : Promise.resolve(confirm(`Tìm và áp dụng tên bài, ca sĩ, album, năm & ảnh bìa vuông chuẩn cho ${total} bài đã chọn?`)));
  if (!ok) return;
  const btn = document.getElementById("btn-batch-itunes");
  let doneCount = 0;
  let updatedTotal = 0;
  let artTotal = 0;
  let failedChunks = 0;
  try {
    if (btn) btn.disabled = true;
    for (let i = 0; i < total; i += CHUNK_SIZE) {
      const chunk = vids.slice(i, i + CHUNK_SIZE);
      if (btn) btn.textContent = `⏳ Meta+Bìa (${doneCount}/${total})...`;
      try {
        const res = await fetch("/api/admin/batch-itunes-meta", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ video_ids: chunk }),
        });
        const d = await res.json();
        if (!res.ok) throw new Error(d.detail || "Lỗi tra cứu metadata hàng loạt.");
        updatedTotal += Number(d.updated) || 0;
        artTotal += Number(d.artwork_updated) || 0;
      } catch (chunkErr) {
        failedChunks += 1;
        console.warn("[Batch meta chunk error]", chunkErr);
      }
      doneCount += chunk.length;
    }
    const tail = failedChunks ? ` (${failedChunks} lô lỗi)` : "";
    showToast(`🍎 Đã cập nhật ${updatedTotal}/${total} bài (${artTotal} ảnh bìa vuông mới)${tail}!`);
    await loadAdminLibrary();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🍎 Chuẩn hoá Meta + Bìa"; }
  }
}

async function runBatchUpdateArtwork() {
  const vids = Array.from(selectedIds);
  if (!vids.length) return;
  const total = vids.length;
  const CHUNK_SIZE = 40;
  const ok = await (window.uiConfirm
    ? window.uiConfirm(`Cập nhật CHỈ ảnh bìa vuông 1:1 (Spotify → iTunes → Deezer, nếu không có sẽ cắt vuông ảnh hiện tại) cho ${total} bài đã chọn?\n\nTên bài & ca sĩ đã sửa tay sẽ được giữ nguyên.`, { title: "🖼️ Cập nhật ảnh bìa vuông" })
    : Promise.resolve(confirm(`Cập nhật CHỈ ảnh bìa vuông 1:1 cho ${total} bài đã chọn?`)));
  if (!ok) return;
  const btn = document.getElementById("btn-batch-artwork");
  let doneCount = 0;
  let storeTotal = 0;
  let cropTotal = 0;
  let failedChunks = 0;
  try {
    if (btn) btn.disabled = true;
    for (let i = 0; i < total; i += CHUNK_SIZE) {
      const chunk = vids.slice(i, i + CHUNK_SIZE);
      if (btn) btn.textContent = `⏳ Bìa (${doneCount}/${total})...`;
      try {
        const res = await fetch("/api/admin/batch-update-artwork", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ video_ids: chunk, mode: "store_then_crop" }),
        });
        const d = await res.json();
        if (!res.ok) throw new Error(d.detail || "Lỗi cập nhật ảnh bìa hàng loạt.");
        storeTotal += Number(d.store_updated) || 0;
        cropTotal += Number(d.cropped_updated) || 0;
      } catch (chunkErr) {
        failedChunks += 1;
        console.warn("[Batch artwork chunk error]", chunkErr);
      }
      doneCount += chunk.length;
    }
    const tail = failedChunks ? ` (${failedChunks} lô lỗi)` : "";
    showToast(`🖼️ Đã cập nhật bìa: ${storeTotal} từ Store + ${cropTotal} cắt vuông / ${total} bài${tail}!`);
    await loadAdminLibrary();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🖼️ Cập nhật bìa"; }
  }
}

async function runBatchRomanize() {
  const vids = Array.from(selectedIds);
  if (!vids.length) return;
  const btn = document.getElementById("btn-batch-romaji");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang lấy Romaji..."; }
  try {
    const res = await fetch("/api/admin/batch-romanize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ video_ids: vids }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi lấy Romaji hàng loạt.");
    showToast(`🌐 Đã cập nhật Romaji cho ${d.updated} bài (${d.lyrical_nonsense} bài chuẩn Lyrical Nonsense)!`);
    await loadAdminLibrary();
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🌐 Lấy Romaji"; }
  }
}

async function runBatchRequeueKaggle() {
  const vids = Array.from(selectedIds);
  if (!vids.length) return;
  try {
    const res = await fetch("/api/admin/batch-requeue-kaggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ video_ids: vids }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi đẩy hàng chờ Kaggle.");
    showToast(`🔥 Đã thêm ${d.added ?? vids.length} bài vào hàng chờ Kaggle GPU!`);
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

async function cleanGarbageDirs() {
  const btn = document.getElementById("btn-clean-garbage");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang dọn..."; }
  try {
    const res = await fetch("/api/admin/clean-garbage", { method: "POST" });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không thể dọn thư mục rác.");
    showToast(`🧹 Đã dọn sạch ${d.count} thư mục rác!`);
    await loadAdminLibrary();
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🧹 Dọn sạch thư mục rác"; }
  }
}

// ================= BATCH DELETE MODAL =================
let _pendingDeleteIds = [];

function openSingleDelete(vid) {
  _pendingDeleteIds = [vid];
  _showDeleteModal();
}

function openBatchDeleteModal() {
  _pendingDeleteIds = Array.from(selectedIds);
  if (!_pendingDeleteIds.length) return;
  _showDeleteModal();
}

function _showDeleteModal() {
  document.getElementById("del-modal-cnt").textContent = String(_pendingDeleteIds.length);
  const byId = new Map(allSongs.map((s) => [s.video_id, s]));
  const items = _pendingDeleteIds.slice(0, 30).map((id) => {
    const s = byId.get(id);
    return s
      ? `<div>• <strong>${escapeHtml(s.title)}</strong> <span style="color:var(--muted);">— ${escapeHtml(s.artist)} (${escapeHtml(id)})</span></div>`
      : `<div>• ${escapeHtml(id)}</div>`;
  });
  if (_pendingDeleteIds.length > 30) {
    items.push(`<div style="color:var(--muted);">... và ${_pendingDeleteIds.length - 30} bài khác</div>`);
  }
  document.getElementById("del-modal-list").innerHTML = items.join("");
  document.getElementById("delete-modal").classList.add("open");
}

function closeDeleteModal() {
  document.getElementById("delete-modal").classList.remove("open");
  _pendingDeleteIds = [];
}

function _recomputeLocalStats() {
  libraryStats.total = allSongs.length;
  libraryStats.unreviewed = allSongs.filter((s) => !s.approved).length;
  libraryStats.approved = allSongs.length - libraryStats.unreviewed;
  libraryStats.no_lyrics = allSongs.filter((s) => s.lyrics_type === "none").length;
  libraryStats.line_only = allSongs.filter((s) => s.lyrics_type === "line").length;
  libraryStats.word_lyrics = allSongs.filter((s) => s.lyrics_type === "word").length;
  libraryStats.duplicates = allSongs.filter((s) => Boolean(s.duplicate_group)).length;
  libraryStats.messy_titles = allSongs.filter((s) => s.messy_title).length;
  libraryStats.jp_no_official_romaji = allSongs.filter(
    (s) => s.category === "jp" && s.has_lyrics && s.roman_source !== "lyrical_nonsense" && s.roman_source !== "manual"
  ).length;
  libraryStats.total_size_mb = Number(allSongs.reduce((acc, s) => acc + (Number(s.size_mb) || 0), 0).toFixed(1));
  renderStats();
}

async function confirmBatchDelete() {
  const vids = [..._pendingDeleteIds];
  if (!vids.length) return;
  const btn = document.getElementById("btn-confirm-batch-del");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang xóa..."; }
  try {
    const res = await fetch("/api/admin/batch-delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ video_ids: vids }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi xóa bài hát.");
    const delSet = new Set(vids);
    allSongs = allSongs.filter((s) => !delSet.has(s.video_id));
    for (const id of vids) selectedIds.delete(id);
    if (previewSong && delSet.has(previewSong.video_id)) closePreviewDock();
    closeDeleteModal();
    _recomputeLocalStats();
    renderTable();
    showToast(`🗑️ Đã xóa ${d.count} bài (đang đồng bộ xóa lên Hugging Face ở nền)!`);
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🗑️ Xóa vĩnh viễn"; }
  }
}

// ================= MINI AUDIO PREVIEW DOCK =================
function _extractSimpleTimedLines(ttml, lrc) {
  const out = [];
  if (ttml && ttml.includes("<p")) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(ttml, "application/xml");
    const ps = Array.from(doc.getElementsByTagName("p"));
    for (const p of ps) {
      const b = _parseTs(p.getAttribute("begin"));
      const txt = (p.textContent || "").replace(/\s+/g, " ").trim();
      if (txt) out.push({ t: b, text: txt });
    }
  } else if (lrc) {
    for (const raw of lrc.split(/\r?\n/)) {
      const m = raw.trim().match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);
      if (!m) continue;
      const t = Number(m[1]) * 60 + Number(m[2]);
      const txt = m[3].replace(/<\d+:\d+(?:\.\d+)?>/g, "").trim();
      if (txt) out.push({ t, text: txt });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

function _parseTs(ts) {
  if (!ts) return 0;
  const s = ts.trim();
  if (s.endsWith("ms")) return parseFloat(s) / 1000;
  if (s.endsWith("s")) return parseFloat(s);
  const parts = s.split(":").map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parseFloat(s) || 0;
}

async function startPreviewSong(vid) {
  try {
    const res = await fetch(`/api/admin/song/${encodeURIComponent(vid)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Không tải được bài để nghe thử.");
    previewSong = data;
    previewLines = _extractSimpleTimedLines(data.ttml || "", data.lrc || "");
    previewVocalOn = false;

    const dock = document.getElementById("preview-dock");
    dock.classList.remove("hidden");
    const dVer = Math.floor(Number(data.updated_at) || 0);
    document.getElementById("dock-thumb").src = data.thumbnail || `/api/thumb/${encodeURIComponent(vid)}${dVer > 0 ? `?v=${dVer}` : ""}`;
    document.getElementById("dock-title").textContent = data.title || vid;
    document.getElementById("dock-sub").textContent = `${data.artist || "YouTube"} • ${data.karaoke_mode || "backing"} • ${previewLines.length ? previewLines.length + " câu lời" : "Chưa có lời"}`;
    document.getElementById("dock-lyric").textContent = previewLines.length ? `♪ ${previewLines[0].text}` : "⚠️ Bài này chưa có lời";

    dockInst.pause();
    dockVoc.pause();
    dockInst.src = data.instrumental_url || `/cache/${encodeURIComponent(vid)}/instrumental.mp3`;
    dockInst.currentTime = 0;

    const vocUrl = data.vocals_url || data.original_url || "";
    const vocBtn = document.getElementById("dock-vocal-btn");
    if (vocUrl) {
      dockVoc.src = vocUrl;
      dockVoc.volume = 0;
      vocBtn.disabled = false;
      vocBtn.textContent = "🎤 Giọng gốc: Tắt";
    } else {
      dockVoc.removeAttribute("src");
      vocBtn.disabled = true;
      vocBtn.textContent = "🎤 Không có vocal";
    }

    await dockInst.play().catch(() => {});
    updateDockPlayBtn();
    renderTable();
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

function toggleDockPlay() {
  if (!previewSong) return;
  if (dockInst.paused) {
    dockInst.play().catch(() => {});
    if (previewVocalOn && dockVoc.src) {
      dockVoc.currentTime = dockInst.currentTime;
      dockVoc.play().catch(() => {});
    }
  } else {
    dockInst.pause();
    dockVoc.pause();
  }
  updateDockPlayBtn();
}

function updateDockPlayBtn() {
  const btn = document.getElementById("dock-play-btn");
  if (btn) btn.textContent = dockInst.paused ? "▶ Phát" : "⏸ Tạm dừng";
}

function jumpDockPct(pct) {
  const dur = dockInst.duration || previewSong?.duration || 0;
  if (!dur) return;
  const target = dur * pct;
  dockInst.currentTime = target;
  if (dockVoc.src) dockVoc.currentTime = target;
  if (dockInst.paused) toggleDockPlay();
}

function seekDockTo(val) {
  const t = Number(val) || 0;
  dockInst.currentTime = t;
  if (dockVoc.src) dockVoc.currentTime = t;
}

function toggleDockVocal() {
  if (!dockVoc.src) return;
  previewVocalOn = !previewVocalOn;
  const btn = document.getElementById("dock-vocal-btn");
  if (previewVocalOn) {
    dockVoc.currentTime = dockInst.currentTime;
    dockVoc.volume = 0.85;
    if (!dockInst.paused) dockVoc.play().catch(() => {});
    btn.textContent = "🎤 Giọng gốc: BẬT";
    btn.classList.add("amber");
  } else {
    dockVoc.volume = 0;
    dockVoc.pause();
    btn.textContent = "🎤 Giọng gốc: Tắt";
    btn.classList.remove("amber");
  }
}

function closePreviewDock() {
  dockInst.pause();
  dockVoc.pause();
  previewSong = null;
  document.getElementById("preview-dock").classList.add("hidden");
  renderTable();
}

function playNextPreview(step = 1) {
  if (!filteredSongs.length) return;
  const curIdx = previewSong ? filteredSongs.findIndex((s) => s.video_id === previewSong.video_id) : -1;
  const nextIdx = curIdx >= 0 ? (curIdx + step + filteredSongs.length) % filteredSongs.length : 0;
  startPreviewSong(filteredSongs[nextIdx].video_id);
}

async function approveAndNextPreview() {
  if (!previewSong) return;
  const curVid = previewSong.video_id;
  const curIdx = filteredSongs.findIndex((s) => s.video_id === curVid);
  const nextCandidate = filteredSongs[curIdx + 1]?.video_id || filteredSongs[0]?.video_id;
  await toggleSingleApprove(curVid, true);
  if (nextCandidate && nextCandidate !== curVid) {
    startPreviewSong(nextCandidate);
  }
}

async function deleteCurrentPreviewAndNext() {
  if (!previewSong) return;
  const curVid = previewSong.video_id;
  const ok = await (window.uiConfirm
    ? window.uiConfirm(`Xóa vĩnh viễn "${previewSong.title}" khỏi máy và Hugging Face?`, { title: "🗑️ Xác nhận xóa", okText: "Xóa vĩnh viễn", danger: true })
    : Promise.resolve(confirm(`Xóa vĩnh viễn "${previewSong.title}" khỏi máy và Hugging Face?`)));
  if (!ok) return;
  const curIdx = filteredSongs.findIndex((s) => s.video_id === curVid);
  const nextCandidate = filteredSongs[curIdx + 1]?.video_id || filteredSongs[curIdx - 1]?.video_id || "";
  try {
    const res = await fetch("/api/admin/batch-delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ video_ids: [curVid] }),
    });
    if (!res.ok) throw new Error("Xóa thất bại");
    allSongs = allSongs.filter((s) => s.video_id !== curVid);
    selectedIds.delete(curVid);
    _recomputeLocalStats();
    renderTable();
    showToast(`🗑️ Đã xóa "${previewSong.title}"`);
    if (nextCandidate) startPreviewSong(nextCandidate);
    else closePreviewDock();
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

dockInst.addEventListener("timeupdate", () => {
  const cur = dockInst.currentTime || 0;
  const dur = dockInst.duration || previewSong?.duration || 0;
  const seek = document.getElementById("dock-seek");
  if (seek && dur > 0) {
    seek.max = String(dur);
    seek.value = String(cur);
  }
  document.getElementById("dock-cur").textContent = fmtDur(cur);
  document.getElementById("dock-dur").textContent = fmtDur(dur);

  if (previewVocalOn && dockVoc.src && !dockInst.paused && Math.abs(dockVoc.currentTime - cur) > 0.25) {
    dockVoc.currentTime = cur;
  }

  if (previewLines.length) {
    let activeLine = previewLines[0].text;
    for (let i = 0; i < previewLines.length; i++) {
      if (previewLines[i].t <= cur + 0.15) activeLine = previewLines[i].text;
      else break;
    }
    const lEl = document.getElementById("dock-lyric");
    if (lEl && lEl.textContent !== `♪ ${activeLine}`) lEl.textContent = `♪ ${activeLine}`;
  }
});
dockInst.addEventListener("play", updateDockPlayBtn);
dockInst.addEventListener("pause", updateDockPlayBtn);

// ================= QUICK LYRICS & ROMAJI INSPECT MODAL =================
async function openInspectModal(vid) {
  try {
    const res = await fetch(`/api/admin/song/${encodeURIComponent(vid)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Không tải được chi tiết bài.");
    inspectSongData = data;
    document.getElementById("ins-title").textContent = `📝 ${data.title || vid} — ${data.artist || ""}`;
    document.getElementById("ins-lyrics").value = data.ttml || data.lrc || "";
    const romLines = Array.isArray(data.roman_lines) ? data.roman_lines : [];
    document.getElementById("ins-romaji").value = romLines.join("\n");
    const st = document.getElementById("ins-status");
    st.textContent = `Nguồn Romaji: ${data.roman_source || "chưa có"} (${romLines.length} dòng) • Offset: ${data.offset_ms || 0}ms • Pitch: ${data.pitch || 0}`;
    document.getElementById("inspect-modal").classList.add("open");
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

function closeInspectModal() {
  document.getElementById("inspect-modal").classList.remove("open");
  inspectSongData = null;
}

async function openSongInPlayer(videoId) {
  const vid = String(videoId || "").trim();
  if (!vid) return;
  const inv = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke;
  if (window.__KARAOKE_TAURI__ && typeof inv === "function") {
    try {
      await inv("play_in_main_window", { videoId: vid });
      return;
    } catch (err) {
      console.warn("[play_in_main_window fallback]", err);
    }
  }
  const url = `/?play=${encodeURIComponent(vid)}`;
  if (window.__KARAOKE_TAURI__) window.location.href = url;
  else window.open(url, "_blank");
}

function inspectOpenInPlayer() {
  if (!inspectSongData) return;
  openSongInPlayer(inspectSongData.video_id);
}

async function inspectRefetchLyrics(force = false) {
  if (!inspectSongData) return;
  const btn = document.getElementById("btn-ins-refetch");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang tìm..."; }
  try {
    const res = await fetch(`/api/lyrics/${encodeURIComponent(inspectSongData.video_id)}/refetch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: inspectSongData.title || "", artist: inspectSongData.artist || "", force }),
    });
    const d = await res.json();
    if (res.status === 409) {
      const okForce = await (window.uiConfirm ? window.uiConfirm(d.message, { title: "⚠️ Ghi đè lời bài hát?" }) : Promise.resolve(confirm(d.message)));
      if (okForce) return await inspectRefetchLyrics(true);
      document.getElementById("ins-status").textContent = "⏸️ Đã giữ bản lời Word-by-Word hiện tại.";
      return;
    }
    if (!res.ok) throw new Error(d.detail || "Không tìm thấy lời online.");
    inspectSongData = d.data;
    document.getElementById("ins-lyrics").value = d.data.ttml || d.data.lrc || "";
    document.getElementById("ins-romaji").value = (d.data.roman_lines || []).join("\n");
    document.getElementById("ins-status").textContent = `✅ Tìm thấy từ ${d.source} (${d.is_word ? "Word-by-Word" : "Line-by-Line"})`;
    showToast(`✅ Đã cập nhật lời từ ${d.source}!`);
    await loadAdminLibrary();
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🔍 Tìm lời online"; }
  }
}

async function inspectFetchRomaji() {
  if (!inspectSongData) return;
  const btn = document.getElementById("btn-ins-romaji");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang lấy Romaji..."; }
  try {
    const res = await fetch(`/api/song/${encodeURIComponent(inspectSongData.video_id)}/romanize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "fetch_online" }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không thể lấy Romaji.");
    inspectSongData = d.data;
    document.getElementById("ins-romaji").value = (d.data.roman_lines || []).join("\n");
    const pct = Math.round((Number(d.matched_rate) || 0) * 100);
    document.getElementById("ins-status").textContent = `🌐 Nguồn: ${d.roman_source || "none"} (khớp ${pct}%, ${d.count || 0} dòng)`;
    showToast(`🌐 Đã lấy Romaji (${d.roman_source || "trống"})!`);
    await loadAdminLibrary();
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🌐 Lấy Romaji chuẩn (Lyrical Nonsense)"; }
  }
}

async function inspectSaveAll() {
  if (!inspectSongData) return;
  const vid = inspectSongData.video_id;
  const lyrVal = document.getElementById("ins-lyrics").value.trim();
  const romRaw = document.getElementById("ins-romaji").value.replace(/\r\n/g, "\n");
  const isTtml = lyrVal.includes("<tt") || lyrVal.includes("<p ");
  try {
    const r1 = await fetch(`/api/lyrics/${encodeURIComponent(vid)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(isTtml ? { ttml: lyrVal, lrc: "" } : { lrc: lyrVal, ttml: "" }),
    });
    if (!r1.ok) throw new Error("Lỗi lưu lời bài hát.");

    if (romRaw.trim()) {
      const r2 = await fetch(`/api/song/${encodeURIComponent(vid)}/romanize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "save", roman_lines: romRaw.split("\n") }),
      });
      if (!r2.ok) throw new Error("Lỗi lưu Romaji.");
    }
    showToast("💾 Đã lưu Lời & Romaji (đồng bộ Cloud)!");
    closeInspectModal();
    await loadAdminLibrary();
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

// ================= EXPORT CSV =================
function exportLibraryCsv() {
  const cols = ["video_id", "title", "artist", "category", "duration", "karaoke_mode", "lyrics_type", "roman_source", "rap_count", "approved", "play_count", "size_mb", "duplicate_group"];
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [cols.join(",")];
  for (const s of filteredSongs) {
    lines.push(cols.map((c) => esc(s[c])).join(","));
  }
  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `karaoke_library_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`📥 Đã xuất ${filteredSongs.length} bài ra file CSV!`);
}

// Khởi động
loadAdminLibrary();
