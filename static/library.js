/* Karaoke Studio — Library panel module (split from app.js) */
"use strict";

let _libraryFetchPromise = null;

// Share one in-flight request; callers after it settles fetch fresh data.
function fetchLibraryCached() {
  if (_libraryFetchPromise) return _libraryFetchPromise;
  const promise = fetch("/api/library")
    .then(async (res) => {
      const data = window.safeJson ? await window.safeJson(res) : await res.json();
      if (!res.ok) throw new Error(data.detail || `Không tải được thư viện (HTTP ${res.status})`);
      return data;
    })
    .then((data) => data.songs || [])
    .finally(() => {
      if (_libraryFetchPromise === promise) _libraryFetchPromise = null;
    });
  _libraryFetchPromise = promise;
  return promise;
}

function invalidateLibraryCache() {
  _libraryFetchPromise = null;
}

async function fetchLibraryPage({ limit = 80, offset = 0, q = "", category = "all" } = {}) {
  const params = new URLSearchParams();
  params.set("limit", String(limit));
  params.set("offset", String(offset));
  if (q) params.set("q", q);
  if (category && category !== "all") params.set("category", category);
  const res = await fetch(`/api/library?${params.toString()}`);
  const data = window.safeJson ? await window.safeJson(res) : await res.json();
  if (!res.ok) throw new Error(data.detail || `Không tải được trang thư viện (HTTP ${res.status})`);
  return data;
}

// ================= LIBRARY =================

function toggleLibraryFavFilter() {
  libraryFavOnly = !libraryFavOnly;
  document.getElementById("btn-lib-fav")?.classList.toggle("active", libraryFavOnly);
  renderLibraryList();
}

async function toggleFavoriteSong(vid) {
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(vid)}/favorite`, { method: "POST" });
    if (!res.ok) return;
    const data = await res.json();
    const song = libraryCache.find(s => s.video_id === vid);
    if (song) song.favorite = Boolean(data.favorite);
    invalidateLibraryCache();
    renderLibraryList();
    window.syncNowPlayingFavBtn?.();
    showToast(data.favorite ? "❤️ Đã thêm vào Yêu thích" : "🤍 Đã bỏ Yêu thích");
  } catch (_) {}
}

async function playAllFavorites() {
  const favs = libraryCache.filter(s => s.favorite);
  if (!favs.length) {
    showToast("⚠️ Chưa có bài nào được đánh dấu ❤️ Yêu thích.");
    return;
  }
  closePanel();
  for (let i = 0; i < favs.length; i++) {
    try {
      const st = await (await fetch(`/api/status/${encodeURIComponent(favs[i].video_id)}`)).json();
      if (st.data) {
        enqueueSong({
          video_id: favs[i].video_id,
          title: st.data.title,
          artist: st.data.artist,
          thumbnail: `/api/thumb/${favs[i].video_id}`,
          data: st.data,
        }, i === 0);
      }
    } catch (_) {}
  }
  showToast(`❤️ Đã nạp ${favs.length} bài tủ vào hàng chờ!`);
}

async function openLibrary(toggleIfOpen = false) {
  const panel = document.getElementById("side-panel");
  if (toggleIfOpen && panel?.classList.contains("open") && currentPanelMode === "library") {
    closePanel();
    return;
  }
  const switchingTab = Boolean(panel?.classList.contains("open") && currentPanelMode !== "library");
  currentPanelMode = "library";
  document.getElementById("panel-filter").style.display = "block";
  document.getElementById("library-filter-input").value = "";
  showPanel("📚 Quản lý thư viện", "library", switchingTab);
  const list = document.getElementById("panel-list");
  const hadCache = Array.isArray(libraryCache) && libraryCache.length > 0;
  if (!hadCache) {
    list.innerHTML = "<div style='padding:12px;color:var(--muted)'>Đang tải thư viện...</div>";
    // Fast first paint: fetch only the first 80 rows from the paged endpoint while full cache loads in background
    fetchLibraryPage({ limit: _LIBRARY_CHUNK_SIZE, offset: 0, category: activeLibraryCategory })
      .then((pageData) => {
        if (currentPanelMode !== "library" || (Array.isArray(libraryCache) && libraryCache.length > 0)) return;
        const firstSongs = pageData.songs || [];
        if (!firstSongs.length) return;
        const total = Number(pageData.total) || firstSongs.length;
        document.getElementById("panel-title").textContent = `📚 Thư viện (${total} bài)`;
        list.innerHTML = "";
        const frag = document.createDocumentFragment();
        firstSongs.forEach((s, i) => frag.appendChild(_renderLibraryRow(s, i, true)));
        list.appendChild(frag);
      })
      .catch(() => {});
  }
  try {
    const [songs, plRes] = await Promise.all([
      fetchLibraryCached(),
      fetch("/api/playlists").catch(() => null),
    ]);
    libraryCache = songs;
    if (plRes && plRes.ok) {
      const plData = await plRes.json();
      playlistsCache = plData.playlists || [];
      playHistoryCache = plData.history || [];
    }
    document.getElementById("panel-title").textContent = `📚 Thư viện (${libraryCache.length} bài)`;
    updateHomeLibraryBadge(libraryCache.length);
    renderLibraryCategoryBar();
    renderPlaylistTabs();
    renderLibraryList(true);
  } catch (e) {
    list.innerHTML = `<div style="padding:12px;color:#fca5a5">Lỗi: ${escapeHtml(e.message)}</div>`;
  }
}

async function syncLibraryWithCloud() {
  const btn = document.getElementById("btn-lib-sync-cloud");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "⏳ Đang đồng bộ...";
  }
  try {
    const res = await fetch("/api/cloud/sync", { method: "POST" });
    const d = await res.json();
    if (d.skipped && d.reason === "already_syncing") {
      showToast("⏳ Đang đồng bộ với Hugging Face, đợi xíu nhé...");
    } else if (d.skipped) {
      showToast("ℹ️ Chưa cấu hình kho Hugging Face (.env).");
    } else if (d.ok) {
      const added = d.updated_meta || 0;
      const rem = d.removed || 0;
      showToast(`☁️ Đã đồng bộ ${d.songs || 0} bài từ Hugging Face${added ? ` (+${added} cập nhật)` : ""}${rem ? ` (-${rem} đã xóa)` : ""}!`);
      invalidateLibraryCache();
      await openLibrary(false);
    } else {
      showToast(`⚠️ Lỗi đồng bộ Cloud: ${d.error || "Không rõ"}`);
    }
  } catch (e) {
    showToast(`⚠️ Lỗi đồng bộ Cloud: ${e.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "☁️ Đồng bộ";
    }
  }
}

function _sortTitleKey(title) {
  return String(title || "").replace(/^[\s'"`‘’“”.…\-–—()\[\]]+/, "").trim();
}

let activeLibraryCategory = "all";
const _LIBRARY_CHUNK_SIZE = 80;
const _libTitleCollator = new Intl.Collator("vi", { sensitivity: "base", numeric: true });
const _libSearchCache = new WeakMap();
let _libraryFilterTimer = null;
let _libraryRenderState = { token: 0, items: [], nextIndex: 0, animate: false, list: null };
const _LIB_CAT_META = [
  { id: "all", label: "🌐 Tất cả" },
  { id: "vi", label: "🇻🇳 Việt" },
  { id: "en", label: "🌍 Âu Mỹ" },
  { id: "kr", label: "🇰🇷 Hàn" },
  { id: "jp", label: "🇯🇵 Nhật" },
  { id: "cn", label: "🇨🇳 Trung" },
];

function renderLibraryCategoryBar() {
  const bar = document.getElementById("library-cat-bar");
  if (!bar) return;
  const counts = { all: libraryCache.length, vi: 0, en: 0, kr: 0, jp: 0, cn: 0 };
  for (const s of libraryCache) {
    const c = s.category || "en";
    if (counts[c] != null) counts[c]++;
  }
  bar.innerHTML = "";
  for (const meta of _LIB_CAT_META) {
    if (meta.id !== "all" && counts[meta.id] === 0) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pl-tab" + (activeLibraryCategory === meta.id ? " active" : "");
    btn.textContent = `${meta.label} (${counts[meta.id]})`;
    btn.onclick = () => {
      activeLibraryCategory = meta.id;
      renderLibraryCategoryBar();
      renderLibraryList(false);
    };
    bar.appendChild(btn);
  }
}

function _normSearchVi(str) {
  return String(str || "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function _getLibrarySearchInfo(song) {
  const title = String(song.title || "");
  const artist = String(song.artist || "");
  let info = _libSearchCache.get(song);
  if (!info || info.title !== title || info.artist !== artist) {
    info = {
      title,
      artist,
      normTitle: _normSearchVi(title),
      normArtist: _normSearchVi(artist),
      sortKey: _sortTitleKey(title),
    };
    _libSearchCache.set(song, info);
  }
  return info;
}

function onLibraryFilterInput() {
  clearTimeout(_libraryFilterTimer);
  _libraryFilterTimer = setTimeout(() => {
    _libraryFilterTimer = null;
    renderLibraryList(false);
  }, 120);
}

function _ensureLibraryScrollHandler() {
  const list = document.getElementById("panel-list");
  if (!list || list.dataset.libScrollBound === "1") return;
  list.dataset.libScrollBound = "1";
  list.addEventListener("scroll", () => {
    if (currentPanelMode !== "library") return;
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 260) {
      appendLibraryChunk();
    }
  }, { passive: true });
}

function _renderLibraryRow(s, idx, animate) {
  const div = document.createElement("div");
  div.className = (animate && idx < 12) ? "song-item stagger-in" : "song-item";
  if (animate && idx < 12) div.style.animationDelay = `${idx * 20}ms`;
  const vid = escapeHtml(s.video_id);
  const modeTag = s.karaoke_mode === "official_inst"
    ? `<span class="mode-tag official">💿 Official Inst</span>`
    : s.karaoke_mode === "instrumental"
      ? `<span class="mode-tag inst">🎹 Thuần Inst</span>`
      : s.karaoke_mode === "backing"
        ? `<span class="mode-tag back">🎤 Có bè</span>`
        : `<span class="mode-tag legacy">🏷️ Chưa gắn</span>`;
  const unrevTag = (!cloudModeActive && !s.approved)
    ? `<span class="mode-tag unreviewed">🆕 Chưa duyệt</span>`
    : "";
  const vocalTag = s.has_vocals ? " • Stems" : "";
  const pitchTag = s.pitch ? ` • Tone ${s.pitch > 0 ? "+" + s.pitch : s.pitch}` : "";
  const missingTag = s.missing && s.missing.length ? ` • ⚠️ Thiếu: ${escapeHtml(s.missing.join(", "))}` : "";
  const pcAdminBtns = cloudModeActive
    ? ""
    : `
      <button class="icon-btn" title="Tách beat lại" data-act="resep">🔄</button>
      <button class="icon-btn" title="Sửa tên/ca sĩ" data-act="edit">✏️</button>
      <button class="icon-btn danger" title="Xóa bài khỏi máy" data-act="del">🗑️</button>
    `;
  const thumbVer = Math.floor(Number(s.updated_at) || 0);
  const thumbSrc = `/api/thumb/${vid}${thumbVer > 0 ? `?v=${thumbVer}` : ""}`;
  div.innerHTML = `
    <img src="${thumbSrc}" alt="" loading="lazy" decoding="async" width="44" height="44" onerror="this.style.display='none'" />
    <div class="song-meta">
      <div class="song-title">${escapeHtml(s.title)}</div>
      <div class="song-sub">${unrevTag}${modeTag}${escapeHtml(s.artist || "YouTube")} • ${s.has_lyrics ? "Có lời" : "Chưa có lời"}${vocalTag}${pitchTag}${missingTag}</div>
    </div>
    <div class="song-actions">
      <button class="icon-btn primary" title="Hát ngay" data-act="play">▶</button>
      <button class="icon-btn" title="Thêm vào hàng chờ" data-act="queue">+</button>
      <button class="icon-btn" title="Thêm vào Playlist" data-act="pl">📂</button>
      ${pcAdminBtns}
    </div>
  `;
  div.querySelector('[data-act="play"]').onclick = () => playLibrarySong(s.video_id);
  div.querySelector('[data-act="queue"]').onclick = () => queueLibrarySong(s.video_id);
  div.querySelector('[data-act="pl"]').onclick = () => openPlaylistPicker(s.video_id, s.title);
  const resepBtn = div.querySelector('[data-act="resep"]');
  if (resepBtn) resepBtn.onclick = () => reseparateLibrarySong(s.video_id, s.title);
  const editBtn = div.querySelector('[data-act="edit"]');
  if (editBtn) editBtn.onclick = () => editLibrarySong(s.video_id);
  const delBtn = div.querySelector('[data-act="del"]');
  if (delBtn) delBtn.onclick = () => deleteLibrarySong(s.video_id);
  return div;
}

function appendLibraryChunk() {
  const st = _libraryRenderState;
  const list = st.list;
  if (!list || st.nextIndex >= st.items.length) return;
  if (currentPanelMode !== "library") return;
  const end = Math.min(st.nextIndex + _LIBRARY_CHUNK_SIZE, st.items.length);
  const frag = document.createDocumentFragment();
  const firstChunk = st.nextIndex === 0;
  const animate = st.animate && firstChunk;
  for (let i = st.nextIndex; i < end; i++) {
    frag.appendChild(_renderLibraryRow(st.items[i], i, animate));
  }
  st.nextIndex = end;
  if (st.nextIndex < st.items.length) {
    const more = document.createElement("div");
    more.className = "library-load-more";
    more.textContent = `Đang hiển thị ${st.nextIndex}/${st.items.length} bài — cuộn để xem thêm`;
    frag.appendChild(more);
  }
  const oldMore = list.querySelector(".library-load-more");
  if (oldMore) oldMore.remove();
  list.appendChild(frag);
}

let _libExploreCache = { ts: 0, items: null };
let _libExplorePromise = null;

function _fetchLibraryExploreItems(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && _libExploreCache.items && now - _libExploreCache.ts < 600000) {
    return Promise.resolve(_libExploreCache.items);
  }
  if (!forceRefresh && _libExplorePromise) return _libExplorePromise;
  _libExplorePromise = fetch(`/api/explore?category=trending&refresh=${forceRefresh ? "1" : "0"}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      const items = Array.isArray(d?.items) ? d.items.slice(0, 12) : [];
      _libExploreCache = { ts: Date.now(), items };
      return items;
    })
    .catch(() => [])
    .finally(() => { _libExplorePromise = null; });
  return _libExplorePromise;
}

function _mountLibraryExploreStrip(list, renderToken) {
  const sec = document.createElement("div");
  sec.className = "lib-explore-strip";
  sec.innerHTML = `
    <div class="lib-explore-head">
      <span>✨ Gợi ý hôm nay</span>
      <button type="button" class="lib-explore-refresh" title="Làm mới gợi ý">↻</button>
    </div>
    <div class="lib-explore-rail"><div class="lib-explore-loading">Đang tải gợi ý...</div></div>
  `;
  const rail = sec.querySelector(".lib-explore-rail");
  const refreshBtn = sec.querySelector(".lib-explore-refresh");

  const paint = (items) => {
    if (_libraryRenderState.token !== renderToken) return;
    if (!items || !items.length) {
      sec.remove();
      return;
    }
    rail.innerHTML = "";
    items.forEach((item) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "lib-explore-card";
      const cachedVid = item.cached_video_id || (item.is_cached ? item.video_id : "");
      card.innerHTML = `
        <div class="lec-thumb">
          <img src="${escapeHtml(item.thumbnail || "")}" alt="" loading="lazy" />
          ${cachedVid ? `<span class="lec-badge">✅ Sẵn</span>` : ""}
        </div>
        <div class="lec-title">${escapeHtml(item.title || "")}</div>
        <div class="lec-artist">${escapeHtml(item.artist || "YouTube Music")}</div>
      `;
      card.onclick = async () => {
        if (cachedVid) {
          playLibrarySong(cachedVid);
          return;
        }
        closePanel();
        if (typeof selectSearchResult === "function") {
          selectSearchResult({
            video_id: item.video_id,
            url: item.url || `https://www.youtube.com/watch?v=${item.video_id}`,
            title: item.title,
            artist: item.artist || "YouTube Music",
            thumbnail: item.thumbnail || "",
          });
        }
      };
      rail.appendChild(card);
    });
  };

  if (refreshBtn) {
    refreshBtn.onclick = () => {
      rail.innerHTML = `<div class="lib-explore-loading">Đang làm mới...</div>`;
      _fetchLibraryExploreItems(true).then(paint);
    };
  }

  list.appendChild(sec);
  _fetchLibraryExploreItems(false).then(paint);
}

function renderLibraryList(animate = false) {
  if (_libraryFilterTimer) {
    clearTimeout(_libraryFilterTimer);
    _libraryFilterTimer = null;
  }
  const q = _normSearchVi(document.getElementById("library-filter-input").value || "");
  const list = document.getElementById("panel-list");
  _libraryRenderState.token++;
  const renderToken = _libraryRenderState.token;
  _libraryRenderState = { token: renderToken, items: [], nextIndex: 0, animate: false, list };
  list.innerHTML = "";
  list.scrollTop = 0;

  if (activeLibraryView === "all" && activeLibraryCategory === "all" && !q) {
    _mountLibraryExploreStrip(list, renderToken);
  }

  let baseSongs = libraryCache;
  let preserveOrder = false;
  if (activeLibraryView === "unreviewed" && !cloudModeActive) {
    baseSongs = libraryCache.filter(s => !s.approved);
  } else if (activeLibraryView === "recent") {
    const byId = new Map(libraryCache.map(s => [s.video_id, s]));
    baseSongs = playHistoryCache.map(h => byId.get(h.video_id)).filter(Boolean);
    preserveOrder = true;
  } else if (activeLibraryView.startsWith("pl:")) {
    const pid = activeLibraryView.slice(3);
    const pl = playlistsCache.find(p => p.id === pid);
    const idSet = new Set(pl?.songs || []);
    baseSongs = libraryCache.filter(s => idSet.has(s.video_id));
  }

  if (activeLibraryCategory !== "all") {
    baseSongs = baseSongs.filter(s => (s.category || "en") === activeLibraryCategory);
  }

  let filtered = q
    ? baseSongs.filter(s => {
      const info = _getLibrarySearchInfo(s);
      return info.normTitle.includes(q) || info.normArtist.includes(q);
    })
    : baseSongs.slice();
  if (!preserveOrder) {
    filtered = filtered.sort((a, b) =>
      _libTitleCollator.compare(_getLibrarySearchInfo(a).sortKey, _getLibrarySearchInfo(b).sortKey)
    );
  }
  if (!filtered.length) {
    const emptyMsg = activeLibraryView === "unreviewed"
      ? "✅ Tuyệt vời! Tất cả bài hát trong thư viện đều đã được duyệt."
      : activeLibraryView === "recent"
        ? "Chưa có lịch sử hát gần đây."
        : activeLibraryView.startsWith("pl:")
          ? "Playlist này chưa có bài nào — bấm nút 📂 trên bài hát để thêm nhé!"
          : "Không có bài hát nào khớp.";
    const emptyEl = document.createElement("div");
    emptyEl.style.cssText = "padding:12px;color:var(--muted)";
    emptyEl.textContent = emptyMsg;
    list.appendChild(emptyEl);
    return;
  }
  _libraryRenderState.items = filtered;
  _libraryRenderState.animate = animate;
  _ensureLibraryScrollHandler();
  appendLibraryChunk();
}

async function playLibrarySong(vid) {
  closePanel();
  const st = await (await fetch(`/api/status/${encodeURIComponent(vid)}`)).json();
  if (st.data) loadSong(st.data);
}

async function queueLibrarySong(vid) {
  const st = await (await fetch(`/api/status/${encodeURIComponent(vid)}`)).json();
  if (st.data) {
    enqueueSong({
      video_id: vid,
      title: st.data.title,
      artist: st.data.artist,
      thumbnail: `/api/thumb/${vid}`,
      data: st.data,
    }, false);
  }
}

async function reseparateLibrarySong(vid, title) {
  const ok = await (window.uiConfirm
    ? window.uiConfirm(`Tách beat lại bài "${title || vid}" bằng engine hiện tại?`, { title: "🔄 Tách beat lại" })
    : Promise.resolve(confirm(`Tách beat lại bài "${title || vid}" bằng engine hiện tại?`)));
  if (!ok) return;
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(vid)}/reseparate`, { method: "POST" });
    if (!res.ok) throw new Error((await res.json()).detail || "Không thể tách lại");
    showToast(`🔄 Bắt đầu tách beat lại cho "${title || vid}"...`);
    const tracker = { title: title || vid, message: "Đang tách beat lại...", queueInfo: null };
    renderStatusBanner(tracker);
    const outcome = await pollJobStatus(vid, tracker);
    renderStatusBanner(null);
    if (outcome.ok) {
      showToast(`✅ Đã tách lại xong "${title || vid}"!`);
      invalidateLibraryCache();
      if (currentSong && currentSong.video_id === vid) loadSong(outcome.data);
      if (currentPanelMode === "library") openLibrary();
    } else {
      showToast(`❌ Lỗi tách lại: ${outcome.message}`);
    }
  } catch (e) {
    renderStatusBanner(null);
    showToast("❌ " + e.message);
  }
}

async function auditLibraryMissing() {
  try {
    const res = await fetch("/api/library/audit");
    const data = await res.json();
    libraryCache = data.songs || [];
    invalidateLibraryCache();
    renderLibraryList();
    const inc = data.incomplete_count || 0;
    showToast(inc ? `⚠️ Phát hiện ${inc} bài đang thiếu file.` : "✅ Tất cả bài trong thư viện đều đủ file chuẩn.");
  } catch (e) {
    showToast("❌ Lỗi kiểm tra thư viện: " + e.message);
  }
}

function triggerImportAudio() {
  document.getElementById("import-audio-input")?.click();
}

async function handleImportAudioFile(ev) {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const titleInput = await (window.uiPrompt
    ? window.uiPrompt("Tên bài hát:", file.name.replace(/\.[^.]+$/, ""), { title: "📥 Import nhạc" })
    : Promise.resolve(prompt("Tên bài hát:", file.name.replace(/\.[^.]+$/, ""))));
  if (titleInput === null) { ev.target.value = ""; return; }
  const artistInput = await (window.uiPrompt
    ? window.uiPrompt("Ca sĩ / Nghệ sĩ:", "Imported", { title: "📥 Import nhạc" })
    : Promise.resolve(prompt("Ca sĩ / Nghệ sĩ:", "Imported")));
  if (artistInput === null) { ev.target.value = ""; return; }
  const separateNow = await (window.uiConfirm
    ? window.uiConfirm("Tách beat bằng AI (Colab/MVSep) ngay cho bài này?\n(Chọn Hủy nếu đây đã là file beat hoặc chỉ lưu gốc)", { title: "📥 Tách beat AI?", okText: "Tách beat AI", cancelText: "Chỉ lưu beat" })
    : Promise.resolve(confirm("Tách beat bằng AI (Colab/MVSep) ngay cho bài này?\n(Chọn Cancel nếu đây đã là file beat hoặc chỉ lưu gốc)")));
  const useAsInst = !separateNow;

  const fd = new FormData();
  fd.append("file", file);
  fd.append("title", titleInput);
  fd.append("artist", artistInput);
  fd.append("use_as_instrumental", useAsInst ? "true" : "false");
  fd.append("separate_now", separateNow ? "true" : "false");

  try {
    const res = await fetch("/api/library/import", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Import thất bại");
    showToast(`📥 Đã import "${data.data?.title || file.name}"`);
    invalidateLibraryCache();
    await openLibrary();

    if (separateNow && data.video_id) {
      const tracker = { title: data.data?.title || file.name, message: "Đang tách beat file vừa import...", queueInfo: null };
      renderStatusBanner(tracker);
      const outcome = await pollJobStatus(data.video_id, tracker);
      renderStatusBanner(null);
      if (outcome.ok) {
        showToast(`✅ Đã tách beat xong cho "${tracker.title}"!`);
        if (currentPanelMode === "library") openLibrary();
      } else {
        showToast(`❌ Lỗi tách beat: ${outcome.message}`);
      }
    }
  } catch (e) {
    renderStatusBanner(null);
    showToast("❌ Lỗi import: " + e.message);
  } finally {
    ev.target.value = "";
  }
}

async function normalizeLibraryAll() {
  try {
    const res = await fetch("/api/library/normalize", { method: "POST" });
    if (!res.ok) throw new Error("Chuẩn hoá hàng loạt thất bại");
    const data = await res.json();
    showToast(`🧹 Đã chuẩn hoá ${data.count || 0} bài (dọn file thừa)`);
    invalidateLibraryCache();
    await openLibrary();
  } catch (e) {
    showToast("❌ Lỗi chuẩn hoá: " + e.message);
  }
}

async function editLibrarySong(vid) {
  const song = libraryCache.find(s => s.video_id === vid);
  if (!song) return;
  const newTitle = await (window.uiPrompt
    ? window.uiPrompt("Tên bài hát mới:", song.title || "", { title: "✏️ Sửa thông tin bài hát" })
    : Promise.resolve(prompt("Tên bài hát mới:", song.title || "")));
  if (newTitle === null) return;
  const newArtist = await (window.uiPrompt
    ? window.uiPrompt("Tên ca sĩ mới:", song.artist || "", { title: "✏️ Sửa thông tin bài hát" })
    : Promise.resolve(prompt("Tên ca sĩ mới:", song.artist || "")));
  if (newArtist === null) return;
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(vid)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: newTitle, artist: newArtist }),
    });
    if (!res.ok) throw new Error("Không thể cập nhật");
    song.title = newTitle.trim() || song.title;
    song.artist = newArtist.trim() || song.artist;
    invalidateLibraryCache();
    renderLibraryList();
    showToast("✅ Đã cập nhật thông tin bài hát");
  } catch (e) { showToast("❌ Lỗi: " + e.message); }
}

async function deleteLibrarySong(vid) {
  const song = libraryCache.find(s => s.video_id === vid);
  const ok = await (window.uiConfirm
    ? window.uiConfirm(`Xóa vĩnh viễn bài "${song?.title || vid}" khỏi máy?`, { title: "🗑️ Xác nhận xóa", okText: "Xóa vĩnh viễn", danger: true })
    : Promise.resolve(confirm(`Xóa vĩnh viễn bài "${song?.title || vid}" khỏi máy?`)));
  if (!ok) return;
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(vid)}`, { method: "DELETE" });
    if (!res.ok) throw new Error("Không thể xóa bài");
    libraryCache = libraryCache.filter(s => s.video_id !== vid);
    invalidateLibraryCache();
    renderLibraryList();
    showToast("🗑️ Đã xóa bài hát khỏi thư viện");
  } catch (e) { showToast("❌ Lỗi: " + e.message); }
}

function _syncPanelTabButtons(mode) {
  document.getElementById("btn-library")?.classList.toggle("active", mode === "library");
  document.getElementById("btn-queue")?.classList.toggle("active", mode === "queue");
}

function showPanel(title, mode = currentPanelMode, switchingTab = false) {
  window.AnchoredPopover?.closeOthers("side-panel");
  document.getElementById("panel-title").textContent = title;
  const panel = document.getElementById("side-panel");
  if (panel) {
    const triggers = mode === "queue" ? ["btn-queue", "mnav-queue"] : ["btn-library", "mnav-library"];
    const alreadyOpen = panel.classList.contains("open");
    if (window.AnchoredPopover && !document.body.classList.contains("ui-phone")) {
      window.AnchoredPopover.anchor(panel, triggers, {
        width: Math.min(460, window.innerWidth - 28),
        gap: 10,
        skipReplay: alreadyOpen,
      });
    }
    panel.classList.add("open");
  }
  _syncPanelTabButtons(mode);
  if (switchingTab) {
    const list = document.getElementById("panel-list");
    if (list) {
      list.classList.remove("panel-content-swap");
      void list.offsetWidth;
      list.classList.add("panel-content-swap");
    }
  }
}

function closePanel() {
  document.getElementById("side-panel")?.classList.remove("open", "pop-opening");
  _syncPanelTabButtons("");
}

