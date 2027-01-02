/* =====================================================================
   Zunni Music Web App v0.5.5.2
   High-end responsive port for Desktop, Tablet & Mobile
   Uses Cloudflare Worker Cloud Gateway + AMLL Word-by-Word Lyrics
   ===================================================================== */
(function () {
  "use strict";

  const DEFAULT_GATEWAY = "https://karaoke-media-gateway.karaohyeah.workers.dev";
  const STORE_KEY = "zunni_web_store_v1";
  const PREFS_KEY = "zunni_web_prefs_v1";
  const DETAIL_TTL_MS = 4 * 60 * 1000;
  const DETAIL_MAX_ENTRIES = 20;
  const COOLDOWN_MAX = 60;
  const CHUNK_SIZE = 80;

  // -------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------
  const state = {
    apiBase: detectInitialApiBase(),
    songs: [],
    songById: new Map(),
    playableIds: new Set(),
    formatsMap: {},
    featuredPlaylists: [],
    featuredSectionTitle: "Playlist nổi bật",
    artistsIndex: new Map(), // canonical -> { name, songs[], albums Set }
    albumsIndex: new Map(),  // key -> { key, title, artist, songs[], year, coverVid }
    bootLoaded: false,
    bootError: null,

    // Navigation
    navHistory: [],
    navIndex: -1,
    currentRoute: { name: "home", params: {} },
    searchQuery: "",
    searchFilter: "all",
    libraryTab: "playlists",
    allSongsRendered: CHUNK_SIZE,

    // Drawer / Overlay
    drawerOpen: false,
    drawerTab: "queue",
    npOpen: false,
    npMobileMode: "player",
    npRightTab: "lyrics",

    // Audio Engine (dual-deck)
    activeDeck: 0, // 0 = A, 1 = B
    useYtIframe: false,
    currentSong: null,
    currentDetail: null,
    currentYtmUrl: "",
    aiSepRunningVid: "",
    aiSepProgressText: "",
    isPlaying: false,
    isBuffering: false,
    isCrossfading: false,
    crossfadeTriggeredFor: null,
    playbackContext: "generic", // 'album' | 'playlist' | 'radio' | 'search' | 'generic'
    instrumentalMode: false,
    showRoman: false,
    shuffle: false,
    repeatMode: "off", // 'off' | 'all' | 'one'
    volume: 1,
    vocalVolume: 0,
    playSeq: 0,
    muted: false,
    queue: [],
    historyPlayed: [],
    cooldownIds: [],
    lastStableCheckVid: null,
    stableSeconds: 0,
    prefetchAbort: null,
    prefetchedVids: new Set(),

    // Lyrics
    lyricsLines: [], // { start, end, text, roman, words: [{start, end, text}] }
    amllRawLines: [],
    lyricsHasSync: false,
    lyricsRawPlain: "",
    lyricsSource: "",
    lyricsLoading: false,
    lyricsOffsetMs: 0,
    ytmTrending: [],
    ytmTrendingSource: "",
    ytmTrendingLoading: false,
    ytmTrendingAt: 0,
    activeLyricIdx: -1,
    lyricsUserScrollUntil: 0,
    lyricsRafId: 0,

    // Sleep Timer
    sleepEndTime: 0,
    sleepEndOfTrack: false,
    sleepTimerInterval: 0,

    // BG Art crossfade layer
    bgLayerIdx: 0,
    lastArtVid: "",

    // Personal Library Store (localStorage)
    store: loadJson(STORE_KEY, {
      favorites: [],
      savedAlbums: [],
      followedArtists: [],
      playlists: [], // { id, name, description, songIds[], isFeatured?, featuredId?, coverKey?, coverUrl?, accentHex?, accentHex2?, kicker? }
      recentPlayed: [], // video_ids
    }),

    // Preferences (localStorage)
    prefs: loadJson(PREFS_KEY, {
      theme: "light", // 'light' | 'dark' | 'system'
      crossfadeSec: 3,
      autoplay: true,
      defaultInstrumental: false,
      aiModel: "umxhq", // 'umxhq' | 'mdx_hq5'
      apiOverride: "",
    }),
  };

  if (state.prefs.apiOverride) {
    state.apiBase = String(state.prefs.apiOverride).replace(/\/+$/, "");
  }
  state.instrumentalMode = Boolean(state.prefs.defaultInstrumental);

  const detailCache = new Map(); // vid -> { ts, data }
  const decks = [
    document.getElementById("audio-deck-a"),
    document.getElementById("audio-deck-b"),
  ];

  // -------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------
  function detectInitialApiBase() {
    const h = location.hostname || "";
    const p = location.protocol || "";
    if (p === "file:" || h === "localhost" || h === "127.0.0.1") {
      return DEFAULT_GATEWAY;
    }
    return "";
  }

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? Object.assign({}, fallback, parsed) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveStore() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state.store));
    } catch (_) {}
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs));
    } catch (_) {}
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizeText(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m + ":" + (r < 10 ? "0" : "") + r;
  }

  function formatDurationLabel(totalSec) {
    const mins = Math.round((totalSec || 0) / 60);
    if (mins < 60) return mins + " phút";
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h + " giờ " + (m ? m + " phút" : "");
  }

  function fallbackThumbDataUrl(seed) {
    if (!seed || seed === "empty") {
      return "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 200 200'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='0' y2='1'%3E%3Cstop offset='0%25' stop-color='%23E8E8ED'/%3E%3Cstop offset='100%25' stop-color='%23D2D2DA'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='200' height='200' fill='url(%23g)'/%3E%3Cpath d='M116 56v62.5a21 21 0 1 1-13-19.4V68l36-9v15l-23 5.8z' fill='%238E8E98'/%3E%3C/svg%3E";
    }
    let hash = 0;
    const s = String(seed || "zm");
    for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) | 0;
    const h1 = Math.abs(hash) % 360;
    const h2 = (h1 + 42) % 360;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="hsl(${h1},72%,56%)"/><stop offset="100%" stop-color="hsl(${h2},70%,38%)"/></linearGradient></defs><rect width="200" height="200" fill="url(#g)"/><path d="M108 58v55.5a22 22 0 1 1-14-20.5V68l38-10v16l-24 6z" fill="rgba(255,255,255,0.88)"/></svg>`;
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  function upgradeYtmThumb(url) {
    if (!url || typeof url !== "string") return "";
    let u = url.trim();
    if (/googleusercontent\.com|ggpht\.com/i.test(u)) {
      if (/=w\d+-h\d+[^&]*/i.test(u)) {
        u = u.replace(/=w\d+-h\d+[^&]*/i, "=w800-h800-l90-rj");
      } else if (/=s\d+[^&]*/i.test(u)) {
        u = u.replace(/=s\d+[^&]*/i, "=s800-c-k-c0x00ffffff-no-rj");
      }
    } else if (/i\.ytimg\.com\/vi\/[^/]+\/(default|mqdefault|hqdefault)\.jpg/i.test(u)) {
      u = u.replace(/\/(default|mqdefault|hqdefault)\.jpg/i, "/sddefault.jpg");
    }
    return u;
  }

  function thumbUrl(vid) {
    if (!vid) return fallbackThumbDataUrl("empty");
    const s = state.songById.get(vid);
    if (s && s.thumbUrlOverride) return upgradeYtmThumb(s.thumbUrlOverride);
    return (state.apiBase || "") + "/api/thumb/" + encodeURIComponent(vid);
  }

  // -------------------------------------------------------------------
  // BitChord-style YouTube Music Bridge (Manifest V3 Extension)
  // -------------------------------------------------------------------
  const ytBridge = {
    connected: false,
    signedIn: false,
    version: "",
    _pending: new Map(),
    _seq: 0,
    call(action, payload, timeoutMs) {
      return new Promise((resolve, reject) => {
        if (!ytBridge.connected && action !== "yt.status") {
          return reject(new Error("Zunni Extension chưa kết nối"));
        }
        const id = "zb_" + (++ytBridge._seq) + "_" + Date.now();
        const timer = setTimeout(() => {
          ytBridge._pending.delete(id);
          reject(new Error("Hết thời gian chờ Extension"));
        }, timeoutMs || 15000);
        ytBridge._pending.set(id, { resolve, reject, timer });
        window.postMessage(
          { source: "zunni-page", id, action, payload: payload || {} },
          "*"
        );
      });
    },
    async checkStatus() {
      try {
        const res = await ytBridge.call("yt.status", {}, 2500);
        if (res && res.connected) {
          ytBridge.connected = true;
          ytBridge.signedIn = Boolean(res.signedIn);
          ytBridge.version = res.version || "2.0.0";
          ytBridge.account = res.account || null;
          updateYtmDot();
          fetchYtmTrending(false);
          return true;
        }
      } catch (_) {}
      ytBridge.connected = Boolean(document.documentElement.dataset.zunniExt);
      updateYtmDot();
      return ytBridge.connected;
    },
  };

  function updateYtmDot() {
    const dot = document.getElementById("ytm-status-dot");
    if (!dot) return;
    dot.classList.toggle("connected", ytBridge.connected);
    dot.title = ytBridge.connected
      ? (ytBridge.signedIn ? "Đã kết nối & đăng nhập YT Music" : "Đã kết nối (Chưa đăng nhập YT)")
      : "Chưa kết nối Zunni Extension";
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== "zunni-ext") return;
    if (msg.type === "READY") {
      ytBridge.connected = true;
      ytBridge.version = msg.version || "1.0.0";
      ytBridge.checkStatus();
      return;
    }
    const p = msg.id && ytBridge._pending.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer);
    ytBridge._pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.data);
    else p.reject(new Error(msg.error || "Extension error"));
  });

  function registerYtmSongs(rawList) {
    const out = [];
    for (const r of rawList || []) {
      const vid = r && r.video_id;
      if (!vid) continue;
      // Prefer existing full HF library song, and enrich placeholder VideoID/Karaoke Library metadata
      const existing = state.songById.get(vid);
      if (existing && existing.source !== "ytmusic") {
        const isPlaceholder =
          !existing.title ||
          existing.title === vid ||
          existing.artist === "Karaoke Library";
        if (isPlaceholder && r.title) {
          const enrichedArtists = splitArtists(r.artist || existing.artist || "YouTube Music");
          existing.title = String(r.title);
          existing.artists = enrichedArtists;
          existing.artist = enrichedArtists.join(" & ");
          existing.artistRaw = r.artist || existing.artistRaw || "";
          if (!existing.album && r.album) existing.album = String(r.album);
          if (!existing.duration && r.duration) existing.duration = Number(r.duration || 0);
          if (!existing.thumbUrlOverride && r.thumbnail) existing.thumbUrlOverride = upgradeYtmThumb(r.thumbnail);
          existing._searchNorm = normalizeText(existing.title + " " + existing.artist);
        }
        out.push(existing);
        continue;
      }
      const artists = splitArtists(r.artist || "YouTube Music");
      const song = {
        video_id: vid,
        title: String(r.title || vid),
        artist: artists.join(" & "),
        artistRaw: r.artist || "YouTube Music",
        artists,
        album: String(r.album || ""),
        category: "",
        duration: Number(r.duration || 0),
        year: 0,
        genre: "",
        track_number: 0,
        disc_number: 0,
        has_lyrics: false,
        playable: true,
        source: "ytmusic",
        thumbUrlOverride: upgradeYtmThumb(r.thumbnail || ""),
        _searchNorm: normalizeText((r.title || "") + " " + (r.artist || "")),
      };
      state.songById.set(vid, song);
      out.push(song);
    }
    return out;
  }

  async function requestKaraokeFromYtm(song) {
    if (!song) return;
    try {
      const res = await apiFetch("/api/shop-requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "song",
          video_id: song.video_id,
          url: "https://www.youtube.com/watch?v=" + song.video_id,
          title: song.title,
          artist: song.artist,
          note: "Yêu cầu tách beat từ Zunni Music Web (YT Music)",
        }),
      });
      if (res.ok) toast("Đã gửi yêu cầu tách beat về kho Karaoke!");
      else toast("Không gửi được yêu cầu lúc này.");
    } catch (_) {
      toast("Lỗi mạng khi gửi yêu cầu.");
    }
  }

  function imgOnErrorAttr(vid) {
    const fb = fallbackThumbDataUrl(vid).replace(/"/g, "&quot;");
    return `onerror="this.onerror=null;this.src='${fb}'"`;
  }

  function toast(msg) {
    const wrap = document.getElementById("toast-container");
    if (!wrap) return;
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.2s ease";
      setTimeout(() => el.remove(), 220);
    }, 2400);
  }

  // Artist canonicalization (parity with Zunni Music iOS)
  const ARTIST_ALIASES = {
    "jack": "Jack - J97",
    "j97": "Jack - J97",
    "jack j97": "Jack - J97",
    "jack - j97": "Jack - J97",
    "jack97": "Jack - J97",
    "hngle": "HNGLE",
    "hung le": "HNGLE",
    "vu cat tuong": "Vũ Cát Tường",
    "son tung mtp": "Sơn Tùng M-TP",
    "son tung m tp": "Sơn Tùng M-TP",
    "den": "Đen",
    "den vau": "Đen",
    "osad": "OSAD",
    "low g": "Low G",
    "tlinh": "tlinh",
    "mck": "RPT MCK",
    "rpt mck": "RPT MCK",
    "wren evans": "Wren Evans",
    "hoang thuy linh": "Hoàng Thùy Linh",
    "my tam": "Mỹ Tâm",
    "noo phuoc thinh": "Noo Phước Thịnh",
    "bich phuong": "Bích Phương",
    "truc nhan": "Trúc Nhân",
    "soobin": "SOOBIN",
    "soobin hoang son": "SOOBIN",
  };

  function cleanSingleArtist(raw) {
    let s = String(raw || "").trim();
    if (!s) return "Nghệ sĩ không rõ";
    s = s
      .replace(/\s*-\s*Topic$/i, "")
      .replace(/\s*(Official(\s+Channel|\s+Music|\s+MV)?|VEVO|Productions?|Entertainment|Records?|Studio|Channel|Music)$/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!s) return "Nghệ sĩ không rõ";
    const norm = normalizeText(s);
    if (ARTIST_ALIASES[norm]) return ARTIST_ALIASES[norm];
    return s;
  }

  function splitArtists(raw) {
    const str = String(raw || "").trim();
    if (!str) return ["Nghệ sĩ không rõ"];
    if (/^jack\s*-\s*j97$/i.test(str)) return ["Jack - J97"];
    const parts = str
      .replace(/\s+(feat\.?|ft\.?|featuring|with)\s+/gi, " & ")
      .replace(/\s+[xX]\s+/g, " & ")
      .split(/\s*(?:&|,|;|\u00d7)\s*/)
      .map(cleanSingleArtist)
      .filter(Boolean);
    const unique = [];
    const seen = new Set();
    for (const p of parts) {
      const k = normalizeText(p);
      if (!seen.has(k)) {
        seen.add(k);
        unique.push(p);
      }
    }
    return unique.length ? unique : ["Nghệ sĩ không rõ"];
  }

  function primaryArtist(song) {
    return (song && song.artists && song.artists[0]) || cleanSingleArtist(song && song.artist);
  }

  // Custom Vector Emblems for Featured Playlists (matching iOS v0.5.5.1)
  function renderEmblemSvg(key) {
    const k = String(key || "default").toLowerCase();
    if (k === "christmas" || k === "xmas" || k === "noel") {
      // Mũ Giáng sinh (Santa Hat)
      return `<svg viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M22 76C28 38 56 18 82 28C96 33 102 48 98 62L92 56C93 46 86 38 76 37C58 35 40 50 36 76H22Z" fill="#E61E32"/>
        <path d="M26 74C32 42 56 26 78 33C82 34 85 37 86 40C72 34 46 46 40 74H26Z" fill="#FF4B5E"/>
        <rect x="16" y="72" width="76" height="22" rx="11" fill="#FFFFFF"/>
        <circle cx="96" cy="59" r="12" fill="#FFFFFF"/>
        <circle cx="28" cy="34" r="2.5" fill="#FFE8A3"/>
        <circle cx="102" cy="28" r="2" fill="#FFFFFF"/>
      </svg>`;
    }
    if (k === "tet" || k === "lunar" || k === "lixi") {
      // Phong bao lì xì (Lucky Red Envelope)
      return `<svg viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect x="28" y="16" width="64" height="88" rx="10" fill="#D91B24" stroke="#FFD166" stroke-width="2.5"/>
        <path d="M28 28L60 54L92 28V26C92 20.5 87.5 16 82 16H38C32.5 16 28 20.5 28 26V28Z" fill="#B8121B"/>
        <path d="M28 30L60 56L92 30" stroke="#FFD166" stroke-width="2.5" stroke-linejoin="round"/>
        <circle cx="60" cy="56" r="14" fill="#FFD166"/>
        <circle cx="60" cy="56" r="10" fill="#F4B400" stroke="#B8121B" stroke-width="1.2"/>
        <rect x="55" y="51" width="10" height="10" rx="1.5" fill="#D91B24" transform="rotate(45 60 56)"/>
        <path d="M40 84H80" stroke="#FFD166" stroke-width="2" stroke-linecap="round" stroke-opacity="0.7"/>
      </svg>`;
    }
    if (k === "love" || k === "valentine") {
      return `<svg viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M60 98C60 98 20 72 20 44C20 29 31.5 18 45 18C52.5 18 57.5 22 60 27C62.5 22 67.5 18 75 18C88.5 18 100 29 100 44C100 72 60 98 60 98Z" fill="#FFFFFF" fill-opacity="0.95"/>
      </svg>`;
    }
    if (k === "summer") {
      return `<svg viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg">
        <circle cx="60" cy="60" r="24" fill="#FFE66D"/>
        <path d="M60 16V28M60 92V104M16 60H28M92 60H104M29 29L38 38M82 82L91 91M91 29L82 38M38 82L29 91" stroke="#FFE66D" stroke-width="6" stroke-linecap="round"/>
      </svg>`;
    }
    if (k === "night" || k === "chill") {
      return `<svg viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M78 72C60 72 46 58 46 40C46 31 49.5 23 55 17C36 20 22 36.5 22 56C22 78 40 96 62 96C80.5 96 96 83 100 65.5C94 69.5 86.5 72 78 72Z" fill="#FDE68A"/>
        <circle cx="88" cy="30" r="4" fill="#FFFFFF"/>
        <circle cx="72" cy="22" r="2.5" fill="#FFFFFF"/>
      </svg>`;
    }
    return `<svg viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M70 24V72C66.5 69.5 62 68 57 68C45.5 68 36 76 36 86C36 96 45.5 104 57 104C68.5 104 78 96 78 86V44L98 39V20L70 24Z" fill="rgba(255,255,255,0.92)"/>
    </svg>`;
  }

  function fpTitle(fp) {
    return (fp && (fp.title || fp.name)) || "Playlist nổi bật";
  }

  function fpSub(fp) {
    return (fp && (fp.subtitle || fp.description)) || "";
  }

  function enableInstrumentalForStudy(fpName) {
    if (!state.instrumentalMode) {
      state.instrumentalMode = true;
      updateInstrumentalButtons();
      toast(`Đã bật chế độ Không lời (Instrumental) cho ${fpName}`);
    }
  }

  function featuredGradient(fp) {
    const c1 = fp.accent_hex || fp.accentHex || "#FA243C";
    const c2 = fp.accent_hex_2 || fp.accentHex2 || "#8E1B47";
    return `linear-gradient(135deg, ${c1} 0%, ${c2} 100%)`;
  }

  // -------------------------------------------------------------------
  // API Layer (with auto same-origin -> Worker fallback)
  // -------------------------------------------------------------------
  async function apiFetch(path, options) {
    const primary = (state.apiBase || "") + path;
    try {
      const res = await fetch(primary, options);
      if (res.ok) return res;
      if (!state.apiBase && DEFAULT_GATEWAY && (res.status === 404 || res.status >= 500)) {
        state.apiBase = DEFAULT_GATEWAY;
        return await fetch(DEFAULT_GATEWAY + path, options);
      }
      return res;
    } catch (err) {
      if (!state.apiBase && DEFAULT_GATEWAY) {
        state.apiBase = DEFAULT_GATEWAY;
        return await fetch(DEFAULT_GATEWAY + path, options);
      }
      throw err;
    }
  }

  function isStubLibrary(songs) {
    if (!Array.isArray(songs) || !songs.length) return false;
    const sampleSize = Math.min(30, songs.length);
    let stubCount = 0;
    for (let i = 0; i < sampleSize; i++) {
      const s = songs[i];
      if (!s) continue;
      const vid = String(s.video_id || s.id || "").trim();
      const title = String(s.title || s.name || "").trim();
      const artist = String(s.artist || s.channel || "").trim();
      if (artist === "Karaoke Library" || (vid && title === vid)) stubCount++;
    }
    return stubCount >= Math.ceil(sampleSize * 0.5);
  }

  async function bootLoad() {
    renderBootSkeleton();
    try {
      const [libRes, availRes, fpRes] = await Promise.allSettled([
        apiFetch("/api/library"),
        apiFetch("/api/music/available"),
        apiFetch("/api/featured-playlists"),
      ]);

      if (libRes.status !== "fulfilled" || !libRes.value.ok) {
        throw new Error("Không tải được thư viện từ Cloud Gateway.");
      }
      const libData = await libRes.value.json();
      let rawSongs = Array.isArray(libData) ? libData : (libData.songs || []);

      // Auto-retry if Worker returned a transient hf_tree_fallback stub payload
      if (isStubLibrary(rawSongs)) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          await new Promise((r) => setTimeout(r, 700));
          try {
            const retryRes = await apiFetch("/api/library?refresh=1", { cache: "no-store" });
            if (retryRes.ok) {
              const retryData = await retryRes.json();
              const retrySongs = Array.isArray(retryData) ? retryData : (retryData.songs || []);
              if (retrySongs.length && !isStubLibrary(retrySongs)) {
                rawSongs = retrySongs;
                break;
              }
            }
          } catch (_) {}
        }
      }

      if (availRes.status === "fulfilled" && availRes.value.ok) {
        const avData = await availRes.value.json();
        const ids = avData.available || avData.ids || avData.video_ids || [];
        state.playableIds = new Set(Array.isArray(ids) ? ids : []);
        state.formatsMap = avData.formats || {};
      }

      if (fpRes.status === "fulfilled" && fpRes.value.ok) {
        const fpData = await fpRes.value.json();
        const list = Array.isArray(fpData) ? fpData : (fpData.playlists || fpData.featured || []);
        state.featuredPlaylists = list;
        if (fpData && fpData.section_title) state.featuredSectionTitle = fpData.section_title;
        syncSavedFeaturedPlaylists();
      }

      indexLibrary(rawSongs);
      state.bootLoaded = true;
      state.bootError = null;
      renderSidebarPlaylists();
      renderCurrentRoute();
    } catch (err) {
      state.bootError = err && err.message ? err.message : "Lỗi kết nối máy chủ.";
      renderBootError();
    }
  }

  function indexLibrary(rawSongs) {
    state.songs = [];
    state.songById.clear();
    state.artistsIndex.clear();
    state.albumsIndex.clear();

    for (const raw of rawSongs) {
      const vid = raw.video_id || raw.id;
      if (!vid) continue;
      const title = String(raw.title || raw.name || vid).trim();
      const artistRaw = String(raw.artist || raw.channel || "Nghệ sĩ không rõ").trim();
      const artists = splitArtists(artistRaw);
      const album = String(raw.album || "").trim();
      const song = {
        video_id: vid,
        title,
        artist: artists.join(" & "),
        artistRaw,
        artists,
        album,
        category: String(raw.category || "").toLowerCase(),
        duration: Number(raw.duration || 0),
        year: Number(raw.year || 0),
        genre: String(raw.genre || "").trim(),
        track_number: Number(raw.track_number || 0),
        disc_number: Number(raw.disc_number || 0),
        has_lyrics: Boolean(raw.has_lyrics || raw.has_synced_lyrics),
        playable: state.playableIds.size === 0 || state.playableIds.has(vid),
        _searchNorm: normalizeText(title + " " + artistRaw + " " + artists.join(" ") + " " + album),
      };
      state.songs.push(song);
      state.songById.set(vid, song);

      // Index Artists
      for (const aName of artists) {
        const key = normalizeText(aName);
        if (!key) continue;
        let entry = state.artistsIndex.get(key);
        if (!entry) {
          entry = { key, name: aName, songs: [], albums: new Set() };
          state.artistsIndex.set(key, entry);
        }
        entry.songs.push(song);
        if (album) entry.albums.add(album);
      }

      // Index Albums
      if (album && album.length >= 2) {
        const aKey = normalizeText(album) + "::" + normalizeText(artists[0]);
        let alb = state.albumsIndex.get(aKey);
        if (!alb) {
          alb = {
            key: aKey,
            title: album,
            artist: artists[0],
            year: song.year || 0,
            songs: [],
            coverVid: vid,
          };
          state.albumsIndex.set(aKey, alb);
        }
        alb.songs.push(song);
        if (!alb.year && song.year) alb.year = song.year;
      }
    }

    // Sort album tracks by disc_number -> track_number -> title
    for (const alb of state.albumsIndex.values()) {
      alb.songs.sort((a, b) => {
        const da = a.disc_number || 1;
        const db = b.disc_number || 1;
        if (da !== db) return da - db;
        const ta = a.track_number || 9999;
        const tb = b.track_number || 9999;
        if (ta !== tb) return ta - tb;
        return a.title.localeCompare(b.title, "vi");
      });
    }
  }

  function syncSavedFeaturedPlaylists() {
    let changed = false;
    for (const pl of state.store.playlists) {
      if (!pl.isFeatured || !pl.featuredId) continue;
      const remote = state.featuredPlaylists.find((f) => f.id === pl.featuredId);
      if (remote && Array.isArray(remote.song_ids)) {
        pl.name = fpTitle(remote) || pl.name;
        pl.description = fpSub(remote) || pl.description;
        pl.songIds = remote.song_ids.slice();
        pl.coverKey = remote.cover_key || pl.coverKey;
        pl.coverUrl = remote.cover_url || pl.coverUrl;
        pl.accentHex = remote.accent_hex || pl.accentHex;
        pl.accentHex2 = remote.accent_hex_2 || pl.accentHex2;
        pl.kicker = remote.kicker || pl.kicker;
        pl.instrumentalDefault = Boolean(remote.instrumental_default);
        changed = true;
      }
    }
    if (changed) saveStore();
  }

  async function fetchSongDetail(vid, signal) {
    const cached = detailCache.get(vid);
    if (cached && Date.now() - cached.ts < DETAIL_TTL_MS) {
      return cached.data;
    }
    const res = await apiFetch("/api/songs/" + encodeURIComponent(vid), { signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (detailCache.size >= DETAIL_MAX_ENTRIES) {
      const oldestKey = detailCache.keys().next().value;
      if (oldestKey) detailCache.delete(oldestKey);
    }
    detailCache.set(vid, { ts: Date.now(), data });
    return data;
  }

  function resolveAudioUrl(detail, vid, wantInstrumental) {
    const abs = (u) => {
      if (!u) return "";
      if (/^https?:\/\//i.test(u)) return u;
      return (state.apiBase || "") + u;
    };
    if (wantInstrumental && detail && detail.instrumental_url) {
      return { url: abs(detail.instrumental_url), label: "Instrumental", isInst: true };
    }
    if (detail) {
      if (detail.music_url) return { url: abs(detail.music_url), label: "M4A 256k", isInst: false };
      if (detail.music_mp3_url) return { url: abs(detail.music_mp3_url), label: "MP3 192k", isInst: false };
      if (detail.original_url) return { url: abs(detail.original_url), label: "Original", isInst: false };
      if (detail.instrumental_url) return { url: abs(detail.instrumental_url), label: "Instrumental", isInst: true };
    }
    const base = state.apiBase || "";
    const fmt = state.formatsMap[vid] || "m4a";
    return {
      url: base + (wantInstrumental ? `/media/${vid}/instrumental.mp3` : `/media/${vid}/original.${fmt}`),
      label: wantInstrumental ? "Instrumental" : fmt.toUpperCase(),
      isInst: wantInstrumental,
    };
  }

  // -------------------------------------------------------------------
  // Smart Radio Autoplay Engine
  // -------------------------------------------------------------------
  function pickSmartNextSong(seedSong, excludeIds) {
    const ex = new Set(excludeIds || []);
    for (const id of state.cooldownIds) ex.add(id);
    if (seedSong) ex.add(seedSong.video_id);

    const candidates = state.songs.filter((s) => s.playable && !ex.has(s.video_id));
    if (!candidates.length) {
      return state.songs.find((s) => s.playable && s.video_id !== (seedSong && seedSong.video_id)) || null;
    }

    const seedCat = (seedSong && seedSong.category) || "";
    const seedGenre = normalizeText(seedSong && seedSong.genre);
    const seedArtist = seedSong ? normalizeText(primaryArtist(seedSong)) : "";
    const seedYear = (seedSong && seedSong.year) || 0;

    // Score top pool (sample up to 600 for instant 0ms selection)
    const step = Math.max(1, Math.floor(candidates.length / 600));
    const scored = [];
    for (let i = 0; i < candidates.length; i += step) {
      const c = candidates[i];
      let score = Math.random() * 14;
      if (seedCat && c.category === seedCat) score += 26;
      if (seedGenre && normalizeText(c.genre) === seedGenre) score += 16;
      if (seedYear && c.year && Math.abs(seedYear - c.year) <= 5) score += 8;
      if (seedArtist && normalizeText(primaryArtist(c)) === seedArtist) score -= 18;
      if (state.store.favorites.includes(c.video_id)) score += 6;
      scored.push({ song: c, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const topN = scored.slice(0, Math.min(8, scored.length));
    return topN[Math.floor(Math.random() * topN.length)].song;
  }

  function recordCooldown(vid) {
    if (!vid) return;
    state.cooldownIds = state.cooldownIds.filter((id) => id !== vid);
    state.cooldownIds.push(vid);
    if (state.cooldownIds.length > COOLDOWN_MAX) state.cooldownIds.shift();
  }

  function addRecentPlayed(vid) {
    if (!vid) return;
    state.store.recentPlayed = [vid, ...state.store.recentPlayed.filter((id) => id !== vid)].slice(0, 50);
    saveStore();
  }

  // -------------------------------------------------------------------
  // Dual-Deck Audio Playback + Crossfade + Post-Stabilize Prefetch
  // -------------------------------------------------------------------
  // Hidden YouTube IFrame Player fallback (official YT.Player when direct stream fails)
  const ytIframeDeck = {
    _player: null,
    _ready: false,
    _apiLoading: null,
    _pending: null,
    _tickTimer: 0,
    _vol: 1,
    _state: -1,
    _ensureApi() {
      if (window.YT && window.YT.Player) return Promise.resolve();
      if (this._apiLoading) return this._apiLoading;
      this._apiLoading = new Promise((resolve, reject) => {
        const prev = window.onYouTubeIframeAPIReady;
        window.onYouTubeIframeAPIReady = () => {
          if (typeof prev === "function") prev();
          resolve();
        };
        const sc = document.createElement("script");
        sc.src = "https://www.youtube.com/iframe_api";
        sc.async = true;
        sc.onerror = () => {
          this._apiLoading = null;
          reject(new Error("Không tải được YouTube IFrame API"));
        };
        document.head.appendChild(sc);
      });
      return this._apiLoading;
    },
    _ensureHost() {
      let host = document.getElementById("yt-iframe-host");
      if (!host) {
        host = document.createElement("div");
        host.id = "yt-iframe-host";
        host.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:200px;height:200px;opacity:0;pointer-events:none;overflow:hidden;";
        document.body.appendChild(host);
      }
      return host;
    },
    _startTick() {
      this._stopTick();
      this._tickTimer = setInterval(() => {
        if (!state.useYtIframe) {
          this._stopTick();
          return;
        }
        const cur = this.currentTime;
        const dur = this.duration;
        updateProgressUI(cur, dur);
      vocalMixer.sync(false);
        if (state.sleepEndTime > 0) {
          const remainMs = state.sleepEndTime - Date.now();
          if (remainMs <= 10000 && remainMs > 0) {
            this.volume = (state.muted ? 0 : state.volume) * (remainMs / 10000);
          }
        }
      }, 250);
    },
    _stopTick() {
      if (this._tickTimer) {
        clearInterval(this._tickTimer);
        this._tickTimer = 0;
      }
    },
    async loadAndPlay(videoId, startSec, volume) {
      this._vol = Number.isFinite(volume) ? volume : this._vol;
      this._pending = { videoId, startSec: Number(startSec || 0), volume: this._vol };
      try {
        await this._ensureApi();
      } catch (err) {
        state.isPlaying = false;
        state.isBuffering = false;
        updatePlayerUI();
        toast(err && err.message ? err.message : "Không tải được YouTube IFrame");
        return;
      }
      if (!state.useYtIframe || !this._pending || this._pending.videoId !== videoId) return;
      if (!this._player) {
        const host = this._ensureHost();
        const inner = document.createElement("div");
        host.innerHTML = "";
        host.appendChild(inner);
        this._player = new window.YT.Player(inner, {
          height: "200",
          width: "200",
          videoId,
          playerVars: {
            autoplay: 1,
            controls: 0,
            disablekb: 1,
            playsinline: 1,
            origin: location.origin,
            start: Math.floor(Number(startSec || 0)),
          },
          events: {
            onReady: () => {
              this._ready = true;
              const p = this._pending;
              if (!p || !state.useYtIframe) return;
              try {
                this._player.setVolume(Math.round(Math.max(0, Math.min(1, p.volume)) * 100));
                if (p.videoId !== videoId || p.startSec > 0) {
                  this._player.loadVideoById({ videoId: p.videoId, startSeconds: p.startSec });
                } else {
                  this._player.playVideo();
                }
              } catch (_) {}
              this._startTick();
            },
            onStateChange: (ev) => {
              if (!state.useYtIframe) return;
              this._state = ev.data;
              if (ev.data === 1) {
                state.isBuffering = false;
                state.isPlaying = true;
                this._startTick();
                updatePlayerUI();
                refreshPlayingRows();
                syncAmllPlaybackState(false);
              } else if (ev.data === 2) {
                state.isPlaying = false;
                updatePlayerUI();
                refreshPlayingRows();
                syncAmllPlaybackState(false);
              } else if (ev.data === 3) {
                state.isBuffering = true;
                updatePlayerUI();
                syncAmllPlaybackState(false);
              } else if (ev.data === 0) {
                this._stopTick();
                if (state.sleepEndOfTrack) {
                  state.sleepEndOfTrack = false;
                  updateSleepUI();
                  state.isPlaying = false;
                  updatePlayerUI();
                  toast("Đã dừng phát theo hẹn giờ");
                  return;
                }
                playNext({ auto: true, crossfade: false });
              }
            },
            onError: () => {
              if (!state.useYtIframe) return;
              this._stopTick();
              state.isPlaying = false;
              state.isBuffering = false;
              updatePlayerUI();
              toast("YouTube IFrame không phát được bài này");
            },
          },
        });
      } else if (this._ready) {
        try {
          this._player.setVolume(Math.round(Math.max(0, Math.min(1, this._vol)) * 100));
          this._player.loadVideoById({ videoId, startSeconds: Number(startSec || 0) });
        } catch (_) {}
        this._startTick();
      }
    },
    play() {
      if (this._player && this._ready) {
        try { this._player.playVideo(); } catch (_) {}
      }
      return Promise.resolve();
    },
    pause() {
      if (this._player && this._ready) {
        try { this._player.pauseVideo(); } catch (_) {}
      }
    },
    stop() {
      this._pending = null;
      this._stopTick();
      this._state = -1;
      if (this._player && this._ready) {
        try { this._player.stopVideo(); } catch (_) {}
      }
    },
    get paused() {
      return this._state !== 1 && this._state !== 3;
    },
    get currentTime() {
      try {
        return (this._player && this._ready && this._player.getCurrentTime()) || 0;
      } catch (_) {
        return 0;
      }
    },
    set currentTime(sec) {
      try {
        if (this._player && this._ready) this._player.seekTo(Math.max(0, Number(sec || 0)), true);
      } catch (_) {}
    },
    get duration() {
      try {
        const d = this._player && this._ready ? this._player.getDuration() : 0;
        return d > 0 ? d : ((state.currentSong && state.currentSong.duration) || 0);
      } catch (_) {
        return (state.currentSong && state.currentSong.duration) || 0;
      }
    },
    get volume() {
      return this._vol;
    },
    set volume(v) {
      this._vol = Math.max(0, Math.min(1, Number(v || 0)));
      if (this._player && this._ready) {
        try { this._player.setVolume(Math.round(this._vol * 100)); } catch (_) {}
      }
    },
  };

  function currentDeck() {
    return state.useYtIframe ? ytIframeDeck : decks[state.activeDeck];
  }

  function standbyDeck() {
    return decks[1 - state.activeDeck];
  }

  function cancelPrefetch() {
    if (state.prefetchAbort) {
      try { state.prefetchAbort.abort(); } catch (_) {}
      state.prefetchAbort = null;
    }
  }

  async function schedulePostStabilizePrefetch() {
    if (!state.currentSong || !state.isPlaying || state.isBuffering) return;
    if (state.currentSong.source === "ytmusic") return;
    cancelPrefetch();
    const ac = new AbortController();
    state.prefetchAbort = ac;

    try {
      // 1) Companion mode (Instrumental ↔ Original) via encrypted Edge-warm (no plaintext /media/ leak)
      const curVid = state.currentSong.video_id;
      const compKey = curVid + (state.instrumentalMode ? ":orig" : ":inst");
      if (!state.prefetchedVids.has(compKey)) {
        await encStreamEngine.warmEdge(curVid, !state.instrumentalMode, ac.signal);
        state.prefetchedVids.add(compKey);
      }

      // 2) Up to 3 upcoming songs from queue (encrypted Edge-warm only)
      const upcoming = state.queue.filter((s) => s && s.source !== "ytmusic").slice(0, 3);
      for (const nextSong of upcoming) {
        if (ac.signal.aborted) return;
        const vid = nextSong.video_id;
        const img = new Image();
        img.src = thumbUrl(vid);
        await fetchSongDetail(vid, ac.signal).catch(() => null);
        if (ac.signal.aborted) return;
        if (!state.prefetchedVids.has(vid + ":p")) {
          encStreamEngine.warmEdge(vid, state.instrumentalMode, ac.signal);
          state.prefetchedVids.add(vid + ":p");
        }
        if (!state.prefetchedVids.has(vid + ":c")) {
          encStreamEngine.warmEdge(vid, !state.instrumentalMode, ac.signal);
          state.prefetchedVids.add(vid + ":c");
        }
      }
    } catch (_) {
      // Aborted or offline — ignore silently
    }
  }

  // -------------------------------------------------------------------
  // Hybrid Live Vocal Removal (v0.5.6.1)
  // 1) Zero-latency Web Audio Mid/Side Vocal Cut + Bass Keep
  // 2) On-device ONNX WebGPU/WASM AI Separation (Desktop, cached)
  // -------------------------------------------------------------------
  const LIVE_INST_CACHE_MAX = 8;
  const liveInstCache = new Map();

  function _touchLiveCache(vid, patch) {
    let entry = liveInstCache.get(vid);
    if (entry) {
      liveInstCache.delete(vid);
    } else {
      entry = { origBlobUrl: "", origBytes: null, mimeType: "audio/mp4", aiBlobUrl: "", aiProvider: "" };
    }
    if (patch) Object.assign(entry, patch);
    liveInstCache.set(vid, entry);
    while (liveInstCache.size > LIVE_INST_CACHE_MAX) {
      const oldestKey = liveInstCache.keys().next().value;
      const old = liveInstCache.get(oldestKey);
      liveInstCache.delete(oldestKey);
      if (old) {
        if (old.origBlobUrl) { try { URL.revokeObjectURL(old.origBlobUrl); } catch (_) {} }
        if (old.aiBlobUrl) { try { URL.revokeObjectURL(old.aiBlobUrl); } catch (_) {} }
        if (old.aiVocBlobUrl) { try { URL.revokeObjectURL(old.aiVocBlobUrl); } catch (_) {} }
      }
    }
    return entry;
  }

  function base64ToUint8(b64) {
    const bin = atob(b64);
    const len = bin.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function ensureYtmAudioBlob(vid, streamUrl) {
    const existing = liveInstCache.get(vid);
    if (existing && existing.origBlobUrl && existing.origBytes) {
      _touchLiveCache(vid);
      return existing;
    }
    const url = streamUrl || state.currentYtmUrl;
    if (!url) throw new Error("Không có đường dẫn audio YT Music.");

    // 1) Try direct browser fetch first (zero base64/postMessage overhead thanks to Extension DNR CORS)
    try {
      const directRes = await fetch(url, { mode: "cors", credentials: "omit" });
      if (directRes.ok) {
        const buf = await directRes.arrayBuffer();
        if (buf.byteLength > 1024) {
          const origBytes = new Uint8Array(buf);
          const mimeType = directRes.headers.get("content-type") || "audio/mp4";
          const origBlobUrl = URL.createObjectURL(new Blob([origBytes], { type: mimeType }));
          return _touchLiveCache(vid, { origBlobUrl, origBytes, mimeType });
        }
      }
    } catch (_) {}

    // 2) Fallback through Extension SW fetchAudio (45s timeout)
    const res = await ytBridge.call("yt.fetchAudio", { url }, 45000);
    if (!res || !res.base64) throw new Error("Không tải được audio từ Extension (hãy tải lại Extension v2.0.4).");
    const origBytes = base64ToUint8(res.base64);
    const mimeType = res.mimeType || "audio/mp4";
    const origBlobUrl = URL.createObjectURL(new Blob([origBytes], { type: mimeType }));
    return _touchLiveCache(vid, { origBlobUrl, origBytes, mimeType });
  }

  const vocalCutEngine = {
    ctx: null,
    nodesByDeck: new WeakMap(),
    isAttached(deck) {
      return Boolean(deck && this.nodesByDeck.has(deck));
    },
    _ensureDeck(deck) {
      if (!deck) return null;
      if (this.nodesByDeck.has(deck)) return this.nodesByDeck.get(deck);
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!this.ctx) this.ctx = new AudioCtx();
      const ctx = this.ctx;

      const source = ctx.createMediaElementSource(deck);
      const dryGain = ctx.createGain();
      dryGain.gain.value = 1;
      source.connect(dryGain);
      dryGain.connect(ctx.destination);

      // Wet branch: OOPS Mid/Side phase cancel (L - R) + 170Hz bass keep + gentle vocal dip
      const splitter = ctx.createChannelSplitter(2);
      source.connect(splitter);

      const invR = ctx.createGain();
      invR.gain.value = -1;

      const sideSum = ctx.createGain();
      sideSum.gain.value = 0.85;
      splitter.connect(sideSum, 0);
      splitter.connect(invR, 1);
      invR.connect(sideSum);

      const sideHp = ctx.createBiquadFilter();
      sideHp.type = "highpass";
      sideHp.frequency.value = 170;
      sideHp.Q.value = 0.707;
      sideSum.connect(sideHp);

      const vocalDip = ctx.createBiquadFilter();
      vocalDip.type = "peaking";
      vocalDip.frequency.value = 2800;
      vocalDip.Q.value = 1.1;
      vocalDip.gain.value = -3.0;
      sideHp.connect(vocalDip);

      const bassLp = ctx.createBiquadFilter();
      bassLp.type = "lowpass";
      bassLp.frequency.value = 170;
      bassLp.Q.value = 0.707;
      source.connect(bassLp);

      const bassGain = ctx.createGain();
      bassGain.gain.value = 0.85;
      bassLp.connect(bassGain);

      const wetGain = ctx.createGain();
      wetGain.gain.value = 0;
      vocalDip.connect(wetGain);
      bassGain.connect(wetGain);
      wetGain.connect(ctx.destination);

      const entry = { dryGain, wetGain, enabled: false };
      this.nodesByDeck.set(deck, entry);
      return entry;
    },
    isActive(deck) {
      const node = deck && this.nodesByDeck.get(deck);
      return Boolean(node && node.enabled);
    },
    setVocalMix(deck, mix01) {
      const node = deck && this.nodesByDeck.get(deck);
      if (!node || !node.enabled || !this.ctx) return;
      const mix = Math.max(0, Math.min(1, Number(mix01) || 0));
      const now = this.ctx.currentTime;
      node.dryGain.gain.setTargetAtTime(mix, now, 0.03);
      node.wetGain.gain.setTargetAtTime(1 - mix, now, 0.03);
    },
    setEnabled(deck, enabled, vocalMix) {
      if (!deck) return;
      if (!enabled && !this.nodesByDeck.has(deck)) return;
      try {
        const node = this._ensureDeck(deck);
        if (!node || !this.ctx) return;
        if (this.ctx.state === "suspended") {
          this.ctx.resume().catch(() => {});
        }
        const now = this.ctx.currentTime;
        const mix = Math.max(0, Math.min(1, vocalMix != null ? Number(vocalMix) : Number(state.vocalVolume || 0)));
        node.enabled = Boolean(enabled);
        node.dryGain.gain.setTargetAtTime(enabled ? mix : 1, now, 0.035);
        node.wetGain.gain.setTargetAtTime(enabled ? (1 - mix) : 0, now, 0.035);
      } catch (err) {
        console.warn("[VocalCut]", err);
      }
    },
  };

  const vocalMixer = {
    el: null,
    _getEl() {
      if (!this.el) this.el = document.getElementById("audio-vocal-deck");
      return this.el;
    },
    hasTrack() {
      const v = this._getEl();
      return Boolean(v && v.getAttribute("src"));
    },
    attach(url) {
      const v = this._getEl();
      if (!v) return;
      if (!url) {
        this.detach();
        return;
      }
      if (v.getAttribute("src") !== url) {
        v.src = url;
        v.load();
      }
      this.applyVolume();
      this.sync(true);
    },
    detach() {
      const v = this._getEl();
      if (!v) return;
      try { v.pause(); } catch (_) {}
      v.removeAttribute("src");
    },
    applyVolume() {
      const v = this._getEl();
      if (!v) return;
      const vv = Math.max(0, Math.min(1, Number(state.vocalVolume || 0)));
      v.volume = state.muted ? 0 : Math.max(0, Math.min(1, (state.volume || 1) * vv));
      if (vv <= 0.005) {
        try { v.pause(); } catch (_) {}
      } else if (state.instrumentalMode && !state.useYtIframe && v.getAttribute("src")) {
        this.sync(false);
      }
    },
    sync(forceSeek) {
      const v = this._getEl();
      const main = currentDeck();
      if (!v || !v.getAttribute("src") || !main) return;
      const vv = Math.max(0, Math.min(1, Number(state.vocalVolume || 0)));
      if (!state.instrumentalMode || state.useYtIframe || main.paused || vv <= 0.005) {
        try { if (!v.paused) v.pause(); } catch (_) {}
        return;
      }
      v.playbackRate = main.playbackRate || 1;
      v.volume = state.muted ? 0 : Math.max(0, Math.min(1, (state.volume || 1) * vv));
      const drift = Math.abs((v.currentTime || 0) - (main.currentTime || 0));
      if (forceSeek || drift > 0.14) {
        try { v.currentTime = Math.max(0, main.currentTime || 0); } catch (_) {}
      }
      if (v.paused) v.play().catch(() => {});
    },
  };

  function updateVocalControlUI() {
    const row = document.getElementById("np-vocal-row");
    const slider = document.getElementById("np-vocal-slider");
    const valEl = document.getElementById("np-vocal-val");
    if (!row) return;
    const pct = Math.round(Math.max(0, Math.min(1, Number(state.vocalVolume || 0))) * 100);
    if (slider) slider.value = String(pct);
    if (valEl) valEl.textContent = pct + "%";
    const canControl = Boolean(
      state.currentSong &&
      state.instrumentalMode &&
      !state.useYtIframe &&
      (vocalCutEngine.isActive(currentDeck()) ||
        vocalMixer.hasTrack() ||
        (state.currentDetail && state.currentDetail.vocals_url))
    );
    row.classList.toggle("hidden", !canControl);
  }

  function setVocalVolume(val01) {
    state.vocalVolume = Math.max(0, Math.min(1, Number(val01) || 0));
    vocalCutEngine.setVocalMix(currentDeck(), state.vocalVolume);
    vocalMixer.applyVolume();
    updateVocalControlUI();
  }

  const AI_SEP_MODELS = {
    umxhq: {
      key: "umxhq",
      label: "Open-Unmix HQ",
      shortLabel: "UMX-HQ",
      sizeLabel: "~34 MB",
      modelId: "umxhq_vocals.onnx",
      modelUrl: "https://huggingface.co/MixDirective/open-unmix-umxhq-vocals-onnx/resolve/main/model.onnx",
      preferWebGPU: false,
      mdxParams: {
        arch: "umxhq",
        n_fft: 4096,
        hop_length: 1024,
        dim_f: 2049,
        dim_t: 256,
        compensate: 1.0,
        primary_stem: "Vocals",
      },
    },
    mdx_hq5: {
      key: "mdx_hq5",
      label: "UVR MDX-Net Inst HQ 5",
      shortLabel: "MDX-HQ5",
      sizeLabel: "~56 MB",
      modelId: "UVR-MDX-NET-Inst_HQ_5.onnx",
      modelUrl: "https://huggingface.co/Politrees/UVR_resources/resolve/main/models/MDXNet/UVR-MDX-NET-Inst_HQ_5.onnx",
      preferWebGPU: true,
      mdxParams: {
        arch: "mdx",
        n_fft: 5120,
        hop_length: 1024,
        dim_f: 2560,
        dim_t: 256,
        compensate: 1.019,
        primary_stem: "Instrumental",
      },
    },
  };

  function isDesktopAiCapable() {
    const ua = navigator.userAgent || "";
    const isMobile = /Android|iPhone|iPad|iPod|Mobile|Opera Mini|IEMobile/i.test(ua);
    return !isMobile && typeof Worker !== "undefined" && typeof WebAssembly === "object";
  }

  let _aiSepWidgetHideTimer = 0;
  function updateAiSepWidget(opts) {
    const widget = document.getElementById("ai-sep-widget");
    if (!widget) return;
    if (_aiSepWidgetHideTimer) {
      clearTimeout(_aiSepWidgetHideTimer);
      _aiSepWidgetHideTimer = 0;
    }
    const o = opts || {};
    if (!o.visible) {
      widget.classList.add("hidden");
      widget.classList.remove("done", "error");
      const cf = document.getElementById("ai-sep-confirm");
      if (cf) cf.classList.add("hidden");
      return;
    }
    widget.classList.remove("hidden", "done", "error");
    if (o.status === "done") widget.classList.add("done");
    else if (o.status === "error") widget.classList.add("error");

    const titleEl = document.getElementById("ai-sep-title");
    const stageEl = document.getElementById("ai-sep-stage");
    const pctEl = document.getElementById("ai-sep-pct");
    const fillEl = document.getElementById("ai-sep-bar-fill");
    const cancelBtn = document.getElementById("ai-sep-cancel");

    if (titleEl && o.title != null) titleEl.textContent = o.title;
    if (stageEl && o.stage != null) stageEl.textContent = o.stage;
    const pct = Math.max(0, Math.min(100, Math.round(Number(o.pct || 0))));
    if (pctEl) pctEl.textContent = pct + "%";
    if (fillEl) fillEl.style.width = pct + "%";
    if (cancelBtn) cancelBtn.style.visibility = o.hideCancel || o.status === "done" || o.status === "error" ? "hidden" : "visible";

    if (o.status === "done" || o.status === "error") {
      const cf = document.getElementById("ai-sep-confirm");
      if (cf) cf.classList.add("hidden");
    }

    if (o.autoHideMs && o.autoHideMs > 0) {
      _aiSepWidgetHideTimer = setTimeout(() => {
        widget.classList.add("hidden");
        widget.classList.remove("done", "error");
        _aiSepWidgetHideTimer = 0;
      }, o.autoHideMs);
    }
  }

  const aiSepEngine = {
    worker: null,
    _cancelled: false,
    _stopping: false,
    _confirmOpen: false,
    _rejectActive: null,
    _killTimer: 0,
    _pendingReason: "",
    modelId: "umxhq_vocals.onnx",
    modelUrl: "https://huggingface.co/MixDirective/open-unmix-umxhq-vocals-onnx/resolve/main/model.onnx",
    mdxParams: AI_SEP_MODELS.umxhq.mdxParams,
    getSelectedModel() {
      return AI_SEP_MODELS[state.prefs.aiModel] || AI_SEP_MODELS.umxhq;
    },
    promptCancel() {
      if (!state.aiSepRunningVid || this._stopping) return;
      const cf = document.getElementById("ai-sep-confirm");
      if (!cf) {
        this.cancel({ reason: "Đã dừng tách beat AI an toàn." });
        return;
      }
      this._confirmOpen = !this._confirmOpen;
      cf.classList.toggle("hidden", !this._confirmOpen);
    },
    dismissCancelPrompt() {
      this._confirmOpen = false;
      const cf = document.getElementById("ai-sep-confirm");
      if (cf) cf.classList.add("hidden");
    },
    _finishCancel() {
      if (this._killTimer) {
        clearTimeout(this._killTimer);
        this._killTimer = 0;
      }
      const msg = this._pendingReason || "Đã dừng tách beat AI an toàn.";
      this._pendingReason = "";
      this._stopping = false;
      this._confirmOpen = false;
      state.aiSepRunningVid = "";
      state.aiSepProgressText = "";
      state.aiSepPct = 0;
      updateInstrumentalButtons();
      updateAiSepWidget({ visible: false });
      toast(msg);
    },
    cancel(opts) {
      this.dismissCancelPrompt();
      const reason = (opts && opts.reason) || "Đã dừng tách beat AI an toàn.";
      if (!state.aiSepRunningVid && !this._stopping) {
        updateAiSepWidget({ visible: false });
        return;
      }
      this._cancelled = true;
      this._pendingReason = reason;

      const w = this.worker;
      if (w && this._rejectActive) {
        // Graceful stop: let worker finish current chunk & dispose ONNX tensors without force-kill lag
        this._stopping = true;
        updateAiSepWidget({
          visible: true,
          stage: "Đang dừng an toàn (dọn RAM)…",
          pct: state.aiSepPct || 0,
          hideCancel: true,
        });
        try { w.postMessage({ type: "cancel" }); } catch (_) {}
        if (this._killTimer) clearTimeout(this._killTimer);
        this._killTimer = setTimeout(() => {
          if (this.worker === w) {
            try { w.terminate(); } catch (_) {}
            this.worker = null;
          }
          if (this._rejectActive) {
            const rej = this._rejectActive;
            this._rejectActive = null;
            rej(new Error("CANCELLED"));
          }
          this._finishCancel();
        }, 4500);
        return;
      }

      // Not inside worker inference yet (fetching/decoding audio) — stop immediately
      if (this._rejectActive) {
        const rej = this._rejectActive;
        this._rejectActive = null;
        rej(new Error("CANCELLED"));
      }
      this._finishCancel();
    },
    async _decodeTo44kStereo(bytes) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!AudioCtx || !OfflineCtx) throw new Error("Trình duyệt không hỗ trợ Web Audio API.");
      const tmpCtx = new AudioCtx();
      let decoded;
      try {
        const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        decoded = await tmpCtx.decodeAudioData(copy);
      } finally {
        tmpCtx.close().catch(() => {});
      }
      let rendered = decoded;
      const TARGET_SR = 44100;
      if (decoded.sampleRate !== TARGET_SR || decoded.numberOfChannels < 2) {
        const targetFrames = Math.max(1, Math.ceil(decoded.duration * TARGET_SR));
        const offline = new OfflineCtx(2, targetFrames, TARGET_SR);
        const src = offline.createBufferSource();
        src.buffer = decoded;
        src.connect(offline.destination);
        src.start(0);
        rendered = await offline.startRendering();
      }
      const left = new Float32Array(rendered.getChannelData(0));
      const right = new Float32Array(rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : rendered.getChannelData(0));
      return { left, right, sampleRate: TARGET_SR };
    },
    async separateYtmSong(song) {
      if (!song || song.source !== "ytmusic") return;
      if (!isDesktopAiCapable()) {
        toast("Tính năng tách AI chỉ khuyên dùng trên máy tính (Desktop).");
        return;
      }
      const vid = song.video_id;
      if (state.aiSepRunningVid && state.aiSepRunningVid !== vid) {
        toast("Đang tách AI một bài khác, vui lòng chờ hoặc nhấn Hủy (✕).");
        return;
      }
      if (state.aiSepRunningVid === vid) {
        toast("Đang tách AI bài này (" + (state.aiSepProgressText || "...") + ")");
        return;
      }

      const modelCfg = this.getSelectedModel();
      const cached = liveInstCache.get(vid);
      if (cached && cached.aiBlobUrl && cached.aiModelKey === modelCfg.key) {
        if (state.currentSong && state.currentSong.video_id === vid) {
          state.instrumentalMode = true;
          vocalCutEngine.setEnabled(currentDeck(), false);
          swapDeckUrlPreserveTime(cached.aiBlobUrl, "AI Beat · " + modelCfg.shortLabel);
          if (cached.aiVocBlobUrl) vocalMixer.attach(cached.aiVocBlobUrl);
          updateInstrumentalButtons();
          updateVocalControlUI();
          toast("Đã chuyển sang Beat AI sạch (" + modelCfg.shortLabel + ")");
        }
        return;
      }

      const trackTitle = song.title || "Bài hát";
      if (this._stopping) {
        toast("Đang dọn RAM từ bài trước, vui lòng đợi 1–2 giây...");
        return;
      }
      this._cancelled = false;
      this._stopping = false;
      this.dismissCancelPrompt();
      state.aiSepRunningVid = vid;
      state.aiSepProgressText = "Tải…";
      state.aiSepPct = 0;
      updateInstrumentalButtons();
      updateAiSepWidget({
        visible: true,
        title: "Tách AI: " + trackTitle,
        stage: "Đang tải audio…",
        pct: 8,
      });

      let timeoutTimer = 0;
      try {
        let streamUrl = state.currentSong && state.currentSong.video_id === vid ? state.currentYtmUrl : "";
        if (!streamUrl) {
          const ytp = await ytBridge.call("yt.player", { videoId: vid }, 18000);
          streamUrl = ytp && ytp.url ? ytp.url : "";
        }
        if (this._cancelled) return;
        if (!streamUrl) throw new Error("Không lấy được link audio YT Music.");

        const entry = await ensureYtmAudioBlob(vid, streamUrl);
        if (this._cancelled) return;
        state.aiSepProgressText = "Giải mã…";
        updateInstrumentalButtons();
        updateAiSepWidget({
          visible: true,
          title: "Tách AI: " + trackTitle,
          stage: "Giải mã 44.1kHz…",
          pct: 14,
        });

        const { left, right, sampleRate } = await this._decodeTo44kStereo(entry.origBytes);
        if (this._cancelled) return;

        if (!this.worker) {
          this.worker = new Worker("/static/client-sep-worker.js?v=3");
        }
        const worker = this.worker;

        const msg = await new Promise((resolve, reject) => {
          this._rejectActive = reject;
          timeoutTimer = setTimeout(() => {
            try { worker.terminate(); } catch (_) {}
            if (this.worker === worker) this.worker = null;
            reject(new Error("Quá thời gian chờ (3 phút). Đã tự dừng để tránh lag máy."));
          }, 180000);

          worker.onmessage = (ev) => {
            const d = ev.data || {};
            if (d.type === "progress") {
              if (d.pct != null) {
                const isModel = d.stage === "model";
                if (!isModel && (d.stage === "separate" || d.stage === "encode")) {
                  state.aiSepPct = Math.max(0, Math.min(100, Number(d.pct || 0)));
                }
                state.aiSepProgressText = isModel ? ("Model " + d.pct + "%") : (d.pct + "%");
                updateInstrumentalButtons();
                let stageLabel = "Đang tách beat (WASM CPU)…";
                if (isModel) {
                  stageLabel = "Tải model AI (lần đầu) · " + d.pct + "%";
                } else if (d.stage === "init") {
                  stageLabel = "Khởi tạo AI trên CPU…";
                } else if (d.stage === "encode") {
                  stageLabel = "Đóng gói beat…";
                } else if (d.etaSeconds && d.etaSeconds > 0) {
                  stageLabel = "Đang tách (" + (d.provider || "WASM CPU") + ") · còn ~" + d.etaSeconds + "s";
                } else if (d.chunk && d.totalChunks) {
                  stageLabel = "Đang tách đoạn " + d.chunk + "/" + d.totalChunks + "…";
                }
                if (!this._stopping) {
                  updateAiSepWidget({
                    visible: true,
                    title: "Tách AI: " + trackTitle,
                    stage: stageLabel,
                    pct: d.pct,
                  });
                }
              }
            } else if (d.type === "done") {
              this._rejectActive = null;
              resolve(d);
            } else if (d.type === "cancelled") {
              this._rejectActive = null;
              reject(new Error("CANCELLED"));
              if (this._stopping) this._finishCancel();
            } else if (d.type === "error") {
              this._rejectActive = null;
              reject(new Error(d.message || "Lỗi tách beat AI"));
            }
          };
          worker.onerror = (err) => {
            this._rejectActive = null;
            try { worker.terminate(); } catch (_) {}
            if (this.worker === worker) this.worker = null;
            reject(new Error((err && err.message) || "Worker tách beat gặp sự cố"));
          };
          worker.postMessage(
            {
              type: "separate",
              leftBuf: left.buffer,
              rightBuf: right.buffer,
              sampleRate,
              modelUrl: modelCfg.modelUrl,
              modelId: modelCfg.modelId,
              mdxParams: modelCfg.mdxParams,
              preferWebGPU: modelCfg.preferWebGPU,
              skipVocalsWav: false,
            },
            [left.buffer, right.buffer]
          );
        });

        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = 0; }
        if (this._cancelled) return;

        const aiBlobUrl = URL.createObjectURL(new Blob([msg.instWav], { type: "audio/wav" }));
        const aiVocBlobUrl = msg.vocWav ? URL.createObjectURL(new Blob([msg.vocWav], { type: "audio/wav" })) : "";
        const aiProvider = msg.provider || "WASM CPU";
        _touchLiveCache(vid, { aiBlobUrl, aiVocBlobUrl, aiProvider, aiModelKey: modelCfg.key });
        state.aiSepRunningVid = "";
        state.aiSepProgressText = "";
        state.aiSepPct = 0;
        updateInstrumentalButtons();
        updateAiSepWidget({
          visible: true,
          title: "Đã xong: " + trackTitle,
          stage: modelCfg.shortLabel + " (" + msg.elapsedSec + "s · " + aiProvider + ")",
          pct: 100,
          status: "done",
          autoHideMs: 2400,
        });
        toast(`✨ Tách beat ${modelCfg.shortLabel} xong (${msg.elapsedSec}s · ${aiProvider})!`);

        if (state.currentSong && state.currentSong.video_id === vid) {
          state.instrumentalMode = true;
          vocalCutEngine.setEnabled(currentDeck(), false);
          swapDeckUrlPreserveTime(aiBlobUrl, "AI Beat · " + modelCfg.shortLabel);
          if (aiVocBlobUrl) vocalMixer.attach(aiVocBlobUrl);
          updateInstrumentalButtons();
          updateVocalControlUI();
        }
      } catch (err) {
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = 0; }
        this._rejectActive = null;
        if (this._cancelled || (err && err.message === "CANCELLED")) {
          return;
        }
        state.aiSepRunningVid = "";
        state.aiSepProgressText = "";
        state.aiSepPct = 0;
        updateInstrumentalButtons();
        const errMsg = (err && err.message) || String(err);
        updateAiSepWidget({
          visible: true,
          title: "Tách AI lỗi",
          stage: errMsg,
          pct: 100,
          status: "error",
          autoHideMs: 3600,
        });
        toast("Tách AI lỗi: " + errMsg);
      }
    },
  };

  function swapDeckUrlPreserveTime(newUrl, qualityLabel, expectedSeq) {
    if (!newUrl) return;
    const seq = expectedSeq != null ? expectedSeq : state.playSeq;
    const d = currentDeck();
    const t = d.currentTime || 0;
    const wasPlaying = !d.paused;
    const qualityEl = document.getElementById("np-quality-tag");
    if (qualityEl && qualityLabel) {
      qualityEl.textContent = qualityLabel;
      qualityEl.classList.remove("hidden");
    }
    state.isBuffering = true;
    updatePlayerUI();
    d.src = newUrl;
    d.addEventListener(
      "loadedmetadata",
      function onMeta() {
        d.removeEventListener("loadedmetadata", onMeta);
        if (state.playSeq !== seq) return;
        try { d.currentTime = Math.min(t, d.duration || t); } catch (_) {}
        if (wasPlaying) d.play().then(() => { if (state.playSeq !== seq) { d.pause(); return; } syncAmllPlaybackState(true); vocalMixer.sync(true); }).catch(() => {});
        else { syncAmllPlaybackState(true); vocalMixer.sync(true); }
        state.isBuffering = false;
        updatePlayerUI();
        updateVocalControlUI();
      },
      { once: true }
    );
    d.load();
  }

  // -------------------------------------------------------------------
  // Encrypted Chunked Streaming Engine (AES-128-GCM + Progressive MSE)
  // -------------------------------------------------------------------
  const encStreamEngine = {
    _abortCtrl: null,
    _activeUrls: new Set(),
    abort() {
      if (this._abortCtrl) {
        try { this._abortCtrl.abort(); } catch (_) {}
        this._abortCtrl = null;
      }
    },
    revokeOld(keepUrl) {
      for (const u of Array.from(this._activeUrls)) {
        if (u !== keepUrl) {
          try { URL.revokeObjectURL(u); } catch (_) {}
          this._activeUrls.delete(u);
        }
      }
    },
    async _fetchDecryptChunk(base, sid, idx, key, signal) {
      const r = await fetch(`${base}/api/s/c/${encodeURIComponent(sid)}/${idx}`, { signal });
      if (!r.ok) throw new Error(`seg ${idx} HTTP ${r.status}`);
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.byteLength <= 12) throw new Error("seg too short");
      const iv = buf.subarray(0, 12);
      const cipher = buf.subarray(12);
      const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
      return {
        bytes: new Uint8Array(plainBuf),
        segCount: Number(r.headers.get("X-Seg-Count") || 1),
        mimeCode: String(r.headers.get("X-Seg-Mime") || "1"),
      };
    },
    async warmEdge(vid, isInst, signal) {
      if (!vid || !window.crypto || !window.crypto.subtle) return;
      const base = state.apiBase || "";
      try {
        const initRes = await fetch(`${base}/api/s/init`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: vid, m: isInst ? "inst" : "music" }),
          signal,
        });
        if (!initRes.ok) return;
        const init = await initRes.json();
        if (!init || !init.sid) return;
        await fetch(`${base}/api/s/c/${encodeURIComponent(init.sid)}/0`, { signal }).catch(() => {});
      } catch (_) {}
    },
    async resolveEncrypted(vid, isInst) {
      if (!window.crypto || !window.crypto.subtle) return null;
      this.abort();
      const ctrl = new AbortController();
      this._abortCtrl = ctrl;
      const base = state.apiBase || "";
      try {
        const initRes = await fetch(`${base}/api/s/init`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: vid, m: isInst ? "inst" : "music" }),
          signal: ctrl.signal,
        });
        if (!initRes.ok) return null;
        const init = await initRes.json();
        if (!init || !init.sid || !init.k) return null;

        const binKey = atob(init.k);
        const rawKey = new Uint8Array(binKey.length);
        for (let i = 0; i < binKey.length; i++) rawKey[i] = binKey.charCodeAt(i);
        const cryptoKey = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["decrypt"]);

        const first = await this._fetchDecryptChunk(base, init.sid, 0, cryptoKey, ctrl.signal);
        const segCount = Math.max(1, first.segCount || 1);
        const mimeCode = first.mimeCode;
        const isM4a = mimeCode === "2";
        const mime = isM4a ? "audio/mp4" : "audio/mpeg";
        const label = isInst ? "Instrumental" : (isM4a ? "M4A 256k" : "MP3");

        // Progressive MSE streaming for MP3 (instant start on chunk 0, zero playable URL in DevTools)
        if (!isM4a && window.MediaSource && MediaSource.isTypeSupported("audio/mpeg") && segCount > 1) {
          const ms = new MediaSource();
          const msUrl = URL.createObjectURL(ms);
          this._activeUrls.add(msUrl);
          ms.addEventListener("sourceopen", () => {
            let sb;
            try { sb = ms.addSourceBuffer("audio/mpeg"); } catch (_) { return; }
            const append = (bytes) =>
              new Promise((resolve) => {
                if (ctrl.signal.aborted || ms.readyState !== "open") return resolve();
                const onDone = () => { sb.removeEventListener("updateend", onDone); resolve(); };
                sb.addEventListener("updateend", onDone, { once: true });
                try { sb.appendBuffer(bytes); } catch (_) { sb.removeEventListener("updateend", onDone); resolve(); }
              });
            (async () => {
              await append(first.bytes);
              let nextIdx = 1;
              while (nextIdx < segCount && !ctrl.signal.aborted) {
                const batchEnd = Math.min(segCount, nextIdx + 2);
                const promises = [];
                for (let i = nextIdx; i < batchEnd; i++) {
                  promises.push(this._fetchDecryptChunk(base, init.sid, i, cryptoKey, ctrl.signal));
                }
                const results = await Promise.all(promises);
                for (const r of results) {
                  if (ctrl.signal.aborted) break;
                  await append(r.bytes);
                }
                nextIdx = batchEnd;
              }
              if (!ctrl.signal.aborted && ms.readyState === "open") {
                try { ms.endOfStream(); } catch (_) {}
              }
            })().catch(() => {
              if (ms.readyState === "open") {
                try { ms.endOfStream("network"); } catch (_) {}
              }
            });
          }, { once: true });
          return { url: msUrl, label, isInst, encrypted: true };
        }

        // Parallel decrypt + Blob assembly for M4A / single-chunk / Safari
        const chunks = new Array(segCount);
        chunks[0] = first.bytes;
        let nextIdx = 1;
        while (nextIdx < segCount && !ctrl.signal.aborted) {
          const batchEnd = Math.min(segCount, nextIdx + 4);
          const promises = [];
          for (let i = nextIdx; i < batchEnd; i++) {
            promises.push(
              this._fetchDecryptChunk(base, init.sid, i, cryptoKey, ctrl.signal).then((r) => ({ i, bytes: r.bytes }))
            );
          }
          const results = await Promise.all(promises);
          for (const item of results) chunks[item.i] = item.bytes;
          nextIdx = batchEnd;
        }
        if (ctrl.signal.aborted) return null;
        const blobUrl = URL.createObjectURL(new Blob(chunks, { type: mime }));
        this._activeUrls.add(blobUrl);
        return { url: blobUrl, label, isInst, encrypted: true };
      } catch (err) {
        if (err && err.name === "AbortError") return null;
        return null;
      }
    },
  };

  async function playSong(song, options) {
    if (!song) return;
    const opts = options || {};
    const vid = song.video_id;
    const isCrossfade = Boolean(opts.crossfade);

    // Monotonic generation token prevents any stale audio/metadata/lyrics from overwriting the active song
    state.playSeq = (state.playSeq || 0) + 1;
    const seq = state.playSeq;
    const isStale = () => state.playSeq !== seq;

    // Smart track-switch rule for on-device AI separation:
    // <= 50% -> gracefully auto-cancel to save CPU/RAM; > 50% -> finish in background & cache
    if (state.aiSepRunningVid && state.aiSepRunningVid !== vid && !aiSepEngine._stopping) {
      if ((state.aiSepPct || 0) <= 50) {
        aiSepEngine.cancel({ reason: "Đã tự dừng tách AI (≤50%) khi chuyển bài." });
      }
    }

    if (opts.context) state.playbackContext = opts.context;
    if (Array.isArray(opts.queue)) state.queue = opts.queue.slice();
    if (!isCrossfade && state.currentSong && state.currentSong.video_id !== vid) {
      state.historyPlayed.push(state.currentSong);
      if (state.historyPlayed.length > 40) state.historyPlayed.shift();
    }

    cancelPrefetch();
    // Stop previous track immediately on manual switch so old audio never plays under new info
    if (!isCrossfade) {
      decks[0].pause();
      decks[1].pause();
      state.isPlaying = false;
      updateProgressUI(0, Number(song.duration || 0));
    }
    state.lastStableCheckVid = vid;
    state.stableSeconds = 0;
    state.crossfadeTriggeredFor = null;
    state.currentSong = song;
    state.isBuffering = true;
    state.currentDetail = null;
    recordCooldown(vid);
    addRecentPlayed(vid);
    updatePlayerUI();
    updateAmbientColors(vid);
    refreshPlayingRows();

    // Update lyrics loading state (clear BOTH Now Playing and Side Drawer immediately)
    state.lyricsLines = [];
    state.amllRawLines = [];
    state.lyricsHasSync = false;
    state.lyricsRawPlain = "";
    state.lyricsSource = "";
    state.lyricsLoading = true;
    state.activeLyricIdx = -1;
    if (amllPlayer) {
      try {
        amllPlayer.setLyricLines([]);
        if (amllPlayer.pause) amllPlayer.pause();
      } catch (_) {}
    }
    if (drawerAmllPlayer) {
      try {
        drawerAmllPlayer.setLyricLines([]);
        if (drawerAmllPlayer.pause) drawerAmllPlayer.pause();
      } catch (_) {}
    }
    renderLyrics();

    let detail = null;
    let resolved = null;
    let useVocalCut = false;
    encStreamEngine.abort();
    state.useYtIframe = false;
    ytIframeDeck.stop();
    vocalCutEngine.setEnabled(decks[state.activeDeck], false);
    vocalCutEngine.setEnabled(decks[1 - state.activeDeck], false);
    vocalMixer.detach();
    state.currentYtmUrl = "";
    updateVocalControlUI();

    const fallbackToYtIframe = () => {
      if (isStale()) return;
      decks[0].pause();
      decks[0].removeAttribute("src");
      decks[1].pause();
      decks[1].removeAttribute("src");
      state.useYtIframe = true;
      state.isBuffering = true;
      const qualityEl = document.getElementById("np-quality-tag");
      if (qualityEl) {
        qualityEl.textContent = "YT IFrame";
        qualityEl.classList.remove("hidden");
      }
      ytIframeDeck.loadAndPlay(vid, Number(opts.startTime || 0), state.muted ? 0 : state.volume);
      updateMediaSession();
      updatePlayerUI();
      refreshPlayingRows();
      if (state.drawerOpen && state.drawerTab === "queue") renderDrawer();
      if (state.npOpen && state.npRightTab === "queue") renderNpQueue();
    };

    if (song.source === "ytmusic") {
      // Request lyrics in parallel (LRCLIB synced + YouTube Music extension) before any fallback
      fetchYtmLyrics(song, false, seq);
      if (ytBridge.connected) {
        try {
          const ytp = await ytBridge.call("yt.player", { videoId: vid }, 18000);
          if (isStale()) return;
          if (ytp && ytp.url) {
            state.currentYtmUrl = ytp.url;
            const cached = liveInstCache.get(vid);
            if (state.instrumentalMode) {
              if (cached && cached.aiBlobUrl) {
                resolved = { url: cached.aiBlobUrl, label: "AI Beat (" + (cached.aiProvider || "WASM CPU") + ")", isInst: true };
              } else {
                // 0ms instant Mid/Side Vocal Cut directly on CORS-enabled <audio> deck (zero Extension download)
                resolved = { url: ytp.url, label: "Live Vocal Cut (0s)", isInst: true };
                useVocalCut = true;
              }
            } else {
              resolved = { url: ytp.url, label: ytp.label || "YT Music", isInst: false };
            }
            if (ytp.duration && !song.duration) song.duration = ytp.duration;
          }
        } catch (err) {
          console.warn("[Zunni] yt.player fallback to IFrame:", err);
        }
        if (isStale() || !state.currentSong || state.currentSong.video_id !== vid) return;
      }
      if (!resolved || !resolved.url) {
        fallbackToYtIframe();
        return;
      }
    } else {
      try {
        detail = await fetchSongDetail(vid);
      } catch (_) {
        // Fallback to direct media URL
      }
      if (isStale() || !state.currentSong || state.currentSong.video_id !== vid) return;
      state.currentDetail = detail;
      // Parse lyrics (guarded by generation token)
      loadLyricsFromDetail(detail, seq);
      resolved = await encStreamEngine.resolveEncrypted(vid, state.instrumentalMode);
      if (isStale() || !state.currentSong || state.currentSong.video_id !== vid) return;
      if (!resolved) {
        resolved = resolveAudioUrl(detail, vid, state.instrumentalMode);
      }
    }
    if (isStale()) return;
    if (!resolved || !resolved.url) {
      state.isBuffering = false;
      state.isPlaying = false;
      updatePlayerUI();
      return;
    }
    const qualityEl = document.getElementById("np-quality-tag");
    if (qualityEl) {
      qualityEl.textContent = resolved.label;
      qualityEl.classList.remove("hidden");
    }

    const targetVol = state.muted ? 0 : state.volume;

    if (isCrossfade && state.prefs.crossfadeSec > 0 && state.playbackContext !== "album") {
      await runCrossfadeTo(resolved.url, state.prefs.crossfadeSec, targetVol, seq);
      if (isStale()) return;
    } else {
      const d = currentDeck();
      const other = standbyDeck();
      other.pause();
      other.removeAttribute("src");
      d.src = resolved.url;
      encStreamEngine.revokeOld(resolved.url);
      d.volume = targetVol;
      d.currentTime = Number(opts.startTime || 0);
      if (useVocalCut) vocalCutEngine.setEnabled(d, true, state.vocalVolume);
      else if (state.instrumentalMode) {
        if (song.source === "ytmusic") {
          const cached = liveInstCache.get(vid);
          if (cached && cached.aiVocBlobUrl) vocalMixer.attach(cached.aiVocBlobUrl);
        } else if (detail && detail.vocals_url) {
          vocalMixer.attach(detail.vocals_url);
        }
      }
      updateVocalControlUI();
      try {
        await d.play();
        if (isStale()) { d.pause(); return; }
        state.isPlaying = true;
        syncAmllPlaybackState(true);
      } catch (err) {
        if (isStale()) { d.pause(); return; }
        let blobPlayed = false;
        if (err && err.name !== "AbortError" && song.source === "ytmusic" && state.currentYtmUrl && !String(resolved.url).startsWith("blob:")) {
          try {
            const entry = await ensureYtmAudioBlob(vid, state.currentYtmUrl);
            if (isStale()) return;
            d.src = entry.origBlobUrl;
            d.currentTime = Number(opts.startTime || 0);
            await d.play();
            if (isStale()) { d.pause(); return; }
            state.isPlaying = true;
            syncAmllPlaybackState(true);
            blobPlayed = true;
          } catch (_) {}
        }
        if (isStale()) return;
        if (!blobPlayed) {
          if (err && err.name !== "AbortError" && song.source === "ytmusic") {
            fallbackToYtIframe();
            return;
          }
          state.isPlaying = false;
          if (err && err.name !== "AbortError") {
            toast("Không thể phát bài này — thử bài tiếp theo");
          }
        }
      }
      if (isStale()) return;
      state.isBuffering = false;
    }

    updateMediaSession();
    updatePlayerUI();
    refreshPlayingRows();
    if (state.drawerOpen && state.drawerTab === "queue") renderDrawer();
    if (state.npOpen && state.npRightTab === "queue") renderNpQueue();
  }

  function runCrossfadeTo(nextUrl, fadeSec, targetVol, expectedSeq) {
    const seq = expectedSeq != null ? expectedSeq : state.playSeq;
    return new Promise((resolve) => {
      state.isCrossfading = true;
      const outDeck = currentDeck();
      const inDeck = standbyDeck();
      inDeck.src = nextUrl;
      inDeck.volume = 0;
      inDeck.currentTime = 0;
      inDeck.play().then(() => {
        if (state.playSeq !== seq) {
          inDeck.pause();
          state.isCrossfading = false;
          resolve();
          return;
        }
        state.activeDeck = 1 - state.activeDeck;
        state.isPlaying = true;
        state.isBuffering = false;
        syncAmllPlaybackState(true);
        const steps = 24;
        const intervalMs = Math.max(40, (fadeSec * 1000) / steps);
        let step = 0;
        const timer = setInterval(() => {
          if (state.playSeq !== seq) {
            clearInterval(timer);
            state.isCrossfading = false;
            resolve();
            return;
          }
          step++;
          const t = Math.min(1, step / steps);
          // Equal-power curve
          inDeck.volume = Math.sin(t * Math.PI * 0.5) * targetVol;
          outDeck.volume = Math.cos(t * Math.PI * 0.5) * targetVol;
          if (t >= 1) {
            clearInterval(timer);
            outDeck.pause();
            outDeck.removeAttribute("src");
            state.isCrossfading = false;
            resolve();
          }
        }, intervalMs);
      }).catch(() => {
        state.isCrossfading = false;
        if (state.playSeq === seq) state.isBuffering = false;
        resolve();
      });
    });
  }

  async function togglePlayPause() {
    if (!state.currentSong) {
      const first = state.songs.find((s) => s.playable);
      if (first) playSong(first, { context: "generic" });
      return;
    }
    const d = currentDeck();
    if (d.paused) {
      try {
        await d.play();
        state.isPlaying = true;
      } catch (_) {}
    } else {
      d.pause();
      state.isPlaying = false;
      cancelPrefetch();
    }
    updatePlayerUI();
    refreshPlayingRows();
  }

  async function hotSwapInstrumental() {
    if (state.useYtIframe) {
      toast("Đang phát qua YouTube IFrame — chưa hỗ trợ tách beat trực tiếp cho bài này");
      return;
    }
    if (state.currentSong && state.currentSong.source === "ytmusic") {
      const vid = state.currentSong.video_id;
      const d = currentDeck();
      const cached = liveInstCache.get(vid);
      const turningOn = !state.instrumentalMode;
      state.instrumentalMode = turningOn;
      updateInstrumentalButtons();

      if (turningOn) {
        if (cached && cached.aiBlobUrl) {
          vocalCutEngine.setEnabled(d, false);
          swapDeckUrlPreserveTime(cached.aiBlobUrl, "AI Beat (" + (cached.aiProvider || "WASM CPU") + ")");
          if (cached.aiVocBlobUrl) vocalMixer.attach(cached.aiVocBlobUrl);
          updateVocalControlUI();
          toast("Đã chuyển sang Beat AI sạch");
          return;
        }
        // 0ms instant Mid/Side Vocal Cut directly on the playing CORS-enabled <audio> deck
        // (zero yt.fetchAudio round-trip, zero Extension timeout!)
        vocalMixer.detach();
        vocalCutEngine.setEnabled(d, true, state.vocalVolume);
        const qualityEl = document.getElementById("np-quality-tag");
        if (qualityEl) {
          qualityEl.textContent = "Live Vocal Cut (0s)";
          qualityEl.classList.remove("hidden");
        }
        updateVocalControlUI();
        toast(isDesktopAiCapable()
          ? "Đã bật tách beat nhanh (0s) — bấm ✨ Tách AI để tách sạch hơn"
          : "Đã bật tách beat nhanh (0s)");
        return;
      } else {
        vocalCutEngine.setEnabled(d, false);
        vocalMixer.detach();
        const origUrl = (cached && cached.origBlobUrl) || state.currentYtmUrl;
        if (cached && cached.aiBlobUrl && d.src === cached.aiBlobUrl && origUrl) {
          swapDeckUrlPreserveTime(origUrl, "YT Music");
        } else {
          const qualityEl = document.getElementById("np-quality-tag");
          if (qualityEl) qualityEl.textContent = "YT Music";
        }
        updateVocalControlUI();
        toast("Chế độ Bản gốc");
        return;
      }
    }

    state.instrumentalMode = !state.instrumentalMode;
    updateInstrumentalButtons();
    toast(state.instrumentalMode ? "Chế độ Instrumental (Không lời)" : "Chế độ Bản gốc");
    if (!state.currentSong) return;

    vocalCutEngine.setEnabled(currentDeck(), false);
    if (state.instrumentalMode && state.currentDetail && state.currentDetail.vocals_url) {
      vocalMixer.attach(state.currentDetail.vocals_url);
    } else {
      vocalMixer.detach();
    }
    updateVocalControlUI();
    const seq = state.playSeq;
    const d = currentDeck();
    const t = d.currentTime || 0;
    const wasPlaying = !d.paused;
    let resolved = await encStreamEngine.resolveEncrypted(state.currentSong.video_id, state.instrumentalMode);
    if (state.playSeq !== seq) return;
    if (!resolved || !resolved.url) {
      resolved = resolveAudioUrl(state.currentDetail, state.currentSong.video_id, state.instrumentalMode);
    }
    if (!resolved || !resolved.url) return;

    const qualityEl = document.getElementById("np-quality-tag");
    if (qualityEl && resolved.label) {
      qualityEl.textContent = resolved.label;
      qualityEl.classList.remove("hidden");
    }

    state.isBuffering = true;
    updatePlayerUI();
    d.src = resolved.url;
    encStreamEngine.revokeOld(resolved.url);
    d.addEventListener(
      "loadedmetadata",
      function onMeta() {
        d.removeEventListener("loadedmetadata", onMeta);
        if (state.playSeq !== seq) return;
        try { d.currentTime = Math.min(t, d.duration || t); } catch (_) {}
        if (wasPlaying) d.play().then(() => { if (state.playSeq !== seq) { d.pause(); return; } syncAmllPlaybackState(true); vocalMixer.sync(true); }).catch(() => {});
        else { syncAmllPlaybackState(true); vocalMixer.sync(true); }
        state.isBuffering = false;
        updatePlayerUI();
        updateVocalControlUI();
      },
      { once: true }
    );
    d.load();
  }

  function playNext(opts) {
    const o = opts || {};
    if (state.repeatMode === "one" && state.currentSong && o.auto) {
      const d = currentDeck();
      d.currentTime = 0;
      d.play().catch(() => {});
      return;
    }
    if (state.queue.length > 0) {
      let nextIdx = 0;
      if (state.shuffle && state.playbackContext !== "album") {
        nextIdx = Math.floor(Math.random() * state.queue.length);
      }
      const next = state.queue.splice(nextIdx, 1)[0];
      playSong(next, { crossfade: Boolean(o.crossfade) });
      return;
    }
    if (state.prefs.autoplay || state.repeatMode === "all") {
      const picked = pickSmartNextSong(state.currentSong, [state.currentSong && state.currentSong.video_id]);
      if (picked) {
        playSong(picked, { context: "radio", crossfade: Boolean(o.crossfade) });
        return;
      }
    }
    state.isPlaying = false;
    updatePlayerUI();
  }

  function playPrev() {
    const d = currentDeck();
    if (d.currentTime > 3.5) {
      d.currentTime = 0;
      return;
    }
    if (state.historyPlayed.length > 0) {
      const prev = state.historyPlayed.pop();
      if (state.currentSong) state.queue.unshift(state.currentSong);
      playSong(prev);
    } else if (d.currentTime > 0) {
      d.currentTime = 0;
    }
  }

  // Bind events on both audio decks
  decks.forEach((deck, idx) => {
    deck.addEventListener("timeupdate", () => {
      if (idx !== state.activeDeck) return;
      const cur = deck.currentTime || 0;
      const dur = deck.duration || (state.currentSong && state.currentSong.duration) || 0;
      updateProgressUI(cur, dur);
      vocalMixer.sync(false);

      // Post-stabilize 3-song + Instrumental prefetch
      if (state.isPlaying && !state.isBuffering && state.currentSong) {
        if (cur >= 4 && state.lastStableCheckVid === state.currentSong.video_id) {
          state.lastStableCheckVid = null;
          schedulePostStabilizePrefetch();
        }
      }

      // Crossfade trigger before track end
      const fadeSec = state.prefs.crossfadeSec || 0;
      if (
        fadeSec > 0 &&
        dur > fadeSec + 6 &&
        state.playbackContext !== "album" &&
        state.repeatMode !== "one" &&
        !state.isCrossfading &&
        state.currentSong &&
        state.crossfadeTriggeredFor !== state.currentSong.video_id &&
        dur - cur <= fadeSec
      ) {
        if (state.queue.length > 0 || state.prefs.autoplay) {
          state.crossfadeTriggeredFor = state.currentSong.video_id;
          playNext({ auto: true, crossfade: true });
        }
      }

      // Sleep timer 10s fade-out
      if (state.sleepEndTime > 0) {
        const remainMs = state.sleepEndTime - Date.now();
        if (remainMs <= 10000 && remainMs > 0) {
          deck.volume = (state.muted ? 0 : state.volume) * (remainMs / 10000);
        }
      }
    });

    deck.addEventListener("waiting", () => {
      if (idx !== state.activeDeck) return;
      state.isBuffering = true;
      updatePlayerUI();
      syncAmllPlaybackState(false);
    });
    deck.addEventListener("playing", () => {
      if (idx !== state.activeDeck) return;
      state.isBuffering = false;
      state.isPlaying = true;
      updatePlayerUI();
      refreshPlayingRows();
      syncAmllPlaybackState(false);
      vocalMixer.sync(true);
    });
    deck.addEventListener("seeked", () => {
      if (idx !== state.activeDeck) return;
      vocalMixer.sync(true);
    });
    deck.addEventListener("pause", () => {
      if (idx !== state.activeDeck || state.isCrossfading) return;
      state.isPlaying = false;
      updatePlayerUI();
      refreshPlayingRows();
      syncAmllPlaybackState(false);
      vocalMixer.sync(false);
    });
    deck.addEventListener("ended", () => {
      if (idx !== state.activeDeck) return;
      if (state.sleepEndOfTrack) {
        state.sleepEndOfTrack = false;
        updateSleepUI();
        state.isPlaying = false;
        updatePlayerUI();
        toast("Đã dừng phát theo hẹn giờ");
        return;
      }
      playNext({ auto: true, crossfade: false });
    });
  });

  // -------------------------------------------------------------------
  // MediaSession API (OS Lock Screen / Hardware Keys)
  // -------------------------------------------------------------------
  function updateMediaSession() {
    if (!("mediaSession" in navigator) || !state.currentSong) return;
    const s = state.currentSong;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: s.title + (state.instrumentalMode ? " (Instrumental)" : ""),
        artist: s.artist,
        album: s.album || "Zunni Music",
        artwork: [
          { src: thumbUrl(s.video_id), sizes: "512x512", type: "image/jpeg" },
        ],
      });
      navigator.mediaSession.setActionHandler("play", () => togglePlayPause());
      navigator.mediaSession.setActionHandler("pause", () => togglePlayPause());
      navigator.mediaSession.setActionHandler("previoustrack", () => playPrev());
      navigator.mediaSession.setActionHandler("nexttrack", () => playNext());
      navigator.mediaSession.setActionHandler("seekto", (d) => {
        if (d.seekTime != null) currentDeck().currentTime = d.seekTime;
      });
    } catch (_) {}
  }

  // -------------------------------------------------------------------
  // Dynamic Ambient Color Extraction
  // -------------------------------------------------------------------
  // Ambient 2D mesh canvas (0% CPU when paused / closed)
  const mesh = {
    cur: [[110, 26, 58], [48, 36, 112], [24, 62, 92], [92, 22, 74]],
    target: [[110, 26, 58], [48, 36, 112], [24, 62, 92], [92, 22, 74]],
    phase: 0,
    raf: 0,
    last: 0,
    staticDrawn: false,
  };

  function hslToRgb(h, s, l) {
    const k = (n) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
  }

  function setMeshTargetFromHue(h1) {
    mesh.target = [
      hslToRgb(h1, 0.7, 0.34),
      hslToRgb((h1 + 52) % 360, 0.66, 0.3),
      hslToRgb((h1 + 140) % 360, 0.62, 0.3),
      hslToRgb((h1 + 300) % 360, 0.66, 0.3),
    ];
    mesh.staticDrawn = false;
    startMeshLoop();
  }

  function startMeshLoop() {
    if (mesh.raf || !state.npOpen || document.hidden) return;
    mesh.raf = requestAnimationFrame(drawMesh);
  }

  function drawMesh(now) {
    mesh.raf = 0;
    const cv = document.getElementById("np-mesh-canvas");
    if (!cv || !state.npOpen || document.hidden) return;
    const moving = state.isPlaying;
    let converging = false;
    for (let i = 0; i < 4; i++) {
      for (let k = 0; k < 3; k++) {
        const d = mesh.target[i][k] - mesh.cur[i][k];
        if (Math.abs(d) > 0.6) {
          mesh.cur[i][k] += d * 0.06;
          converging = true;
        }
      }
    }
    if (!moving && !converging && mesh.staticDrawn) return;
    if (now - mesh.last >= 33) {
      const dt = Math.min(0.1, (now - (mesh.last || now)) / 1000);
      mesh.last = now;
      if (moving) mesh.phase += dt * 0.42;
      const ctx = cv.getContext("2d", { alpha: false });
      if (ctx) {
        const w = cv.width;
        const h = cv.height;
        const c = mesh.cur.map((x) => x.map(Math.round));
        const p = mesh.phase;
        ctx.globalCompositeOperation = "source-over";
        ctx.fillStyle = `rgb(${Math.round(c[0][0] * 0.25)},${Math.round(c[0][1] * 0.25)},${Math.round(c[0][2] * 0.28)})`;
        ctx.fillRect(0, 0, w, h);
        const blobs = [
          { cx: 0.28 + Math.sin(p * 0.9) * 0.18, cy: 0.30 + Math.cos(p * 0.7) * 0.16, r: 0.68, c: c[0] },
          { cx: 0.74 + Math.cos(p * 0.8) * 0.17, cy: 0.34 + Math.sin(p * 1.1) * 0.18, r: 0.66, c: c[1] },
          { cx: 0.34 + Math.cos(p * 1.05) * 0.19, cy: 0.72 + Math.sin(p * 0.75) * 0.16, r: 0.65, c: c[2] },
          { cx: 0.72 + Math.sin(p * 0.65) * 0.16, cy: 0.70 + Math.cos(p * 0.95) * 0.17, r: 0.62, c: c[3] },
        ];
        ctx.globalCompositeOperation = "lighter";
        for (const b of blobs) {
          const g = ctx.createRadialGradient(b.cx * w, b.cy * h, 0, b.cx * w, b.cy * h, b.r * w);
          g.addColorStop(0, `rgba(${b.c[0]},${b.c[1]},${b.c[2]},0.62)`);
          g.addColorStop(1, `rgba(${b.c[0]},${b.c[1]},${b.c[2]},0)`);
          ctx.fillStyle = g;
          ctx.fillRect(0, 0, w, h);
        }
        ctx.globalCompositeOperation = "source-over";
      }
      mesh.staticDrawn = !moving && !converging;
    }
    mesh.raf = requestAnimationFrame(drawMesh);
  }

  function updateAmbientColors(vid) {
    if (vid === state.lastArtVid) return;
    state.lastArtVid = vid;
    const url = thumbUrl(vid);

    // Crossfade blurred artwork layers
    const layerA = document.getElementById("np-bg-img-a");
    const layerB = document.getElementById("np-bg-img-b");
    if (layerA && layerB) {
      state.bgLayerIdx = 1 - state.bgLayerIdx;
      const incoming = state.bgLayerIdx === 0 ? layerA : layerB;
      const outgoing = state.bgLayerIdx === 0 ? layerB : layerA;
      incoming.style.backgroundImage = `url("${url}")`;
      incoming.classList.add("active");
      outgoing.classList.remove("active");
    }

    // Deterministic fallback hues immediately
    let h = 0;
    for (let i = 0; i < String(vid).length; i++) h = (h * 31 + vid.charCodeAt(i)) | 0;
    const h1 = Math.abs(h) % 360;
    document.documentElement.style.setProperty("--np-c1", `hsl(${h1}, 78%, 48%)`);
    document.documentElement.style.setProperty("--np-c2", `hsl(${(h1 + 52) % 360}, 74%, 44%)`);
    document.documentElement.style.setProperty("--np-c3", `hsl(${(h1 + 140) % 360}, 70%, 42%)`);
    setMeshTargetFromHue(h1);

    // Try canvas color sampling if CORS permits
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const cv = document.createElement("canvas");
        cv.width = 16;
        cv.height = 16;
        const ctx = cv.getContext("2d");
        ctx.drawImage(img, 0, 0, 16, 16);
        const data = ctx.getImageData(0, 0, 16, 16).data;
        const p1 = `rgb(${data[40]}, ${data[41]}, ${data[42]})`;
        const p2 = `rgb(${data[420]}, ${data[421]}, ${data[422]})`;
        const p3 = `rgb(${data[780]}, ${data[781]}, ${data[782]})`;
        document.documentElement.style.setProperty("--np-c1", p1);
        document.documentElement.style.setProperty("--np-c2", p2);
        document.documentElement.style.setProperty("--np-c3", p3);
        const q = (x, y) => {
          const o = (y * 16 + x) * 4;
          const r = data[o], g = data[o + 1], b = data[o + 2];
          // Boost saturation slightly & keep it rich but not washed out
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          const f = mx - mn < 24 ? 1 : 1.12;
          const av = (r + g + b) / 3;
          const cl = (v) => Math.max(0, Math.min(255, Math.round(av + (v - av) * f)));
          return [cl(r), cl(g), cl(b)];
        };
        mesh.target = [q(4, 4), q(12, 4), q(4, 12), q(12, 12)];
        mesh.staticDrawn = false;
        startMeshLoop();
      } catch (_) {}
    };
    img.src = url;
  }

  // -------------------------------------------------------------------
  // AMLL Word-by-Word Synced Lyrics Engine
  // -------------------------------------------------------------------
  function parseTimestampSec(str) {
    if (!str) return 0;
    const s = String(str).trim();
    if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
    const m = s.match(/(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)/);
    if (!m) return 0;
    return (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60) + parseFloat(m[3]);
  }

  let amllPlayer = null;
  let drawerAmllPlayer = null;
  let amllLastFrameMs = 0;

  function sanitizeTtmlForAMLL(rawText) {
    let s = String(rawText || "").replace(/^\uFEFF/, "").trim();
    if (!s) return "";
    s = s.replace(/<tt(\b[^>]*)>/i, (full, attrs) => {
      let extra = "";
      if (!/\bxmlns\s*=/.test(attrs)) extra += ' xmlns="http://www.w3.org/ns/ttml"';
      if (/\bitunes:/i.test(s) && !/\bxmlns:itunes\s*=/.test(attrs)) extra += ' xmlns:itunes="http://music.apple.com/lyric-ttml-internal"';
      if (/\bttm:/i.test(s) && !/\bxmlns:ttm\s*=/.test(attrs)) extra += ' xmlns:ttm="http://www.w3.org/ns/ttml#metadata"';
      if (/\btts:/i.test(s) && !/\bxmlns:tts\s*=/.test(attrs)) extra += ' xmlns:tts="http://www.w3.org/ns/ttml#styling"';
      return `<tt${attrs}${extra}>`;
    });
    let autoIdx = 1;
    s = s.replace(/<p(\b[^>]*)>/gi, (full, attrs) => {
      if (/\bitunes:key\s*=|\bkey\s*=/i.test(attrs)) return full;
      return `<p itunes:key="L${autoIdx++}"${attrs}>`;
    });
    return s;
  }

  function parseTtmlLyrics(xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, "application/xml");
    if (doc.querySelector("parsererror")) return [];
    const lines = [];
    const ps = doc.querySelectorAll("p");
    ps.forEach((p) => {
      const begin = parseTimestampSec(p.getAttribute("begin"));
      const end = parseTimestampSec(p.getAttribute("end")) || begin + 4;
      const words = [];
      let roman = "";
      p.childNodes.forEach((node) => {
        if (node.nodeType === 1 && node.tagName.toLowerCase().endsWith("span")) {
          const role = (node.getAttribute("ttm:role") || "").toLowerCase();
          if (role === "x-roman") {
            roman += (roman ? " " : "") + node.textContent;
            return;
          }
          if (role === "x-translation" || role === "x-bg") return;
          const wb = parseTimestampSec(node.getAttribute("begin"));
          const we = parseTimestampSec(node.getAttribute("end")) || wb + 0.4;
          words.push({ start: wb, end: we, text: node.textContent || "" });
        } else if (node.nodeType === 3) {
          const txt = node.textContent || "";
          if (!txt) return;
          if (/^\s+$/.test(txt)) {
            if (words.length && !/\s$/.test(words[words.length - 1].text)) {
              words[words.length - 1].text += " ";
            }
          } else {
            words.push({ start: begin, end: end, text: txt });
          }
        }
      });
      const text = words.length ? words.map((w) => w.text).join("").replace(/\s+/g, " ").trim() : p.textContent.replace(/\s+/g, " ").trim();
      if (!text) return;
      lines.push({
        start: begin,
        end,
        text,
        roman: roman.trim(),
        words: words.length > 1 ? words : [],
      });
    });
    return lines;
  }

  function convertLinesToAMLL(lines) {
    return (lines || []).map((l) => {
      const startMs = Math.round((l.start || 0) * 1000);
      const endMs = Math.round((l.end || l.start + 4) * 1000);
      const words = l.words && l.words.length
        ? l.words.map((w) => ({
            startTime: Math.round((w.start || l.start || 0) * 1000),
            endTime: Math.round((w.end || w.start + 0.4) * 1000),
            word: w.text,
            romanWord: "",
          }))
        : [{ startTime: startMs, endTime: endMs, word: l.text, romanWord: "" }];
      return {
        words,
        startTime: startMs,
        endTime: endMs,
        translatedLyric: "",
        romanLyric: l.roman || "",
        isBG: false,
        isDuet: false,
      };
    });
  }

  function restoreAmllAfterShow() {
    if (!amllPlayer || !state.lyricsHasSync || !state.amllRawLines.length) return;
    const curMs = Math.max(0, Math.round(((currentDeck().currentTime || 0) * 1000) + state.lyricsOffsetMs));
    requestAnimationFrame(() => {
      try {
        if (amllPlayer.calcLayout) amllPlayer.calcLayout(true);
        if (amllPlayer.rebuildLyricView) amllPlayer.rebuildLyricView(curMs);
        if (amllPlayer.resetScroll) amllPlayer.resetScroll();
        amllPlayer.setCurrentTime(curMs, true);
        if (state.isPlaying && !state.isBuffering) {
          if (amllPlayer.resume) amllPlayer.resume();
        } else {
          if (amllPlayer.pause) amllPlayer.pause();
        }
        amllPlayer.update(0);
        amllLastFrameMs = performance.now();
      } catch (_) {}
    });
  }

  function syncAmllPlaybackState(isSeek) {
    const curMs = Math.max(0, Math.round(((currentDeck().currentTime || 0) * 1000) + state.lyricsOffsetMs));
    const syncOne = (p) => {
      if (!p) return;
      if (isSeek) {
        try { p.setCurrentTime(curMs, true); } catch (_) {}
      }
      if (state.isPlaying && !state.isBuffering) {
        if (p.resume) { try { p.resume(); } catch (_) {} }
      } else {
        if (p.pause) { try { p.pause(); } catch (_) {} }
      }
    };
    syncOne(amllPlayer);
    syncOne(drawerAmllPlayer);
  }

  function ensureDrawerAmllPlayer() {
    if (drawerAmllPlayer) return drawerAmllPlayer;
    if (!window.AMLL || !window.AMLL.LyricPlayer) return null;
    drawerAmllPlayer = new window.AMLL.LyricPlayer();
    const el = drawerAmllPlayer.getElement();
    el.style.width = "100%";
    el.style.height = "100%";
    if (drawerAmllPlayer.setEnableSpring) drawerAmllPlayer.setEnableSpring(true);
    if (drawerAmllPlayer.setEnableBlur) drawerAmllPlayer.setEnableBlur(true);
    if (drawerAmllPlayer.setEnableScale) drawerAmllPlayer.setEnableScale(true);
    if (drawerAmllPlayer.setAlignPosition) drawerAmllPlayer.setAlignPosition(0.35);
    drawerAmllPlayer.addEventListener("line-click", (e) => {
      const line = e && e.line && e.line.getLine ? e.line.getLine() : null;
      if (line && typeof line.startTime === "number") {
        try {
          currentDeck().currentTime = Math.max(0, (line.startTime - state.lyricsOffsetMs) / 1000);
          syncAmllPlaybackState(true);
        } catch (_) {}
      }
    });
    return drawerAmllPlayer;
  }

  function ensureAmllPlayer() {
    if (amllPlayer) return amllPlayer;
    if (!window.AMLL || !window.AMLL.LyricPlayer) return null;
    amllPlayer = new window.AMLL.LyricPlayer();
    const el = amllPlayer.getElement();
    el.style.width = "100%";
    el.style.height = "100%";
    if (amllPlayer.setEnableSpring) amllPlayer.setEnableSpring(true);
    if (amllPlayer.setEnableBlur) amllPlayer.setEnableBlur(true);
    if (amllPlayer.setEnableScale) amllPlayer.setEnableScale(true);
    amllPlayer.addEventListener("line-click", (e) => {
      try {
        const line = e.line && e.line.getLine ? e.line.getLine() : e.line;
        if (line && typeof line.startTime === "number") {
          currentDeck().currentTime = Math.max(0, (line.startTime - state.lyricsOffsetMs) / 1000);
          syncAmllPlaybackState(true);
        }
      } catch (_) {}
    });
    return amllPlayer;
  }

  function applyAmllLines() {
    const npStage = document.getElementById("np-lyrics-stage");
    if (!npStage) return;
    if (!state.lyricsHasSync || !state.amllRawLines.length) {
      npStage.classList.remove("amll-active");
      if (drawerAmllPlayer) {
        try { drawerAmllPlayer.setLyricLines([]); if (drawerAmllPlayer.pause) drawerAmllPlayer.pause(); } catch (_) {}
      }
      npStage.innerHTML = buildLyricsHtml(false);
      const reqBtn = npStage.querySelector("[data-action='request-lyrics']");
      if (reqBtn) reqBtn.addEventListener("click", requestSyncedLyrics);
      const ytmBtn = npStage.querySelector("[data-action='fetch-ytm-lyrics']");
      if (ytmBtn) ytmBtn.addEventListener("click", () => state.currentSong && fetchYtmLyrics(state.currentSong, true));
      return;
    }
    const player = ensureAmllPlayer();
    if (!player) {
      npStage.classList.remove("amll-active");
      npStage.innerHTML = buildLyricsHtml(false);
      npStage.querySelectorAll(".lyric-line").forEach((el) => {
        el.addEventListener("click", () => {
          const line = state.lyricsLines[Number(el.dataset.li)];
          if (line) currentDeck().currentTime = Math.max(0, line.start - state.lyricsOffsetMs / 1000);
        });
      });
      return;
    }
    npStage.classList.add("amll-active");
    let host = document.getElementById("np-amll-host");
    if (!host) {
      npStage.innerHTML = "";
      host = document.createElement("div");
      host.id = "np-amll-host";
      host.appendChild(player.getElement());
      npStage.appendChild(host);
    } else if (!host.contains(player.getElement())) {
      host.appendChild(player.getElement());
    }
    const lines = state.amllRawLines.map((l) => {
      if (state.showRoman) return l;
      return Object.assign({}, l, {
        romanLyric: "",
        words: (l.words || []).map((w) => Object.assign({}, w, { romanWord: "" })),
      });
    });
    player.setLyricLines(lines);
    amllLastFrameMs = performance.now();
    if (player.resetScroll) {
      try { player.resetScroll(); } catch (_) {}
    }
    if (player.calcLayout) {
      try { player.calcLayout(true); } catch (_) {}
    }
    syncAmllPlaybackState(true);
  }

  function parseLrcLyrics(lrcText) {
    const lines = [];
    const rawLines = String(lrcText || "").split(/\r?\n/);
    for (const line of rawLines) {
      const m = line.match(/^\[(\d+:\d+(?:\.\d+)?)\](.*)$/);
      if (!m) continue;
      const start = parseTimestampSec(m[1]);
      let rest = m[2].trim();
      if (!rest) continue;
      // Enhanced LRC word tags <mm:ss.xx>
      const words = [];
      if (/<\d+:\d+(?:\.\d+)?>/.test(rest)) {
        const parts = rest.split(/(<\d+:\d+(?:\.\d+)?>)/);
        let curT = start;
        for (const pt of parts) {
          const tm = pt.match(/^<(\d+:\d+(?:\.\d+)?)>$/);
          if (tm) {
            curT = parseTimestampSec(tm[1]);
          } else if (pt) {
            words.push({ start: curT, end: curT + 0.5, text: pt });
          }
        }
        for (let i = 0; i < words.length - 1; i++) {
          words[i].end = Math.max(words[i].start + 0.15, words[i + 1].start);
        }
        rest = words.map((w) => w.text).join("").trim();
      }
      lines.push({ start, end: start + 4, text: rest, roman: "", words });
    }
    lines.sort((a, b) => a.start - b.start);
    for (let i = 0; i < lines.length - 1; i++) {
      lines[i].end = Math.max(lines[i].start + 0.5, lines[i + 1].start);
    }
    return lines;
  }

  function loadLyricsFromDetail(detail, seq) {
    if (seq != null && state.playSeq !== seq) return;
    state.lyricsLoading = false;
    state.lyricsLines = [];
    state.amllRawLines = [];
    state.lyricsHasSync = false;
    state.lyricsRawPlain = "";
    state.lyricsOffsetMs = Number((detail && detail.offset_ms) || 0);

    if (detail && detail.ttml) {
      const cleanTtml = sanitizeTtmlForAMLL(detail.ttml);
      const parsedFallback = parseTtmlLyrics(detail.ttml);
      if (parsedFallback.length) {
        state.lyricsLines = parsedFallback;
        state.lyricsHasSync = true;
      }
      if (window.AMLL && window.AMLL.parseTTML) {
        try {
          const res = window.AMLL.parseTTML(cleanTtml);
          if (res && Array.isArray(res.lines) && res.lines.length) {
            state.amllRawLines = res.lines;
            state.lyricsHasSync = true;
          }
        } catch (_) {}
      }
      if (!state.amllRawLines.length && parsedFallback.length) {
        state.amllRawLines = convertLinesToAMLL(parsedFallback);
      }
    }
    if (!state.lyricsHasSync && detail && detail.lrc) {
      const parsed = parseLrcLyrics(detail.lrc);
      if (parsed.length) {
        state.lyricsLines = parsed;
        state.amllRawLines = convertLinesToAMLL(parsed);
        state.lyricsHasSync = true;
      } else {
        state.lyricsRawPlain = String(detail.lrc).trim();
      }
    }
    renderLyrics();
  }

  const ytmLyricsCache = new Map();

  function _cleanTitleForLyrics(raw) {
    return String(raw || "")
      .replace(/\s*[\(\[](official\s*(music\s*)?(video|audio|mv|lyric\s*video|visualizer)|lyrics?|audio|mv|hd|4k|remaster(ed)?|prod\.?[^\)\]]*)[\)\]]/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  async function _lookupLrclib(title, artist, durationSec) {
    const cleanT = _cleanTitleForLyrics(title);
    const cleanA = String(artist || "").split(/[,;&\/]|feat\.?|ft\.?/i)[0].trim();
    if (!cleanT) return null;
    try {
      const qs = new URLSearchParams({ track_name: cleanT });
      if (cleanA) qs.set("artist_name", cleanA);
      if (durationSec && durationSec > 0) qs.set("duration", String(Math.round(durationSec)));
      const r = await fetch("https://lrclib.net/api/get?" + qs.toString(), { mode: "cors" });
      if (r.ok) {
        const d = await r.json();
        if (d && (d.syncedLyrics || d.plainLyrics)) return d;
      }
    } catch (_) {}
    try {
      const q = encodeURIComponent((cleanT + " " + cleanA).trim());
      const r = await fetch("https://lrclib.net/api/search?q=" + q, { mode: "cors" });
      if (r.ok) {
        const list = await r.json();
        if (Array.isArray(list) && list.length) {
          const scored = list.filter((it) => it && (it.syncedLyrics || it.plainLyrics));
          const synced = scored.filter((it) => it.syncedLyrics);
          const pool = synced.length ? synced : scored;
          if (durationSec && durationSec > 0) {
            pool.sort((a, b) => Math.abs((a.duration || 0) - durationSec) - Math.abs((b.duration || 0) - durationSec));
            if (Math.abs((pool[0].duration || 0) - durationSec) <= 12) return pool[0];
          }
          if (pool.length) return pool[0];
        }
      }
    } catch (_) {}
    return null;
  }

  function _applyYtmLyricsResult(vid, res, seq) {
    if ((seq != null && state.playSeq !== seq) || !state.currentSong || state.currentSong.video_id !== vid) return;
    state.lyricsLoading = false;
    state.lyricsLines = [];
    state.amllRawLines = [];
    state.lyricsHasSync = false;
    state.lyricsRawPlain = "";
    state.lyricsSource = (res && res.source) || "";
    state.lyricsOffsetMs = 0;

    if (res && Array.isArray(res.lines) && res.lines.length) {
      state.lyricsLines = res.lines;
      state.amllRawLines = convertLinesToAMLL(res.lines);
      state.lyricsHasSync = true;
    } else if (res && res.plain) {
      state.lyricsRawPlain = String(res.plain).trim();
    }
    renderLyrics();
  }

  async function fetchYtmLyrics(song, forceRefresh, expectedSeq) {
    if (!song || song.source !== "ytmusic") return;
    const vid = song.video_id;
    const seq = expectedSeq != null ? expectedSeq : state.playSeq;
    if (!forceRefresh && ytmLyricsCache.has(vid)) {
      _applyYtmLyricsResult(vid, ytmLyricsCache.get(vid), seq);
      return;
    }
    if (state.playSeq === seq && state.currentSong && state.currentSong.video_id === vid) {
      state.lyricsLoading = true;
      renderLyrics();
    }

    const lrclibP = _lookupLrclib(song.title, song.artist, Number(song.duration || 0)).catch(() => null);
    const ytmP = ytBridge.connected
      ? ytBridge.call("yt.lyrics", { videoId: vid }, 12000).catch(() => null)
      : Promise.resolve(null);

    const [lrcRes, ytmRes] = await Promise.all([lrclibP, ytmP]);

    let result = { lines: [], plain: "", source: "" };
    if (lrcRes && lrcRes.syncedLyrics) {
      const parsed = parseLrcLyrics(lrcRes.syncedLyrics);
      if (parsed.length) {
        result = { lines: parsed, plain: "", source: "LRCLIB (Đồng bộ)" };
      }
    }
    if (!result.lines.length && ytmRes && Array.isArray(ytmRes.syncedLines) && ytmRes.syncedLines.length) {
      result = {
        lines: ytmRes.syncedLines,
        plain: "",
        source: ytmRes.source || "YouTube Music",
      };
    }
    if (!result.lines.length) {
      if (ytmRes && ytmRes.plain) {
        result = {
          lines: [],
          plain: ytmRes.plain,
          source: ytmRes.source || "YouTube Music",
        };
      } else if (lrcRes && lrcRes.plainLyrics) {
        result = {
          lines: [],
          plain: lrcRes.plainLyrics,
          source: "LRCLIB",
        };
      }
    }

    ytmLyricsCache.set(vid, result);
    if (state.playSeq !== seq) return;
    if (forceRefresh && state.currentSong && state.currentSong.video_id === vid) {
      if (result.lines.length) toast("Đã tải lời đồng bộ (" + result.source + ")!");
      else if (result.plain) toast("Đã tải lời bài hát (" + result.source + ").");
      else toast("Không tìm thấy lời cho bài hát này.");
    }
    _applyYtmLyricsResult(vid, result, seq);
  }

  function buildLyricsHtml(compact) {
    if (!state.currentSong) {
      return `<div class="lyrics-empty">Chọn một bài hát để xem lời đồng bộ.</div>`;
    }
    if (state.lyricsLoading) {
      return `<div class="lyrics-empty"><div>Đang tải lời bài hát…</div></div>`;
    }
    if (!state.lyricsHasSync) {
      const isYtm = state.currentSong.source === "ytmusic";
      const srcBadge = state.lyricsSource
        ? `<span class="lyrics-source-badge">${escapeHtml(state.lyricsSource)}</span>`
        : "";
      if (isYtm) {
        if (state.lyricsRawPlain) {
          return `<div class="lyrics-plain-wrap">
            ${srcBadge}
            <div class="lyrics-plain-box">${escapeHtml(state.lyricsRawPlain)}</div>
            <button type="button" class="np-pill-btn" data-action="fetch-ytm-lyrics">Thử tìm lại lời đồng bộ</button>
          </div>`;
        }
        return `<div class="lyrics-empty">
          <div>Chưa có lời cho bài hát này.</div>
          <button type="button" class="btn-primary" data-action="fetch-ytm-lyrics">Tải lời từ YouTube Music</button>
        </div>`;
      }
      const plainHtml = state.lyricsRawPlain
        ? `<div class="lyrics-plain-box">${escapeHtml(state.lyricsRawPlain)}</div>`
        : "";
      return `<div class="lyrics-empty">
        <div>${state.lyricsRawPlain ? "Lời bài hát chưa đồng bộ theo thời gian." : "Chưa có lời đồng bộ cho bài hát này."}</div>
        <button type="button" class="btn-primary" data-action="request-lyrics">Yêu cầu lời đồng bộ</button>
        ${srcBadge}
        ${plainHtml}
      </div>`;
    }
    return state.lyricsLines
      .map((line, i) => {
        const hasWords = line.words && line.words.length > 0;
        const inner = hasWords
          ? line.words
              .map((w, wi) => `<span class="lyric-word" data-li="${i}" data-wi="${wi}">${escapeHtml(w.text)}</span>`)
              .join("")
          : escapeHtml(line.text);
        const romanHtml = state.showRoman && line.roman ? `<span class="lyric-roman">${escapeHtml(line.roman)}</span>` : "";
        return `<div class="lyric-line ${compact ? "compact-mode" : ""} ${hasWords ? "has-words" : ""}" data-li="${i}">${inner}${romanHtml}</div>`;
      })
      .join("");
  }

  function renderLyrics() {
    applyAmllLines();
    if (state.drawerOpen && state.drawerTab === "lyrics") {
      renderDrawer();
    }
  }

  async function requestSyncedLyrics() {
    if (!state.currentSong) return;
    try {
      const res = await apiFetch("/api/shop-requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "lyrics",
          video_id: state.currentSong.video_id,
          title: state.currentSong.title,
          artist: state.currentSong.artist,
          note: "Yêu cầu lời đồng bộ từ Zunni Music Web",
        }),
      });
      if (res.ok) {
        toast("Đã gửi yêu cầu lời đồng bộ!");
      } else {
        toast("Không gửi được yêu cầu lúc này.");
      }
    } catch (_) {
      toast("Lỗi mạng khi gửi yêu cầu.");
    }
  }

  function startLyricsLoop() {
    if (state.lyricsRafId) return;
    amllLastFrameMs = performance.now();
    const tick = (now) => {
      const delta = Math.max(0, Math.min((now || performance.now()) - amllLastFrameMs, 40));
      amllLastFrameMs = now || performance.now();

      if (state.lyricsHasSync && state.currentSong && (state.npOpen || (state.drawerOpen && state.drawerTab === "lyrics"))) {
        const curSec = currentDeck().currentTime || 0;
        const curMs = Math.max(0, Math.round(curSec * 1000 + state.lyricsOffsetMs));
        // Native AMLL LyricPlayer update for Full-Screen Now Playing
        if (amllPlayer && state.npOpen && state.npRightTab === "lyrics" && state.amllRawLines.length) {
          amllPlayer.setCurrentTime(curMs);
          amllPlayer.update(delta);
        }
        // Native AMLL LyricPlayer update for Side Drawer Lyrics
        if (drawerAmllPlayer && state.drawerOpen && state.drawerTab === "lyrics" && state.amllRawLines.length) {
          drawerAmllPlayer.setCurrentTime(curMs);
          drawerAmllPlayer.update(delta);
        }

        // Fallback DOM word sweep (only when AMLL is unavailable)
        const drawerNeedsSweep = state.drawerOpen && state.drawerTab === "lyrics" && !drawerAmllPlayer;
        const npNeedsFallbackSweep = state.npOpen && state.npRightTab === "lyrics" && !amllPlayer;
        if (drawerNeedsSweep || npNeedsFallbackSweep) {
          const t = curSec + state.lyricsOffsetMs / 1000;
          let idx = -1;
          for (let i = 0; i < state.lyricsLines.length; i++) {
            if (t >= state.lyricsLines[i].start) idx = i;
            else break;
          }
          const stages = [];
          if (npNeedsFallbackSweep) stages.push(document.getElementById("np-lyrics-stage"));
          if (drawerNeedsSweep) stages.push(document.getElementById("drawer-body"));

          for (const stage of stages) {
            if (!stage) continue;
            if (idx !== state.activeLyricIdx) {
              stage.querySelectorAll(".lyric-line").forEach((el) => {
                const li = Number(el.dataset.li);
                el.classList.toggle("active", li === idx);
                el.classList.toggle("past", idx >= 0 && li < idx);
              });
              if (idx >= 0 && Date.now() > state.lyricsUserScrollUntil) {
                const targetEl = stage.querySelector(`.lyric-line[data-li="${idx}"]`);
                if (targetEl) {
                  targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
                }
              }
            }
            if (idx >= 0) {
              const line = state.lyricsLines[idx];
              if (line && line.words && line.words.length) {
                const spans = stage.querySelectorAll(`.lyric-word[data-li="${idx}"]`);
                spans.forEach((sp, wi) => {
                  const w = line.words[wi];
                  if (!w) return;
                  const wDur = Math.max(0.05, w.end - w.start);
                  const p = Math.max(0, Math.min(100, ((t - w.start) / wDur) * 100));
                  sp.style.setProperty("--p", p.toFixed(1) + "%");
                });
              }
            }
          }
          state.activeLyricIdx = idx;
        }
      }
      state.lyricsRafId = requestAnimationFrame(tick);
    };
    state.lyricsRafId = requestAnimationFrame(tick);
  }

  // -------------------------------------------------------------------
  // UI Updaters (Player Bar, Full-Screen Now Playing, Equalizers)
  // -------------------------------------------------------------------
  function updatePlayerUI() {
    const s = state.currentSong;
    const pbArt = document.getElementById("pb-art");
    const pbTitle = document.getElementById("pb-title");
    const pbArtist = document.getElementById("pb-artist");
    const pbEq = document.getElementById("pb-eq");
    const pbInstBadge = document.getElementById("pb-inst-badge");

    const npArt = document.getElementById("np-art-img");
    const npArtCard = document.getElementById("np-art-card");
    const npTitle = document.getElementById("np-title");
    const npArtistBtn = document.getElementById("np-artist-btn");
    const npBufPill = document.getElementById("np-buffer-pill");

    if (s) {
      const tUrl = thumbUrl(s.video_id);
      if (pbArt && pbArt.getAttribute("src") !== tUrl) {
        pbArt.src = tUrl;
        pbArt.onerror = () => { pbArt.src = fallbackThumbDataUrl(s.video_id); };
      }
      if (npArt && npArt.getAttribute("src") !== tUrl) {
        npArt.src = tUrl;
        npArt.onerror = () => { npArt.src = fallbackThumbDataUrl(s.video_id); };
      }
      if (pbTitle) pbTitle.textContent = s.title;
      if (pbArtist) pbArtist.textContent = s.artist;
      if (npTitle) npTitle.textContent = s.title;
      if (npArtistBtn) npArtistBtn.textContent = primaryArtist(s);
    }

    if (pbEq) pbEq.classList.toggle("paused", !state.isPlaying);
    if (npArtCard) npArtCard.classList.toggle("paused", !state.isPlaying);
    if (pbInstBadge) pbInstBadge.classList.toggle("hidden", !state.instrumentalMode);
    if (npBufPill) npBufPill.classList.toggle("hidden", !state.isBuffering);
    const pbLoadPill = document.getElementById("pb-loading-pill");
    if (pbLoadPill) pbLoadPill.classList.toggle("hidden", !state.isBuffering);
    const pbTrack = document.getElementById("pb-progress-track");
    if (pbTrack) pbTrack.classList.toggle("is-loading", Boolean(state.isBuffering));
    const npSeekBox = document.querySelector(".np-seek-box");
    if (npSeekBox) npSeekBox.classList.toggle("is-loading", Boolean(state.isBuffering));

    // Play/Pause/Spinner icons
    ["pb-play", "np-play"].forEach((id) => {
      const btn = document.getElementById(id);
      if (!btn) return;
      const playIc = btn.querySelector(".icon-play");
      const pauseIc = btn.querySelector(".icon-pause");
      const sp = btn.querySelector(".btn-spinner");
      if (state.isBuffering) {
        playIc.classList.add("hidden");
        pauseIc.classList.add("hidden");
        sp.classList.remove("hidden");
      } else if (state.isPlaying) {
        playIc.classList.add("hidden");
        pauseIc.classList.remove("hidden");
        sp.classList.add("hidden");
      } else {
        playIc.classList.remove("hidden");
        pauseIc.classList.add("hidden");
        sp.classList.add("hidden");
      }
    });

    // Fav heart buttons
    const isFav = s ? state.store.favorites.includes(s.video_id) : false;
    ["pb-fav", "np-fav"].forEach((id) => {
      const btn = document.getElementById(id);
      if (!btn) return;
      btn.classList.toggle("active", isFav);
      const path = btn.querySelector("path");
      if (path) path.setAttribute("fill", isFav ? "currentColor" : "none");
    });

    // Shuffle & Repeat
    ["pb-shuffle", "np-shuffle"].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.classList.toggle("active", state.shuffle);
    });
    ["pb-repeat", "np-repeat"].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.classList.toggle("active", state.repeatMode !== "off");
    });
    ["pb-repeat-one", "np-repeat-one"].forEach((id) => {
      const dot = document.getElementById(id);
      if (dot) dot.classList.toggle("hidden", state.repeatMode !== "one");
    });

    const autoBtn = document.getElementById("np-autoplay-btn");
    if (autoBtn) autoBtn.classList.toggle("active", state.prefs.autoplay);

    const romanBtn = document.getElementById("np-roman-btn");
    if (romanBtn) romanBtn.classList.toggle("active", state.showRoman);

    updateInstrumentalButtons();
    if (state.npOpen) startMeshLoop();
  }

  function updateInstrumentalButtons() {
    const tBtn = document.getElementById("btn-topbar-inst");
    const pBtn = document.getElementById("pb-inst");
    const nBtn = document.getElementById("np-inst-btn");
    if (tBtn) tBtn.classList.toggle("active", state.instrumentalMode);
    if (pBtn) pBtn.classList.toggle("active", state.instrumentalMode);
    if (nBtn) {
      nBtn.classList.toggle("active", state.instrumentalMode);
      const sp = nBtn.querySelector("span");
      if (sp) sp.textContent = state.instrumentalMode ? "Instrumental" : "Bản gốc";
    }
    const aiBtn = document.getElementById("np-ai-sep-btn");
    const aiLbl = document.getElementById("np-ai-sep-label");
    if (aiBtn) {
      const cur = state.currentSong;
      const show = Boolean(cur && cur.source === "ytmusic" && isDesktopAiCapable());
      aiBtn.classList.toggle("hidden", !show);
      if (show) {
        const vid = cur.video_id;
        const isBusy = state.aiSepRunningVid === vid;
        const hasAi = Boolean(liveInstCache.get(vid) && liveInstCache.get(vid).aiBlobUrl);
        aiBtn.classList.toggle("busy", isBusy);
        aiBtn.classList.toggle("ready", hasAi && !isBusy);
        if (aiLbl) {
          if (isBusy) aiLbl.textContent = state.aiSepProgressText || "Đang tách…";
          else if (hasAi) aiLbl.textContent = "Beat AI sẵn";
          else aiLbl.textContent = "Tách AI";
        }
      }
    }
  }

  function updateProgressUI(cur, dur) {
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    const fill = document.getElementById("pb-progress-fill");
    if (fill) fill.style.width = pct + "%";
    const timeEl = document.getElementById("pb-time");
    if (timeEl) timeEl.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
    const seek = document.getElementById("np-seek");
    let bufPct = pct;
    try {
      const br = currentDeck().buffered;
      if (br && br.length && dur > 0) {
        for (let i = 0; i < br.length; i++) {
          if (cur >= br.start(i) - 0.25 && cur <= br.end(i) + 0.25) {
            bufPct = Math.max(pct, Math.min(100, (br.end(i) / dur) * 100));
          }
        }
      }
    } catch (_) {}
    const bufEl = document.getElementById("pb-progress-buf");
    if (bufEl) bufEl.style.width = bufPct + "%";
    if (seek && document.activeElement !== seek) {
      seek.value = pct;
      seek.style.background = `linear-gradient(90deg, #FFFFFF ${pct}%, rgba(255,255,255,0.42) ${pct}% ${bufPct}%, rgba(255,255,255,0.2) ${bufPct}%)`;
    }
    const cEl = document.getElementById("np-time-cur");
    const rEl = document.getElementById("np-time-rem");
    if (cEl) cEl.textContent = formatTime(cur);
    if (rEl) rEl.textContent = "-" + formatTime(Math.max(0, dur - cur));
  }

  function refreshPlayingRows() {
    const curVid = state.currentSong && state.currentSong.video_id;
    document.querySelectorAll(".song-row").forEach((row) => {
      const match = row.dataset.vid === curVid;
      row.classList.toggle("playing", match);
      const eq = row.querySelector(".zm-eq");
      if (eq) eq.classList.toggle("paused", !match || !state.isPlaying);
    });
  }

  // -------------------------------------------------------------------
  // Personal Library Actions
  // -------------------------------------------------------------------
  function toggleFavorite(vid) {
    if (!vid) return;
    const idx = state.store.favorites.indexOf(vid);
    if (idx >= 0) {
      state.store.favorites.splice(idx, 1);
      toast("Đã bỏ khỏi Yêu thích");
    } else {
      state.store.favorites.unshift(vid);
      toast("Đã thêm vào Yêu thích");
    }
    saveStore();
    updatePlayerUI();
    try {
      document.querySelectorAll(`#pb-fav, #np-fav, [data-fav-vid="${CSS.escape(vid)}"]`).forEach((el) => {
        el.classList.remove("fav-pop");
        void el.offsetWidth;
        el.classList.add("fav-pop");
        setTimeout(() => el.classList.remove("fav-pop"), 560);
      });
    } catch (_) {}
  }

  function toggleFollowArtist(name) {
    const idx = state.store.followedArtists.indexOf(name);
    if (idx >= 0) {
      state.store.followedArtists.splice(idx, 1);
      toast("Đã bỏ theo dõi " + name);
    } else {
      state.store.followedArtists.unshift(name);
      toast("Đang theo dõi " + name);
    }
    saveStore();
    renderCurrentRoute();
  }

  function toggleSaveAlbum(albKey) {
    const idx = state.store.savedAlbums.indexOf(albKey);
    if (idx >= 0) {
      state.store.savedAlbums.splice(idx, 1);
      toast("Đã gỡ album khỏi thư viện");
    } else {
      state.store.savedAlbums.unshift(albKey);
      toast("Đã lưu album vào thư viện");
    }
    saveStore();
    renderCurrentRoute();
  }

  function toggleSaveFeaturedPlaylist(fp) {
    const idx = state.store.playlists.findIndex((p) => p.isFeatured && p.featuredId === fp.id);
    if (idx >= 0) {
      state.store.playlists.splice(idx, 1);
      toast("Đã gỡ playlist khỏi thư viện");
    } else {
      state.store.playlists.unshift({
        id: "fp_" + fp.id,
        name: fpTitle(fp),
        description: fpSub(fp),
        songIds: (fp.song_ids || []).slice(),
        isFeatured: true,
        featuredId: fp.id,
        coverKey: fp.cover_key,
        coverUrl: fp.cover_url,
        accentHex: fp.accent_hex,
        accentHex2: fp.accent_hex_2,
        kicker: fp.kicker,
        instrumentalDefault: Boolean(fp.instrumental_default),
      });
      toast("Đã lưu playlist nổi bật (tự động đồng bộ)");
    }
    saveStore();
    renderSidebarPlaylists();
    renderCurrentRoute();
  }

  function createPlaylist(name, desc, initialSongIds) {
    const id = "pl_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const pl = {
      id,
      name: String(name || "Playlist mới").trim(),
      description: String(desc || "").trim(),
      songIds: Array.isArray(initialSongIds) ? initialSongIds.slice() : [],
    };
    state.store.playlists.unshift(pl);
    saveStore();
    renderSidebarPlaylists();
    toast("Đã tạo playlist “" + pl.name + "”");
    return pl;
  }

  function renderSidebarPlaylists() {
    const el = document.getElementById("sidebar-playlists");
    if (!el) return;
    if (!state.store.playlists.length) {
      el.innerHTML = `<div style="padding:8px 10px;font-size:12.5px;color:var(--text-3);">Chưa có playlist nào</div>`;
      return;
    }
    el.innerHTML = state.store.playlists
      .map((pl) => {
        const dotStyle = pl.isFeatured && pl.accentHex
          ? `style="background:linear-gradient(135deg,${escapeHtml(pl.accentHex)},${escapeHtml(pl.accentHex2 || pl.accentHex)})"`
          : "";
        return `<button type="button" class="sidebar-link" data-pl-id="${escapeHtml(pl.id)}">
          <span class="sl-dot sl-pl" ${dotStyle}>${pl.isFeatured ? "★" : "♫"}</span>
          <span>${escapeHtml(pl.name)}</span>
        </button>`;
      })
      .join("");
    el.querySelectorAll("[data-pl-id]").forEach((btn) => {
      btn.addEventListener("click", () => navigate("playlist", { id: btn.dataset.plId }));
    });
  }

  // -------------------------------------------------------------------
  // Navigation & Router
  // -------------------------------------------------------------------
  function navigate(name, params, skipPush) {
    const route = { name, params: params || {} };
    state.currentRoute = route;
    if (!skipPush) {
      state.navHistory = state.navHistory.slice(0, state.navIndex + 1);
      state.navHistory.push(route);
      state.navIndex = state.navHistory.length - 1;
    }
    updateNavUI();
    renderCurrentRoute();
    const scroller = document.getElementById("main-scroll");
    if (scroller) scroller.scrollTop = 0;
  }

  function updateNavUI() {
    const tabMap = { home: "home", search: "search", topic: "search", library: "library", favorites: "library", recent: "library", "all-songs": "library", ytmusic: "ytmusic" };
    const activeTab = tabMap[state.currentRoute.name] || "";
    document.querySelectorAll(".nav-item, .mtab-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.tab === activeTab);
    });
    const backBtn = document.getElementById("btn-nav-back");
    const fwdBtn = document.getElementById("btn-nav-fwd");
    if (backBtn) backBtn.disabled = state.navIndex <= 0;
    if (fwdBtn) fwdBtn.disabled = state.navIndex >= state.navHistory.length - 1;
  }

  function renderBootSkeleton() {
    const mv = document.getElementById("main-view");
    if (!mv) return;
    mv.innerHTML = `<div class="boot-skeleton">
      <div class="skel-bar skel-title"></div>
      <div class="skel-grid">
        <div class="skel-card"></div><div class="skel-card"></div>
        <div class="skel-card"></div><div class="skel-card"></div>
      </div>
    </div>`;
  }

  function renderBootError() {
    const mv = document.getElementById("main-view");
    if (!mv) return;
    mv.innerHTML = `<div class="empty-state">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>
      <h4>Không kết nối được Cloud Gateway</h4>
      <p>${escapeHtml(state.bootError || "Vui lòng kiểm tra kết nối mạng.")}</p>
      <button type="button" class="btn-primary" id="btn-retry-boot">Thử lại</button>
    </div>`;
    const btn = document.getElementById("btn-retry-boot");
    if (btn) btn.addEventListener("click", bootLoad);
  }

  function renderCurrentRoute() {
    if (!state.bootLoaded) return;
    const mv = document.getElementById("main-view");
    if (!mv) return;
    const { name, params } = state.currentRoute;
    const routeKey = JSON.stringify(state.currentRoute);
    if (routeKey !== state._lastRouteKey) {
      state._lastRouteKey = routeKey;
      mv.classList.remove("view-animate");
      void mv.offsetWidth;
      mv.classList.add("view-animate");
    }
    if (name === "home") renderHome(mv);
    else if (name === "search") renderSearch(mv);
    else if (name === "topic") renderTopicHub(mv, params.id);
    else if (name === "library") renderLibrary(mv);
    else if (name === "favorites") renderSimpleSongList(mv, "Bài hát yêu thích", "Thư viện cá nhân", state.store.favorites.map((id) => state.songById.get(id)).filter(Boolean));
    else if (name === "recent") renderSimpleSongList(mv, "Nghe gần đây", "Lịch sử nghe", state.store.recentPlayed.map((id) => state.songById.get(id)).filter(Boolean));
    else if (name === "all-songs") renderAllSongs(mv);
    else if (name === "artist") renderArtistHub(mv, params.name);
    else if (name === "album") renderAlbumDetail(mv, params.key);
    else if (name === "playlist") renderPlaylistDetail(mv, params.id);
    else if (name === "featured") renderFeaturedDetail(mv, params.id);
    else if (name === "ytmusic") renderYtMusicView(mv);
    else renderHome(mv);
    enhanceShelves(mv);
  }

  // -------------------------------------------------------------------
  // Reusable Components
  // -------------------------------------------------------------------
  function songRowHtml(song, idx, opts) {
    const o = opts || {};
    const isPlayingNow = state.currentSong && state.currentSong.video_id === song.video_id;
    const isFav = state.store.favorites.includes(song.video_id);
    const numCell = isPlayingNow
      ? `<div class="zm-eq ${state.isPlaying ? "" : "paused"}"><span></span><span></span><span></span></div>`
      : (idx != null ? idx + 1 : "");
    return `<div class="song-row ${o.compact ? "compact" : ""} ${isPlayingNow ? "playing" : ""}" data-vid="${escapeHtml(song.video_id)}">
      ${o.compact ? "" : `<div class="sr-idx">${numCell}</div>`}
      <div class="sr-art">
        <img src="${thumbUrl(song.video_id)}" alt="" loading="lazy" ${imgOnErrorAttr(song.video_id)} />
      </div>
      <div class="sr-main">
        <div class="sr-title">${escapeHtml(song.title)}</div>
        <div class="sr-artist">${song.artists.map((a) => `<a href="#" data-artist-link="${escapeHtml(a)}">${escapeHtml(a)}</a>`).join(" & ")}</div>
      </div>
      ${o.compact ? "" : `<div class="sr-album">${escapeHtml(song.album || "")}</div>`}
      <div class="sr-dur">${song.duration ? formatTime(song.duration) : ""}</div>
      <div class="sr-actions">
        ${o.compact ? "" : `<button type="button" class="icon-btn-sm sr-fav-btn ${isFav ? "active" : ""}" data-fav-vid="${escapeHtml(song.video_id)}" title="Yêu thích">
          <svg viewBox="0 0 24 24" fill="${isFav ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.9"><path d="M12 21s-7.5-4.6-9.5-9A5.5 5.5 0 0 1 12 6a5.5 5.5 0 0 1 9.5 6c-2 4.4-9.5 9-9.5 9z"/></svg>
        </button>`}
        <button type="button" class="icon-btn-sm" data-more-vid="${escapeHtml(song.video_id)}" title="Tùy chọn">
          <svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>
        </button>
      </div>
    </div>`;
  }

  function bindSongListEvents(container, songsList, context) {
    container.querySelectorAll(".song-row").forEach((row, i) => {
      row.addEventListener("click", (ev) => {
        if (ev.target.closest("[data-artist-link], [data-fav-vid], [data-more-vid]")) return;
        const vid = row.dataset.vid;
        const song = state.songById.get(vid);
        if (!song) return;
        const rest = songsList ? songsList.slice(i + 1) : [];
        playSong(song, { context: context || "generic", queue: rest });
      });
    });
    container.querySelectorAll("[data-artist-link]").forEach((a) => {
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        navigate("artist", { name: a.dataset.artistLink });
      });
    });
    container.querySelectorAll("[data-fav-vid]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleFavorite(btn.dataset.favVid);
        const active = state.store.favorites.includes(btn.dataset.favVid);
        btn.classList.toggle("active", active);
        const p = btn.querySelector("path");
        if (p) p.setAttribute("fill", active ? "currentColor" : "none");
      });
    });
    container.querySelectorAll("[data-more-vid]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const song = state.songById.get(btn.dataset.moreVid);
        if (song) openSongMenu(song);
      });
    });
  }

  // -------------------------------------------------------------------
  // Views: Home (Khám phá)
  // -------------------------------------------------------------------
  const MOODS = [
    { id: "chill", label: "Chill & Thư giãn", grad: "linear-gradient(135deg,#667EEA,#764BA2)", cat: "" },
    { id: "vpop", label: "V-Pop Thịnh hành", grad: "linear-gradient(135deg,#FA243C,#FF6B6B)", cat: "vi" },
    { id: "kpop", label: "K-Pop Năng lượng", grad: "linear-gradient(135deg,#EC4899,#8B5CF6)", cat: "kr" },
    { id: "usuk", label: "US-UK Chọn lọc", grad: "linear-gradient(135deg,#0EA5E9,#2563EB)", cat: "en" },
    { id: "cpop", label: "C-Pop Nhẹ nhàng", grad: "linear-gradient(135deg,#F59E0B,#EF4444)", cat: "cn" },
    { id: "sleep", label: "Nghe đi ngủ (Không lời)", grad: "linear-gradient(135deg,#1E293B,#475569)", inst: true },
  ];

  function getDailyFallbackTrending(limit = 12) {
    const playable = state.songs.filter((s) => s.playable);
    if (!playable.length) return [];
    const now = new Date();
    const dateKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    let seed = 2166136261;
    for (let i = 0; i < dateKey.length; i++) {
      seed ^= dateKey.charCodeAt(i);
      seed = Math.imul(seed, 16777619) >>> 0;
    }
    const seededShuffle = (arr) => {
      const copy = arr.slice();
      let s = seed;
      for (let i = copy.length - 1; i > 0; i--) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        const j = s % (i + 1);
        const tmp = copy[i];
        copy[i] = copy[j];
        copy[j] = tmp;
      }
      return copy;
    };
    const recentYear = playable.filter((s) => Number(s.year || 0) >= 2024);
    const others = playable.filter((s) => Number(s.year || 0) < 2024);
    const pickRecent = seededShuffle(recentYear).slice(0, Math.min(8, limit));
    const pickOthers = seededShuffle(others).slice(0, Math.max(0, limit - pickRecent.length));
    return pickRecent.concat(pickOthers).slice(0, limit);
  }

  async function fetchYtmTrending(forceRefresh) {
    if (!ytBridge.connected) return;
    if (!forceRefresh && state.ytmTrending.length && Date.now() - state.ytmTrendingAt < 15 * 60 * 1000) {
      return;
    }
    if (state.ytmTrendingLoading) return;
    state.ytmTrendingLoading = true;
    const badgeEl = document.getElementById("home-trending-badge");
    if (badgeEl) badgeEl.textContent = "Đang cập nhật…";
    try {
      const res = await ytBridge.call("yt.trending", { refresh: Boolean(forceRefresh) }, 15000);
      const rawSongs = (res && Array.isArray(res.songs)) ? res.songs : [];
      if (rawSongs.length) {
        const mapped = registerYtmSongs(rawSongs);
        state.ytmTrending = mapped.slice(0, 15);
        state.ytmTrendingSource = (res && res.source) || "YouTube Music VN";
        state.ytmTrendingAt = Date.now();
        if (state.route && state.route.name === "home") {
          const listEl = document.getElementById("home-trending-list");
          if (listEl) {
            listEl.innerHTML = state.ytmTrending.map((s, i) => songRowHtml(s, i)).join("");
            bindSongListEvents(listEl, state.ytmTrending, "generic");
          }
          const b = document.getElementById("home-trending-badge");
          if (b) {
            b.classList.add("is-live");
            b.innerHTML = `<span class="trending-live-dot" aria-hidden="true"></span>${escapeHtml(state.ytmTrendingSource)}`;
          }
        }
        if (forceRefresh) toast("Đã cập nhật BXH YouTube Music VN!");
      } else if (forceRefresh) {
        toast("Chưa lấy được BXH YouTube Music lúc này.");
      }
    } catch (_) {
      if (forceRefresh) toast("Không cập nhật được BXH YouTube Music.");
    } finally {
      state.ytmTrendingLoading = false;
      const b = document.getElementById("home-trending-badge");
      if (b && !state.ytmTrending.length) {
        b.classList.remove("is-live");
        b.textContent = "Cập nhật mỗi ngày";
      }
    }
  }

  function renderHome(mv) {
    const hour = new Date().getHours();
    const greeting = hour < 12 ? "Chào buổi sáng" : hour < 18 ? "Chào buổi chiều" : "Buổi tối thư giãn";
    const playableCount = state.songs.filter((s) => s.playable).length;

    const mixes = [
      { id: "mix1", kicker: "Daily Mix 1", title: "V-Pop Hợp Gu", sub: "Cập nhật từ kho nhạc Việt", g: "linear-gradient(135deg,#FA243C 0%,#C8102E 55%,#7A0E24 100%)", filter: (s) => s.category === "vi" },
      { id: "mix2", kicker: "Daily Mix 2", title: "K-Pop & J-Pop", sub: "Giai điệu trẻ trung mỗi ngày", g: "linear-gradient(135deg,#A855F7 0%,#EC4899 65%,#BE123C 100%)", filter: (s) => s.category === "kr" || s.category === "jp" },
      { id: "mix3", kicker: "Daily Mix 3", title: "US-UK Essentials", sub: "Pop, R&B & Indie quốc tế", g: "linear-gradient(135deg,#0284C7 0%,#2563EB 60%,#4338CA 100%)", filter: (s) => s.category === "en" },
      { id: "mix4", kicker: "Daily Mix 4", title: "Nhạc Hoa & Ballad", sub: "Sâu lắng cho buổi đêm", g: "linear-gradient(135deg,#EA580C 0%,#D97706 60%,#92400E 100%)", filter: (s) => s.category === "cn" },
    ];

    const trending = state.ytmTrending.length ? state.ytmTrending : getDailyFallbackTrending(12);
    const isLiveTrending = state.ytmTrending.length > 0;
    const recent = state.store.recentPlayed.map((id) => state.songById.get(id)).filter(Boolean).slice(0, 10);
    const albums = Array.from(state.albumsIndex.values()).filter((a) => a.songs.length >= 2).slice(0, 12);

    mv.innerHTML = `
      <div class="page-header">
        <div>
          <div class="page-kicker">Zunni Music</div>
          <h1 class="page-title">${greeting}</h1>
          <div class="page-subtitle">${playableCount.toLocaleString("vi-VN")} bài hát sẵn sàng phát ngay · AMLL Word-by-Word</div>
        </div>
      </div>

      <section class="section">
        <div class="mood-row">
          ${MOODS.map((m) => `<button type="button" class="mood-pill" data-mood="${m.id}" style="background:${m.grad}">${escapeHtml(m.label)}</button>`).join("")}
        </div>
      </section>

      <section class="section">
        <div class="section-head"><h2 class="section-title">Mix cho bạn</h2></div>
        <div class="mix-grid">
          ${mixes.map((mx) => `<button type="button" class="gradient-card" data-mix="${mx.id}" style="background:${mx.g}">
            <div>
              <div class="gc-kicker">${escapeHtml(mx.kicker)}</div>
              <div class="gc-title">${escapeHtml(mx.title)}</div>
              <div class="gc-sub">${escapeHtml(mx.sub)}</div>
            </div>
            <div class="gc-emblem">${renderEmblemSvg("default")}</div>
          </button>`).join("")}
        </div>
      </section>

      ${state.featuredPlaylists.length ? `
      <section class="section">
        <div class="section-head">
          <h2 class="section-title">${escapeHtml(state.featuredSectionTitle || "Playlist nổi bật")}</h2>
        </div>
        <div class="mix-grid">
          ${state.featuredPlaylists.map((fp) => `<button type="button" class="gradient-card" data-fp-id="${escapeHtml(fp.id)}" style="background:${featuredGradient(fp)}">
            <div>
              <div class="gc-kicker">${escapeHtml(fp.kicker || "Nổi bật")}</div>
              <div class="gc-title">${escapeHtml(fpTitle(fp))}</div>
              <div class="gc-sub">${escapeHtml(fpSub(fp) ? `${fpSub(fp)} · ` : "")}${(fp.song_ids || []).length} bài hát</div>
            </div>
            <div class="gc-emblem">${fp.cover_url ? `<img src="${escapeHtml(fp.cover_url)}" style="width:100%;height:100%;border-radius:12px;object-fit:cover;"/>` : renderEmblemSvg(fp.cover_key)}</div>
          </button>`).join("")}
        </div>
      </section>` : ""}

      ${recent.length ? `
      <section class="section">
        <div class="section-head">
          <h2 class="section-title">Nghe gần đây</h2>
          <button type="button" class="section-link" data-route="recent">Xem tất cả</button>
        </div>
        <div class="shelf-scroll">
          ${recent.map((s) => `<button type="button" class="media-card" data-play-vid="${escapeHtml(s.video_id)}">
            <div class="mc-art">
              <img src="${thumbUrl(s.video_id)}" alt="" loading="lazy" ${imgOnErrorAttr(s.video_id)} />
              <span class="mc-play"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span>
            </div>
            <div class="mc-title">${escapeHtml(s.title)}</div>
            <div class="mc-sub">${escapeHtml(s.artist)}</div>
          </button>`).join("")}
        </div>
      </section>` : ""}

      <section class="section">
        <div class="section-head">
          <div class="trending-title-wrap">
            <h2 class="section-title">Thịnh hành hôm nay</h2>
            <span id="home-trending-badge" class="trending-live-badge ${isLiveTrending ? "is-live" : ""}">${isLiveTrending ? `<span class="trending-live-dot" aria-hidden="true"></span>${escapeHtml(state.ytmTrendingSource || "YouTube Music VN")}` : "Cập nhật mỗi ngày"}</span>
          </div>
          <div class="trending-head-actions">
            ${ytBridge.connected ? `<button type="button" class="trending-refresh-btn" id="btn-refresh-trending" title="Làm mới BXH YouTube Music">↻ Làm mới</button>` : ""}
            <button type="button" class="section-link" data-route="all-songs">Kho nhạc</button>
          </div>
        </div>
        <div class="song-list" id="home-trending-list">
          ${trending.map((s, i) => songRowHtml(s, i)).join("")}
        </div>
      </section>

      ${albums.length ? `
      <section class="section">
        <div class="section-head"><h2 class="section-title">Album nổi bật</h2></div>
        <div class="shelf-scroll">
          ${albums.map((alb) => `<button type="button" class="media-card" data-album-key="${escapeHtml(alb.key)}">
            <div class="mc-art">
              <img src="${thumbUrl(alb.coverVid)}" alt="" loading="lazy" ${imgOnErrorAttr(alb.coverVid)} />
              <span class="mc-play"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span>
            </div>
            <div class="mc-title">${escapeHtml(alb.title)}</div>
            <div class="mc-sub">${escapeHtml(alb.artist)} · ${alb.songs.length} bài</div>
          </button>`).join("")}
        </div>
      </section>` : ""}
    `;

    // Bind Mood pills
    mv.querySelectorAll("[data-mood]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const m = MOODS.find((x) => x.id === btn.dataset.mood);
        if (!m) return;
        if (m.inst && !state.instrumentalMode) hotSwapInstrumental();
        const pool = m.cat
          ? state.songs.filter((s) => s.playable && s.category === m.cat)
          : state.songs.filter((s) => s.playable);
        if (!pool.length) return toast("Chưa có bài hát phù hợp.");
        const shuffled = pool.slice().sort(() => Math.random() - 0.5).slice(0, 30);
        playSong(shuffled[0], { context: "radio", queue: shuffled.slice(1) });
        toast("Đang phát radio " + m.label);
      });
    });

    // Bind Mixes
    mv.querySelectorAll("[data-mix]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mx = mixes.find((x) => x.id === btn.dataset.mix);
        if (!mx) return;
        const pool = state.songs.filter((s) => s.playable && mx.filter(s));
        const usePool = pool.length ? pool : state.songs.filter((s) => s.playable);
        const shuffled = usePool.slice().sort(() => Math.random() - 0.5).slice(0, 30);
        if (shuffled.length) {
          playSong(shuffled[0], { context: "playlist", queue: shuffled.slice(1) });
          toast("Đang phát " + mx.title);
        }
      });
    });

    // Bind Featured Playlists
    mv.querySelectorAll("[data-fp-id]").forEach((btn) => {
      btn.addEventListener("click", () => navigate("featured", { id: btn.dataset.fpId }));
    });

    // Bind cards & trending
    mv.querySelectorAll("[data-play-vid]").forEach((card) => {
      card.addEventListener("click", () => {
        const s = state.songById.get(card.dataset.playVid);
        if (s) playSong(s, { context: "generic" });
      });
    });
    mv.querySelectorAll("[data-album-key]").forEach((card) => {
      card.addEventListener("click", () => navigate("album", { key: card.dataset.albumKey }));
    });
    mv.querySelectorAll("[data-route]").forEach((btn) => {
      btn.addEventListener("click", () => navigate(btn.dataset.route));
    });
    const listEl = document.getElementById("home-trending-list");
    if (listEl) bindSongListEvents(listEl, trending, "generic");
    const refreshTrendBtn = document.getElementById("btn-refresh-trending");
    if (refreshTrendBtn) refreshTrendBtn.addEventListener("click", () => fetchYtmTrending(true));
    if (ytBridge.connected && !state.ytmTrending.length && !state.ytmTrendingLoading) {
      fetchYtmTrending(false);
    }
  }

  // -------------------------------------------------------------------
  // Views: Search + 6 Topic Hubs
  // -------------------------------------------------------------------
  const TOPICS = [
    { id: "vpop", name: "V-Pop", sub: "Nhạc Việt mới & bất hủ", cat: "vi", g: "linear-gradient(135deg,#FA243C,#F97316)", decor: "♪" },
    { id: "kpop", name: "K-Pop", sub: "Thần tượng & OST Hàn Quốc", cat: "kr", g: "linear-gradient(135deg,#EC4899,#8B5CF6)", decor: "★" },
    { id: "usuk", name: "US-UK", sub: "Pop, R&B, Hip-Hop & Indie", cat: "en", g: "linear-gradient(135deg,#0EA5E9,#2563EB)", decor: "♫" },
    { id: "cpop", name: "C-Pop", sub: "Nhạc Hoa & Douyin", cat: "cn", g: "linear-gradient(135deg,#EF4444,#B91C1C)", decor: "❀" },
    { id: "jpop", name: "J-Pop", sub: "Anime & City Pop Nhật Bản", cat: "jp", g: "linear-gradient(135deg,#10B981,#0F766E)", decor: "◈" },
    { id: "inst", name: "Không lời / Đi ngủ", sub: "Bật Instrumental tự động", inst: true, g: "linear-gradient(135deg,#1E293B,#475569)", decor: "☾" },
  ];

  function renderSearch(mv) {
    const q = state.searchQuery.trim();
    const normQ = normalizeText(q);

    // Keep #page-search-input mounted so Mobile/Tablet never loses focus while typing
    let wrap = document.getElementById("search-results-wrap");
    if (!wrap) {
      mv.innerHTML = `
        <div class="page-header">
          <div>
            <div class="page-kicker">Tìm kiếm & Khám phá</div>
            <h1 class="page-title">Tìm kiếm</h1>
          </div>
        </div>
        <div class="topbar-search-wrap" style="max-width:100%;margin-bottom:22px;display:flex;" id="inline-search-box">
          <svg class="topbar-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.8-3.8"/></svg>
          <input id="page-search-input" type="search" value="${escapeHtml(state.searchQuery)}" placeholder="Tìm bài hát, nghệ sĩ, album..." style="width:100%;height:44px;padding:0 16px 0 42px;border-radius:12px;border:1px solid var(--hairline-strong);background:var(--bg-elevated);font-size:16px;outline:none;" />
        </div>
        <div id="search-results-wrap"></div>`;
      const ps = document.getElementById("page-search-input");
      if (ps) ps.addEventListener("input", onSearchInput);
      wrap = document.getElementById("search-results-wrap");
    } else {
      const ps = document.getElementById("page-search-input");
      if (ps && document.activeElement !== ps && ps.value !== state.searchQuery) {
        ps.value = state.searchQuery;
      }
    }

    if (!normQ) {
      wrap.innerHTML = `
        <section class="section">
          <div class="section-head"><h2 class="section-title">Chủ đề nổi bật</h2></div>
          <div class="topics-grid">
            ${TOPICS.map((t) => `<button type="button" class="topic-card" data-topic="${t.id}" style="background:${t.g}">
              <span class="topic-decor">${t.decor}</span>
              <span class="topic-name">${escapeHtml(t.name)}</span>
              <span class="topic-sub">${escapeHtml(t.sub)}</span>
            </button>`).join("")}
          </div>
        </section>`;
      wrap.querySelectorAll("[data-topic]").forEach((btn) => {
        btn.addEventListener("click", () => navigate("topic", { id: btn.dataset.topic }));
      });
      return;
    }

    // Accent-insensitive matching
    const matchedSongs = state.songs.filter((s) => s._searchNorm.includes(normQ)).slice(0, 60);
    const matchedArtists = Array.from(state.artistsIndex.values())
      .filter((a) => a.key.includes(normQ))
      .sort((a, b) => b.songs.length - a.songs.length)
      .slice(0, 12);
    const matchedAlbums = Array.from(state.albumsIndex.values())
      .filter((a) => normalizeText(a.title + " " + a.artist).includes(normQ))
      .slice(0, 12);

    const topArtist = matchedArtists[0] && matchedArtists[0].key.startsWith(normQ) ? matchedArtists[0] : null;
    const topSong = matchedSongs[0] || null;
    const filters = [
      { id: "all", label: "Tất cả" },
      { id: "songs", label: `Bài hát (${matchedSongs.length})` },
      { id: "artists", label: `Nghệ sĩ (${matchedArtists.length})` },
      { id: "albums", label: `Album (${matchedAlbums.length})` },
    ];

    wrap.innerHTML = `
      <div class="chips-row">
        ${filters.map((f) => `<button type="button" class="chip ${state.searchFilter === f.id ? "active" : ""}" data-sf="${f.id}">${f.label}</button>`).join("")}
      </div>

      ${state.searchFilter === "all" && (topArtist || topSong) ? `
      <div class="search-top-grid">
        ${topArtist ? `
        <div class="top-result-card" data-artist-open="${escapeHtml(topArtist.name)}">
          <img class="tr-art round" src="${thumbUrl(topArtist.songs[0].video_id)}" alt="" ${imgOnErrorAttr(topArtist.songs[0].video_id)} />
          <div>
            <div class="tr-title">${escapeHtml(topArtist.name)}</div>
            <div class="tr-meta"><span class="tr-badge">Nghệ sĩ</span><span>${topArtist.songs.length} bài hát</span></div>
          </div>
        </div>` : `
        <div class="top-result-card" data-top-play="${escapeHtml(topSong.video_id)}">
          <img class="tr-art" src="${thumbUrl(topSong.video_id)}" alt="" ${imgOnErrorAttr(topSong.video_id)} />
          <div>
            <div class="tr-title">${escapeHtml(topSong.title)}</div>
            <div class="tr-meta"><span class="tr-badge">Bài hát</span><span>${escapeHtml(topSong.artist)}</span></div>
          </div>
        </div>`}
        <div class="song-list" id="search-top-songs">
          ${matchedSongs.slice(0, 5).map((s, i) => songRowHtml(s, i, { compact: true })).join("")}
        </div>
      </div>` : ""}

      ${(state.searchFilter === "artists" || (state.searchFilter === "all" && matchedArtists.length)) ? `
      <section class="section">
        <div class="section-head"><h2 class="section-title">Nghệ sĩ</h2></div>
        <div class="shelf-scroll">
          ${matchedArtists.map((a) => `<button type="button" class="media-card" data-artist-open="${escapeHtml(a.name)}">
            <div class="mc-art round"><img src="${thumbUrl(a.songs[0].video_id)}" alt="" loading="lazy" ${imgOnErrorAttr(a.songs[0].video_id)} /></div>
            <div class="mc-title">${escapeHtml(a.name)}</div>
            <div class="mc-sub">Nghệ sĩ · ${a.songs.length} bài</div>
          </button>`).join("")}
        </div>
      </section>` : ""}

      ${(state.searchFilter === "albums" || (state.searchFilter === "all" && matchedAlbums.length)) ? `
      <section class="section">
        <div class="section-head"><h2 class="section-title">Album</h2></div>
        <div class="shelf-scroll">
          ${matchedAlbums.map((alb) => `<button type="button" class="media-card" data-album-key="${escapeHtml(alb.key)}">
            <div class="mc-art"><img src="${thumbUrl(alb.coverVid)}" alt="" loading="lazy" ${imgOnErrorAttr(alb.coverVid)} /></div>
            <div class="mc-title">${escapeHtml(alb.title)}</div>
            <div class="mc-sub">${escapeHtml(alb.artist)}</div>
          </button>`).join("")}
        </div>
      </section>` : ""}

      ${(state.searchFilter === "songs" || state.searchFilter === "all") ? `
      <section class="section">
        <div class="section-head"><h2 class="section-title">Bài hát</h2></div>
        ${matchedSongs.length ? `<div class="song-list" id="search-all-songs">${matchedSongs.map((s, i) => songRowHtml(s, i)).join("")}</div>` : `<div class="empty-state"><h4>Không tìm thấy bài hát nào</h4></div>`}
      </section>` : ""}
    `;

    wrap.querySelectorAll("[data-sf]").forEach((c) => {
      c.addEventListener("click", () => {
        state.searchFilter = c.dataset.sf;
        renderSearch(mv);
      });
    });
    wrap.querySelectorAll("[data-artist-open]").forEach((el) => {
      el.addEventListener("click", () => navigate("artist", { name: el.dataset.artistOpen }));
    });
    wrap.querySelectorAll("[data-album-key]").forEach((el) => {
      el.addEventListener("click", () => navigate("album", { key: el.dataset.albumKey }));
    });
    const tp = wrap.querySelector("[data-top-play]");
    if (tp) tp.addEventListener("click", () => {
      const s = state.songById.get(tp.dataset.topPlay);
      if (s) playSong(s, { context: "search" });
    });
    const sts = document.getElementById("search-top-songs");
    if (sts) bindSongListEvents(sts, matchedSongs.slice(0, 5), "search");
    const sas = document.getElementById("search-all-songs");
    if (sas) bindSongListEvents(sas, matchedSongs, "search");

    // Append live YouTube Music results when BitChord-style extension is connected
    if (ytBridge.connected && q.length >= 2) {
      const ytmSec = document.createElement("section");
      ytmSec.className = "section";
      ytmSec.innerHTML = `<div class="section-head"><h2 class="section-title">Từ YouTube Music <span class="badge-ytm">LIVE</span></h2></div><div id="search-ytm-body" style="font-size:13px;color:var(--text-2);">Đang tìm trên YouTube Music...</div>`;
      wrap.appendChild(ytmSec);
      const qSnap = q;
      ytBridge.call("yt.search", { query: qSnap }).then((res) => {
        if (state.searchQuery.trim() !== qSnap) return;
        const body = document.getElementById("search-ytm-body");
        if (!body) return;
        const songs = registerYtmSongs(res && res.songs).filter((s) => s.source === "ytmusic").slice(0, 15);
        if (!songs.length) {
          ytmSec.remove();
          return;
        }
        body.innerHTML = `<div class="song-list" id="search-ytm-list">${songs.map((s, i) => songRowHtml(s, i)).join("")}</div>`;
        bindSongListEvents(document.getElementById("search-ytm-list"), songs, "search");
      }).catch(() => { ytmSec.remove(); });
    }
    enhanceShelves(wrap);
  }

  // -------------------------------------------------------------------
  // View: YouTube Music (via Zunni Bridge Extension)
  // -------------------------------------------------------------------
  async function renderYtMusicView(mv) {
    await ytBridge.checkStatus();
    if (!ytBridge.connected) {
      mv.innerHTML = `
        <div class="page-header">
          <div>
            <div class="page-kicker">Kiểu BitChord · 0 Server</div>
            <h1 class="page-title">YouTube Music</h1>
          </div>
        </div>
        <div class="ytm-connect-card">
          <h3>Kết nối Zunni Music Bridge Extension</h3>
          <p style="margin:0;color:var(--text-2);font-size:14px;line-height:1.6;">
            Extension siêu nhẹ giúp trình duyệt gọi thẳng YouTube Music bằng chính phiên đăng nhập của bạn — tìm &amp; phát mọi bài chưa có trong kho HF, đồng bộ <b>Liked Songs</b>, <b>Lịch sử</b> và <b>Gợi ý</b>.
          </p>
          <ol>
            <li>Mở <code>chrome://extensions</code> (hoặc <code>edge://extensions</code> / <code>brave://extensions</code>).</li>
            <li>Bật <b>Developer mode</b> ở góc trên phải.</li>
            <li>Bấm <b>Load unpacked</b> → chọn thư mục <code>karaoke-local/zunni-extension</code>.</li>
            <li>Quay lại đây và bấm nút kiểm tra bên dưới.</li>
          </ol>
          <button type="button" class="btn-primary" id="btn-ytm-recheck">Kiểm tra lại kết nối</button>
        </div>
      `;
      document.getElementById("btn-ytm-recheck").addEventListener("click", async () => {
        const ok = await ytBridge.checkStatus();
        if (ok) { toast("Đã kết nối Zunni Music Bridge!"); renderYtMusicView(mv); }
        else toast("Chưa thấy Extension — thử tải lại trang sau khi Load unpacked.");
      });
      return;
    }

    const activeTab = state.ytmTab || "FEmusic_liked_videos";
    const tabs = [
      { id: "FEmusic_liked_videos", label: "Đã thích trên YT" },
      { id: "FEmusic_history", label: "Lịch sử YT" },
      { id: "FEmusic_home", label: "Gợi ý YT" },
    ];
    mv.innerHTML = `
      <div class="page-header">
        <div>
          <div class="page-kicker">Zunni Bridge v${escapeHtml(ytBridge.version || "1.0.0")}</div>
          <h1 class="page-title">YouTube Music</h1>
          <div class="page-subtitle"><span class="ytm-status-pill"><span class="ytm-dot connected"></span>${ytBridge.signedIn ? (ytBridge.account && ytBridge.account.name ? `Đã đăng nhập · ${escapeHtml(ytBridge.account.name)}` : "Đã đăng nhập tài khoản YT Music") : "Chế độ khách (đăng nhập music.youtube.com để đồng bộ Liked)"}</span><button type="button" class="chip" id="btn-ytm-refresh-auth" style="margin-left:8px;padding:4px 10px;font-size:12px;">Làm mới</button></div>
        </div>
      </div>
      <div class="topbar-search-wrap" style="max-width:100%;margin-bottom:18px;display:flex;">
        <svg class="topbar-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.8-3.8"/></svg>
        <input id="ytm-search-input" type="search" placeholder="Tìm trực tiếp trên YouTube Music rồi nhấn Enter..." style="width:100%;height:42px;padding:0 16px 0 42px;border-radius:12px;border:1px solid var(--hairline-strong);background:var(--bg-elevated);font-size:16px;outline:none;" />
      </div>
      <div class="chips-row">
        ${tabs.map((t) => `<button type="button" class="chip ${activeTab === t.id ? "active" : ""}" data-ytm-tab="${t.id}">${t.label}</button>`).join("")}
      </div>
      <div id="ytm-content-box" style="padding:18px 4px;color:var(--text-2);font-size:14px;">Đang tải từ YouTube Music...</div>
    `;

    const refreshAuthBtn = document.getElementById("btn-ytm-refresh-auth");
    if (refreshAuthBtn) {
      refreshAuthBtn.addEventListener("click", async () => {
        await ytBridge.checkStatus();
        renderYtMusicView(mv);
      });
    }

    mv.querySelectorAll("[data-ytm-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.ytmTab = btn.dataset.ytmTab;
        renderYtMusicView(mv);
      });
    });

    const loadList = async (promise) => {
      const box = document.getElementById("ytm-content-box");
      if (!box) return;
      try {
        const res = await promise;
        if (res && typeof res.signedIn === "boolean" && res.signedIn !== ytBridge.signedIn) {
          ytBridge.signedIn = res.signedIn;
          updateYtmDot();
        }
        const songs = registerYtmSongs(res && res.songs);
        if (!songs.length) {
          box.innerHTML = `<div class="empty-state"><h4>${res && res.error ? escapeHtml(res.error) : "Không có bài hát nào."}</h4></div>`;
          return;
        }
        box.innerHTML = `<div style="margin-bottom:12px;"><button type="button" class="btn-primary" id="ytm-play-all">Phát tất cả (${songs.length})</button></div><div class="song-list" id="ytm-song-list">${songs.map((s, i) => songRowHtml(s, i)).join("")}</div>`;
        document.getElementById("ytm-play-all").addEventListener("click", () => playSong(songs[0], { context: "playlist", queue: songs.slice(1) }));
        bindSongListEvents(document.getElementById("ytm-song-list"), songs, "playlist");
      } catch (err) {
        box.innerHTML = `<div class="empty-state"><h4>Lỗi tải YT Music</h4><p>${escapeHtml(err && err.message ? err.message : "Thử lại sau.")}</p></div>`;
      }
    };

    const sinp = document.getElementById("ytm-search-input");
    sinp.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && sinp.value.trim()) {
        document.getElementById("ytm-content-box").textContent = "Đang tìm trên YouTube Music...";
        loadList(ytBridge.call("yt.search", { query: sinp.value.trim() }));
      }
    });

    loadList(ytBridge.call("yt.library", { browseId: activeTab }));
  }

  function renderTopicHub(mv, topicId) {
    const topic = TOPICS.find((t) => t.id === topicId) || TOPICS[0];
    const pool = topic.cat
      ? state.songs.filter((s) => s.playable && s.category === topic.cat)
      : state.songs.filter((s) => s.playable);
    const list = pool.slice(0, 40);

    mv.innerHTML = `
      <div class="detail-hero" style="background:${topic.g};color:#fff;border:none;">
        <div class="dh-art" style="display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,0.16);font-size:64px;">${topic.decor}</div>
        <div class="dh-info">
          <div class="dh-kicker" style="color:rgba(255,255,255,0.85);">Chủ đề</div>
          <h1 class="dh-title">${escapeHtml(topic.name)}</h1>
          <div class="dh-meta" style="color:rgba(255,255,255,0.85);">${escapeHtml(topic.sub)} · ${pool.length} bài hát</div>
          <div class="dh-actions">
            <button type="button" class="btn-primary" id="topic-play" style="background:#fff;color:#111;">Phát tất cả</button>
            <button type="button" class="btn-secondary" id="topic-shuffle" style="background:rgba(255,255,255,0.2);color:#fff;border-color:rgba(255,255,255,0.3);">Trộn bài</button>
          </div>
        </div>
      </div>
      <div class="song-list" id="topic-songs">${list.map((s, i) => songRowHtml(s, i)).join("")}</div>
    `;
    document.getElementById("topic-play").addEventListener("click", () => {
      if (topic.inst && !state.instrumentalMode) hotSwapInstrumental();
      if (list.length) playSong(list[0], { context: "playlist", queue: list.slice(1) });
    });
    document.getElementById("topic-shuffle").addEventListener("click", () => {
      if (topic.inst && !state.instrumentalMode) hotSwapInstrumental();
      const sh = list.slice().sort(() => Math.random() - 0.5);
      if (sh.length) playSong(sh[0], { context: "playlist", queue: sh.slice(1) });
    });
    bindSongListEvents(document.getElementById("topic-songs"), list, "playlist");
  }

  // -------------------------------------------------------------------
  // Views: Library (Personal Library + All Songs)
  // -------------------------------------------------------------------
  function renderLibrary(mv) {
    const tabs = [
      { id: "playlists", label: `Playlist (${state.store.playlists.length})` },
      { id: "favorites", label: `Yêu thích (${state.store.favorites.length})` },
      { id: "albums", label: `Album (${state.store.savedAlbums.length})` },
      { id: "artists", label: `Nghệ sĩ (${state.store.followedArtists.length})` },
    ];

    let body = "";
    if (state.libraryTab === "playlists") {
      body = state.store.playlists.length
        ? `<div class="cards-grid">${state.store.playlists.map((pl) => {
            const firstSong = pl.songIds.map((id) => state.songById.get(id)).find(Boolean);
            const cover = pl.isFeatured && pl.coverKey
              ? `<div class="emblem-cover" style="background:${featuredGradient(pl)}">${renderEmblemSvg(pl.coverKey)}</div>`
              : (firstSong ? `<img src="${thumbUrl(firstSong.video_id)}" alt="" ${imgOnErrorAttr(firstSong.video_id)} />` : `<div class="emblem-cover" style="background:linear-gradient(135deg,#FF8A4C,#FA243C)">${renderEmblemSvg("default")}</div>`);
            return `<button type="button" class="media-card" data-pl-open="${escapeHtml(pl.id)}">
              <div class="mc-art">${cover}</div>
              <div class="mc-title">${escapeHtml(pl.name)}</div>
              <div class="mc-sub">${pl.isFeatured ? "Nổi bật · " : ""}${pl.songIds.length} bài hát</div>
            </button>`;
          }).join("")}</div>`
        : `<div class="empty-state"><h4>Chưa có playlist cá nhân</h4><p>Tạo playlist mới hoặc lưu từ mục Playlist nổi bật ở Khám phá.</p><button type="button" class="btn-primary" id="lib-create-pl">Tạo playlist</button></div>`;
    } else if (state.libraryTab === "favorites") {
      const favs = state.store.favorites.map((id) => state.songById.get(id)).filter(Boolean);
      body = favs.length
        ? `<div class="song-list" id="lib-fav-list">${favs.map((s, i) => songRowHtml(s, i)).join("")}</div>`
        : `<div class="empty-state"><h4>Chưa có bài hát yêu thích</h4><p>Nhấn biểu tượng trái tim ♥ trên bất kỳ bài hát nào để lưu vào đây.</p></div>`;
    } else if (state.libraryTab === "albums") {
      const albs = state.store.savedAlbums.map((k) => state.albumsIndex.get(k)).filter(Boolean);
      body = albs.length
        ? `<div class="cards-grid">${albs.map((alb) => `<button type="button" class="media-card" data-album-key="${escapeHtml(alb.key)}">
            <div class="mc-art"><img src="${thumbUrl(alb.coverVid)}" alt="" ${imgOnErrorAttr(alb.coverVid)} /></div>
            <div class="mc-title">${escapeHtml(alb.title)}</div>
            <div class="mc-sub">${escapeHtml(alb.artist)}</div>
          </button>`).join("")}</div>`
        : `<div class="empty-state"><h4>Chưa lưu album nào</h4></div>`;
    } else if (state.libraryTab === "artists") {
      body = state.store.followedArtists.length
        ? `<div class="cards-grid">${state.store.followedArtists.map((name) => {
            const entry = state.artistsIndex.get(normalizeText(name));
            const cov = entry && entry.songs[0] ? thumbUrl(entry.songs[0].video_id) : fallbackThumbDataUrl(name);
            return `<button type="button" class="media-card" data-artist-open="${escapeHtml(name)}">
              <div class="mc-art round"><img src="${cov}" alt="" /></div>
              <div class="mc-title">${escapeHtml(name)}</div>
              <div class="mc-sub">Nghệ sĩ đang theo dõi</div>
            </button>`;
          }).join("")}</div>`
        : `<div class="empty-state"><h4>Chưa theo dõi nghệ sĩ nào</h4></div>`;
    }

    mv.innerHTML = `
      <div class="page-header">
        <div>
          <div class="page-kicker">Thư viện cá nhân</div>
          <h1 class="page-title">Thư viện của tôi</h1>
        </div>
        <button type="button" class="btn-primary" id="lib-new-pl-btn">+ Tạo playlist</button>
      </div>
      <div class="chips-row">
        ${tabs.map((t) => `<button type="button" class="chip ${state.libraryTab === t.id ? "active" : ""}" data-ltab="${t.id}">${t.label}</button>`).join("")}
        <button type="button" class="chip" data-route="all-songs">Toàn bộ kho nhạc (${state.songs.length.toLocaleString("vi-VN")})</button>
      </div>
      ${body}
    `;

    mv.querySelectorAll("[data-ltab]").forEach((c) => c.addEventListener("click", () => { state.libraryTab = c.dataset.ltab; renderLibrary(mv); }));
    mv.querySelectorAll("[data-route]").forEach((c) => c.addEventListener("click", () => navigate(c.dataset.route)));
    mv.querySelectorAll("[data-pl-open]").forEach((el) => el.addEventListener("click", () => navigate("playlist", { id: el.dataset.plOpen })));
    mv.querySelectorAll("[data-album-key]").forEach((el) => el.addEventListener("click", () => navigate("album", { key: el.dataset.albumKey })));
    mv.querySelectorAll("[data-artist-open]").forEach((el) => el.addEventListener("click", () => navigate("artist", { name: el.dataset.artistOpen })));
    const newBtn = document.getElementById("lib-new-pl-btn") || document.getElementById("lib-create-pl");
    if (newBtn) newBtn.addEventListener("click", openCreatePlaylistModal);
    const favList = document.getElementById("lib-fav-list");
    if (favList) bindSongListEvents(favList, state.store.favorites.map((id) => state.songById.get(id)).filter(Boolean), "playlist");
  }

  function renderSimpleSongList(mv, title, kicker, songs) {
    mv.innerHTML = `
      <div class="page-header">
        <div>
          <div class="page-kicker">${escapeHtml(kicker)}</div>
          <h1 class="page-title">${escapeHtml(title)}</h1>
          <div class="page-subtitle">${songs.length} bài hát</div>
        </div>
        ${songs.length ? `<button type="button" class="btn-primary" id="ssl-play-all">Phát tất cả</button>` : ""}
      </div>
      ${songs.length ? `<div class="song-list" id="ssl-list">${songs.map((s, i) => songRowHtml(s, i)).join("")}</div>` : `<div class="empty-state"><h4>Danh sách trống</h4></div>`}
    `;
    const btn = document.getElementById("ssl-play-all");
    if (btn) btn.addEventListener("click", () => playSong(songs[0], { context: "playlist", queue: songs.slice(1) }));
    const l = document.getElementById("ssl-list");
    if (l) bindSongListEvents(l, songs, "playlist");
  }

  function renderAllSongs(mv) {
    const slice = state.songs.slice(0, state.allSongsRendered);
    const hasMore = slice.length < state.songs.length;
    mv.innerHTML = `
      <div class="page-header">
        <div>
          <div class="page-kicker">Global Library</div>
          <h1 class="page-title">Toàn bộ kho nhạc</h1>
          <div class="page-subtitle">${state.songs.length.toLocaleString("vi-VN")} bài hát</div>
        </div>
      </div>
      <div class="song-list" id="all-songs-list">${slice.map((s, i) => songRowHtml(s, i)).join("")}</div>
      ${hasMore ? `<div style="text-align:center;margin-top:20px;"><button type="button" class="btn-secondary" id="btn-load-more">Tải thêm (${state.songs.length - slice.length} bài nữa)</button></div>` : ""}
    `;
    bindSongListEvents(document.getElementById("all-songs-list"), slice, "generic");
    const moreBtn = document.getElementById("btn-load-more");
    if (moreBtn) {
      moreBtn.addEventListener("click", () => {
        state.allSongsRendered += CHUNK_SIZE;
        renderAllSongs(mv);
      });
    }
  }

  // -------------------------------------------------------------------
  // Views: Artist Hub / Album Detail / Playlist Detail / Featured Detail
  // -------------------------------------------------------------------
  function renderArtistHub(mv, name) {
    const key = normalizeText(name);
    const entry = state.artistsIndex.get(key);
    const songs = entry ? entry.songs : [];
    const albums = Array.from(state.albumsIndex.values()).filter((a) => normalizeText(a.artist) === key);
    const isFollowed = state.store.followedArtists.includes(name);
    const totalDur = songs.reduce((sum, s) => sum + (s.duration || 0), 0);
    const similar = Array.from(state.artistsIndex.values())
      .filter((a) => a.key !== key && a.songs[0] && songs[0] && a.songs[0].category === songs[0].category)
      .sort((a, b) => b.songs.length - a.songs.length)
      .slice(0, 8);

    mv.innerHTML = `
      <div class="detail-hero">
        <div class="dh-art round"><img src="${songs[0] ? thumbUrl(songs[0].video_id) : fallbackThumbDataUrl(name)}" alt="" ${songs[0] ? imgOnErrorAttr(songs[0].video_id) : ""} /></div>
        <div class="dh-info">
          <div class="dh-kicker">Nghệ sĩ</div>
          <h1 class="dh-title">${escapeHtml(name)}</h1>
          <div class="dh-meta">${songs.length} bài hát · ${formatDurationLabel(totalDur)}</div>
          <div class="dh-actions">
            <button type="button" class="btn-primary" id="art-play">Phát</button>
            <button type="button" class="btn-secondary" id="art-shuffle">Trộn bài</button>
            <button type="button" class="btn-secondary ${isFollowed ? "active" : ""}" id="art-follow">${isFollowed ? "Đang theo dõi" : "Theo dõi"}</button>
          </div>
        </div>
      </div>
      <section class="section">
        <div class="section-head"><h2 class="section-title">Bài hát nổi bật</h2></div>
        <div class="song-list" id="art-songs">${songs.slice(0, 20).map((s, i) => songRowHtml(s, i)).join("")}</div>
      </section>
      ${albums.length ? `<section class="section">
        <div class="section-head"><h2 class="section-title">Album</h2></div>
        <div class="shelf-scroll">${albums.map((alb) => `<button type="button" class="media-card" data-album-key="${escapeHtml(alb.key)}">
          <div class="mc-art"><img src="${thumbUrl(alb.coverVid)}" alt="" /></div>
          <div class="mc-title">${escapeHtml(alb.title)}</div>
          <div class="mc-sub">${alb.year || ""} · ${alb.songs.length} bài</div>
        </button>`).join("")}</div>
      </section>` : ""}
      ${similar.length ? `<section class="section">
        <div class="section-head"><h2 class="section-title">Nghệ sĩ tương tự</h2></div>
        <div class="shelf-scroll">${similar.map((a) => `<button type="button" class="media-card" data-artist-open="${escapeHtml(a.name)}">
          <div class="mc-art round"><img src="${thumbUrl(a.songs[0].video_id)}" alt="" /></div>
          <div class="mc-title">${escapeHtml(a.name)}</div>
          <div class="mc-sub">${a.songs.length} bài hát</div>
        </button>`).join("")}</div>
      </section>` : ""}
    `;
    const pBtn = document.getElementById("art-play");
    if (pBtn && songs.length) pBtn.addEventListener("click", () => playSong(songs[0], { context: "radio", queue: songs.slice(1) }));
    const sBtn = document.getElementById("art-shuffle");
    if (sBtn && songs.length) sBtn.addEventListener("click", () => {
      const sh = songs.slice().sort(() => Math.random() - 0.5);
      playSong(sh[0], { context: "radio", queue: sh.slice(1) });
    });
    document.getElementById("art-follow").addEventListener("click", () => toggleFollowArtist(name));
    bindSongListEvents(document.getElementById("art-songs"), songs.slice(0, 20), "radio");
    mv.querySelectorAll("[data-album-key]").forEach((el) => el.addEventListener("click", () => navigate("album", { key: el.dataset.albumKey })));
    mv.querySelectorAll("[data-artist-open]").forEach((el) => el.addEventListener("click", () => navigate("artist", { name: el.dataset.artistOpen })));
  }

  function renderAlbumDetail(mv, albKey) {
    const alb = state.albumsIndex.get(albKey);
    if (!alb) {
      mv.innerHTML = `<div class="empty-state"><h4>Không tìm thấy album</h4></div>`;
      return;
    }
    const isSaved = state.store.savedAlbums.includes(albKey);
    const totalDur = alb.songs.reduce((sum, s) => sum + (s.duration || 0), 0);
    const recs = Array.from(state.albumsIndex.values())
      .filter((a) => a.key !== albKey && a.songs[0] && alb.songs[0] && a.songs[0].category === alb.songs[0].category)
      .slice(0, 8);

    mv.innerHTML = `
      <div class="detail-hero">
        <div class="dh-art"><img src="${thumbUrl(alb.coverVid)}" alt="" ${imgOnErrorAttr(alb.coverVid)} /></div>
        <div class="dh-info">
          <div class="dh-kicker">Album${alb.year ? " · " + alb.year : ""}</div>
          <h1 class="dh-title">${escapeHtml(alb.title)}</h1>
          <div class="dh-meta"><a href="#" id="alb-artist-link" style="color:var(--accent);font-weight:700;text-decoration:none;">${escapeHtml(alb.artist)}</a> · ${alb.songs.length} bài · ${formatDurationLabel(totalDur)}</div>
          <div class="dh-actions">
            <button type="button" class="btn-primary" id="alb-play">Phát album (Tắt crossfade)</button>
            <button type="button" class="btn-secondary" id="alb-shuffle">Trộn bài</button>
            <button type="button" class="btn-secondary ${isSaved ? "active" : ""}" id="alb-save">${isSaved ? "Đã lưu" : "Lưu album"}</button>
          </div>
        </div>
      </div>
      <div class="song-list" id="alb-songs">${alb.songs.map((s, i) => songRowHtml(s, s.track_number ? s.track_number - 1 : i)).join("")}</div>
      ${recs.length ? `<section class="section" style="margin-top:34px;">
        <div class="section-head"><h2 class="section-title">Có thể bạn sẽ thích</h2></div>
        <div class="shelf-scroll">${recs.map((a) => `<button type="button" class="media-card" data-album-key="${escapeHtml(a.key)}">
          <div class="mc-art"><img src="${thumbUrl(a.coverVid)}" alt="" /></div>
          <div class="mc-title">${escapeHtml(a.title)}</div>
          <div class="mc-sub">${escapeHtml(a.artist)}</div>
        </button>`).join("")}</div>
      </section>` : ""}
    `;
    document.getElementById("alb-artist-link").addEventListener("click", (e) => { e.preventDefault(); navigate("artist", { name: alb.artist }); });
    document.getElementById("alb-play").addEventListener("click", () => playSong(alb.songs[0], { context: "album", queue: alb.songs.slice(1) }));
    document.getElementById("alb-shuffle").addEventListener("click", () => {
      const sh = alb.songs.slice().sort(() => Math.random() - 0.5);
      playSong(sh[0], { context: "playlist", queue: sh.slice(1) });
    });
    document.getElementById("alb-save").addEventListener("click", () => toggleSaveAlbum(albKey));
    bindSongListEvents(document.getElementById("alb-songs"), alb.songs, "album");
    mv.querySelectorAll("[data-album-key]").forEach((el) => el.addEventListener("click", () => navigate("album", { key: el.dataset.albumKey })));
  }

  function renderPlaylistDetail(mv, plId) {
    const pl = state.store.playlists.find((p) => p.id === plId);
    if (!pl) {
      mv.innerHTML = `<div class="empty-state"><h4>Không tìm thấy playlist</h4></div>`;
      return;
    }
    const songs = pl.songIds.map((id) => state.songById.get(id)).filter(Boolean);
    const coverHtml = pl.isFeatured && pl.coverKey
      ? `<div class="emblem-cover" style="background:${featuredGradient(pl)}">${renderEmblemSvg(pl.coverKey)}</div>`
      : (songs.length >= 4
        ? `<div class="mosaic-cover">${songs.slice(0, 4).map((s) => `<img src="${thumbUrl(s.video_id)}" alt="" />`).join("")}</div>`
        : (songs[0] ? `<img src="${thumbUrl(songs[0].video_id)}" alt="" />` : `<div class="emblem-cover" style="background:linear-gradient(135deg,#FF8A4C,#FA243C)">${renderEmblemSvg("default")}</div>`));

    mv.innerHTML = `
      <div class="detail-hero">
        <div class="dh-art">${coverHtml}</div>
        <div class="dh-info">
          <div class="dh-kicker">${pl.isFeatured ? "Playlist nổi bật (Đồng bộ server)" : "Playlist cá nhân"}</div>
          <h1 class="dh-title">${escapeHtml(pl.name)}</h1>
          <div class="dh-meta">${escapeHtml(pl.description || "")}${pl.description ? " · " : ""}${songs.length} bài hát</div>
          <div class="dh-actions">
            <button type="button" class="btn-primary" id="pl-play">${pl.instrumentalDefault ? "Phát Không lời" : "Phát"}</button>
            <button type="button" class="btn-secondary" id="pl-shuffle">Trộn bài</button>
            <button type="button" class="btn-secondary" id="pl-del" style="color:#E53935;">Xóa playlist</button>
          </div>
        </div>
      </div>
      ${songs.length ? `<div class="song-list" id="pl-songs">${songs.map((s, i) => songRowHtml(s, i)).join("")}</div>` : `<div class="empty-state"><h4>Playlist trống</h4><p>Dùng nút ⋯ trên bất kỳ bài hát nào để thêm vào playlist này.</p></div>`}
    `;
    const pBtn = document.getElementById("pl-play");
    if (pBtn && songs.length) pBtn.addEventListener("click", () => {
      if (pl.instrumentalDefault) enableInstrumentalForStudy(pl.name);
      playSong(songs[0], { context: "playlist", queue: songs.slice(1) });
    });
    const sBtn = document.getElementById("pl-shuffle");
    if (sBtn && songs.length) sBtn.addEventListener("click", () => {
      if (pl.instrumentalDefault) enableInstrumentalForStudy(pl.name);
      const sh = songs.slice().sort(() => Math.random() - 0.5);
      playSong(sh[0], { context: "playlist", queue: sh.slice(1) });
    });
    document.getElementById("pl-del").addEventListener("click", () => {
      state.store.playlists = state.store.playlists.filter((x) => x.id !== plId);
      saveStore();
      renderSidebarPlaylists();
      toast("Đã xóa playlist");
      navigate("library");
    });
    const listEl = document.getElementById("pl-songs");
    if (listEl) bindSongListEvents(listEl, songs, "playlist");
  }

  function renderFeaturedDetail(mv, fpId) {
    const fp = state.featuredPlaylists.find((x) => x.id === fpId);
    if (!fp) {
      mv.innerHTML = `<div class="empty-state"><h4>Không tìm thấy playlist nổi bật</h4></div>`;
      return;
    }
    const songs = (fp.song_ids || []).map((id) => state.songById.get(id)).filter(Boolean);
    const isSaved = state.store.playlists.some((p) => p.isFeatured && p.featuredId === fp.id);

    const title = fpTitle(fp);
    const sub = fpSub(fp);
    const isInstPl = Boolean(fp.instrumental_default);

    mv.innerHTML = `
      <div class="detail-hero" style="background:${featuredGradient(fp)};color:#fff;border:none;">
        <div class="dh-art" style="background:rgba(255,255,255,0.14);">
          ${fp.cover_url ? `<img src="${escapeHtml(fp.cover_url)}" alt="" />` : `<div class="emblem-cover">${renderEmblemSvg(fp.cover_key)}</div>`}
        </div>
        <div class="dh-info">
          <div class="dh-kicker" style="color:rgba(255,255,255,0.88);">${escapeHtml(fp.kicker || "Playlist nổi bật")}</div>
          <h1 class="dh-title">${escapeHtml(title)}</h1>
          <div class="dh-meta" style="color:rgba(255,255,255,0.88);">${escapeHtml(sub)}${sub ? " · " : ""}${songs.length} bài hát</div>
          <div class="dh-actions">
            <button type="button" class="btn-primary" id="fp-play" style="background:#fff;color:#111;">${isInstPl ? "Phát Không lời" : "Phát"}</button>
            <button type="button" class="btn-secondary" id="fp-shuffle" style="background:rgba(255,255,255,0.2);color:#fff;border-color:rgba(255,255,255,0.35);">Trộn bài</button>
            <button type="button" class="btn-secondary" id="fp-save" style="background:rgba(255,255,255,0.2);color:#fff;border-color:rgba(255,255,255,0.35);">${isSaved ? "✓ Đã lưu" : "+ Lưu vào Thư viện"}</button>
          </div>
        </div>
      </div>
      <div class="song-list" id="fp-songs">${songs.map((s, i) => songRowHtml(s, i)).join("")}</div>
    `;
    const pBtn = document.getElementById("fp-play");
    if (pBtn && songs.length) pBtn.addEventListener("click", () => {
      if (isInstPl) enableInstrumentalForStudy(title);
      playSong(songs[0], { context: "playlist", queue: songs.slice(1) });
    });
    const sBtn = document.getElementById("fp-shuffle");
    if (sBtn && songs.length) sBtn.addEventListener("click", () => {
      if (isInstPl) enableInstrumentalForStudy(title);
      const sh = songs.slice().sort(() => Math.random() - 0.5);
      playSong(sh[0], { context: "playlist", queue: sh.slice(1) });
    });
    document.getElementById("fp-save").addEventListener("click", () => toggleSaveFeaturedPlaylist(fp));
    const fpListEl = document.getElementById("fp-songs");
    if (isInstPl && fpListEl) {
      fpListEl.addEventListener("click", (ev) => {
        if (ev.target.closest(".song-row") && !ev.target.closest("[data-artist-link], [data-fav-vid], [data-more-vid]")) {
          enableInstrumentalForStudy(title);
        }
      }, true);
    }
    bindSongListEvents(fpListEl, songs, "playlist");
  }

  // -------------------------------------------------------------------
  // Drawer (Queue / Compact Lyrics) & NP Queue
  // -------------------------------------------------------------------
  function renderDrawer() {
    const body = document.getElementById("drawer-body");
    if (!body) return;
    document.querySelectorAll(".drawer-tab").forEach((t) => t.classList.toggle("active", t.dataset.drawerTab === state.drawerTab));
    if (state.drawerTab === "lyrics") {
      if (state.lyricsHasSync && state.amllRawLines.length && window.AMLL && window.AMLL.LyricPlayer) {
        body.classList.add("drawer-amll-active");
        const p = ensureDrawerAmllPlayer();
        let host = document.getElementById("drawer-amll-host");
        if (!host) {
          body.innerHTML = `<div id="drawer-amll-host"></div>`;
          host = document.getElementById("drawer-amll-host");
        }
        if (p && host && p.getElement().parentElement !== host) {
          host.innerHTML = "";
          host.appendChild(p.getElement());
        }
        if (p) {
          const curMs = Math.max(0, Math.round(((currentDeck().currentTime || 0) * 1000) + state.lyricsOffsetMs));
          try {
            p.setLyricLines(state.amllRawLines);
            requestAnimationFrame(() => {
              try {
                if (p.calcLayout) p.calcLayout(true);
                if (p.rebuildLyricView) p.rebuildLyricView(curMs);
                p.setCurrentTime(curMs, true);
                if (state.isPlaying && !state.isBuffering) { if (p.resume) p.resume(); }
                else { if (p.pause) p.pause(); }
                p.update(0);
              } catch (_) {}
            });
          } catch (_) {}
        }
      } else {
        body.classList.remove("drawer-amll-active");
        if (drawerAmllPlayer && drawerAmllPlayer.pause) { try { drawerAmllPlayer.pause(); } catch (_) {} }
        body.innerHTML = buildLyricsHtml(true);
        body.querySelectorAll(".lyric-line").forEach((el) => {
          el.addEventListener("click", () => {
            const line = state.lyricsLines[Number(el.dataset.li)];
            if (line) currentDeck().currentTime = Math.max(0, line.start - state.lyricsOffsetMs / 1000);
          });
        });
        const reqBtn = body.querySelector("[data-action='request-lyrics']");
        if (reqBtn) reqBtn.addEventListener("click", requestSyncedLyrics);
        const ytmBtn = body.querySelector("[data-action='fetch-ytm-lyrics']");
        if (ytmBtn) ytmBtn.addEventListener("click", () => state.currentSong && fetchYtmLyrics(state.currentSong, true));
      }
    } else {
      body.classList.remove("drawer-amll-active");
      if (drawerAmllPlayer && drawerAmllPlayer.pause) { try { drawerAmllPlayer.pause(); } catch (_) {} }
      body.innerHTML = buildQueueHtml();
      bindQueueEvents(body);
    }
  }

  function renderNpQueue() {
    const el = document.getElementById("np-queue-stage");
    if (!el) return;
    el.innerHTML = buildQueueHtml();
    bindQueueEvents(el);
  }

  function buildQueueHtml() {
    const curHtml = state.currentSong
      ? `<div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;opacity:0.6;margin:4px 6px 6px;">Đang phát</div>${songRowHtml(state.currentSong, null, { compact: true })}`
      : "";
    const upHtml = state.queue.length
      ? state.queue.map((s, i) => `<div class="q-item" draggable="true" data-q-idx="${i}">
          <span class="q-drag-handle" title="Kéo để sắp xếp">⋮⋮</span>
          <div style="flex:1;min-width:0;">${songRowHtml(s, i, { compact: true })}</div>
          <button type="button" class="icon-btn-sm" data-q-remove="${i}" title="Xóa khỏi hàng chờ">✕</button>
        </div>`).join("")
      : `<div style="padding:20px 10px;font-size:13px;opacity:0.65;">Hàng chờ trống — ${state.prefs.autoplay ? "∞ Autoplay sẽ tự chọn bài hợp gu tiếp theo." : "Bật Autoplay để nghe liên tục."}</div>`;
    return `${curHtml}
      <div style="display:flex;align-items:center;justify-content:space-between;margin:14px 6px 6px;">
        <span style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;opacity:0.6;">Tiếp theo (${state.queue.length})</span>
        ${state.queue.length ? `<button type="button" class="section-link" data-q-clear="1">Xóa tất cả</button>` : ""}
      </div>
      ${upHtml}`;
  }

  function bindQueueEvents(container) {
    let dragFrom = -1;
    container.querySelectorAll(".q-item").forEach((it) => {
      it.addEventListener("dragstart", (e) => {
        dragFrom = Number(it.dataset.qIdx);
        it.classList.add("dragging");
        try {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", String(dragFrom));
        } catch (_) {}
      });
      it.addEventListener("dragend", () => {
        it.classList.remove("dragging");
        container.querySelectorAll(".drag-over").forEach((x) => x.classList.remove("drag-over"));
      });
      it.addEventListener("dragover", (e) => {
        e.preventDefault();
        it.classList.add("drag-over");
      });
      it.addEventListener("dragleave", () => it.classList.remove("drag-over"));
      it.addEventListener("drop", (e) => {
        e.preventDefault();
        const to = Number(it.dataset.qIdx);
        if (dragFrom >= 0 && to !== dragFrom) {
          const moved = state.queue.splice(dragFrom, 1)[0];
          state.queue.splice(to, 0, moved);
          renderDrawer();
          renderNpQueue();
        }
        dragFrom = -1;
      });
    });
    container.querySelectorAll("[data-q-remove]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.queue.splice(Number(btn.dataset.qRemove), 1);
        renderDrawer();
        renderNpQueue();
      });
    });
    const clr = container.querySelector("[data-q-clear]");
    if (clr) clr.addEventListener("click", () => {
      state.queue = [];
      cancelPrefetch();
      renderDrawer();
      renderNpQueue();
    });
    container.querySelectorAll(".song-row").forEach((row) => {
      row.addEventListener("click", (ev) => {
        if (ev.target.closest("[data-artist-link], [data-more-vid]")) return;
        const vid = row.dataset.vid;
        const qi = state.queue.findIndex((x) => x.video_id === vid);
        if (qi >= 0) {
          const s = state.queue.splice(qi, 1)[0];
          playSong(s);
        }
      });
    });
  }

  // -------------------------------------------------------------------
  // Modals (Song Menu, Create Playlist, Sleep Timer, Settings)
  // -------------------------------------------------------------------
  function openModal(title, html) {
    const bd = document.getElementById("modal-backdrop");
    document.getElementById("modal-title").textContent = title;
    const body = document.getElementById("modal-body");
    body.innerHTML = html;
    bd.classList.remove("hidden");
    bd.setAttribute("aria-hidden", "false");
    return body;
  }

  function closeModal() {
    const bd = document.getElementById("modal-backdrop");
    bd.classList.add("hidden");
    bd.setAttribute("aria-hidden", "true");
  }

  function openSongMenu(song) {
    const isFav = state.store.favorites.includes(song.video_id);
    const body = openModal(song.title, `
      <div style="font-size:13px;color:var(--text-2);margin-top:-6px;">${escapeHtml(song.artist)}${song.album ? " · " + escapeHtml(song.album) : ""}</div>
      <div class="menu-list">
        <button type="button" class="menu-item" data-act="playnext">↷ Phát tiếp theo</button>
        <button type="button" class="menu-item" data-act="addq">+ Thêm vào cuối hàng chờ</button>
        <button type="button" class="menu-item" data-act="fav">${isFav ? "♥ Bỏ khỏi Yêu thích" : "♡ Thêm vào Yêu thích"}</button>
        <button type="button" class="menu-item" data-act="addpl">♫ Thêm vào Playlist...</button>
        <button type="button" class="menu-item" data-act="artist">◎ Xem nghệ sĩ ${escapeHtml(primaryArtist(song))}</button>
        <button type="button" class="menu-item" data-act="radio">∞ Tạo Radio từ bài này</button>
        ${song.source === "ytmusic" && isDesktopAiCapable() ? `<button type="button" class="menu-item" data-act="aisep">✨ Tách beat AI ngay trên máy</button>` : ""}
        ${song.source === "ytmusic" ? `<button type="button" class="menu-item" data-act="reqkaraoke">📩 Gửi về kho Karaoke (tách beat)</button>` : ""}
      </div>
    `);
    body.querySelector("[data-act='playnext']").addEventListener("click", () => {
      state.queue.unshift(song);
      toast("Sẽ phát tiếp theo");
      closeModal();
    });
    body.querySelector("[data-act='addq']").addEventListener("click", () => {
      state.queue.push(song);
      toast("Đã thêm vào hàng chờ");
      closeModal();
    });
    body.querySelector("[data-act='fav']").addEventListener("click", () => {
      toggleFavorite(song.video_id);
      closeModal();
    });
    body.querySelector("[data-act='addpl']").addEventListener("click", () => openAddToPlaylistModal(song));
    body.querySelector("[data-act='artist']").addEventListener("click", () => {
      closeModal();
      setNpOpen(false);
      navigate("artist", { name: primaryArtist(song) });
    });
    body.querySelector("[data-act='radio']").addEventListener("click", () => {
      closeModal();
      playSong(song, { context: "radio", queue: [] });
      toast("Đang phát Radio theo bài hát");
    });
    const aiSepBtn = body.querySelector("[data-act='aisep']");
    if (aiSepBtn) aiSepBtn.addEventListener("click", () => { closeModal(); aiSepEngine.separateYtmSong(song); });
    const reqBtn = body.querySelector("[data-act='reqkaraoke']");
    if (reqBtn) reqBtn.addEventListener("click", () => { closeModal(); requestKaraokeFromYtm(song); });
  }

  function openAddToPlaylistModal(song) {
    const customPls = state.store.playlists.filter((p) => !p.isFeatured);
    const body = openModal("Thêm vào Playlist", `
      <div class="menu-list">
        <button type="button" class="menu-item" id="atp-new">+ Tạo playlist mới với bài này</button>
        ${customPls.map((pl) => `<button type="button" class="menu-item" data-pl-add="${escapeHtml(pl.id)}">♫ ${escapeHtml(pl.name)} <span style="margin-left:auto;color:var(--text-3);font-size:12px;">${pl.songIds.length}</span></button>`).join("")}
      </div>
    `);
    body.querySelector("#atp-new").addEventListener("click", () => openCreatePlaylistModal([song.video_id]));
    body.querySelectorAll("[data-pl-add]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pl = state.store.playlists.find((p) => p.id === btn.dataset.plAdd);
        if (pl && !pl.songIds.includes(song.video_id)) {
          pl.songIds.push(song.video_id);
          saveStore();
          toast("Đã thêm vào “" + pl.name + "”");
        } else {
          toast("Bài hát đã có trong playlist");
        }
        closeModal();
      });
    });
  }

  function openCreatePlaylistModal(initialSongIds) {
    const body = openModal("Tạo Playlist mới", `
      <input id="cp-name" class="setting-input" placeholder="Tên playlist..." />
      <input id="cp-desc" class="setting-input" placeholder="Mô tả (tuỳ chọn)..." />
      <button type="button" class="btn-primary" id="cp-save" style="justify-content:center;margin-top:6px;">Tạo</button>
    `);
    const nameEl = body.querySelector("#cp-name");
    nameEl.focus();
    body.querySelector("#cp-save").addEventListener("click", () => {
      const name = nameEl.value.trim() || "Playlist mới";
      const desc = body.querySelector("#cp-desc").value.trim();
      const pl = createPlaylist(name, desc, initialSongIds || []);
      closeModal();
      navigate("playlist", { id: pl.id });
    });
  }

  function openSleepModal() {
    const body = openModal("Hẹn giờ tắt nhạc", `
      <div class="menu-list">
        <button type="button" class="menu-item" data-sl="0">Tắt hẹn giờ</button>
        <button type="button" class="menu-item" data-sl="eot">Hết bài hát hiện tại</button>
        <button type="button" class="menu-item" data-sl="15">15 phút</button>
        <button type="button" class="menu-item" data-sl="30">30 phút</button>
        <button type="button" class="menu-item" data-sl="45">45 phút</button>
        <button type="button" class="menu-item" data-sl="60">60 phút</button>
      </div>
    `);
    body.querySelectorAll("[data-sl]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const v = btn.dataset.sl;
        state.sleepEndOfTrack = false;
        state.sleepEndTime = 0;
        if (state.sleepTimerInterval) clearInterval(state.sleepTimerInterval);
        if (v === "eot") {
          state.sleepEndOfTrack = true;
          toast("Sẽ dừng sau khi hết bài này");
        } else if (Number(v) > 0) {
          state.sleepEndTime = Date.now() + Number(v) * 60000;
          state.sleepTimerInterval = setInterval(() => {
            if (state.sleepEndTime > 0 && Date.now() >= state.sleepEndTime) {
              clearInterval(state.sleepTimerInterval);
              state.sleepEndTime = 0;
              currentDeck().pause();
              currentDeck().volume = state.muted ? 0 : state.volume;
              toast("Đã tắt nhạc theo hẹn giờ");
            }
            updateSleepUI();
          }, 1000);
          toast(`Đã hẹn giờ tắt sau ${v} phút`);
        } else {
          toast("Đã tắt hẹn giờ");
        }
        updateSleepUI();
        closeModal();
      });
    });
  }

  function updateSleepUI() {
    const lbl = document.getElementById("np-sleep-label");
    const btn = document.getElementById("np-sleep-btn");
    if (!lbl || !btn) return;
    if (state.sleepEndOfTrack) {
      lbl.textContent = "Hết bài";
      btn.classList.add("active");
    } else if (state.sleepEndTime > 0) {
      const m = Math.max(1, Math.ceil((state.sleepEndTime - Date.now()) / 60000));
      lbl.textContent = m + "p";
      btn.classList.add("active");
    } else {
      lbl.textContent = "Hẹn giờ";
      btn.classList.remove("active");
    }
  }

  function openSettingsModal() {
    const body = openModal("Cài đặt Zunni Music", `
      <div class="setting-row">
        <div><div class="setting-label">Giao diện duyệt nhạc</div><div class="setting-desc">Now Playing luôn dùng nền tối toàn màn hình</div></div>
        <select id="set-theme" class="setting-select">
          <option value="light" ${state.prefs.theme === "light" ? "selected" : ""}>Sáng</option>
          <option value="dark" ${state.prefs.theme === "dark" ? "selected" : ""}>Tối</option>
          <option value="system" ${state.prefs.theme === "system" ? "selected" : ""}>Theo máy</option>
        </select>
      </div>
      <div class="setting-row">
        <div><div class="setting-label">Crossfade</div><div class="setting-desc">Tự tắt khi phát tuần tự Album</div></div>
        <select id="set-cf" class="setting-select">
          <option value="0" ${state.prefs.crossfadeSec === 0 ? "selected" : ""}>Tắt</option>
          <option value="2" ${state.prefs.crossfadeSec === 2 ? "selected" : ""}>2 giây</option>
          <option value="3" ${state.prefs.crossfadeSec === 3 ? "selected" : ""}>3 giây</option>
          <option value="5" ${state.prefs.crossfadeSec === 5 ? "selected" : ""}>5 giây</option>
        </select>
      </div>
      <div class="setting-row">
        <div><div class="setting-label">∞ Autoplay Radio</div><div class="setting-desc">Tự chọn bài hợp gu khi hết hàng chờ</div></div>
        <input type="checkbox" id="set-auto" ${state.prefs.autoplay ? "checked" : ""} style="width:18px;height:18px;accent-color:var(--accent);" />
      </div>
      <div class="setting-row">
        <div><div class="setting-label">Mặc định phát Instrumental</div><div class="setting-desc">Phù hợp nghe đi ngủ / thư giãn</div></div>
        <input type="checkbox" id="set-inst" ${state.prefs.defaultInstrumental ? "checked" : ""} style="width:18px;height:18px;accent-color:var(--accent);" />
      </div>
      <div class="setting-row">
        <div><div class="setting-label">Bộ tách beat AI (trên máy)</div><div class="setting-desc">MDX-Net HQ 5 tách sạch hơn nhưng tải nặng hơn</div></div>
        <select id="set-ai-model" class="setting-select">
          <option value="umxhq" ${(state.prefs.aiModel || "umxhq") === "umxhq" ? "selected" : ""}>Open-Unmix HQ (~34 MB · Nhẹ)</option>
          <option value="mdx_hq5" ${state.prefs.aiModel === "mdx_hq5" ? "selected" : ""}>UVR MDX-Net HQ 5 (~56 MB · Sạch hơn)</option>
        </select>
      </div>
      <div class="setting-row" style="flex-direction:column;align-items:stretch;">
        <div class="setting-label">Bộ nhớ đệm & Model AI</div>
        <div class="setting-desc" id="set-cache-stats">Đang tính dung lượng…</div>
        <div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap;">
          <button type="button" class="btn-danger-soft" id="set-clear-models-btn">Xóa Model AI</button>
          <button type="button" class="btn-danger-soft" id="set-clear-cache-btn">Xóa Cache nhạc & lời</button>
        </div>
      </div>
      <div class="setting-row" style="flex-direction:column;align-items:stretch;">
        <div class="setting-label">Cloud Gateway</div>
        <div class="setting-desc" id="set-gw-status">${escapeHtml(state.apiBase || "Same-origin Proxy")}</div>
        <div style="display:flex;gap:8px;margin-top:6px;">
          <button type="button" class="btn-secondary" id="set-ping-btn">Kiểm tra độ trễ</button>
          <button type="button" class="btn-secondary" id="set-export-btn">Xuất backup JSON</button>
        </div>
      </div>
      <div style="font-size:12px;color:var(--text-3);text-align:center;margin-top:6px;">Zunni Music Web · v0.5.7.4</div>
    `);

    const refreshCacheStats = async () => {
      const el = body.querySelector("#set-cache-stats");
      if (!el) return;
      let modelMb = 0;
      let modelCount = 0;
      try {
        if (typeof caches !== "undefined") {
          const c = await caches.open("karaoke-onnx-models-v1");
          const keys = await c.keys();
          modelCount = keys.length;
          for (const k of keys) {
            const r = await c.match(k);
            modelMb += Number((r && r.headers && r.headers.get("Content-Length")) || 0) / (1024 * 1024);
          }
        }
      } catch (_) {}
      el.textContent = `Model AI: ${modelCount} file (~${modelMb.toFixed(1)} MB) · Cache RAM: ${liveInstCache.size} bài · Lời YTM: ${ytmLyricsCache.size} bài`;
    };
    refreshCacheStats();

    body.querySelector("#set-ai-model").addEventListener("change", (e) => {
      state.prefs.aiModel = e.target.value;
      savePrefs();
      const m = AI_SEP_MODELS[state.prefs.aiModel] || AI_SEP_MODELS.umxhq;
      toast("Đã chọn bộ tách AI: " + m.label);
    });
    body.querySelector("#set-clear-models-btn").addEventListener("click", async () => {
      try {
        if (typeof caches !== "undefined") await caches.delete("karaoke-onnx-models-v1");
      } catch (_) {}
      if (aiSepEngine.worker && !state.aiSepRunningVid) {
        try { aiSepEngine.worker.terminate(); } catch (_) {}
        aiSepEngine.worker = null;
      }
      await refreshCacheStats();
      toast("Đã xóa toàn bộ Model AI đã lưu.");
    });
    body.querySelector("#set-clear-cache-btn").addEventListener("click", async () => {
      for (const [, val] of liveInstCache) {
        if (val && val.origBlobUrl) { try { URL.revokeObjectURL(val.origBlobUrl); } catch (_) {} }
        if (val && val.aiBlobUrl) { try { URL.revokeObjectURL(val.aiBlobUrl); } catch (_) {} }
        if (val && val.aiVocBlobUrl) { try { URL.revokeObjectURL(val.aiVocBlobUrl); } catch (_) {} }
      }
      liveInstCache.clear();
      ytmLyricsCache.clear();
      encStreamEngine.revokeOld("");
      await refreshCacheStats();
      toast("Đã xóa cache nhạc & lời bài hát.");
    });

    body.querySelector("#set-theme").addEventListener("change", (e) => {
      state.prefs.theme = e.target.value;
      applyTheme();
      savePrefs();
    });
    body.querySelector("#set-cf").addEventListener("change", (e) => {
      state.prefs.crossfadeSec = Number(e.target.value);
      savePrefs();
    });
    body.querySelector("#set-auto").addEventListener("change", (e) => {
      state.prefs.autoplay = e.target.checked;
      savePrefs();
      updatePlayerUI();
    });
    body.querySelector("#set-inst").addEventListener("change", (e) => {
      state.prefs.defaultInstrumental = e.target.checked;
      savePrefs();
    });
    body.querySelector("#set-ping-btn").addEventListener("click", async () => {
      const el = body.querySelector("#set-gw-status");
      const t0 = performance.now();
      try {
        const res = await apiFetch("/api/healthz");
        const ms = Math.round(performance.now() - t0);
        el.textContent = res.ok ? `Kết nối tốt · ${ms} ms (${state.apiBase || "same-origin"})` : `HTTP ${res.status}`;
      } catch (_) {
        el.textContent = "Lỗi kết nối Cloud Gateway";
      }
    });
    body.querySelector("#set-export-btn").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state.store, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "zunni-music-library.json";
      a.click();
      toast("Đã xuất file backup thư viện");
    });
  }

  // -------------------------------------------------------------------
  // Theme, Drawer, Overlay & Input Wiring
  // -------------------------------------------------------------------
  function applyTheme() {
    let t = state.prefs.theme;
    if (t === "system") {
      t = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    document.documentElement.setAttribute("data-theme", t);
    const meta = document.getElementById("meta-theme-color");
    if (meta) meta.setAttribute("content", t === "dark" ? "#0B0B0F" : "#FFFFFF");
  }

  function setDrawerOpen(open, tab) {
    if (tab) state.drawerTab = tab;
    state.drawerOpen = open;
    const dr = document.getElementById("side-drawer");
    if (dr) dr.classList.toggle("open", open);
    if (open) renderDrawer();
  }

  function setNpOpen(open) {
    state.npOpen = open;
    document.body.classList.toggle("np-is-open", open);
    const ov = document.getElementById("np-overlay");
    if (!ov) return;
    ov.classList.toggle("open", open);
    ov.setAttribute("aria-hidden", String(!open));
    if (open) {
      startMeshLoop();
      updatePlayerUI();
      if (state.npRightTab === "queue") renderNpQueue();
      else restoreAmllAfterShow();
    }
  }

  let searchTimer = 0;
  function onSearchInput(e) {
    state.searchQuery = e.target.value;
    const clr = document.getElementById("global-search-clear");
    if (clr) clr.classList.toggle("hidden", !state.searchQuery);
    const gs = document.getElementById("global-search-input");
    if (gs && e.target !== gs) gs.value = state.searchQuery;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (state.currentRoute.name !== "search") navigate("search");
      else renderSearch(document.getElementById("main-view"));
    }, 120);
  }

  function wireEvents() {
    // Sidebar & Mobile tabs
    document.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => navigate(btn.dataset.tab));
    });
    document.querySelectorAll("[data-nav='home']").forEach((el) => el.addEventListener("click", () => navigate("home")));
    document.querySelectorAll(".sidebar-quick [data-route]").forEach((btn) => {
      btn.addEventListener("click", () => navigate(btn.dataset.route));
    });

    // History buttons
    document.getElementById("btn-nav-back").addEventListener("click", () => {
      if (state.navIndex > 0) {
        state.navIndex--;
        state.currentRoute = state.navHistory[state.navIndex];
        updateNavUI();
        renderCurrentRoute();
      }
    });
    document.getElementById("btn-nav-fwd").addEventListener("click", () => {
      if (state.navIndex < state.navHistory.length - 1) {
        state.navIndex++;
        state.currentRoute = state.navHistory[state.navIndex];
        updateNavUI();
        renderCurrentRoute();
      }
    });

    // Search
    const gs = document.getElementById("global-search-input");
    if (gs) gs.addEventListener("input", onSearchInput);
    const gsc = document.getElementById("global-search-clear");
    if (gsc) gsc.addEventListener("click", () => {
      state.searchQuery = "";
      if (gs) gs.value = "";
      gsc.classList.add("hidden");
      if (state.currentRoute.name === "search") renderSearch(document.getElementById("main-view"));
    });

    // Topbar toggles
    document.getElementById("btn-topbar-inst").addEventListener("click", hotSwapInstrumental);
    document.getElementById("btn-theme-toggle").addEventListener("click", () => {
      state.prefs.theme = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      applyTheme();
      savePrefs();
    });
    document.getElementById("btn-topbar-settings").addEventListener("click", openSettingsModal);
    document.getElementById("btn-sidebar-settings").addEventListener("click", openSettingsModal);
    document.getElementById("btn-sidebar-new-pl").addEventListener("click", () => openCreatePlaylistModal());

    // Drawer
    document.getElementById("btn-drawer-close").addEventListener("click", () => setDrawerOpen(false));
    document.querySelectorAll(".drawer-tab").forEach((t) => {
      t.addEventListener("click", () => { state.drawerTab = t.dataset.drawerTab; renderDrawer(); });
    });

    // Player bar
    document.getElementById("pb-meta").addEventListener("click", (e) => {
      if (e.target.closest("#pb-fav")) return;
      setNpOpen(true);
    });
    document.getElementById("pb-expand").addEventListener("click", () => setNpOpen(true));
    document.getElementById("pb-play").addEventListener("click", togglePlayPause);
    document.getElementById("pb-prev").addEventListener("click", playPrev);
    document.getElementById("pb-next").addEventListener("click", () => playNext());
    document.getElementById("pb-fav").addEventListener("click", () => state.currentSong && toggleFavorite(state.currentSong.video_id));
    document.getElementById("pb-shuffle").addEventListener("click", () => { state.shuffle = !state.shuffle; updatePlayerUI(); toast(state.shuffle ? "Đã bật trộn bài" : "Đã tắt trộn bài"); });
    document.getElementById("pb-repeat").addEventListener("click", () => {
      const order = ["off", "all", "one"];
      state.repeatMode = order[(order.indexOf(state.repeatMode) + 1) % order.length];
      updatePlayerUI();
    });
    document.getElementById("pb-inst").addEventListener("click", hotSwapInstrumental);
    document.getElementById("pb-lyrics").addEventListener("click", () => {
      if (state.drawerOpen && state.drawerTab === "lyrics") setDrawerOpen(false);
      else setDrawerOpen(true, "lyrics");
    });
    document.getElementById("pb-queue").addEventListener("click", () => {
      if (state.drawerOpen && state.drawerTab === "queue") setDrawerOpen(false);
      else setDrawerOpen(true, "queue");
    });
    document.getElementById("pb-progress-track").addEventListener("click", (e) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const d = currentDeck();
      if (d.duration) {
        d.currentTime = pct * d.duration;
        syncAmllPlaybackState(true);
      }
    });
    document.getElementById("pb-volume").addEventListener("input", (e) => {
      state.volume = Number(e.target.value);
      state.muted = state.volume === 0;
      currentDeck().volume = state.volume;
      document.querySelector(".vol-on").classList.toggle("hidden", state.muted);
      document.querySelector(".vol-off").classList.toggle("hidden", !state.muted);
    });
    document.getElementById("pb-mute").addEventListener("click", () => {
      state.muted = !state.muted;
      currentDeck().volume = state.muted ? 0 : state.volume;
      document.querySelector(".vol-on").classList.toggle("hidden", state.muted);
      document.querySelector(".vol-off").classList.toggle("hidden", !state.muted);
    });

    // Mobile mini-player swipe left/right
    let touchX0 = 0;
    const pbEl = document.getElementById("player-bar");
    pbEl.addEventListener("touchstart", (e) => { touchX0 = e.touches[0].clientX; }, { passive: true });
    pbEl.addEventListener("touchend", (e) => {
      const dx = e.changedTouches[0].clientX - touchX0;
      if (Math.abs(dx) > 65) {
        if (dx < 0) playNext();
        else playPrev();
      }
    }, { passive: true });

    // Full-screen Now Playing Overlay
    document.getElementById("np-close").addEventListener("click", () => setNpOpen(false));
    document.getElementById("np-play").addEventListener("click", togglePlayPause);
    document.getElementById("np-prev").addEventListener("click", playPrev);
    document.getElementById("np-next").addEventListener("click", () => playNext());
    document.getElementById("np-fav").addEventListener("click", () => state.currentSong && toggleFavorite(state.currentSong.video_id));
    document.getElementById("np-add-pl").addEventListener("click", () => state.currentSong && openAddToPlaylistModal(state.currentSong));
    document.getElementById("np-more").addEventListener("click", () => state.currentSong && openSongMenu(state.currentSong));
    document.getElementById("np-artist-btn").addEventListener("click", () => {
      if (!state.currentSong) return;
      setNpOpen(false);
      navigate("artist", { name: primaryArtist(state.currentSong) });
    });
    document.getElementById("np-shuffle").addEventListener("click", () => { state.shuffle = !state.shuffle; updatePlayerUI(); });
    document.getElementById("np-repeat").addEventListener("click", () => {
      const order = ["off", "all", "one"];
      state.repeatMode = order[(order.indexOf(state.repeatMode) + 1) % order.length];
      updatePlayerUI();
    });
    document.getElementById("np-inst-btn").addEventListener("click", hotSwapInstrumental);
    const aiPill = document.getElementById("np-ai-sep-btn");
    if (aiPill) aiPill.addEventListener("click", () => state.currentSong && aiSepEngine.separateYtmSong(state.currentSong));
    const aiCancelBtn = document.getElementById("ai-sep-cancel");
    if (aiCancelBtn) aiCancelBtn.addEventListener("click", () => aiSepEngine.promptCancel());
    const aiConfirmKeep = document.getElementById("ai-sep-confirm-keep");
    if (aiConfirmKeep) aiConfirmKeep.addEventListener("click", () => aiSepEngine.dismissCancelPrompt());
    const aiConfirmStop = document.getElementById("ai-sep-confirm-stop");
    if (aiConfirmStop) aiConfirmStop.addEventListener("click", () => aiSepEngine.cancel({ reason: "Đã dừng tách beat AI an toàn." }));
    const vocalSlider = document.getElementById("np-vocal-slider");
    if (vocalSlider) vocalSlider.addEventListener("input", (e) => setVocalVolume(Number(e.target.value) / 100));
    document.getElementById("np-roman-btn").addEventListener("click", () => {
      state.showRoman = !state.showRoman;
      updatePlayerUI();
      renderLyrics();
    });
    document.getElementById("np-sleep-btn").addEventListener("click", openSleepModal);
    document.getElementById("np-autoplay-btn").addEventListener("click", () => {
      state.prefs.autoplay = !state.prefs.autoplay;
      savePrefs();
      updatePlayerUI();
      toast(state.prefs.autoplay ? "Đã bật ∞ Autoplay" : "Đã tắt Autoplay");
    });
    document.getElementById("np-seek").addEventListener("input", (e) => {
      const d = currentDeck();
      if (d.duration) {
        d.currentTime = (Number(e.target.value) / 100) * d.duration;
        syncAmllPlaybackState(true);
      }
    });

    // NP Right / Mobile tabs
    document.querySelectorAll(".np-rtab").forEach((t) => {
      t.addEventListener("click", () => {
        state.npRightTab = t.dataset.npRtab;
        document.querySelectorAll(".np-rtab").forEach((x) => x.classList.toggle("active", x.dataset.npRtab === state.npRightTab));
        document.getElementById("np-lyrics-stage").classList.toggle("hidden", state.npRightTab !== "lyrics");
        document.getElementById("np-queue-stage").classList.toggle("hidden", state.npRightTab !== "queue");
        if (state.npRightTab === "queue") {
          if (amllPlayer && amllPlayer.pause) { try { amllPlayer.pause(); } catch (_) {} }
          renderNpQueue();
        } else {
          restoreAmllAfterShow();
        }
      });
    });
    document.querySelectorAll(".np-mtab").forEach((t) => {
      t.addEventListener("click", () => {
        state.npMobileMode = t.dataset.npView;
        document.querySelectorAll(".np-mtab").forEach((x) => x.classList.toggle("active", x.dataset.npView === state.npMobileMode));
        document.querySelector(".np-content").setAttribute("data-np-mode", state.npMobileMode);
        if (state.npMobileMode === "lyrics") {
          state.npRightTab = "lyrics";
          document.getElementById("np-lyrics-stage").classList.remove("hidden");
          document.getElementById("np-queue-stage").classList.add("hidden");
          restoreAmllAfterShow();
        } else if (state.npMobileMode === "queue") {
          state.npRightTab = "queue";
          document.getElementById("np-lyrics-stage").classList.add("hidden");
          document.getElementById("np-queue-stage").classList.remove("hidden");
          if (amllPlayer && amllPlayer.pause) { try { amllPlayer.pause(); } catch (_) {} }
          renderNpQueue();
        } else {
          if (amllPlayer && amllPlayer.pause) { try { amllPlayer.pause(); } catch (_) {} }
        }
      });
    });

    // Pause lyric auto-scroll when user scrolls manually
    const npLyrics = document.getElementById("np-lyrics-stage");
    ["wheel", "touchmove"].forEach((ev) => {
      if (npLyrics) npLyrics.addEventListener(ev, () => { state.lyricsUserScrollUntil = Date.now() + 4000; }, { passive: true });
    });

    // Modal close
    document.getElementById("modal-close").addEventListener("click", closeModal);
    document.getElementById("modal-backdrop").addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeModal();
    });

    // Keyboard Shortcuts
    window.addEventListener("keydown", (e) => {
      const tag = (e.target && e.target.tagName) || "";
      const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        toggleCmd();
        return;
      }
      if (e.key === "Escape") {
        if (cmd.open) closeCmd();
        else if (!document.getElementById("ctx-menu").classList.contains("hidden")) closeCtx();
        else if (!document.getElementById("modal-backdrop").classList.contains("hidden")) closeModal();
        else if (state.npOpen) setNpOpen(false);
        return;
      }
      if (typing) return;
      if (e.key === "?") { openShortcutsModal(); return; }
      if (e.code === "Space") { e.preventDefault(); togglePlayPause(); }
      else if (e.key === "/") { e.preventDefault(); const el = document.getElementById("global-search-input"); if (el) el.focus(); }
      else if (e.key === "i" || e.key === "I") hotSwapInstrumental();
      else if (e.key === "f" || e.key === "F") setNpOpen(!state.npOpen);
      else if (e.key === "l" || e.key === "L") setDrawerOpen(!(state.drawerOpen && state.drawerTab === "lyrics"), "lyrics");
      else if (e.key === "q" || e.key === "Q") setDrawerOpen(!(state.drawerOpen && state.drawerTab === "queue"), "queue");
      else if (e.key === "ArrowRight") {
        if (e.shiftKey) playNext();
        else { const d = currentDeck(); d.currentTime = Math.min(d.duration || 0, d.currentTime + 5); syncAmllPlaybackState(true); }
      } else if (e.key === "ArrowLeft") {
        if (e.shiftKey) playPrev();
        else { const d = currentDeck(); d.currentTime = Math.max(0, d.currentTime - 5); syncAmllPlaybackState(true); }
      }
    });
  }

  // -------------------------------------------------------------------
  // v0.5.5.5 Enhancements: shelves, tooltips, gestures, context menu, palette
  // -------------------------------------------------------------------
  function enhanceShelves(root) {
    if (!root) return;
    root.querySelectorAll(".shelf-scroll").forEach((shelf) => {
      if (shelf.dataset.enh) return;
      shelf.dataset.enh = "1";
      const wrap = document.createElement("div");
      wrap.className = "shelf-wrap";
      shelf.parentNode.insertBefore(wrap, shelf);
      wrap.appendChild(shelf);
      const mk = (dir) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "shelf-arrow " + dir;
        b.setAttribute("aria-label", dir === "left" ? "Cuộn trái" : "Cuộn phải");
        b.innerHTML = dir === "left"
          ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>'
          : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>';
        b.addEventListener("click", () => {
          shelf.scrollBy({ left: (dir === "left" ? -1 : 1) * shelf.clientWidth * 0.75, behavior: "smooth" });
        });
        wrap.appendChild(b);
        return b;
      };
      const l = mk("left");
      const r = mk("right");
      const upd = () => {
        l.classList.toggle("show", shelf.scrollLeft > 8);
        r.classList.toggle("show", shelf.scrollLeft + shelf.clientWidth < shelf.scrollWidth - 8);
      };
      shelf.addEventListener("scroll", upd, { passive: true });
      requestAnimationFrame(upd);
    });
  }

  function bindSeekTip(el, tip) {
    if (!el || !tip) return;
    el.addEventListener("mousemove", (e) => {
      const dur = currentDeck().duration || 0;
      if (!dur) { tip.classList.add("hidden"); return; }
      const rect = el.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      tip.textContent = formatTime(pct * dur);
      tip.style.left = (pct * 100) + "%";
      tip.classList.remove("hidden");
    });
    el.addEventListener("mouseleave", () => tip.classList.add("hidden"));
  }

  function refreshQueueViews() {
    if (state.drawerOpen && state.drawerTab === "queue") renderDrawer();
    if (state.npOpen && state.npRightTab === "queue") renderNpQueue();
  }

  // Context menu
  function closeCtx() {
    const m = document.getElementById("ctx-menu");
    if (m) m.classList.add("hidden");
  }

  function openCtx(x, y, song) {
    const m = document.getElementById("ctx-menu");
    if (!m) return;
    const isFav = state.store.favorites.includes(song.video_id);
    const items = [
      { label: "▶  Phát ngay", fn: () => playSong(song, { context: "generic" }) },
      { label: "↷  Phát tiếp theo", fn: () => { state.queue.unshift(song); toast("Sẽ phát tiếp theo"); refreshQueueViews(); } },
      { label: "+  Thêm vào hàng chờ", fn: () => { state.queue.push(song); toast("Đã thêm vào hàng chờ"); refreshQueueViews(); } },
      "sep",
      { label: isFav ? "♥  Bỏ khỏi Yêu thích" : "♡  Thêm vào Yêu thích", fn: () => toggleFavorite(song.video_id) },
      { label: "♫  Thêm vào Playlist…", fn: () => openAddToPlaylistModal(song) },
      "sep",
      { label: "◎  Xem nghệ sĩ " + primaryArtist(song), fn: () => { setNpOpen(false); navigate("artist", { name: primaryArtist(song) }); } },
      { label: "∞  Tạo Radio từ bài này", fn: () => { playSong(song, { context: "radio", queue: [] }); toast("Đang phát Radio theo bài hát"); } },
    ];
    if (song.source === "ytmusic") {
      items.push("sep");
      if (isDesktopAiCapable()) {
        items.push({ label: "✨  Tách beat AI ngay trên máy", fn: () => aiSepEngine.separateYtmSong(song) });
      }
      items.push({ label: "📩  Gửi về kho Karaoke (tách beat)", fn: () => requestKaraokeFromYtm(song) });
    }
    m.innerHTML = "";
    items.forEach((it) => {
      if (it === "sep") {
        const s = document.createElement("div");
        s.className = "ctx-sep";
        m.appendChild(s);
        return;
      }
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ctx-item";
      b.setAttribute("role", "menuitem");
      b.textContent = it.label;
      b.addEventListener("click", () => { closeCtx(); it.fn(); });
      m.appendChild(b);
    });
    m.classList.remove("hidden");
    const mw = m.offsetWidth;
    const mh = m.offsetHeight;
    m.style.left = Math.max(8, Math.min(x, window.innerWidth - mw - 8)) + "px";
    m.style.top = Math.max(8, Math.min(y, window.innerHeight - mh - 8)) + "px";
  }

  // Shortcuts cheatsheet
  function openShortcutsModal() {
    openModal("Phím tắt bàn phím", `<div class="kbd-grid">
      <kbd>Space</kbd><span>Phát / Tạm dừng</span>
      <kbd>← / →</kbd><span>Tua ±5 giây</span>
      <kbd>Shift + ←/→</kbd><span>Bài trước / tiếp</span>
      <kbd>I</kbd><span>Instrumental ↔ Bản gốc</span>
      <kbd>L</kbd><span>Lời bài hát</span>
      <kbd>Q</kbd><span>Hàng chờ</span>
      <kbd>F</kbd><span>Toàn màn hình Now Playing</span>
      <kbd>/</kbd><span>Tìm kiếm</span>
      <kbd>⌘ / Ctrl + K</kbd><span>Tìm nhanh &amp; lệnh</span>
      <kbd>?</kbd><span>Bảng phím tắt này</span>
      <kbd>Esc</kbd><span>Đóng</span>
    </div>`);
  }

  // Command palette
  const cmd = { open: false, items: [], sel: 0 };

  function cmdCommands() {
    return [
      { ico: "♪", title: state.instrumentalMode ? "Chuyển sang Bản gốc" : "Chuyển sang Instrumental (Không lời)", sub: "Phím I", run: hotSwapInstrumental },
      { ico: "◐", title: "Đổi giao diện Sáng / Tối", sub: "Giao diện", run: () => { state.prefs.theme = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark"; applyTheme(); savePrefs(); } },
      { ico: "∞", title: state.prefs.autoplay ? "Tắt Autoplay" : "Bật Autoplay", sub: "Radio tự động", run: () => { state.prefs.autoplay = !state.prefs.autoplay; savePrefs(); updatePlayerUI(); toast(state.prefs.autoplay ? "Đã bật ∞ Autoplay" : "Đã tắt Autoplay"); } },
      { ico: "☾", title: "Hẹn giờ tắt nhạc", sub: "Sleep timer", run: openSleepModal },
      { ico: "♥", title: "Bài hát yêu thích", sub: "Thư viện", run: () => navigate("favorites") },
      { ico: "⌂", title: "Về Khám phá", sub: "Trang chủ", run: () => navigate("home") },
      { ico: "⚙", title: "Mở Cài đặt", sub: "Zunni Music", run: openSettingsModal },
      { ico: "?", title: "Phím tắt bàn phím", sub: "Phím ?", run: openShortcutsModal },
    ];
  }

  function buildCmdItems(q) {
    const nq = normalizeText(q);
    const out = [];
    if (nq) {
      state.songs.filter((s) => s._searchNorm.includes(nq)).slice(0, 6).forEach((s) => {
        out.push({ group: "Bài hát", thumb: thumbUrl(s.video_id), vid: s.video_id, title: s.title, sub: s.artist, run: () => playSong(s, { context: "search" }) });
      });
      Array.from(state.artistsIndex.values()).filter((a) => a.key.includes(nq)).sort((a, b) => b.songs.length - a.songs.length).slice(0, 4).forEach((a) => {
        out.push({ group: "Nghệ sĩ", thumb: thumbUrl(a.songs[0].video_id), vid: a.songs[0].video_id, round: true, title: a.name, sub: a.songs.length + " bài hát", run: () => navigate("artist", { name: a.name }) });
      });
      Array.from(state.albumsIndex.values()).filter((a) => normalizeText(a.title + " " + a.artist).includes(nq)).slice(0, 4).forEach((a) => {
        out.push({ group: "Album", thumb: thumbUrl(a.coverVid), vid: a.coverVid, title: a.title, sub: a.artist, run: () => navigate("album", { key: a.key }) });
      });
      state.store.playlists.filter((p) => normalizeText(p.name).includes(nq)).slice(0, 3).forEach((p) => {
        out.push({ group: "Playlist", ico: "♫", title: p.name, sub: p.songIds.length + " bài hát", run: () => navigate("playlist", { id: p.id }) });
      });
    } else {
      state.store.recentPlayed.map((id) => state.songById.get(id)).filter(Boolean).slice(0, 5).forEach((s) => {
        out.push({ group: "Nghe gần đây", thumb: thumbUrl(s.video_id), vid: s.video_id, title: s.title, sub: s.artist, run: () => playSong(s, { context: "generic" }) });
      });
    }
    cmdCommands().filter((c) => !nq || normalizeText(c.title).includes(nq)).forEach((c) => {
      out.push({ group: "Lệnh nhanh", ico: c.ico, title: c.title, sub: c.sub, run: c.run });
    });
    return out;
  }

  function renderCmd() {
    const box = document.getElementById("cmd-results");
    const q = document.getElementById("cmd-input").value;
    cmd.items = buildCmdItems(q);
    if (cmd.sel >= cmd.items.length) cmd.sel = 0;
    if (!cmd.items.length) {
      box.innerHTML = `<div class="cmd-empty">Không tìm thấy kết quả cho “${escapeHtml(q)}”</div>`;
      return;
    }
    let lastGroup = "";
    box.innerHTML = cmd.items.map((it, i) => {
      const head = it.group !== lastGroup ? `<div class="cmd-group">${escapeHtml(it.group)}</div>` : "";
      lastGroup = it.group;
      const lead = it.thumb
        ? `<img class="cmd-thumb ${it.round ? "round" : ""}" src="${it.thumb}" alt="" ${imgOnErrorAttr(it.vid)} />`
        : `<span class="cmd-ico">${escapeHtml(it.ico || "♪")}</span>`;
      return `${head}<button type="button" class="cmd-item ${i === cmd.sel ? "selected" : ""}" data-ci="${i}">
        ${lead}
        <span class="cmd-text"><span class="cmd-title" style="display:block;">${escapeHtml(it.title)}</span><span class="cmd-sub" style="display:block;">${escapeHtml(it.sub || "")}</span></span>
      </button>`;
    }).join("");
    box.querySelectorAll(".cmd-item").forEach((el) => {
      el.addEventListener("mouseenter", () => setCmdSel(Number(el.dataset.ci), false));
      el.addEventListener("click", () => runCmdItem(Number(el.dataset.ci)));
    });
  }

  function setCmdSel(i, scroll) {
    cmd.sel = i;
    document.querySelectorAll("#cmd-results .cmd-item").forEach((el) => {
      const on = Number(el.dataset.ci) === i;
      el.classList.toggle("selected", on);
      if (on && scroll) el.scrollIntoView({ block: "nearest" });
    });
  }

  function runCmdItem(i) {
    const it = cmd.items[i];
    if (!it) return;
    closeCmd();
    it.run();
  }

  function openCmd() {
    const bd = document.getElementById("cmd-backdrop");
    cmd.open = true;
    cmd.sel = 0;
    bd.classList.remove("hidden");
    bd.setAttribute("aria-hidden", "false");
    const inp = document.getElementById("cmd-input");
    inp.value = "";
    renderCmd();
    inp.focus();
  }

  function closeCmd() {
    const bd = document.getElementById("cmd-backdrop");
    cmd.open = false;
    bd.classList.add("hidden");
    bd.setAttribute("aria-hidden", "true");
  }

  function toggleCmd() {
    if (cmd.open) closeCmd();
    else openCmd();
  }

  function wireEnhancements() {
    // Seek hover tooltips
    bindSeekTip(document.getElementById("pb-progress-track"), document.getElementById("pb-seek-tip"));
    bindSeekTip(document.getElementById("np-seek"), document.getElementById("np-seek-tip"));

    // 3D tilt + swipe on artwork
    const stage = document.querySelector(".np-art-stage");
    const card = document.getElementById("np-art-card");
    if (stage && card) {
      stage.addEventListener("mousemove", (e) => {
        const r = stage.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width - 0.5;
        const py = (e.clientY - r.top) / r.height - 0.5;
        card.classList.add("tilting");
        card.style.setProperty("--ry", (px * 10).toFixed(2) + "deg");
        card.style.setProperty("--rx", (-py * 10).toFixed(2) + "deg");
      });
      stage.addEventListener("mouseleave", () => {
        card.classList.remove("tilting");
        card.style.setProperty("--rx", "0deg");
        card.style.setProperty("--ry", "0deg");
      });
      let sx = 0;
      stage.addEventListener("touchstart", (e) => { sx = e.touches[0].clientX; }, { passive: true });
      stage.addEventListener("touchend", (e) => {
        const dx = e.changedTouches[0].clientX - sx;
        if (Math.abs(dx) < 60) return;
        const cls = dx < 0 ? "swipe-next" : "swipe-prev";
        if (dx < 0) playNext(); else playPrev();
        card.classList.remove("swipe-next", "swipe-prev");
        void card.offsetWidth;
        card.classList.add(cls);
        setTimeout(() => card.classList.remove(cls), 400);
      }, { passive: true });
    }

    // Pull-down to dismiss Now Playing
    const ov = document.getElementById("np-overlay");
    if (ov) {
      let y0 = 0;
      let dy = 0;
      let dragging = false;
      [ov.querySelector(".np-topbar"), ov.querySelector(".np-drag-handle")].forEach((z) => {
        if (!z) return;
        z.addEventListener("touchstart", (e) => {
          y0 = e.touches[0].clientY;
          dy = 0;
          dragging = true;
          ov.style.transition = "none";
        }, { passive: true });
        z.addEventListener("touchmove", (e) => {
          if (!dragging) return;
          dy = Math.max(0, e.touches[0].clientY - y0);
          ov.style.transform = `translateY(${dy}px) scale(${1 - Math.min(dy, 400) / 4000})`;
        }, { passive: true });
        const end = () => {
          if (!dragging) return;
          dragging = false;
          ov.style.transition = "";
          const close = dy > 110;
          if (close) setNpOpen(false);
          ov.style.transform = "";
          dy = 0;
        };
        z.addEventListener("touchend", end);
        z.addEventListener("touchcancel", end);
      });
    }

    // Context menu (right-click)
    document.addEventListener("contextmenu", (e) => {
      const el = e.target.closest(".song-row, [data-play-vid]");
      if (!el) return;
      const song = state.songById.get(el.dataset.vid || el.dataset.playVid);
      if (!song) return;
      e.preventDefault();
      openCtx(e.clientX, e.clientY, song);
    });
    document.addEventListener("click", closeCtx);
    window.addEventListener("scroll", closeCtx, true);
    window.addEventListener("resize", closeCtx);
    window.addEventListener("blur", closeCtx);

    // Command palette
    const cin = document.getElementById("cmd-input");
    cin.addEventListener("input", () => { cmd.sel = 0; renderCmd(); });
    cin.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (cmd.items.length) setCmdSel((cmd.sel + 1) % cmd.items.length, true);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (cmd.items.length) setCmdSel((cmd.sel - 1 + cmd.items.length) % cmd.items.length, true);
      } else if (e.key === "Enter") {
        e.preventDefault();
        runCmdItem(cmd.sel);
      }
    });
    document.getElementById("cmd-backdrop").addEventListener("mousedown", (e) => {
      if (e.target === e.currentTarget) closeCmd();
    });
    const kbd = document.querySelector(".topbar-search-wrap .search-kbd");
    if (kbd) kbd.textContent = /Mac|iPhone|iPad/.test(navigator.platform || "") ? "⌘K" : "Ctrl K";
    document.addEventListener("visibilitychange", () => { if (!document.hidden) startMeshLoop(); });
  }

  // -------------------------------------------------------------------
  // Init
  // -------------------------------------------------------------------
  applyTheme();
  wireEvents();
  wireEnhancements();
  startLyricsLoop();
  state.navHistory = [{ name: "home", params: {} }];
  state.navIndex = 0;
  bootLoad();
  setTimeout(() => ytBridge.checkStatus(), 400);
})();
