/* ============================================================================
 * Karaoke Studio — Party Mode, Roulette, Audio Visualizer, Screensaver & Smart Autoplay
 * Classic script (loaded after library.js & app.js, before i18n.js)
 * ============================================================================ */

// ================= 1. PARTY REACTIONS & CHEERS (GPU-SAFE) =================
const PartyMode = (() => {
  const MAX_PARTICLES = 14;
  const MAX_CHEERS = 3;
  let _lastReactMs = 0;
  let _burstCount = 0;

  function _getStage() {
    return document.getElementById("reaction-stage");
  }

  function spawnReaction({ emoji = "❤️", text = "", sender = "" } = {}) {
    const stage = _getStage();
    if (!stage) return;
    const cleanEmoji = String(emoji || "❤️").trim().slice(0, 8) || "❤️";
    const cleanText = String(text || "").trim().slice(0, 48);
    const cleanSender = String(sender || "").trim().slice(0, 24);

    // Rate-limit burst to keep Smart TVs at 60fps
    const now = performance.now();
    if (now - _lastReactMs < 90) {
      _burstCount += 1;
      if (_burstCount > 3 && !cleanText) return;
    } else {
      _burstCount = 0;
    }
    _lastReactMs = now;

    // 1. Floating emoji particles (1-3 per tap, fewer in liteMode)
    const count = (typeof liteMode !== "undefined" && liteMode) ? 1 : (cleanText ? 2 : 3);
    const existing = stage.querySelectorAll(".rx-particle");
    if (existing.length + count > MAX_PARTICLES) {
      const drop = existing.length + count - MAX_PARTICLES;
      for (let i = 0; i < drop; i++) existing[i]?.remove();
    }

    for (let i = 0; i < count; i++) {
      const p = document.createElement("span");
      p.className = "rx-particle";
      p.textContent = cleanEmoji;
      // Keep particles mostly on left/right edges so center lyrics stay readable
      const onLeft = Math.random() < 0.5;
      const xPct = onLeft ? (6 + Math.random() * 20) : (74 + Math.random() * 20);
      const driftPx = Math.round((Math.random() - 0.5) * 64);
      const durMs = 2300 + Math.round(Math.random() * 800);
      const delayMs = i * 110;
      const scale = (0.85 + Math.random() * 0.5).toFixed(2);
      p.style.left = `${xPct.toFixed(1)}%`;
      p.style.setProperty("--rx-drift", `${driftPx}px`);
      p.style.setProperty("--rx-scale", scale);
      p.style.animationDuration = `${durMs}ms`;
      p.style.animationDelay = `${delayMs}ms`;
      p.addEventListener("animationend", () => p.remove(), { once: true });
      stage.appendChild(p);
    }

    // 2. Floating cheer message pill (optional text from guest)
    if (cleanText) {
      const existingCheers = stage.querySelectorAll(".rx-cheer-pill");
      if (existingCheers.length >= MAX_CHEERS) {
        existingCheers[0]?.remove();
      }
      const pill = document.createElement("div");
      pill.className = "rx-cheer-pill";
      const lane = existingCheers.length % MAX_CHEERS;
      pill.style.top = `${11 + lane * 8}%`;
      const esc = typeof escapeHtml === "function" ? escapeHtml : (s) => s;
      const senderHtml = cleanSender ? `<span class="rx-cheer-sender">${esc(cleanSender)}:</span> ` : "";
      pill.innerHTML = `<span class="rx-cheer-emoji">${esc(cleanEmoji)}</span>${senderHtml}<span class="rx-cheer-txt">${esc(cleanText)}</span>`;
      pill.addEventListener("animationend", () => pill.remove(), { once: true });
      stage.appendChild(pill);
    }
  }

  return { spawnReaction };
})();
window.PartyMode = PartyMode;

// Lightweight one-shot falling confetti burst (for Roulette / random song selection)
const ConfettiBurst = (() => {
  const COLORS = ["#ff4d8d", "#fbbf24", "#34d399", "#60a5fa", "#a855f7", "#fb7185", "#f8fafc"];
  let _pieces = [];
  let _rafId = 0;
  let _lastMs = 0;
  let _ctx = null;
  let _w = 0;
  let _h = 0;

  function _ensureCanvas() {
    let cv = document.getElementById("fx-confetti-canvas");
    if (!cv) {
      cv = document.createElement("canvas");
      cv.id = "fx-confetti-canvas";
      cv.setAttribute("aria-hidden", "true");
      document.body.appendChild(cv);
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      cv.style.width = `${w}px`;
      cv.style.height = `${h}px`;
    }
    _ctx = cv.getContext("2d");
    if (_ctx) _ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    _w = w;
    _h = h;
    return Boolean(_ctx);
  }

  function _tick(now) {
    if (!_ctx || !_pieces.length) {
      if (_ctx) _ctx.clearRect(0, 0, _w, _h);
      _rafId = 0;
      return;
    }
    const dt = Math.min(2.2, (now - (_lastMs || now)) / 16.67);
    _lastMs = now;
    _ctx.clearRect(0, 0, _w, _h);

    const alive = [];
    for (let i = 0; i < _pieces.length; i++) {
      const p = _pieces[i];
      p.age += dt;
      if (p.age >= p.life || p.y > _h + 30) continue;
      p.wobble += p.wobbleSpeed * dt;
      p.x += (p.vx + Math.sin(p.wobble) * p.sway) * dt;
      p.y += p.vy * dt;
      p.vy += p.gravity * dt;
      p.angle += p.spin * dt;
      p.flip += p.flipSpeed * dt;

      const fadeT = p.age / p.life;
      const alpha = fadeT > 0.62 ? Math.max(0, 1 - (fadeT - 0.62) / 0.38) : 1;
      _ctx.save();
      _ctx.globalAlpha = alpha * p.alpha;
      _ctx.translate(p.x, p.y);
      _ctx.rotate(p.angle);
      _ctx.scale(1, Math.max(0.18, Math.abs(Math.cos(p.flip))));
      _ctx.fillStyle = p.color;
      _ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      _ctx.restore();
      alive.push(p);
    }
    _pieces = alive;
    if (_pieces.length) {
      _rafId = requestAnimationFrame(_tick);
    } else {
      _ctx.clearRect(0, 0, _w, _h);
      _rafId = 0;
    }
  }

  function fire({ count = 78 } = {}) {
    if (!_ensureCanvas()) return;
    const isLite = typeof liteMode !== "undefined" && liteMode;
    const total = isLite ? Math.min(36, count) : count;
    for (let i = 0; i < total; i++) {
      _pieces.push({
        x: Math.random() * _w,
        y: -14 - Math.random() * _h * 0.22,
        vx: (Math.random() - 0.5) * 1.9,
        vy: 2.2 + Math.random() * 3.1,
        gravity: 0.045 + Math.random() * 0.025,
        sway: 0.6 + Math.random() * 1.0,
        w: 6 + Math.random() * 5.5,
        h: 10 + Math.random() * 7,
        angle: Math.random() * Math.PI * 2,
        spin: (Math.random() - 0.5) * 0.14,
        flip: Math.random() * Math.PI * 2,
        flipSpeed: 0.08 + Math.random() * 0.11,
        wobble: Math.random() * Math.PI * 2,
        wobbleSpeed: 0.035 + Math.random() * 0.045,
        color: COLORS[Math.floor(Math.random() * COLORS.length)],
        alpha: 0.88 + Math.random() * 0.12,
        age: 0,
        life: 130 + Math.random() * 65,
      });
    }
    if (!_rafId) {
      _lastMs = performance.now();
      _rafId = requestAnimationFrame(_tick);
    }
  }

  return { fire };
})();
window.ConfettiBurst = ConfettiBurst;

let _guestReactCooldownUntil = 0;
async function sendGuestReaction(emoji) {
  const now = Date.now();
  if (now < _guestReactCooldownUntil) return;
  _guestReactCooldownUntil = now + 350;
  if (typeof sendGuestCmd === "function") {
    await sendGuestCmd("react", { emoji: emoji || "❤️", text: "" });
  }
}

async function sendGuestCheerMessage() {
  const inp = document.getElementById("guest-cheer-input");
  const txt = (inp?.value || "").trim().slice(0, 48);
  if (!txt) return;
  if (inp) inp.value = "";
  if (typeof sendGuestCmd === "function") {
    await sendGuestCmd("react", { emoji: "🎉", text: txt });
  }
}

// ================= 0. APPLE-PHYSICS ANCHORED POPOVER ENGINE =================
const AnchoredPopover = (() => {
  function _isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
  }

  function _resolveTrigger(candidates) {
    const list = Array.isArray(candidates) ? candidates : [candidates];
    for (const c of list) {
      const el = typeof c === "string" ? document.getElementById(c) : c;
      if (_isVisible(el)) return el;
    }
    return null;
  }

  function anchor(boxEl, triggerCandidates, opts = {}) {
    if (!boxEl) return;
    const isPhone = document.body.classList.contains("ui-phone");
    const trigger = _resolveTrigger(triggerCandidates);
    const pad = opts.pad ?? 12;
    const gap = opts.gap ?? 10;

    if (!trigger) {
      boxEl.classList.remove("anchored-from-bottom");
      boxEl.style.removeProperty("--pop-left");
      boxEl.style.removeProperty("--pop-top");
      boxEl.style.removeProperty("--pop-bottom");
      boxEl.style.removeProperty("--pop-width");
      boxEl.style.removeProperty("--pop-origin-x");
      boxEl.style.removeProperty("--tail-x");
      return;
    }

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const rect = trigger.getBoundingClientRect();
    const isBottomTrigger = rect.top > vh * 0.65;

    const maxW = opts.width || Math.min(boxEl.offsetWidth || 370, vw - pad * 2);
    const boxW = Math.min(maxW, vw - pad * 2);
    const btnCx = rect.left + rect.width / 2;

    const idealLeft = opts.align === "right"
      ? rect.right - boxW
      : opts.align === "center"
        ? btnCx - boxW / 2
        : btnCx > vw * 0.55
          ? rect.right - boxW * 0.86
          : btnCx - boxW * 0.28;

    const left = Math.round(Math.max(pad, Math.min(idealLeft, vw - boxW - pad)));
    const originX = Math.round(Math.max(20, Math.min(btnCx - left, boxW - 20)));

    boxEl.style.setProperty("--pop-left", `${left}px`);
    boxEl.style.setProperty("--pop-width", `${Math.round(boxW)}px`);
    boxEl.style.setProperty("--pop-origin-x", `${originX}px`);
    boxEl.style.setProperty("--tail-x", `${originX}px`);

    if (isBottomTrigger || (isPhone && opts.preferBottomOnPhone)) {
      const bottomOffset = Math.max(66, Math.round(vh - rect.top + gap));
      boxEl.style.setProperty("--pop-bottom", `${bottomOffset}px`);
      boxEl.style.removeProperty("--pop-top");
      boxEl.classList.add("anchored-from-bottom");
    } else {
      const top = Math.round(Math.max(10, Math.min(rect.bottom + gap, vh - 120)));
      boxEl.style.setProperty("--pop-top", `${top}px`);
      boxEl.style.removeProperty("--pop-bottom");
      boxEl.classList.remove("anchored-from-bottom");
    }

    if (!opts.skipReplay && !(typeof liteMode !== "undefined" && liteMode)) {
      boxEl.classList.remove("pop-opening");
    }
  }

  function closeOthers(exceptId) {
    const map = [
      ["more-menu", () => { if (typeof closeMoreMenu === "function") closeMoreMenu(); }],
      ["search-results-panel", () => { if (typeof closeSearchPanel === "function") closeSearchPanel(); }],
      ["explore-modal", () => { if (typeof closeExploreModal === "function") closeExploreModal(); }],
      ["side-panel", () => { if (typeof closePanel === "function") closePanel(); }],
      ["roulette-modal", () => { if (typeof closeRouletteModal === "function") closeRouletteModal(); }],
      ["room-modal", () => { if (typeof closeRoomModal === "function") closeRoomModal(); }],
      ["shutdown-modal", () => { if (typeof closeShutdownModal === "function") closeShutdownModal(); }],
    ];
    for (const [id, fn] of map) {
      if (id === exceptId) continue;
      const el = document.getElementById(id);
      if (el?.classList.contains("open")) fn();
    }
  }

  return { anchor, closeOthers };
})();
window.AnchoredPopover = AnchoredPopover;

// ================= 2. KARAOKE ROULETTE =================
let _roulettePool = [];
let _rouletteWinner = null;
let _rouletteSpinning = false;
let _rouletteCategory = "all";

async function openRouletteModal() {
  const modal = document.getElementById("roulette-modal");
  if (!modal) return;
  if (modal.classList.contains("open")) {
    closeRouletteModal();
    return;
  }
  const fromMenu = document.getElementById("more-menu")?.classList.contains("open");
  AnchoredPopover.closeOthers("roulette-modal");
  const box = modal.querySelector(".roulette-box");
  if (box) {
    const trigger = fromMenu ? ["btn-menu"] : ["btn-roulette-hdr", "btn-menu"];
    AnchoredPopover.anchor(box, trigger, { width: 370, gap: 10, align: "right" });
  }
  modal.classList.add("open");
  document.getElementById("btn-roulette-hdr")?.classList.add("active");

  if (!libraryCache.length && typeof fetchLibraryCached === "function") {
    try { libraryCache = await fetchLibraryCached(); } catch (_) {}
  }
  _renderRouletteFilters();
  _rebuildRoulettePool();
  _renderRouletteIdle();
}

function closeRouletteModal() {
  const modal = document.getElementById("roulette-modal");
  modal?.classList.remove("open");
  modal?.querySelector(".roulette-box")?.classList.remove("pop-opening");
  document.getElementById("btn-roulette-hdr")?.classList.remove("active");
}

function _renderRouletteFilters() {
  const bar = document.getElementById("roulette-cat-bar");
  if (!bar) return;
  const counts = { all: libraryCache.length, fav: 0, vi: 0, en: 0, kr: 0, jp: 0, cn: 0 };
  for (const s of libraryCache) {
    if (s.favorite) counts.fav++;
    const c = s.category || "en";
    if (counts[c] != null) counts[c]++;
  }
  const items = [
    { id: "all", label: `🌐 Tất cả (${counts.all})` },
    { id: "fav", label: `❤️ Yêu thích (${counts.fav})`, hideZero: true },
    { id: "vi", label: `🇻🇳 V-Pop (${counts.vi})`, hideZero: true },
    { id: "en", label: `🇺🇸 US-UK (${counts.en})`, hideZero: true },
    { id: "kr", label: `🇰🇷 K-Pop (${counts.kr})`, hideZero: true },
    { id: "jp", label: `🇯🇵 J-Pop (${counts.jp})`, hideZero: true },
    { id: "cn", label: `🇨🇳 C-Pop (${counts.cn})`, hideZero: true },
  ];
  bar.innerHTML = "";
  for (const it of items) {
    if (it.hideZero && !counts[it.id]) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "playlist-tab" + (_rouletteCategory === it.id ? " active" : "");
    btn.textContent = it.label;
    btn.onclick = () => {
      if (_rouletteSpinning) return;
      _rouletteCategory = it.id;
      _renderRouletteFilters();
      _rebuildRoulettePool();
      _renderRouletteIdle();
    };
    bar.appendChild(btn);
  }
}

function _rebuildRoulettePool() {
  if (_rouletteCategory === "fav") {
    _roulettePool = libraryCache.filter(s => Boolean(s.favorite));
  } else if (_rouletteCategory !== "all") {
    _roulettePool = libraryCache.filter(s => (s.category || "en") === _rouletteCategory);
  } else {
    _roulettePool = libraryCache.slice();
  }
}

function _renderRouletteIdle() {
  const reel = document.getElementById("roulette-reel");
  const acts = document.getElementById("roulette-winner-actions");
  const spinBtn = document.getElementById("btn-roulette-spin");
  if (acts) acts.style.display = "none";
  _rouletteWinner = null;
  if (spinBtn) {
    spinBtn.disabled = _roulettePool.length === 0;
    spinBtn.textContent = "🎰 Quay ngay!";
  }
  if (!reel) return;
  reel.style.transition = "none";
  reel.style.transform = "translate3d(0, 0, 0)";
  if (!_roulettePool.length) {
    reel.innerHTML = `<div class="roulette-slot"><div class="roulette-slot-info"><div class="roulette-slot-title">Chưa có bài nào trong mục này</div><div class="roulette-slot-artist">Hãy chọn danh mục khác hoặc thêm bài vào thư viện nhé!</div></div></div>`;
    return;
  }
  const sample = _roulettePool[Math.floor(Math.random() * _roulettePool.length)];
  reel.innerHTML = _rouletteSlotHtml(sample, "Sẵn sàng quay • " + _roulettePool.length + " bài");
}

function _rouletteSlotHtml(song, subtitleOverride = "") {
  const esc = typeof escapeHtml === "function" ? escapeHtml : (s) => s;
  const thumb = song.thumbnail || (song.video_id ? `/api/thumb/${song.video_id}` : "");
  return `
    <div class="roulette-slot">
      ${thumb ? `<img class="roulette-slot-thumb" src="${esc(thumb)}" alt="" onerror="this.style.display='none'" />` : `<div class="roulette-slot-thumb roulette-slot-ph">🎵</div>`}
      <div class="roulette-slot-info">
        <div class="roulette-slot-title">${esc(song.title || song.video_id || "Bài hát")}</div>
        <div class="roulette-slot-artist">${esc(subtitleOverride || song.artist || "")}</div>
      </div>
    </div>
  `;
}

function spinRoulette() {
  if (_rouletteSpinning || !_roulettePool.length) return;
  const reel = document.getElementById("roulette-reel");
  const spinBtn = document.getElementById("btn-roulette-spin");
  const acts = document.getElementById("roulette-winner-actions");
  if (!reel) return;

  _rouletteSpinning = true;
  if (acts) acts.style.display = "none";
  if (spinBtn) {
    spinBtn.disabled = true;
    spinBtn.textContent = "🎲 Đang quay...";
  }

  // Avoid picking the exact currently playing song when pool > 1
  const curId = (typeof currentSong !== "undefined" && currentSong?.video_id) ? currentSong.video_id : "";
  const candidates = _roulettePool.length > 1
    ? _roulettePool.filter(s => s.video_id !== curId)
    : _roulettePool;
  const winner = candidates[Math.floor(Math.random() * candidates.length)] || _roulettePool[0];
  _rouletteWinner = winner;

  // Build 18 slots ending on winner for smooth GPU translate3d deceleration
  const totalSlots = 18;
  const slotHeight = 84;
  const slots = [];
  for (let i = 0; i < totalSlots - 1; i++) {
    slots.push(_roulettePool[Math.floor(Math.random() * _roulettePool.length)]);
  }
  slots.push(winner);

  reel.style.transition = "none";
  reel.style.transform = "translate3d(0, 0, 0)";
  reel.innerHTML = slots.map(s => _rouletteSlotHtml(s)).join("");

  // Force layout then trigger cubic-bezier deceleration
  void reel.offsetHeight;
  const targetY = -((totalSlots - 1) * slotHeight);
  const durationMs = (typeof liteMode !== "undefined" && liteMode) ? 900 : 2100;
  reel.style.transition = `transform ${durationMs}ms cubic-bezier(0.12, 0.88, 0.2, 1)`;
  reel.style.transform = `translate3d(0, ${targetY}px, 0)`;

  setTimeout(() => {
    _rouletteSpinning = false;
    if (spinBtn) {
      spinBtn.disabled = false;
      spinBtn.textContent = "🔄 Quay lại";
    }
    if (acts) acts.style.display = "flex";
    if (typeof ConfettiBurst !== "undefined") ConfettiBurst.fire({ count: 80 });
  }, durationMs + 60);
}

async function roulettePlayNow() {
  if (!_rouletteWinner) return;
  const pick = _rouletteWinner;
  closeRouletteModal();
  try {
    const stRes = await fetch(`/api/status/${encodeURIComponent(pick.video_id)}`);
    const st = await stRes.json();
    if (st.data && typeof loadSong === "function") {
      loadSong(st.data);
      if (typeof showToast === "function") showToast(`🎰 Roulette: đang phát "${st.data.title}"!`);
      return;
    }
  } catch (_) {}
  if (typeof enqueueSong === "function") {
    enqueueSong({
      video_id: pick.video_id,
      url: `https://www.youtube.com/watch?v=${pick.video_id}`,
      title: pick.title,
      artist: pick.artist,
      thumbnail: pick.thumbnail || "",
    }, true);
  }
}

async function rouletteAddQueue() {
  if (!_rouletteWinner) return;
  const pick = _rouletteWinner;
  closeRouletteModal();
  try {
    const stRes = await fetch(`/api/status/${encodeURIComponent(pick.video_id)}`);
    const st = await stRes.json();
    if (typeof enqueueSong === "function") {
      enqueueSong({
        video_id: pick.video_id,
        url: `https://www.youtube.com/watch?v=${pick.video_id}`,
        title: pick.title,
        artist: pick.artist,
        thumbnail: pick.thumbnail || "",
        data: st.data || null,
      }, false);
    }
  } catch (_) {}
}

// ================= 3. AUDIO VISUALIZER (AMBIENT REACTIVE GLOW) =================
const AudioViz = (() => {
  let _enabled = true;
  try {
    const saved = localStorage.getItem("karaoke_viz_v1");
    if (saved === "0") _enabled = false;
  } catch (_) {}

  let _smoothBass = 0;

  function _syncButtonUI() {
    const btn = document.getElementById("btn-visualizer");
    if (!btn) return;
    btn.classList.toggle("active", _enabled);
    btn.textContent = `✨ Nền nhịp theo bass: ${_enabled ? "Bật" : "Tắt"}`;
  }

  function setEnabled(val) {
    _enabled = Boolean(val);
    try { localStorage.setItem("karaoke_viz_v1", _enabled ? "1" : "0"); } catch (_) {}
    _syncButtonUI();
    if (!_enabled) reset();
  }

  function toggle() {
    setEnabled(!_enabled);
    if (typeof showToast === "function") {
      showToast(_enabled ? "✨ Đã bật Nền nhịp theo bass" : "✨ Đã tắt Nền nhịp theo bass");
    }
  }

  function reset() {
    _smoothBass = 0;
    const aura = document.getElementById("bg-viz-aura");
    if (aura) {
      aura.style.opacity = "0";
      aura.style.transform = "scale(1)";
    }
  }

  function onAudioFrame(freqData) {
    const isPaused = typeof _clockPaused === "function"
      ? _clockPaused()
      : (typeof audio !== "undefined" && audio.paused);
    if (!_enabled || (typeof liteMode !== "undefined" && liteMode) || !freqData || isPaused) {
      if (_smoothBass > 0.005) reset();
      return;
    }

    // Ambient Reactive Glow (bass bins 0..6)
    let bassSum = 0;
    const bassBins = Math.min(7, freqData.length);
    for (let i = 0; i < bassBins; i++) bassSum += freqData[i];
    const bassNorm = bassSum / (bassBins * 255);
    _smoothBass = _smoothBass * 0.78 + bassNorm * 0.22;

    const aura = document.getElementById("bg-viz-aura");
    if (aura) {
      const opacity = Math.min(0.85, 0.14 + _smoothBass * 0.72);
      const scale = 1 + _smoothBass * 0.12;
      aura.style.opacity = opacity.toFixed(3);
      aura.style.transform = `scale(${scale.toFixed(4)})`;
    }
  }

  document.addEventListener("DOMContentLoaded", _syncButtonUI);
  return { onAudioFrame, toggle, setEnabled, reset };
})();
window.AudioViz = AudioViz;

function toggleVisualizer() {
  AudioViz.toggle();
}

// ================= 4. SCREENSAVER / AMBIENT IDLE MODE =================
const Screensaver = (() => {
  const IDLE_TIMEOUT_MS = 90000; // 90s idle when no song is playing
  let _active = false;
  let _idleTimer = null;
  let _cycleTimer = null;
  let _clockTimer = null;
  let _slides = [];
  let _slideIdx = 0;

  function _canAutoActivate() {
    if (_active) return false;
    if (typeof activeGuestRoom !== "undefined" && activeGuestRoom) return false;
    if (typeof currentSong !== "undefined" && currentSong) return false;
    if (document.getElementById("pin-gate")?.classList.contains("open")) return false;
    if (document.querySelector(".modal-backdrop.open")) return false;
    if (document.getElementById("side-panel")?.classList.contains("open")) return false;
    return true;
  }

  function _resetIdleTimer() {
    clearTimeout(_idleTimer);
    if (_active) return;
    _idleTimer = setTimeout(() => {
      if (_canAutoActivate()) open();
    }, IDLE_TIMEOUT_MS);
  }

  function _updateClock() {
    const el = document.getElementById("ss-clock");
    if (!el) return;
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    el.textContent = `${hh}:${mm}`;
  }

  function _syncQrCard() {
    const qrImg = document.getElementById("ss-qr-img");
    const qrCode = document.getElementById("ss-qr-code");
    const qrHint = document.getElementById("ss-qr-hint");
    const qrOpenBtn = document.getElementById("ss-qr-open-btn");
    const hasRoom = (typeof activeHostRoom !== "undefined" && activeHostRoom && activeHostRoom.code);
    if (hasRoom) {
      const joinUrl = `${location.origin}/?room=${encodeURIComponent(activeHostRoom.code)}`;
      if (qrImg) {
        qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&margin=6&data=${encodeURIComponent(joinUrl)}`;
        qrImg.style.display = "block";
      }
      if (qrCode) qrCode.textContent = `Phòng ${activeHostRoom.code}`;
      if (qrHint) qrHint.textContent = "Quét mã QR trên điện thoại để chọn bài & cổ vũ";
      if (qrOpenBtn) qrOpenBtn.style.display = "none";
    } else {
      if (qrImg) qrImg.style.display = "none";
      if (qrCode) qrCode.textContent = "Phòng QR chưa bật";
      if (qrHint) qrHint.textContent = "Bật phòng QR để khách quét điện thoại chọn bài";
      if (qrOpenBtn) qrOpenBtn.style.display = "inline-flex";
    }
  }

  function _renderSlide() {
    const bg = document.getElementById("ss-backdrop");
    const card = document.getElementById("ss-featured-card");
    if (!_slides.length) {
      if (card) card.style.display = "none";
      return;
    }
    const song = _slides[_slideIdx % _slides.length];
    _slideIdx = (_slideIdx + 1) % _slides.length;
    const thumb = song.thumbnail || (song.video_id ? `/api/thumb/${song.video_id}` : "");
    if (bg && thumb) {
      bg.style.backgroundImage = `url('${thumb}')`;
    }
    if (card) {
      card.style.display = "flex";
      const esc = typeof escapeHtml === "function" ? escapeHtml : (s) => s;
      card.innerHTML = `
        ${thumb ? `<img class="ss-song-thumb" src="${esc(thumb)}" alt="" onerror="this.style.display='none'" />` : ""}
        <div class="ss-song-meta">
          <div class="ss-song-tag">✨ Gợi ý hát ngay</div>
          <div class="ss-song-title">${esc(song.title || "")}</div>
          <div class="ss-song-artist">${esc(song.artist || "")}</div>
        </div>
      `;
      card.onclick = (e) => {
        e.stopPropagation();
        close();
        if (typeof enqueueSong === "function") {
          enqueueSong({
            video_id: song.video_id,
            url: `https://www.youtube.com/watch?v=${song.video_id}`,
            title: song.title,
            artist: song.artist,
            thumbnail: thumb,
          }, true);
        }
      };
    }
  }

  async function open() {
    if (_active) return;
    if (typeof closeMoreMenu === "function") closeMoreMenu();
    const overlay = document.getElementById("screensaver-overlay");
    if (!overlay) return;
    _active = true;
    clearTimeout(_idleTimer);

    if (!libraryCache.length && typeof fetchLibraryCached === "function") {
      try { libraryCache = await fetchLibraryCached(); } catch (_) {}
    }
    // Pick up to 16 songs (prefer favorites / played songs)
    const sorted = libraryCache.slice().sort((a, b) => {
      const sa = (a.favorite ? 10 : 0) + (Number(a.play_count) || 0);
      const sb = (b.favorite ? 10 : 0) + (Number(b.play_count) || 0);
      return sb - sa;
    });
    _slides = sorted.slice(0, 16);
    _slideIdx = _slides.length ? Math.floor(Math.random() * _slides.length) : 0;

    _updateClock();
    _syncQrCard();
    _renderSlide();
    overlay.classList.add("active");

    _clockTimer = setInterval(_updateClock, 15000);
    _cycleTimer = setInterval(() => {
      _syncQrCard();
      _renderSlide();
    }, 9000);
  }

  function close() {
    if (!_active) return;
    _active = false;
    clearInterval(_clockTimer);
    clearInterval(_cycleTimer);
    document.getElementById("screensaver-overlay")?.classList.remove("active");
    _resetIdleTimer();
  }

  function onUserActivity() {
    if (_active) {
      close();
    } else {
      _resetIdleTimer();
    }
  }

  function isActive() { return _active; }

  // Bind lightweight passive listeners to reset idle timer
  document.addEventListener("DOMContentLoaded", () => {
    ["pointerdown", "keydown", "wheel"].forEach(ev => {
      window.addEventListener(ev, () => {
        if (!_active) _resetIdleTimer();
      }, { passive: true });
    });
    _resetIdleTimer();
  });

  return { open, close, onUserActivity, isActive, syncQr: _syncQrCard };
})();
window.Screensaver = Screensaver;

function openScreensaver() { Screensaver.open(); }
function closeScreensaver() { Screensaver.close(); }

// ================= 5. SMART AUTOPLAY =================
const SmartAutoplay = (() => {
  function _norm(s) {
    return String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .trim();
  }

  function _primaryArtist(artistStr) {
    const n = _norm(artistStr);
    if (!n) return "";
    return n.split(/\s*(?:,|&|ft\.?|feat\.?|x|\/|\|)\s*/)[0].trim();
  }

  function pickNext(library, currentSongObj, recentIds) {
    if (!Array.isArray(library) || !library.length) return null;
    const recentSet = new Set(Array.isArray(recentIds) ? recentIds : []);
    if (currentSongObj?.video_id) recentSet.add(currentSongObj.video_id);

    let pool = library.filter(s => s && s.video_id && !recentSet.has(s.video_id));
    if (!pool.length) pool = library.filter(s => s && s.video_id !== currentSongObj?.video_id);
    if (!pool.length) pool = library;

    if (!currentSongObj) {
      return { song: pool[Math.floor(Math.random() * pool.length)], reason: "random" };
    }

    const curArtist = _primaryArtist(currentSongObj.artist);
    const curCat = currentSongObj.category || "";

    const scored = pool.map(song => {
      let score = Math.random() * 2.4;
      let reason = "vibe";
      const sArtist = _primaryArtist(song.artist);
      if (curArtist && sArtist && (sArtist === curArtist || sArtist.includes(curArtist) || curArtist.includes(sArtist))) {
        score += 5.5;
        reason = "artist";
      }
      if (curCat && (song.category || "") === curCat) {
        score += 3.0;
        if (reason !== "artist") reason = "category";
      }
      if (song.favorite) score += 1.5;
      if (song.has_lyrics) score += 0.8;
      return { song, score, reason };
    });

    scored.sort((a, b) => b.score - a.score);
    const topK = scored.slice(0, Math.min(5, scored.length));
    const chosen = topK[Math.floor(Math.random() * topK.length)];
    return chosen || { song: pool[0], reason: "random" };
  }

  return { pickNext };
})();
window.SmartAutoplay = SmartAutoplay;

// ================= 6. MULTI-THEME CELEBRATION FX (BIRTHDAY, CHRISTMAS, TET, LOVE) =================
const ThemeFX = (() => {
  const THEMES = {
    birthday: {
      title: "🎂 Happy Birthday! 🎉",
      sub: "✨ Chúc mừng sinh nhật thật vui vẻ! ✨",
      emojis: ["🎂", "🎈", "🎁", "🥳", "🎉", "🕯️", "🧁", "🎊", "💖"],
      colors: ["#ff4d6d", "#ffd166", "#06d6a0", "#4cc9f0", "#f72585", "#fff3b0", "#c77dff"],
      particle: "confetti",
      count: 48,
      liteCount: 22,
    },
    christmas: {
      title: "🎄 Merry Christmas! ❄️",
      sub: "✨ Giáng sinh an lành & ấm áp! ✨",
      emojis: ["🎄", "❄️", "🎅", "⛄", "🎁", "🔔", "⭐", "🦌"],
      colors: ["#ffffff", "#e0f2fe", "#bae6fd", "#f1f5f9"],
      particle: "snow",
      count: 54,
      liteCount: 24,
    },
    tet: {
      title: "🧧 Chúc Mừng Năm Mới! 🎆",
      sub: "✨ An khang thịnh vượng — Vạn sự như ý! ✨",
      emojis: ["🧧", "🎆", "🎇", "🏮", "🌸", "🌼", "🍊", "✨", "🎉"],
      colors: ["#ffd166", "#ffbe0b", "#ff8fab", "#ffb3c6", "#fb8500", "#ff4d6d"],
      particle: "petal",
      count: 42,
      liteCount: 20,
    },
    love: {
      title: "💍 Chúc Hạnh Phúc Trăm Năm! 💕",
      sub: "✨ Mãi mãi yêu thương & bên nhau! ✨",
      emojis: ["💍", "💕", "💖", "🌹", "💐", "🥂", "💞", "❤️"],
      colors: ["#ff4d6d", "#ff758f", "#ff8fa3", "#ffb3c1", "#ffd6e0"],
      particle: "petal",
      count: 34,
      liteCount: 16,
    },
  };
  const MAX_EMOJIS = 12;

  let _enabled = true;
  try {
    if (localStorage.getItem("karaoke_theme_fx_v1") === "0") _enabled = false;
  } catch (_) {}

  let _active = false;
  let _currentTheme = null;
  let _currentSongRef = null;
  let _rafId = 0;
  let _emojiTimer = null;
  let _pieces = [];
  let _canvas = null;
  let _ctx = null;
  let _w = 0;
  let _h = 0;
  let _lastFrameMs = 0;
  let _bannerVisible = false;
  let _bannerForceHideAt = 0;

  function _norm(s) {
    return String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .trim();
  }

  function detectTheme(song) {
    if (!song) return null;
    const raw = String(song.title || "");
    const n = _norm(raw);
    if (!n) return null;

    // 1. Birthday
    if (
      n.includes("khuc hat mung sinh nhat") ||
      n.includes("mung sinh nhat") ||
      n.includes("sinh nhat") ||
      /\bhappy\s+birthday\b/.test(n) ||
      /\bbirthday\b/.test(n) ||
      raw.includes("생일") || raw.includes("誕生日") || raw.includes("生日快乐") || raw.includes("生日快樂")
    ) return "birthday";

    // 2. Christmas / Noel
    if (
      n.includes("giang sinh") ||
      /\bnoel\b/.test(n) ||
      /\bchristmas\b/.test(n) ||
      /\bxmas\b/.test(n) ||
      n.includes("jingle bell") ||
      n.includes("silent night") ||
      n.includes("feliz navidad") ||
      n.includes("santa claus") ||
      raw.includes("クリスマス") || raw.includes("크리스마스")
    ) return "christmas";

    // 3. Tet / Lunar New Year
    if (
      n.includes("chuc mung nam moi") ||
      n.includes("happy new year") ||
      /\btet\b/.test(n) ||
      n.includes("ngay xuan") ||
      n.includes("don xuan") ||
      n.includes("xuan ve") ||
      n.includes("mua xuan oi") ||
      n.includes("ly ruou mung") ||
      n.includes("cau chuyen dau nam") ||
      n.includes("nam moi binh an") ||
      n.includes("di ve nha")
    ) return "tet";

    // 4. Love / Wedding
    if (
      n.includes("cuoi nhau di") ||
      n.includes("dam cuoi") ||
      n.includes("ngay chung doi") ||
      n.includes("lam vo anh nhe") ||
      n.includes("yeu la cuoi") ||
      n.includes("hon ca yeu") ||
      n.includes("le duong") ||
      /\bmarry\s+(you|me)\b/.test(n) ||
      /\bwedding\b/.test(n)
    ) return "love";

    return null;
  }

  function _syncButtonUI() {
    const btn = document.getElementById("btn-theme-fx");
    if (!btn) return;
    btn.classList.toggle("active", _enabled);
    btn.textContent = `🎊 Hiệu ứng chủ đề: ${_enabled ? "Bật" : "Tắt"}`;
  }

  function toggle() {
    _enabled = !_enabled;
    try { localStorage.setItem("karaoke_theme_fx_v1", _enabled ? "1" : "0"); } catch (_) {}
    _syncButtonUI();
    if (!_enabled) {
      stop();
    } else if (_currentSongRef) {
      onSongLoaded(_currentSongRef);
    }
    if (typeof showToast === "function") {
      showToast(_enabled ? "🎊 Đã bật Hiệu ứng chủ đề (Sinh nhật / Noel / Tết / Cưới)" : "🎊 Đã tắt Hiệu ứng chủ đề");
    }
  }

  function _resizeCanvas() {
    if (!_canvas) _canvas = document.getElementById("bday-confetti-canvas");
    if (!_canvas) return false;
    if (!_ctx) _ctx = _canvas.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    if (w !== _w || h !== _h) {
      _w = w;
      _h = h;
      _canvas.width = Math.round(w * dpr);
      _canvas.height = Math.round(h * dpr);
      _ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    return true;
  }

  function _makePiece(cfg, randomY = false) {
    const isSnow = cfg.particle === "snow";
    const isPetal = cfg.particle === "petal";
    // 3-layer parallax depth: distant particles are smaller, softer, and drift slower
    const depth = 0.55 + Math.random() * 0.65;
    return {
      x: Math.random() * (_w || window.innerWidth || 1280),
      y: randomY ? Math.random() * (_h || window.innerHeight || 720) : (-16 - Math.random() * 80),
      vx: (Math.random() - 0.5) * (isSnow ? 0.5 : 0.9) * depth,
      vy: (isSnow ? (0.7 + Math.random() * 1.15) : isPetal ? (0.95 + Math.random() * 1.35) : (1.15 + Math.random() * 1.9)) * depth,
      size: (isSnow ? (2.2 + Math.random() * 3.4) : isPetal ? (5.5 + Math.random() * 4.8) : (6 + Math.random() * 5.8)) * depth,
      aspect: isPetal ? 0.65 : (0.45 + Math.random() * 0.45),
      angle: Math.random() * Math.PI * 2,
      spin: (Math.random() - 0.5) * (isPetal ? 0.06 : 0.11),
      wobble: Math.random() * Math.PI * 2,
      wobbleSpeed: isSnow ? (0.015 + Math.random() * 0.025) : (0.028 + Math.random() * 0.04),
      depth,
      color: cfg.colors[Math.floor(Math.random() * cfg.colors.length)],
    };
  }

  function _initParticles(cfg) {
    if (!_resizeCanvas()) return;
    const count = (typeof liteMode !== "undefined" && liteMode) ? cfg.liteCount : cfg.count;
    _pieces = [];
    for (let i = 0; i < count; i++) _pieces.push(_makePiece(cfg, true));
  }

  function _setBanner(show) {
    if (_bannerVisible === show) return;
    _bannerVisible = show;
    document.getElementById("bday-intro-banner")?.classList.toggle("visible", show);
  }

  function _shouldShowIntroBanner() {
    if (!_active) return false;
    const nowSec = typeof _clockTime === "function"
      ? _clockTime()
      : ((typeof audio !== "undefined" && !isNaN(audio.currentTime)) ? Number(audio.currentTime) : 0);
    const tl = (typeof parsedVocalTimeline !== "undefined" && Array.isArray(parsedVocalTimeline))
      ? parsedVocalTimeline : [];

    if (tl.length && tl[0].firstWordMs > 0) {
      const firstWordSec = (tl[0].firstWordMs - (typeof syncOffsetMs === "number" ? syncOffsetMs : 0)) / 1000;
      const endSec = Math.max(4.5, Math.min(11, firstWordSec - 0.5));
      return nowSec < endSec;
    }
    return nowSec < 7.5 && Date.now() < _bannerForceHideAt;
  }

  function _spawnSideEmoji() {
    if (!_active || !_currentTheme) return;
    const isPaused = typeof _clockPaused === "function"
      ? _clockPaused()
      : (typeof audio !== "undefined" && audio.paused);
    if (isPaused) return;
    const cfg = THEMES[_currentTheme];
    const layer = document.getElementById("bday-emoji-layer");
    if (!cfg || !layer) return;

    const existing = layer.querySelectorAll(".bday-emoji");
    if (existing.length >= MAX_EMOJIS) existing[0]?.remove();

    const sides = (typeof liteMode !== "undefined" && liteMode) ? [Math.random() < 0.5] : [true, false];
    sides.forEach((onLeft, idx) => {
      const el = document.createElement("span");
      el.className = "bday-emoji";
      el.textContent = cfg.emojis[Math.floor(Math.random() * cfg.emojis.length)];
      const xPct = onLeft ? (2.5 + Math.random() * 14.5) : (83 + Math.random() * 14.5);
      const driftPx = Math.round((Math.random() - 0.5) * 44);
      const durMs = 4200 + Math.round(Math.random() * 2000);
      const scale = (0.85 + Math.random() * 0.55).toFixed(2);
      el.style.left = `${xPct.toFixed(1)}%`;
      el.style.setProperty("--bd-drift", `${driftPx}px`);
      el.style.setProperty("--bd-scale", scale);
      el.style.animationDuration = `${durMs}ms`;
      el.style.animationDelay = `${idx * 260}ms`;
      el.addEventListener("animationend", () => el.remove(), { once: true });
      layer.appendChild(el);
    });
  }

  function _tick(now) {
    if (!_active || !_currentTheme) return;
    _rafId = requestAnimationFrame(_tick);

    const minDelta = (typeof liteMode !== "undefined" && liteMode) ? 34 : 20;
    if (now - _lastFrameMs < minDelta) return;
    const dt = Math.min(2.2, (now - (_lastFrameMs || now)) / 16.67);
    _lastFrameMs = now;

    _setBanner(_shouldShowIntroBanner());

    if (!_resizeCanvas()) return;
    const paused = typeof _clockPaused === "function"
      ? _clockPaused()
      : (typeof audio !== "undefined" && audio.paused);
    _ctx.clearRect(0, 0, _w, _h);
    if (paused) return;

    const cfg = THEMES[_currentTheme];
    const baseAlpha = cfg.particle === "snow" ? 0.76 : 0.84;
    const wind = Math.sin(now * 0.00045) * 0.35;
    for (let i = 0; i < _pieces.length; i++) {
      const p = _pieces[i];
      p.wobble += p.wobbleSpeed * dt;
      p.x += (p.vx + wind * p.depth + Math.sin(p.wobble) * (cfg.particle === "snow" ? 0.45 : 0.65)) * dt;
      p.y += p.vy * dt;
      p.angle += p.spin * dt;

      if (p.y > _h + 18) {
        _pieces[i] = _makePiece(cfg, false);
        continue;
      }
      if (p.x < -20) p.x = _w + 15;
      else if (p.x > _w + 20) p.x = -15;

      // Soft bottom fade-out in the last 14% of viewport height
      const fadeZone = _h * 0.86;
      const yFade = p.y > fadeZone ? Math.max(0, 1 - (p.y - fadeZone) / (_h * 0.14)) : 1;
      _ctx.globalAlpha = baseAlpha * (0.55 + 0.45 * p.depth) * yFade;
      _ctx.fillStyle = p.color;
      if (cfg.particle === "snow") {
        _ctx.beginPath();
        _ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        _ctx.fill();
      } else if (cfg.particle === "petal") {
        _ctx.save();
        _ctx.translate(p.x, p.y);
        _ctx.rotate(p.angle);
        _ctx.beginPath();
        _ctx.ellipse(0, 0, p.size * 0.65, p.size * p.aspect * 0.55, 0, 0, Math.PI * 2);
        _ctx.fill();
        _ctx.restore();
      } else {
        const flip = Math.cos(p.wobble * 1.4);
        _ctx.save();
        _ctx.translate(p.x, p.y);
        _ctx.rotate(p.angle);
        _ctx.fillRect(-p.size / 2, -(p.size * p.aspect * flip) / 2, p.size, Math.max(1.5, Math.abs(p.size * p.aspect * flip)));
        _ctx.restore();
      }
    }
  }

  function start(themeKey = "birthday") {
    const cfg = THEMES[themeKey];
    if (!cfg) return;
    if (_active) stop();
    const stage = document.getElementById("birthday-stage");
    if (!stage) return;

    _active = true;
    _currentTheme = themeKey;
    _bannerForceHideAt = Date.now() + 9000;
    stage.dataset.theme = themeKey;
    stage.classList.add("active");

    const titleEl = document.querySelector("#bday-intro-banner .bday-intro-title");
    const subEl = document.querySelector("#bday-intro-banner .bday-intro-sub");
    const tr = typeof window.t === "function" ? window.t : (s) => s;
    if (titleEl) {
      const text = String(tr(cfg.title) || "");
      titleEl.textContent = "";
      const emojiRe = /(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)/gu;
      let lastIdx = 0;
      let m;
      while ((m = emojiRe.exec(text)) !== null) {
        if (m.index > lastIdx) {
          const txtSpan = document.createElement("span");
          txtSpan.className = "bday-intro-text";
          txtSpan.textContent = text.slice(lastIdx, m.index);
          titleEl.appendChild(txtSpan);
        }
        const emoSpan = document.createElement("span");
        emoSpan.className = "fx-emoji";
        emoSpan.textContent = m[0];
        titleEl.appendChild(emoSpan);
        lastIdx = emojiRe.lastIndex;
      }
      if (lastIdx < text.length) {
        const txtSpan = document.createElement("span");
        txtSpan.className = "bday-intro-text";
        txtSpan.textContent = text.slice(lastIdx);
        titleEl.appendChild(txtSpan);
      }
    }
    if (subEl) subEl.textContent = tr(cfg.sub);

    _initParticles(cfg);
    _setBanner(true);
    _spawnSideEmoji();
    _emojiTimer = setInterval(_spawnSideEmoji, (typeof liteMode !== "undefined" && liteMode) ? 2300 : 1500);
    _lastFrameMs = 0;
    _rafId = requestAnimationFrame(_tick);
  }

  function stop() {
    _active = false;
    _currentTheme = null;
    if (_rafId) {
      cancelAnimationFrame(_rafId);
      _rafId = 0;
    }
    clearInterval(_emojiTimer);
    _emojiTimer = null;
    _setBanner(false);
    const stage = document.getElementById("birthday-stage");
    if (stage) {
      stage.classList.remove("active");
      stage.removeAttribute("data-theme");
    }
    if (_ctx && _w && _h) _ctx.clearRect(0, 0, _w, _h);
    const layer = document.getElementById("bday-emoji-layer");
    if (layer) layer.innerHTML = "";
    _pieces = [];
  }

  function onSongLoaded(song) {
    _currentSongRef = song || null;
    if (!_enabled || (typeof liteMode !== "undefined" && liteMode)) {
      stop();
      return;
    }
    const theme = detectTheme(song);
    if (theme) {
      start(theme);
    } else {
      stop();
    }
  }

  document.addEventListener("DOMContentLoaded", _syncButtonUI);
  return { onSongLoaded, start, stop, toggle, detectTheme, isBirthdaySong: (s) => detectTheme(s) === "birthday" };
})();
window.ThemeFX = ThemeFX;
window.BirthdayFX = ThemeFX;

function toggleThemeFX() {
  ThemeFX.toggle();
}

// ================= 6B. 5-SECOND MIC HANDOFF SCREEN BETWEEN SONGS =================
const MicHandoff = (() => {
  let _timer = null;
  let _secondsLeft = 0;
  let _pendingIndex = -1;
  let _pendingUid = null;

  function _hide() {
    clearInterval(_timer);
    _timer = null;
    _pendingIndex = -1;
    _pendingUid = null;
    document.getElementById("mic-handoff-overlay")?.classList.remove("active");
  }

  function showForNextReady() {
    if (typeof playQueue === "undefined" || !Array.isArray(playQueue)) return false;
    const idx = playQueue.findIndex(i => i.status === "ready" && i.data);
    if (idx === -1) return false;
    const item = playQueue[idx];
    const overlay = document.getElementById("mic-handoff-overlay");
    if (!overlay) return false;

    _hide();
    _pendingIndex = idx;
    _pendingUid = item.uid;
    _secondsLeft = 5;

    const thumbEl = document.getElementById("mh-thumb");
    const titleEl = document.getElementById("mh-title");
    const artistEl = document.getElementById("mh-artist");
    const reqEl = document.getElementById("mh-requester");
    const countEl = document.getElementById("mh-countdown");

    const thumb = item.thumbnail || (item.video_id ? `/api/thumb/${item.video_id}` : "");
    if (thumbEl) {
      if (thumb) {
        thumbEl.src = thumb;
        thumbEl.style.display = "block";
      } else {
        thumbEl.style.display = "none";
      }
    }
    if (titleEl) titleEl.textContent = item.title || item.data?.title || "Bài hát tiếp theo";
    if (artistEl) artistEl.textContent = item.artist || item.data?.artist || "";
    if (reqEl) {
      if (item.requested_by) {
        reqEl.textContent = `👤 Của ${item.requested_by}`;
        reqEl.style.display = "inline-flex";
      } else {
        reqEl.style.display = "none";
      }
    }
    if (countEl) countEl.textContent = String(_secondsLeft);

    overlay.classList.add("active");
    _timer = setInterval(() => {
      _secondsLeft -= 1;
      if (_secondsLeft <= 0) {
        playNow();
        return;
      }
      if (countEl) countEl.textContent = String(_secondsLeft);
    }, 1000);
    return true;
  }

  function _resolveIdx() {
    if (_pendingUid != null && Array.isArray(playQueue)) {
      const found = playQueue.findIndex(i => i.uid === _pendingUid);
      if (found !== -1) return found;
    }
    return _pendingIndex;
  }

  function playNow() {
    const idx = _resolveIdx();
    _hide();
    if (idx !== -1 && typeof playQueue !== "undefined" && playQueue[idx]?.data) {
      const [item] = playQueue.splice(idx, 1);
      if (typeof updateQueueBadge === "function") updateQueueBadge();
      if (item.requested_by) item.data._requested_by = item.requested_by;
      if (typeof loadSong === "function") loadSong(item.data);
    } else if (typeof playNextInQueue === "function") {
      playNextInQueue();
    }
  }

  function skip() {
    const idx = _resolveIdx();
    _hide();
    if (idx !== -1 && typeof playQueue !== "undefined" && playQueue[idx]) {
      playQueue.splice(idx, 1);
      if (typeof updateQueueBadge === "function") updateQueueBadge();
    }
    // If another song is ready, show handoff for it; else return home
    if (!showForNextReady() && typeof returnToHomeStage === "function") {
      const hasPending = playQueue.some(i => i.status === "queued" || i.status === "processing");
      returnToHomeStage(true, hasPending);
    }
  }

  return { showForNextReady, playNow, skip, cancel: _hide };
})();
window.MicHandoff = MicHandoff;

// ================= 7. UX HELPERS (2-TAB MENU, CLEAR INPUTS, LIB TOOLS, NP FAV, REPLAY, GUEST REMOTE) =================
function switchMoreMenuTab(tab, ev) {
  if (ev) ev.stopPropagation();
  const isSys = tab === "sys";
  document.getElementById("mtab-sing")?.classList.toggle("active", !isSys);
  document.getElementById("mtab-sys")?.classList.toggle("active", isSys);
  const pSing = document.getElementById("mpane-sing");
  const pSys = document.getElementById("mpane-sys");
  if (pSing) pSing.style.display = isSys ? "none" : "flex";
  if (pSys) pSys.style.display = isSys ? "flex" : "none";
}

function syncClearBtn(inputId, btnId) {
  const inp = document.getElementById(inputId);
  const btn = document.getElementById(btnId);
  if (!btn) return;
  btn.classList.toggle("visible", Boolean(inp && inp.value.length > 0));
}

function clearSearchInput(inputId, btnId) {
  const inp = document.getElementById(inputId);
  if (!inp) return;
  inp.value = "";
  syncClearBtn(inputId, btnId);
  inp.focus();
  const panel = document.getElementById("search-results-panel");
  if (panel && inputId === "query-input") panel.classList.remove("open");
}

function clearLibraryFilter() {
  const inp = document.getElementById("library-filter-input");
  if (!inp) return;
  inp.value = "";
  syncClearBtn("library-filter-input", "btn-clear-lib-filter");
  inp.focus();
  if (typeof onLibraryFilterInput === "function") onLibraryFilterInput();
}

function toggleLibraryTools() {
  const bar = document.getElementById("library-toolbar");
  const btn = document.getElementById("btn-lib-tools-toggle");
  if (!bar) return;
  const open = !bar.classList.contains("open");
  bar.classList.toggle("open", open);
  if (btn) {
    btn.classList.toggle("active", open);
    btn.textContent = open ? "🛠 Công cụ ▴" : "🛠 Công cụ ▾";
  }
}

function toggleHeaderSearch(e) {
  if (e) e.stopPropagation();
  const hdr = document.getElementById("app-header");
  if (!hdr) return;
  const expanded = hdr.classList.toggle("search-expanded");
  const btn = document.getElementById("btn-search-toggle");
  btn?.classList.toggle("active", expanded);
  if (expanded) {
    const inp = document.getElementById("query-input");
    setTimeout(() => inp?.focus(), 90);
  } else {
    document.getElementById("search-results-panel")?.classList.remove("open");
  }
}
window.toggleHeaderSearch = toggleHeaderSearch;

document.addEventListener("click", (ev) => {
  const hdr = document.getElementById("app-header");
  if (!hdr || !hdr.classList.contains("search-expanded")) return;
  const searchBox = hdr.querySelector(".search-box");
  const toggleBtn = document.getElementById("btn-search-toggle");
  const results = document.getElementById("search-results-panel");
  if (
    searchBox?.contains(ev.target) ||
    toggleBtn?.contains(ev.target) ||
    results?.contains(ev.target)
  ) return;
  const inp = document.getElementById("query-input");
  if (!inp || !inp.value.trim()) {
    hdr.classList.remove("search-expanded");
    toggleBtn?.classList.remove("active");
    results?.classList.remove("open");
  }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  const hdr = document.getElementById("app-header");
  if (hdr?.classList.contains("search-expanded")) {
    hdr.classList.remove("search-expanded");
    document.getElementById("btn-search-toggle")?.classList.remove("active");
    document.getElementById("search-results-panel")?.classList.remove("open");
  }
});

function syncNowPlayingFavBtn() {
  const btn = document.getElementById("btn-np-fav");
  if (!btn) return;
  const vid = (typeof currentSong !== "undefined" && currentSong?.video_id) ? currentSong.video_id : "";
  if (!vid) {
    btn.style.display = "none";
    return;
  }
  btn.style.display = "inline-flex";
  const inLib = (typeof libraryCache !== "undefined" && Array.isArray(libraryCache))
    ? libraryCache.find(s => s.video_id === vid) : null;
  const isFav = Boolean(inLib ? inLib.favorite : currentSong?.favorite);
  btn.textContent = isFav ? "❤️" : "🤍";
  btn.classList.toggle("is-fav", isFav);
}
window.syncNowPlayingFavBtn = syncNowPlayingFavBtn;

async function toggleCurrentSongFavorite() {
  const vid = (typeof currentSong !== "undefined" && currentSong?.video_id) ? currentSong.video_id : "";
  if (!vid || typeof toggleFavoriteSong !== "function") return;
  const btn = document.getElementById("btn-np-fav");
  await toggleFavoriteSong(vid);
  const inLib = (typeof libraryCache !== "undefined" && Array.isArray(libraryCache))
    ? libraryCache.find(s => s.video_id === vid) : null;
  if (currentSong && inLib) {
    currentSong.favorite = Boolean(inLib.favorite);
    if (currentSong.favorite && btn) fxHeartParticles(btn);
  }
  syncNowPlayingFavBtn();
}

function fxHeartParticles(anchorEl) {
  if (!anchorEl || (typeof liteMode !== "undefined" && liteMode)) return;
  const rect = anchorEl.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const glyphs = ["❤️", "💖", "✨", "💕", "❤️", "✨", "💗"];
  const count = 7;
  for (let i = 0; i < count; i++) {
    const p = document.createElement("span");
    p.className = "fx-heart-particle";
    p.textContent = glyphs[i % glyphs.length];
    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.45;
    const dist = 26 + Math.random() * 24;
    p.style.left = `${cx}px`;
    p.style.top = `${cy}px`;
    p.style.setProperty("--hp-x", `${Math.round(Math.cos(angle) * dist)}px`);
    p.style.setProperty("--hp-y", `${Math.round(Math.sin(angle) * dist)}px`);
    p.addEventListener("animationend", () => p.remove(), { once: true });
    document.body.appendChild(p);
  }
}
window.fxHeartParticles = fxHeartParticles;

function fxNumBlurPop(el, newText) {
  if (!el) return;
  if (el.textContent === newText) return;
  el.textContent = newText;
  if (typeof liteMode !== "undefined" && liteMode) return;
  el.classList.remove("fx-num-blur-pop");
  void el.offsetWidth;
  el.classList.add("fx-num-blur-pop");
}
window.fxNumBlurPop = fxNumBlurPop;

function toggleTonePopover(e) {
  if (e) e.stopPropagation();
  if (typeof closeVocalPopover === "function") closeVocalPopover();
  const wrap = document.getElementById("tone-popover-wrap");
  const opened = wrap?.classList.toggle("open");
  document.getElementById("btn-tone-toggle")?.classList.toggle("active", Boolean(opened) || (typeof pitchSemitones === "number" && pitchSemitones !== 0));
}
window.toggleTonePopover = toggleTonePopover;

function closeTonePopover() {
  document.getElementById("tone-popover-wrap")?.classList.remove("open");
  document.getElementById("btn-tone-toggle")?.classList.toggle("active", typeof pitchSemitones === "number" && pitchSemitones !== 0);
}
window.closeTonePopover = closeTonePopover;

document.addEventListener("click", (ev) => {
  const wrap = document.getElementById("tone-popover-wrap");
  if (wrap && !wrap.contains(ev.target)) closeTonePopover();
});

function replayCurrentSong() {
  if (typeof currentSong === "undefined" || !currentSong) {
    if (typeof showToast === "function") showToast("Chưa có bài nào đang phát.");
    return;
  }
  try {
    if (typeof _seekPlayback === "function") {
      _seekPlayback(0);
    } else {
      audio.currentTime = 0;
      if (typeof vocalAudio !== "undefined" && vocalAudio && vocalAudio.src) {
        vocalAudio.currentTime = 0;
      }
    }
    const isPaused = typeof _clockPaused === "function" ? _clockPaused() : Boolean(audio.paused);
    if (isPaused && typeof togglePlay === "function") {
      togglePlay();
    }
    if (typeof showToast === "function") showToast("⟲ Hát lại từ đầu!");
  } catch (_) {}
}

let _guestControlsCollapsed = false;
function syncGuestNameBanner() {
  const banner = document.getElementById("guest-name-banner");
  if (!banner) return;
  const name = (typeof activeGuestRoom !== "undefined" && activeGuestRoom?.name) ? activeGuestRoom.name : "Khách";
  let dismissed = false;
  try { dismissed = sessionStorage.getItem("ks_guest_name_dismissed") === "1"; } catch (_) {}
  const needName = !dismissed && (!name || name === "Khách");
  banner.style.display = needName ? "block" : "none";
  // Returning guests who already have a saved name still get the mic prompt once per session
  if (!needName) showGuestMicPrompt();
}
window.syncGuestNameBanner = syncGuestNameBanner;

function applyGuestBannerName() {
  const bIn = document.getElementById("guest-name-banner-input");
  const v = (bIn?.value || "").trim().slice(0, 20);
  if (!v) return;
  const nIn = document.getElementById("guest-name-input");
  if (nIn) nIn.value = v;
  if (typeof saveGuestName === "function") saveGuestName();
  const banner = document.getElementById("guest-name-banner");
  if (banner) banner.style.display = "none";
  if (typeof showToast === "function") showToast(`👋 Xin chào ${v}! Tên của bạn sẽ hiện trên TV khi chọn bài.`);
  showGuestMicPrompt();
}

function dismissGuestNameBanner() {
  try { sessionStorage.setItem("ks_guest_name_dismissed", "1"); } catch (_) {}
  const banner = document.getElementById("guest-name-banner");
  if (banner) banner.style.display = "none";
  showGuestMicPrompt();
}

function switchGuestMainTab(tab) {
  const isPick = tab === "pick";
  const seg = document.querySelector(".guest-main-seg");
  if (seg) seg.dataset.active = isPick ? "pick" : "playing";
  document.getElementById("gmain-tab-playing")?.classList.toggle("active", !isPick);
  document.getElementById("gmain-tab-pick")?.classList.toggle("active", isPick);
  const pPlay = document.getElementById("gmain-pane-playing");
  const pPick = document.getElementById("gmain-pane-pick");
  if (pPlay) {
    pPlay.style.display = isPick ? "none" : "flex";
    if (!isPick) pPlay.classList.add("active");
  }
  if (pPick) {
    pPick.style.display = isPick ? "flex" : "none";
    if (isPick) pPick.classList.add("active");
  }
}
window.switchGuestMainTab = switchGuestMainTab;

// ================= 8. MICRO-INTERACTIONS (ROLLING NUMBERS) & ARTIST VIBE FX =================
function fxRollNumber(el, newText, direction = "up") {
  if (!el) return;
  el.textContent = newText;
  if (typeof liteMode !== "undefined" && liteMode) return;
  const cls = direction === "down" ? "fx-num-roll-down" : "fx-num-roll-up";
  el.classList.remove("fx-num-roll-up", "fx-num-roll-down");
  void el.offsetWidth;
  el.classList.add(cls);
}
window.fxRollNumber = fxRollNumber;

const ArtistFX = (() => {
  const NEON_RE = /\b(?:blackpink|aespa|newjeans|bigbang|g-dragon|rhyder|hieuthuhai|mck|tlinh|low\s*g|binz|karik|suboi|dua\s*lipa|the\s*weeknd|edm|house|remix|vinahouse|rap|hip[\s-]?hop)\b/i;
  const GOLD_RE = /\b(?:bolero|le\s*quyen|lệ\s*quyên|quang\s*dung|quang\s*dũng|dam\s*vinh\s*hung|đàm\s*vĩnh\s*hưng|phan\s*dinh\s*tung|phan\s*đinh\s*tùng|nhac\s*vang|nhạc\s*vàng|tết|tet|xuân|xuan)\b/i;
  const ICE_RE = /\b(?:christmas|noel|giáng\s*sinh|giang\s*sinh|jingle\s*bell|winter|snow|xmas)\b/i;
  const DREAM_RE = /\b(?:vũ\.|taylor\s*swift|billie\s*eilish|yoasobi|kenshi\s*yonezu|iu|lana\s*del\s*rey|ballad|r&b|indie|acoustic|lofi)\b/i;

  function applyForSong(song) {
    if (!document.body || (typeof liteMode !== "undefined" && liteMode)) {
      clear();
      return;
    }
    const hay = `${song?.title || ""} ${song?.artist || ""} ${song?.genre || ""}`.toLowerCase();
    let vibe = "";
    if (ICE_RE.test(hay)) vibe = "ice";
    else if (GOLD_RE.test(hay)) vibe = "gold";
    else if (NEON_RE.test(hay)) vibe = "neon";
    else if (DREAM_RE.test(hay)) vibe = "dream";

    if (vibe) document.body.dataset.vibe = vibe;
    else document.body.removeAttribute("data-vibe");
  }

  function clear() {
    document.body?.removeAttribute("data-vibe");
  }

  return { applyForSong, clear };
})();
window.ArtistFX = ArtistFX;

function showGuestMicPrompt() {
  let asked = false;
  try { asked = sessionStorage.getItem("ks_guest_mic_prompted") === "1"; } catch (_) {}
  if (asked) return;
  if (window.RemoteMicScorer?.isActive?.()) return;
  const el = document.getElementById("guest-mic-prompt");
  if (el) el.style.display = "block";
}
window.showGuestMicPrompt = showGuestMicPrompt;

function acceptGuestMicPrompt() {
  try { sessionStorage.setItem("ks_guest_mic_prompted", "1"); } catch (_) {}
  const el = document.getElementById("guest-mic-prompt");
  if (el) el.style.display = "none";
  switchGuestMainTab("playing");
  if (window.RemoteMicScorer?.toggle) {
    window.RemoteMicScorer.toggle();
  }
}

function dismissGuestMicPrompt() {
  try { sessionStorage.setItem("ks_guest_mic_prompted", "1"); } catch (_) {}
  const el = document.getElementById("guest-mic-prompt");
  if (el) el.style.display = "none";
}
