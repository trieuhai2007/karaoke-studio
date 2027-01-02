/* Personal Karaoke Local — Frontend Controller */
"use strict";

const audio = document.getElementById("audio-player");
const vocalAudio = document.getElementById("vocal-player");
const _audioEngine = () => window.KaraokeAudioEngine || null;
function _bufActive() {
  return Boolean(_audioEngine()?.isActive?.());
}
function _hasActiveAudio() {
  return _bufActive() || Boolean(audio.src);
}
function _clockTime() {
  if (_bufActive()) return _audioEngine().getCurrentTime();
  return Number(_getActiveAudioEl().currentTime) || 0;
}
function _clockDuration() {
  if (_bufActive()) return _audioEngine().getDuration();
  const el = _getActiveAudioEl();
  return Number.isFinite(el.duration) ? el.duration : 0;
}
function _clockPaused() {
  if (_bufActive()) return _audioEngine().isPaused();
  return Boolean(audio.paused);
}
function _clockEnded() {
  if (_bufActive()) return _audioEngine().isEnded();
  return Boolean(audio.ended);
}
function _clockRate() {
  if (_bufActive()) return _audioEngine().getPlaybackRate();
  return Number.isFinite(audio.playbackRate) ? audio.playbackRate : 1;
}
function _seekPlayback(targetSec) {
  const next = Math.max(0, Number(targetSec) || 0);
  if (_bufActive()) {
    _audioEngine().seek(next);
    return;
  }
  audio.currentTime = next;
  if (vocalAudio && vocalAudio.getAttribute("src") && vocalAudio.readyState >= 1 && !vocalAudio.seeking) {
    try { vocalAudio.currentTime = next; _lastVocalSeekMs = Date.now(); } catch (_) {}
  }
}
function _playPlayback() {
  if (_bufActive()) {
    _audioEngine().play();
    return;
  }
  audio.play().catch(() => {});
}
function _pausePlayback() {
  if (_bufActive()) {
    _audioEngine().pause();
    return;
  }
  audio.pause();
  if (vocalAudio) vocalAudio.pause();
}
const _bufClockAdapter = {
  get currentTime() { return _audioEngine()?.getCurrentTime?.() || 0; },
  get duration() { return _audioEngine()?.getDuration?.() || 0; },
  get paused() { return _audioEngine()?.isPaused?.() ?? true; },
  get ended() { return _audioEngine()?.isEnded?.() ?? false; },
  get playbackRate() { return _audioEngine()?.getPlaybackRate?.() || 1; },
  get seeking() { return false; },
  get readyState() { return _bufActive() ? 4 : 0; },
};
let _bufEngineConfigured = false;
function _ensureBufEngineConfigured() {
  const eng = _audioEngine();
  if (!eng || _bufEngineConfigured) return;
  _bufEngineConfigured = true;
  eng.configure({
    onPlay: () => {
      _setPlayButtonState(true);
      acquireWakeLock();
      if (lyricPlayer && lyricPlayer.resume) lyricPlayer.resume();
      window._wakeLyricLoop?.();
    },
    onPause: () => {
      _setPlayButtonState(false);
      releaseWakeLock();
      if (lyricPlayer && lyricPlayer.pause) lyricPlayer.pause();
      if (bgRender && bgRender.pause) bgRender.pause();
    },
    onSeeked: () => {
      _resetCrossfadeGain();
      applyAudioMix();
      window._wakeLyricLoop?.();
    },
    onTimeUpdate: () => {
      _handlePlaybackTimeUpdate();
    },
    onEnded: () => {
      _handlePlaybackEnded();
    },
  });
}
const amllContainer = document.getElementById("amll-container");
const emptyState = document.getElementById("empty-state");
const statusBanner = document.getElementById("status-banner");
const seekBar = document.getElementById("seek-bar");

let vocalLevel = 0;
let hasSeparateVocals = false;
let pitchSemitones = 0;

let currentSong = null;
let syncOffsetMs = 0;
let currentPanelMode = ""; // "library" | "queue"
let libraryCache = [];

let playQueue = [];
let activeJobs = new Set();
let activeAlignJobs = new Map(); // video_id -> tracker object for bottom-left progress widget
let manualTracker = null;
let sepCurrentEngine = "hybrid";
let sepMaxConcurrency = 2;

let lyricPlayer = null;
let bgRender = null;
let webglEnabled = true;
let romanEnabled = true;
let showRomanization = false; // Toggle: show romanized lyrics instead of original
let liteMode = false;
let currentExploreCategory = "trending";

// Audio Graph (Pitch Shift + Beat Reactive + Gain Mix)
let _audioCtx = null;
let _analyser = null;
let _pitchNode = null;
let _pitchRouted = false;
let _mainGain = null;
let _vocalGain = null;
let _freqData = null;
let _audioInitPromise = null;

let stageIdleTimer = null;

// ================= HELPERS =================

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtTime(sec) {
  const sTotal = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(sTotal / 60);
  const s = sTotal % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function fmtEta(s) {
  if (s == null || s < 0) return "Đang tính...";
  const sec = Math.ceil(s);
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  return m > 0 ? `~${m}p ${r}s` : `~${r}s`;
}

function showToast(msg) {
  const t = document.getElementById("toast");
  if (!t) return;
  const wasVisible = t.classList.contains("show");
  t.textContent = msg;
  t.classList.add("show");
  if (wasVisible && !liteMode) {
    t.classList.remove("toast-bump");
    void t.offsetWidth;
    t.classList.add("toast-bump");
  }
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.classList.remove("show", "toast-bump"); }, 2800);
}

// ================= WEB AUDIO: PITCH SHIFT & BEAT REACTIVE =================

async function initAudioGraph() {
  if (_bufActive()) return;
  if (_audioCtx) return;
  if (_audioInitPromise) return _audioInitPromise;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;

  _audioInitPromise = (async () => {
    try {
      _audioCtx = new Ctx();
      _analyser = _audioCtx.createAnalyser();
      _analyser.fftSize = 128;
      _freqData = new Uint8Array(_analyser.frequencyBinCount);

      const srcMain = _audioCtx.createMediaElementSource(audio);
      const srcVoc = vocalAudio ? _audioCtx.createMediaElementSource(vocalAudio) : null;
      _mainGain = _audioCtx.createGain();
      _vocalGain = _audioCtx.createGain();

      // Nối đường dẫn trực tiếp ĐỒNG BỘ trước khi tải AudioWorklet (tránh dồn buffer & speed-up trên Safari/WKWebView)
      srcMain.connect(_mainGain);
      if (srcVoc) srcVoc.connect(_vocalGain);
      _pitchRouted = false;
      _updatePitchRouting(true);
      _analyser.connect(_audioCtx.destination);
      // Giữ HTMLMediaElement.volume = 1 để trình duyệt không tạm dừng giải mã vocalAudio khi gain = 0
      audio.volume = 1;
      if (vocalAudio) vocalAudio.volume = 1;
      applyAudioMix(effectiveVocalLevel);
      if (_audioCtx.state === "suspended") {
        _audioCtx.resume().catch(() => {});
      }

      if (_audioCtx.audioWorklet) {
        try {
          await _audioCtx.audioWorklet.addModule("/static/pitch-worklet.js");
          _pitchNode = new AudioWorkletNode(_audioCtx, "pitch-shift-processor", {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
          });
          _pitchNode.connect(_analyser);
          applyPitchParam();
        } catch (err) {
          console.warn("[PitchWorklet fallback]", err);
        }
      }

      const _npThumbEl = document.getElementById("np-thumb");
      const _playBtnEl = document.getElementById("btn-play");
      let lastBeatTs = 0;
      let lastScaleVal = 1;
      const tickBeat = (now) => {
        if (!liteMode && _analyser && _freqData && !audio.paused) {
          if (now - lastBeatTs >= 33) {
            lastBeatTs = now;
            _analyser.getByteFrequencyData(_freqData);
            let sum = 0;
            const bins = Math.min(12, _freqData.length);
            for (let i = 0; i < bins; i++) sum += _freqData[i];
            const avg = sum / (bins * 255);
            const scale = 1 + Math.min(0.035, avg * 0.055);
            if (Math.abs(scale - lastScaleVal) > 0.002) {
              lastScaleVal = scale;
              // Direct transform on the 2 leaf elements avoids full-page CSS style recalc on <html> 30x/sec
              const tf = `scale(${scale.toFixed(4)})`;
              if (_npThumbEl) _npThumbEl.style.transform = tf;
              if (_playBtnEl && _playBtnEl.classList.contains("primary")) _playBtnEl.style.transform = tf;
            }
            window.AudioViz?.onAudioFrame(_freqData, now);
          }
        } else {
          if (lastScaleVal !== 1) {
            lastScaleVal = 1;
            if (_npThumbEl) _npThumbEl.style.transform = "";
            if (_playBtnEl) _playBtnEl.style.transform = "";
          }
          window.AudioViz?.onAudioFrame(null, now);
        }
        requestAnimationFrame(tickBeat);
      };
      requestAnimationFrame(tickBeat);
    } catch (e) {
      console.warn("[AudioGraph Error]", e);
    }
  })();

  return _audioInitPromise;
}

function _updatePitchRouting(force = false) {
  if (!_mainGain || !_analyser) return;
  const needPitch = Boolean(_pitchNode && pitchSemitones !== 0);
  if (!force && needPitch === _pitchRouted) return;
  try { _mainGain.disconnect(); } catch (_) {}
  try { if (_vocalGain) _vocalGain.disconnect(); } catch (_) {}
  const dest = needPitch ? _pitchNode : _analyser;
  _mainGain.connect(dest);
  if (_vocalGain) _vocalGain.connect(dest);
  _pitchRouted = needPitch;
}

function applyPitchParam() {
  const ratio = Math.pow(2, pitchSemitones / 12);
  if (_bufActive()) {
    _audioEngine().setPitchRatio(ratio);
    return;
  }
  if (_pitchNode && _audioCtx) {
    const param = _pitchNode.parameters.get("pitchRatio");
    if (param) param.setValueAtTime(ratio, _audioCtx.currentTime);
  }
  _updatePitchRouting(false);
}

let pitchSaveTimer = null;
let playbackTempo = 1.0;
let parsedVocalTimeline = []; // [{ startMs, endMs, firstWordMs }]
let libraryFavOnly = false;
let upNextFlashTimer = null;

function savePitchToServer() {
  if (!currentSong) return;
  currentSong.pitch = pitchSemitones;
  clearTimeout(pitchSaveTimer);
  pitchSaveTimer = setTimeout(() => {
    fetch(`/api/pitch/${encodeURIComponent(currentSong.video_id)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pitch: pitchSemitones }),
    }).catch(() => {});
  }, 400);
}

function adjustPitch(delta) {
  setPitch(pitchSemitones + delta, true);
}

function setPitch(semi, persist = true) {
  const prevPitch = pitchSemitones;
  pitchSemitones = Math.max(-6, Math.min(6, Math.round(Number(semi) || 0)));
  const nextTxt = pitchSemitones > 0 ? `+${pitchSemitones}` : `${pitchSemitones}`;
  const lbl = document.getElementById("pitch-label");
  const btnVal = document.getElementById("tone-btn-val");
  if (lbl) {
    if (window.fxNumBlurPop && prevPitch !== pitchSemitones) window.fxNumBlurPop(lbl, nextTxt);
    else lbl.textContent = nextTxt;
  }
  if (btnVal) {
    if (window.fxNumBlurPop && prevPitch !== pitchSemitones) window.fxNumBlurPop(btnVal, nextTxt);
    else btnVal.textContent = nextTxt;
  }
  const popOpen = document.getElementById("tone-popover-wrap")?.classList.contains("open");
  document.getElementById("btn-tone-toggle")?.classList.toggle("active", pitchSemitones !== 0 || Boolean(popOpen));
  applyPitchParam();
  const canUseBuf = Boolean(_audioEngine()?.isSupported?.() && !_audioCtx && !liteMode);
  if (pitchSemitones !== 0 && !_bufActive() && !canUseBuf) {
    if (!_audioCtx) initAudioGraph();
    else if (_audioCtx.state === "suspended") _audioCtx.resume().catch(() => {});
  }
  if (persist) savePitchToServer();
}

function resetPitch() {
  setPitch(0, true);
}

function applyPlaybackRate() {
  const rate = Math.max(0.85, Math.min(1.15, Math.round(playbackTempo * 100) / 100));
  playbackTempo = rate;
  if (_bufActive()) {
    _audioEngine().setRate(rate);
  }
  audio.preservesPitch = true;
  audio.webkitPreservesPitch = true;
  audio.playbackRate = rate;
  if (vocalAudio) {
    vocalAudio.preservesPitch = true;
    vocalAudio.webkitPreservesPitch = true;
    vocalAudio.playbackRate = rate;
  }
  const sel = document.getElementById("tempo-select");
  if (sel) sel.value = rate.toFixed(2);
}

function setTempoFromSelect(val) {
  const parsed = parseFloat(val);
  if (Number.isNaN(parsed)) return;
  playbackTempo = Math.max(0.85, Math.min(1.15, Math.round(parsed * 100) / 100));
  applyPlaybackRate();
  showToast(`⏩ Tốc độ: ${playbackTempo.toFixed(2)}x`);
}

function adjustTempo(delta) {
  playbackTempo = Math.max(0.85, Math.min(1.15, Math.round((playbackTempo + delta) * 100) / 100));
  applyPlaybackRate();
  showToast(`⏩ Tốc độ: ${playbackTempo.toFixed(2)}x`);
}

function resetTempo() {
  playbackTempo = 1.0;
  applyPlaybackRate();
}

const FONT_SIZE_MAP = {
  sm: "clamp(18px, 2.3vw, 28px)",
  md: "clamp(24px, 3.2vw, 40px)",
  lg: "clamp(32px, 4.3vw, 56px)",
  tv: "clamp(36px, min(5.2vw, 7.2vh), 74px)",
};

let _currentFontSizeKey = "md";
let _lastTvFocusKey = "";

let _lastTvFocusCheckMs = 0;

function _applyTv5LineFocusClasses(force = false) {
  const tvFocus = document.body.classList.contains("lyric-tv-focus");
  if (!tvFocus && _lastTvFocusKey === "off" && !force) return;
  const nowMs = performance.now();
  if (!force && nowMs - _lastTvFocusCheckMs < 110) return;
  _lastTvFocusCheckMs = nowMs;

  const rootEl = lyricPlayer?.getElement ? lyricPlayer.getElement() : amllContainer;
  if (!rootEl) return;
  const wrappers = rootEl.querySelectorAll(".FmKaba_lyricLineWrapper:not(.FmKaba_bottomLineWrapper)");
  if (!wrappers.length) return;

  if (!tvFocus) {
    if (_lastTvFocusKey !== "off" || force) {
      wrappers.forEach((w) => w.removeAttribute("data-tv-dist"));
      _lastTvFocusKey = "off";
    }
    return;
  }

  // Tìm dòng đang hát (ưu tiên .FmKaba_gradientMask do AMLL gắn, fallback theo mốc thời gian)
  let activeIdx = -1;
  for (let i = 0; i < wrappers.length; i++) {
    if (wrappers[i].querySelector(".FmKaba_gradientMask")) {
      activeIdx = i;
      break;
    }
  }
  if (activeIdx < 0 && Array.isArray(window._lastAmllLines) && window._lastAmllLines.length) {
    const ms = Math.max(0, Math.round(_clockTime() * 1000 + syncOffsetMs));
    let best = 0;
    for (let i = 0; i < window._lastAmllLines.length; i++) {
      if ((window._lastAmllLines[i]?.startTime || 0) <= ms + 250) best = i;
      else break;
    }
    activeIdx = Math.min(wrappers.length - 1, Math.max(0, best));
  }
  if (activeIdx < 0) activeIdx = 0;

  const sig = `${activeIdx}:${wrappers.length}`;
  if (!force && sig === _lastTvFocusKey) return;
  _lastTvFocusKey = sig;

  // Giữ hiển thị đúng 5 dòng xung quanh line đang hát: 2 dòng trên + line đang hát + 2 dòng dưới
  for (let i = 0; i < wrappers.length; i++) {
    const d = Math.abs(i - activeIdx);
    const val = d === 0 ? "0" : d === 1 ? "1" : d === 2 ? "2" : "far";
    if (wrappers[i].getAttribute("data-tv-dist") !== val) {
      wrappers[i].setAttribute("data-tv-dist", val);
    }
  }
}

function setLyricFontSize(sizeKey) {
  const key = FONT_SIZE_MAP[sizeKey] ? sizeKey : "md";
  _currentFontSizeKey = key;
  const cssVal = FONT_SIZE_MAP[key];
  // AMLL v2 đọc biến --amll-lp-font-size (không phải --amll-lyric-player-font-size!)
  amllContainer.style.setProperty("--amll-lp-font-size", cssVal);
  amllContainer.style.setProperty("--amll-lyric-player-font-size", cssVal);
  const lpEl = lyricPlayer?.getElement ? lyricPlayer.getElement() : null;
  if (lpEl) {
    lpEl.style.setProperty("--amll-lp-font-size", cssVal);
  }

  const sel = document.getElementById("font-size-select");
  if (sel) sel.value = key;
  try { localStorage.setItem("karaoke_font_size", key); } catch (_) {}

  const isTvFocus = key === "tv" || document.body.classList.contains("ui-tv");
  document.body.classList.toggle("lyric-tv-focus", isTvFocus);

  try {
    if (lyricPlayer) {
      if (lyricPlayer.setAlignAnchor) lyricPlayer.setAlignAnchor(isTvFocus ? "center" : "top");
      if (lyricPlayer.setAlignPosition) lyricPlayer.setAlignPosition(isTvFocus ? 0.45 : 0.35);
      requestAnimationFrame(() => {
        try {
          if (lyricPlayer.rebuildLyricView) lyricPlayer.rebuildLyricView(lyricPlayer.getCurrentTime ? lyricPlayer.getCurrentTime() : 0);
          if (lyricPlayer.calcLayout) lyricPlayer.calcLayout();
          _applyTv5LineFocusClasses(true);
        } catch (_) {}
      });
    }
  } catch (_) {}
}

function toggleShowRomanization(enabled) {
  showRomanization = Boolean(enabled);
  try { localStorage.setItem("karaoke_show_romanization", showRomanization ? "1" : "0"); } catch (_) {}
  const statusEl = document.getElementById("menu-roman-status");
  if (statusEl) statusEl.textContent = showRomanization ? "Phiên âm to" : "Gốc to";
  // Re-apply lyrics with new setting if a song is playing
  if (currentSong && lyricPlayer) {
    applyLyricsToPlayer(currentSong);
  }
}

function initShowRomanizationFromStorage() {
  try {
    const saved = localStorage.getItem("karaoke_show_romanization");
    if (saved !== null) {
      showRomanization = saved === "1";
      const chk = document.getElementById("menu-show-roman");
      if (chk) chk.checked = showRomanization;
      const statusEl = document.getElementById("menu-roman-status");
      if (statusEl) statusEl.textContent = showRomanization ? "Phiên âm to" : "Gốc to";
    }
  } catch (_) {}
}

const _META_LINE_RE = /^(?:(?:sáng tác|nhạc sĩ|tác giả|trình bày|ca sĩ|lyricist|composer|producer|arranger|arranged by|written by|performed by|music by|vocal|lyrics)\s*[:：\-]|[\[(（]?\s*(?:intro|music|instrumental|interlude|outro|nhạc dạo|giang tấu)\s*[\])）]?)$/i;

function _hasSingableText(str) {
  const clean = String(str || "").trim();
  if (!clean) return false;
  return /[\p{L}\p{N}]/u.test(clean);
}

function buildVocalTimeline(parsedLines) {
  const timeline = [];
  for (const line of parsedLines || []) {
    if (!line || line.endTime >= 999999) continue;
    const words = line.words || [];
    const fullText = words.map(w => w.word || "").join("").trim();
    if (!_hasSingableText(fullText) || _META_LINE_RE.test(fullText)) continue;

    // Tìm mốc thời gian của TỪ ĐẦU TIÊN thực sự có chữ (bỏ qua khoảng trắng / ký hiệu)
    let firstWordMs = null;
    for (const w of words) {
      if (_hasSingableText(w.word) && Number.isFinite(Number(w.startTime))) {
        const t = Math.max(0, Number(w.startTime));
        if (firstWordMs === null || t < firstWordMs) firstWordMs = t;
      }
    }
    if (firstWordMs === null) {
      firstWordMs = Math.max(0, Number(line.startTime) || 0);
    }
    const endMs = Math.max(firstWordMs, Number(line.endTime) || firstWordMs);
    timeline.push({ startMs: firstWordMs, endMs, firstWordMs });
  }
  timeline.sort((a, b) => a.firstWordMs - b.firstWordMs);
  return timeline;
}

function getActiveSkipTarget() {
  if (!currentSong || !parsedVocalTimeline.length) return null;
  const nowSec = _clockTime();

  // 1. Nhạc dạo đầu (Intro): nhảy tới đúng 3 giây trước từ đầu tiên của bài hát
  const firstWordSec = (parsedVocalTimeline[0].firstWordMs - syncOffsetMs) / 1000;
  const introTargetSec = Math.max(0, firstWordSec - 3.0);
  if (firstWordSec >= 4.5 && nowSec < introTargetSec - 0.5) {
    return {
      kind: "intro",
      targetSec: introTargetSec,
      vocalSec: firstWordSec,
      label: `⏭ Bỏ qua nhạc dạo (vào lời ${fmtTime(firstWordSec)})`,
    };
  }

  // 2. Đoạn giang tấu giữa bài (>= 12 giây không có lời): nhảy tới 3 giây trước từ tiếp theo
  let maxPrevEndSec = (parsedVocalTimeline[0].endMs - syncOffsetMs) / 1000;
  for (let i = 1; i < parsedVocalTimeline.length; i++) {
    const nextWordSec = (parsedVocalTimeline[i].firstWordMs - syncOffsetMs) / 1000;
    const gapSec = nextWordSec - maxPrevEndSec;
    const nextTargetSec = Math.max(0, nextWordSec - 3.0);
    if (gapSec >= 12.0 && nowSec >= maxPrevEndSec + 1.0 && nowSec < nextTargetSec - 0.8) {
      return {
        kind: "interlude",
        targetSec: nextTargetSec,
        vocalSec: nextWordSec,
        label: `⏭ Bỏ qua nhạc dạo (vào lời ${fmtTime(nextWordSec)})`,
      };
    }
    const curEndSec = (parsedVocalTimeline[i].endMs - syncOffsetMs) / 1000;
    if (curEndSec > maxPrevEndSec) maxPrevEndSec = curEndSec;
  }

  return null;
}

function updateSkipIntroButton() {
  const btn = document.getElementById("skip-intro-btn");
  if (!btn) return;
  const target = getActiveSkipTarget();
  if (target) {
    btn.textContent = target.label;
    btn.title = `Nhảy tới ${fmtTime(target.targetSec)} (trước câu hát 3 giây) • Phím S`;
    btn.classList.add("visible");
  } else {
    btn.classList.remove("visible");
  }
}

function skipIntroNow() {
  const target = getActiveSkipTarget();
  if (!target) return;
  _seekPlayback(target.targetSec);
  if (lyricPlayer) {
    const ms = Math.max(0, Math.round(target.targetSec * 1000 + syncOffsetMs));
    lyricPlayer.setCurrentTime(ms, true);
  }
  if (_clockPaused()) _playPlayback();
  updateSkipIntroButton();
  showToast(
    target.kind === "intro"
      ? `⏭ Đã nhảy tới ${fmtTime(target.targetSec)} (còn 3s vào lời)!`
      : `⏭ Đã bỏ qua nhạc dạo (còn 3s vào lời)!`
  );
}

function renderUpNextBannerContent(label, title, artist, thumb) {
  const el = document.getElementById("up-next-banner");
  if (!el) return;
  el.innerHTML = `
    ${thumb ? `<img src="${escapeHtml(thumb)}" alt="" onerror="this.style.display='none'" />` : ""}
    <div style="min-width:0;">
      <div style="font-size:11px;color:#ffb4be;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;">${escapeHtml(label)}</div>
      <div class="song-title">${escapeHtml(title)}</div>
      <div class="song-sub">${escapeHtml(artist || "YouTube Music")}</div>
    </div>
  `;
  el.classList.add("visible");
}

function flashUpNextBanner(label, title, artist, thumb) {
  renderUpNextBannerContent(label, title, artist, thumb);
  clearTimeout(upNextFlashTimer);
  upNextFlashTimer = setTimeout(() => {
    upNextFlashTimer = null;
    updateUpNextBanner();
  }, 4500);
}

function updateUpNextBanner() {
  if (upNextFlashTimer) return;
  const el = document.getElementById("up-next-banner");
  if (!el) return;
  const nextReady = playQueue.find(i => i.status === "ready" && i.data);
  const dur = _clockDuration();
  const remaining = dur > 0 ? (dur - _clockTime()) : Infinity;
  if (currentSong && nextReady && remaining <= 20 && remaining > 0.5) {
    const sub = nextReady.requested_by
      ? `${nextReady.artist || ""} • 👤 ${nextReady.requested_by}`.replace(/^\s*•\s*/, "")
      : nextReady.artist;
    renderUpNextBannerContent("⏭ Bài tiếp theo", nextReady.title, sub, nextReady.thumbnail);
  } else {
    el.classList.remove("visible");
  }
}

// ================= VOCAL COUNTDOWN 3 - 2 - 1 =================

let _lastCountdownStep = 0;

function getVocalCountdownStep() {
  if (!currentSong || !parsedVocalTimeline.length) return 0;
  const nowSec = Number(_getActiveAudioEl().currentTime) || 0;

  // 1. Trước từ đầu tiên của bài (Intro >= 3.5s)
  const firstWordSec = (parsedVocalTimeline[0].firstWordMs - syncOffsetMs) / 1000;
  if (firstWordSec >= 3.5) {
    const rem = firstWordSec - nowSec;
    if (rem > 0.05 && rem <= 3.15) {
      return Math.min(3, Math.max(1, Math.ceil(rem)));
    }
  }

  // 2. Sau đoạn giang tấu dài (>= 8s không có lời)
  let maxPrevEndSec = (parsedVocalTimeline[0].endMs - syncOffsetMs) / 1000;
  for (let i = 1; i < parsedVocalTimeline.length; i++) {
    const nextWordSec = (parsedVocalTimeline[i].firstWordMs - syncOffsetMs) / 1000;
    const gapSec = nextWordSec - maxPrevEndSec;
    if (gapSec >= 8.0) {
      const rem = nextWordSec - nowSec;
      if (rem > 0.05 && rem <= 3.15) {
        return Math.min(3, Math.max(1, Math.ceil(rem)));
      }
    }
    const curEndSec = (parsedVocalTimeline[i].endMs - syncOffsetMs) / 1000;
    if (curEndSec > maxPrevEndSec) maxPrevEndSec = curEndSec;
  }

  return 0;
}

function updateVocalCountdown(force = false) {
  const el = document.getElementById("vocal-countdown");
  if (!el) return;
  const step = getVocalCountdownStep();
  if (!force && step === _lastCountdownStep) return;
  _lastCountdownStep = step;

  if (step <= 0) {
    el.classList.remove("visible");
    return;
  }

  el.classList.add("visible");
  el.querySelectorAll(".cd-dot").forEach((dot) => {
    const dStep = Number(dot.dataset.step || 0);
    dot.classList.toggle("lit", dStep <= step);
    dot.classList.toggle("pulse", dStep === step);
  });

  const numEl = document.getElementById("cd-num");
  if (numEl) {
    numEl.textContent = String(step);
    numEl.classList.remove("tick");
    void numEl.offsetWidth;
    numEl.classList.add("tick");
  }
}

// ================= VOCAL MIX, POPOVER & HOLD-TO-GUIDE =================

let guideVocalActive = false;
let effectiveVocalLevel = 0;
let _guideAnimRaf = null;
const GUIDE_TARGET_LEVEL = 0.68;

let crossfadeEnabled = true;
try {
  if (localStorage.getItem("karaoke_crossfade_v1") === "0") crossfadeEnabled = false;
} catch (_) {}
let _crossfadeGain = 1.0;
let _crossfadeFadeInRaf = null;
let _pendingCrossfadeIn = false;

function _syncCrossfadeBtnUI() {
  const btn = document.getElementById("btn-crossfade");
  if (!btn) return;
  btn.classList.toggle("active", crossfadeEnabled);
  btn.textContent = `🌊 Chuyển bài êm (Crossfade): ${crossfadeEnabled ? "Bật" : "Tắt"}`;
}

function toggleCrossfade() {
  crossfadeEnabled = !crossfadeEnabled;
  try { localStorage.setItem("karaoke_crossfade_v1", crossfadeEnabled ? "1" : "0"); } catch (_) {}
  _crossfadeGain = 1.0;
  applyAudioMix();
  _syncCrossfadeBtnUI();
  showToast(crossfadeEnabled ? "🌊 Đã bật Chuyển bài êm (Crossfade 2.5s)" : "🌊 Đã tắt Crossfade");
}

function _resetCrossfadeGain() {
  if (_crossfadeFadeInRaf) {
    cancelAnimationFrame(_crossfadeFadeInRaf);
    _crossfadeFadeInRaf = null;
  }
  _crossfadeGain = 1.0;
}

function _startCrossfadeIn(durationMs = 350) {
  _resetCrossfadeGain();
  _crossfadeGain = 0.25;
  applyAudioMix();
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / durationMs);
    // Equal-power fade-in curve (nhanh, không gây cảm giác trễ tiếng đầu bài)
    _crossfadeGain = Math.max(0.25, Math.sin(p * Math.PI * 0.5));
    applyAudioMix();
    if (p < 1 && !_clockPaused()) {
      _crossfadeFadeInRaf = requestAnimationFrame(step);
    } else {
      _crossfadeGain = 1.0;
      _crossfadeFadeInRaf = null;
      applyAudioMix();
    }
  };
  _crossfadeFadeInRaf = requestAnimationFrame(step);
}

function applyAudioMix(levelOverride = null) {
  const lvl = Math.max(0, Math.min(1, levelOverride !== null ? levelOverride : effectiveVocalLevel));
  const cf = Math.max(0, Math.min(1, _crossfadeGain));
  const mainVol = (hasSeparateVocals ? 1 : Math.max(0, 1 - lvl)) * cf;
  const vocVol = lvl * cf;

  if (_bufActive()) {
    _audioEngine().setMix(mainVol, vocVol);
    return;
  }
  if (_mainGain && _vocalGain && _audioCtx) {
    const now = _audioCtx.currentTime;
    _mainGain.gain.setTargetAtTime(mainVol, now, 0.015);
    _vocalGain.gain.setTargetAtTime(vocVol, now, 0.015);
    audio.volume = 1;
    if (vocalAudio) vocalAudio.volume = 1;
  } else {
    audio.volume = mainVol;
    // Giữ vocalAudio.volume >= 0.0001 (-80dB, không nghe thấy) khi đang nạp track để trình duyệt không ngủ đông bộ giải mã gây trễ giọng!
    if (vocalAudio) vocalAudio.volume = (vocVol === 0 && vocalAudio.getAttribute("src")) ? 0.0001 : vocVol;
  }
}

function _animateVocalMixTo(targetLevel, durationMs) {
  cancelAnimationFrame(_guideAnimRaf);
  const startLevel = effectiveVocalLevel;
  const startTime = performance.now();
  const dur = Math.max(30, durationMs);
  const tick = (now) => {
    const p = Math.min(1, (now - startTime) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    effectiveVocalLevel = startLevel + (targetLevel - startLevel) * eased;
    applyAudioMix(effectiveVocalLevel);
    if (p < 1) {
      _guideAnimRaf = requestAnimationFrame(tick);
    } else {
      effectiveVocalLevel = targetLevel;
      applyAudioMix(effectiveVocalLevel);
      _guideAnimRaf = null;
    }
  };
  _guideAnimRaf = requestAnimationFrame(tick);
}

let _vocalPreloadTimer = null;
let _guideAutoStopTimer = null;
let _guideTickTimer = null;
let _guideWaitSafetyTimer = null;
let _guideReadyCleanup = null;

function _cancelGuideReadyWait() {
  clearTimeout(_guideWaitSafetyTimer);
  _guideWaitSafetyTimer = null;
  if (typeof _guideReadyCleanup === "function") {
    try { _guideReadyCleanup(); } catch (_) {}
  }
  _guideReadyCleanup = null;
}

function _scheduleVocalPreload(song, guideUrl) {
  clearTimeout(_vocalPreloadTimer);
  _vocalPreloadTimer = null;
  if (!song || !guideUrl || !vocalAudio || liteMode) return;
  const vid = song.video_id;
  // Chờ 0.8s (Cloud Edge cache) sau khi phát nhạc mới âm thầm đệm trước vocals.mp3:
  // - Lướt qua bài rất nhanh (<0.8s) vẫn không tốn băng thông
  // - Kéo vocal / bấm Nhắc giọng gần như tức thì!
  _vocalPreloadTimer = setTimeout(() => {
    _vocalPreloadTimer = null;
    if (!currentSong || currentSong.video_id !== vid) return;
    if (vocalAudio.getAttribute("src")) return;
    vocalAudio.preload = "auto";
    vocalAudio.src = guideUrl;
    const onMeta = () => {
      if (!currentSong || currentSong.video_id !== vid) return;
      const t = Math.max(0, audio.currentTime || 0);
      if (t > 0.25 && vocalAudio.readyState >= 1) {
        try { vocalAudio.currentTime = t; } catch (_) {}
      }
      if (!audio.paused && vocalAudio.paused) {
        vocalAudio.play().catch(() => {});
      }
    };
    vocalAudio.addEventListener("loadedmetadata", onMeta, { once: true });
    vocalAudio.load();
  }, 800);
}

let _dualStartWaitCleanup = null;

function _cancelDualStartWait() {
  if (typeof _dualStartWaitCleanup === "function") {
    try { _dualStartWaitCleanup(); } catch (_) {}
  }
  _dualStartWaitCleanup = null;
}

function _startDualAudioTogether(vid) {
  _cancelDualStartWait();
  if (!vocalAudio || !vocalAudio.getAttribute("src")) {
    audio.play().catch(() => {});
    return;
  }
  const launch = () => {
    if (!currentSong || currentSong.video_id !== vid) return;
    try { vocalAudio.currentTime = 0; } catch (_) {}
    audio.play().catch(() => {});
    vocalAudio.play().catch(() => {});
  };
  if (audio.readyState >= 3 && vocalAudio.readyState >= 3) {
    launch();
    return;
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(safety);
    audio.removeEventListener("canplay", check);
    vocalAudio.removeEventListener("canplay", check);
    _dualStartWaitCleanup = null;
    launch();
  };
  const check = () => {
    if (audio.readyState >= 3 && vocalAudio.readyState >= 3) finish();
  };
  const safety = setTimeout(finish, 2500);
  _dualStartWaitCleanup = () => {
    done = true;
    clearTimeout(safety);
    audio.removeEventListener("canplay", check);
    vocalAudio.removeEventListener("canplay", check);
  };
  audio.addEventListener("canplay", check);
  vocalAudio.addEventListener("canplay", check);
}

function _ensureVocalTrackActive() {
  if (!currentSong) return false;
  if (_bufActive()) {
    return Boolean(_audioEngine().hasGuide());
  }
  if (!vocalAudio) return false;
  clearTimeout(_vocalPreloadTimer);
  _vocalPreloadTimer = null;
  if (_audioCtx && _audioCtx.state === "suspended") {
    _audioCtx.resume().catch(() => {});
  }

  const syncAndPlay = () => {
    const targetTime = Math.max(0, audio.currentTime || 0);
    if (vocalAudio.readyState >= 1 && !vocalAudio.seeking && Math.abs((vocalAudio.currentTime || 0) - targetTime) > 0.12) {
      try { vocalAudio.currentTime = targetTime; } catch (_) {}
    }
    if (!audio.paused && vocalAudio.paused) {
      vocalAudio.play().catch(() => {});
    }
  };

  if (!vocalAudio.getAttribute("src")) {
    const fallbackUrl = currentSong.vocals_url || currentSong.original_url || "";
    if (!fallbackUrl) return false;
    vocalAudio.preload = "auto";
    vocalAudio.src = fallbackUrl;
    vocalAudio.addEventListener("loadedmetadata", syncAndPlay, { once: true });
    vocalAudio.addEventListener("canplay", syncAndPlay, { once: true });
    vocalAudio.load();
  } else {
    syncAndPlay();
  }
  return true;
}

function triggerGuideVocal3s() {
  if (!currentSong) {
    showToast("ℹ️ Hãy chọn 1 bài hát trước khi dùng Nhắc giọng.");
    return;
  }
  if (guideVocalActive) {
    stopGuideVocal();
    return;
  }
  startGuideVocal(3000);
}

function startGuideVocal(durationMs = 3000) {
  if (!currentSong) return;
  if (!_ensureVocalTrackActive()) {
    showToast("⚠️ Bài này chưa có track giọng gốc để nhắc lời.");
    return;
  }
  _cancelGuideReadyWait();
  clearTimeout(_guideAutoStopTimer);
  clearInterval(_guideTickTimer);
  guideVocalActive = true;
  const btn = document.getElementById("btn-guide-vocal");
  btn?.classList.add("guiding");

  const beginAudibleGuide = () => {
    _cancelGuideReadyWait();
    if (!guideVocalActive || !currentSong) return;

    const fadeInAndCountdown = () => {
      if (!guideVocalActive || !currentSong) return;
      if (!_bufActive() && !audio.paused && vocalAudio.paused) {
        vocalAudio.play().catch(() => {});
      }
      // Với Official Instrumental (dùng original.mp3), chuyển mượt 100% sang bản gốc để không bị dội pha (comb-filter)
      const target = hasSeparateVocals ? Math.max(vocalLevel, GUIDE_TARGET_LEVEL) : 1.0;
      _animateVocalMixTo(target, 140);

      if (durationMs > 0) {
        let rem = Math.max(1, Math.ceil(durationMs / 1000));
        if (btn) btn.textContent = String(rem);
        clearInterval(_guideTickTimer);
        clearTimeout(_guideAutoStopTimer);
        _guideTickTimer = setInterval(() => {
          rem -= 1;
          if (rem > 0 && btn && guideVocalActive) {
            btn.textContent = String(rem);
          }
        }, 1000);
        _guideAutoStopTimer = setTimeout(() => {
          stopGuideVocal();
        }, durationMs);
      }
    };

    if (_bufActive()) {
      fadeInAndCountdown();
      return;
    }

    // Chỉ seek lại vocalAudio khi thực sự lệch xa (> 0.25s) hoặc đang seeking — tránh giựt tiếng vô ích!
    const targetTime = Math.max(0, audio.currentTime || 0);
    const curDrift = Math.abs((vocalAudio.currentTime || 0) - targetTime);
    if (vocalAudio.readyState >= 1 && (vocalAudio.seeking || curDrift > 0.25)) {
      if (!vocalAudio.seeking) {
        try {
          vocalAudio.currentTime = targetTime;
          _lastVocalSeekMs = Date.now();
        } catch (_) {}
      }
      let finished = false;
      const doneSeek = () => {
        if (finished) return;
        finished = true;
        clearTimeout(seekGuard);
        vocalAudio.removeEventListener("seeked", doneSeek);
        fadeInAndCountdown();
      };
      const seekGuard = setTimeout(doneSeek, 450);
      vocalAudio.addEventListener("seeked", doneSeek, { once: true });
      return;
    }
    fadeInAndCountdown();
  };

  // Nếu AudioBufferSourceNode đang hoạt động thì stem guide đã đồng bộ 0.000ms sẵn trong RAM!
  if (_bufActive()) {
    beginAudibleGuide();
    return;
  }

  // Kiểm tra xem vocalAudio đã đệm sẵn ở vị trí hiện tại chưa
  const driftNow = Math.abs((vocalAudio.currentTime || 0) - (audio.currentTime || 0));
  const isReadyNow =
    Boolean(vocalAudio.getAttribute("src")) &&
    vocalAudio.readyState >= 2 &&
    !vocalAudio.seeking &&
    driftNow <= 0.25 &&
    (audio.paused || !vocalAudio.paused);

  if (isReadyNow || audio.paused) {
    beginAudibleGuide();
    return;
  }

  // Nếu vẫn đang tải/đệm từ mạng: giữ nguyên nhạc nền, hiện trạng thái chờ, và CHỈ bắt đầu đếm 3s khi giọng thực sự phát!
  if (btn) btn.textContent = "⏳ Đang đệm giọng...";
  const onReady = () => {
    if (!guideVocalActive) return;
    if (vocalAudio.seeking) return;
    if (vocalAudio.readyState >= 3 || (!vocalAudio.paused && vocalAudio.readyState >= 2)) {
      beginAudibleGuide();
    }
  };
  vocalAudio.addEventListener("playing", onReady);
  vocalAudio.addEventListener("canplay", onReady);
  vocalAudio.addEventListener("seeked", onReady);
  _guideReadyCleanup = () => {
    vocalAudio.removeEventListener("playing", onReady);
    vocalAudio.removeEventListener("canplay", onReady);
    vocalAudio.removeEventListener("seeked", onReady);
  };
  _guideWaitSafetyTimer = setTimeout(() => {
    if (guideVocalActive) {
      if (vocalAudio.readyState >= 2) {
        beginAudibleGuide();
      } else {
        stopGuideVocal();
        showToast("⚠️ Mạng đang chậm, track giọng chưa kịp đệm — thử bấm lại nhé!");
      }
    }
  }, 6000);
}

function stopGuideVocal() {
  _cancelGuideReadyWait();
  clearTimeout(_guideAutoStopTimer);
  clearInterval(_guideTickTimer);
  _guideAutoStopTimer = null;
  _guideTickTimer = null;
  const btn = document.getElementById("btn-guide-vocal");
  if (btn) {
    const wasGuiding = btn.classList.contains("guiding");
    btn.classList.remove("guiding");
    if (wasGuiding && !liteMode) {
      btn.classList.remove("guiding-exit");
      void btn.offsetWidth;
      btn.classList.add("guiding-exit");
      clearTimeout(btn._exitTimer);
      btn._exitTimer = setTimeout(() => btn.classList.remove("guiding-exit"), 380);
    }
    btn.textContent = "✨ Nhắc giọng";
  }
  if (!guideVocalActive) return;
  guideVocalActive = false;
  if (!rapAssistState?.activeId) {
    _animateVocalMixTo(vocalLevel, 240);
  }
}

let guideVocalMuted = false;

function toggleGuideVocalMute() {
  if (!currentSong) {
    showToast("ℹ️ Hãy chọn 1 bài hát trước.");
    return;
  }
  if (!guideVocalActive) {
    // Nếu chưa bật guide vocal, bật nó lên (mặc định không mute)
    guideVocalMuted = false;
    triggerGuideVocal3s();
    return;
  }
  // Đang bật guide vocal -> toggle mute
  guideVocalMuted = !guideVocalMuted;
  const target = guideVocalMuted ? 0 : (hasSeparateVocals ? Math.max(vocalLevel, GUIDE_TARGET_LEVEL) : 1.0);
  _animateVocalMixTo(target, 140);
  const btn = document.getElementById("btn-guide-vocal");
  if (btn) {
    btn.textContent = guideVocalMuted ? "🔇 Đã tắt nhắc" : `🎤 Đang nhắc...`;
    btn.classList.toggle("muted", guideVocalMuted);
  }
  showToast(guideVocalMuted ? "🔇 Đã tắt tiếng nhắc giọng" : "🔊 Đã bật tiếng nhắc giọng");
}

function toggleVocalPopover(e) {
  if (e) e.stopPropagation();
  const wrap = document.getElementById("vocal-popover-wrap");
  const opened = wrap?.classList.toggle("open");
  document.getElementById("btn-vocal-toggle")?.classList.toggle("active", Boolean(opened) || vocalLevel > 0);
}

function closeVocalPopover() {
  document.getElementById("vocal-popover-wrap")?.classList.remove("open");
  document.getElementById("btn-vocal-toggle")?.classList.toggle("active", vocalLevel > 0);
}

let _vocalMixWaitCleanup = null;

function _cancelVocalMixWait() {
  if (typeof _vocalMixWaitCleanup === "function") {
    try { _vocalMixWaitCleanup(); } catch (_) {}
  }
  _vocalMixWaitCleanup = null;
}

function _whenVocalSyncedReady(onReady) {
  _cancelVocalMixWait();
  if (_bufActive()) {
    if (_audioEngine().hasGuide()) onReady();
    return;
  }
  if (!vocalAudio || !currentSong) return;
  const targetNow = Math.max(0, audio.currentTime || 0);
  const driftNow = Math.abs((vocalAudio.currentTime || 0) - targetNow);
  if (
    Boolean(vocalAudio.getAttribute("src")) &&
    vocalAudio.readyState >= 3 &&
    !vocalAudio.seeking &&
    driftNow <= 0.10 &&
    (audio.paused || !vocalAudio.paused)
  ) {
    onReady();
    return;
  }

  let done = false;
  const safety = setTimeout(() => finish(), 4000);
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(safety);
    vocalAudio.removeEventListener("canplay", check);
    vocalAudio.removeEventListener("seeked", check);
    vocalAudio.removeEventListener("playing", check);
    _vocalMixWaitCleanup = null;
    if (!currentSong || vocalLevel <= 0) return;
    const t = Math.max(0, audio.currentTime || 0);
    if (vocalAudio.readyState >= 1 && !vocalAudio.seeking && Math.abs((vocalAudio.currentTime || 0) - t) > 0.08) {
      _seekVocalToAudio(t);
    }
    if (!audio.paused && vocalAudio.paused) {
      vocalAudio.play().catch(() => {});
    }
    onReady();
  };
  const check = () => {
    if (vocalAudio.seeking || vocalAudio.readyState < 3) return;
    if (!audio.paused && vocalAudio.paused) {
      const t = Math.max(0, audio.currentTime || 0);
      if (Math.abs((vocalAudio.currentTime || 0) - t) > 0.08) {
        _seekVocalToAudio(t);
        return;
      }
      vocalAudio.play().catch(() => {});
      return;
    }
    finish();
  };
  _vocalMixWaitCleanup = () => {
    done = true;
    clearTimeout(safety);
    vocalAudio.removeEventListener("canplay", check);
    vocalAudio.removeEventListener("seeked", check);
    vocalAudio.removeEventListener("playing", check);
  };
  vocalAudio.addEventListener("canplay", check);
  vocalAudio.addEventListener("seeked", check);
  vocalAudio.addEventListener("playing", check);
}

function setVocalLevel(val) {
  let num = Number(val);
  if (!Number.isFinite(num)) num = 0;
  // Bảo vệ chống nhầm thang 0..1 (vd 0.75 -> 75% thay vì 1%)
  if (num > 0 && num < 1) num = num * 100;
  vocalLevel = Math.max(0, Math.min(1, num / 100));
  const pct = Math.round(vocalLevel * 100);
  const pctEl = document.getElementById("vocal-pct");
  const btnPctEl = document.getElementById("vocal-btn-pct");
  const sliderEl = document.getElementById("vocal-slider");
  const toggleBtn = document.getElementById("btn-vocal-toggle");
  if (pctEl) pctEl.textContent = `${pct}%`;
  if (btnPctEl) btnPctEl.textContent = `${pct}%`;
  if (sliderEl && Math.round(Number(sliderEl.value)) !== pct) {
    sliderEl.value = String(pct);
  }
  if (toggleBtn) {
    const popOpen = document.getElementById("vocal-popover-wrap")?.classList.contains("open");
    toggleBtn.classList.toggle("active", pct > 0 || Boolean(popOpen));
  }
  if (pct === 0) {
    _cancelVocalMixWait();
    if (!guideVocalActive) {
      cancelAnimationFrame(_guideAnimRaf);
      _guideAnimRaf = null;
      effectiveVocalLevel = 0;
      applyAudioMix(0);
    }
    return;
  }

  _ensureVocalTrackActive();
  if (!guideVocalActive) {
    cancelAnimationFrame(_guideAnimRaf);
    _guideAnimRaf = null;
    // Với bài không có vocals.mp3 riêng (chỉ có original.mp3), trộn 2 bản 1%–99% gây dội pha kép beat.
    // Đợi bản gốc tải & đồng bộ đúng vị trí rồi mới chuyển mượt sang 100% bản gốc!
    const targetLvl = (!hasSeparateVocals && vocalLevel > 0 && vocalLevel < 1) ? 1 : vocalLevel;
    const applyTarget = () => {
      if (guideVocalActive || vocalLevel <= 0) return;
      if (!hasSeparateVocals && vocalLevel > 0 && vocalLevel < 1 && window._combToastVid !== currentSong?.video_id) {
        window._combToastVid = currentSong?.video_id || "__shown__";
        if (typeof showToast === "function") {
          showToast("ℹ️ Bài này không có track vocals riêng — đã chuyển mượt sang bản gốc để tránh dội pha.");
        }
      }
      _animateVocalMixTo(targetLvl, 140);
    };
    _whenVocalSyncedReady(applyTarget);
  }
}

function applyCoverTint(imgUrl) {
  if (!imgUrl) return;
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    try {
      const c = document.createElement("canvas");
      c.width = 8;
      c.height = 8;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, 8, 8);
      const d = ctx.getImageData(0, 0, 8, 8).data;
      let r = 0, g = 0, b = 0, n = d.length / 4;
      for (let i = 0; i < d.length; i += 4) {
        r += d[i]; g += d[i + 1]; b += d[i + 2];
      }
      r = Math.min(255, Math.round((r / n) * 1.25 + 24));
      g = Math.min(255, Math.round((g / n) * 1.25 + 24));
      b = Math.min(255, Math.round((b / n) * 1.25 + 24));
      const r2 = Math.min(255, Math.round(g * 0.8 + 75));
      const g2 = Math.min(255, Math.round(b * 0.8 + 75));
      const b2 = Math.min(255, Math.round(r * 0.8 + 105));
      document.documentElement.style.setProperty("--tint-a", `rgba(${r}, ${g}, ${b}, 0.52)`);
      document.documentElement.style.setProperty("--tint-b", `rgba(${r2}, ${g2}, ${b2}, 0.44)`);
    } catch (_) {}
  };
  img.src = imgUrl;
}

// ================= AMLL LYRIC PLAYER =================

function initAMLL() {
  if (!window.AMLL || !window.AMLL.LyricPlayer) return;
  lyricPlayer = new window.AMLL.LyricPlayer();
  const el = lyricPlayer.getElement();
  el.style.width = "100%";
  el.style.height = "100%";
  amllContainer.appendChild(el);

  if (lyricPlayer.setEnableSpring) lyricPlayer.setEnableSpring(true);
  if (lyricPlayer.setEnableBlur) lyricPlayer.setEnableBlur(false);
  if (lyricPlayer.setEnableScale) lyricPlayer.setEnableScale(true);
  setLyricFontSize(_currentFontSizeKey);

  lyricPlayer.addEventListener("line-click", (e) => {
    try {
      const line = e.line?.getLine ? e.line.getLine() : e.line;
      if (line && typeof line.startTime === "number") {
        const targetSec = Math.max(0, (line.startTime - syncOffsetMs) / 1000);
        _seekPlayback(targetSec);
        if (_clockPaused()) _playPlayback();
        window._wakeLyricLoop?.();
      }
    } catch (_) {}
  });

  // Lightweight 64x40 2D MeshBackdrop driven by the single main rAF loop (<=24fps, 0% CPU when paused)
  function _createLightweightMeshBackdrop() {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 40;
    canvas.style.cssText = "width:100%;height:100%;display:block;object-fit:cover;";
    const ctx = canvas.getContext("2d", { alpha: false });
    let colors = [
      [110, 26, 58],
      [48, 36, 112],
      [24, 62, 92],
      [92, 22, 74],
    ];
    let lastDraw = 0;
    let phase = 0;
    let running = false;

    const drawFrame = (now) => {
      if (!ctx) return;
      if (liteMode || document.hidden || (_hasActiveAudio() && _clockPaused() && currentSong)) {
        running = false;
        return;
      }
      if (now - lastDraw < 42) return;
      const dt = Math.min(0.1, (now - (lastDraw || now)) / 1000);
      lastDraw = now;
      phase += dt * 0.42;
      const w = canvas.width;
      const h = canvas.height;
      ctx.fillStyle = `rgb(${Math.round(colors[0][0] * 0.25)},${Math.round(colors[0][1] * 0.25)},${Math.round(colors[0][2] * 0.28)})`;
      ctx.fillRect(0, 0, w, h);
      const blobs = [
        { cx: 0.28 + Math.sin(phase * 0.9) * 0.18, cy: 0.30 + Math.cos(phase * 0.7) * 0.16, r: 0.68, c: colors[0] },
        { cx: 0.74 + Math.cos(phase * 0.8) * 0.17, cy: 0.34 + Math.sin(phase * 1.1) * 0.18, r: 0.66, c: colors[1] },
        { cx: 0.34 + Math.cos(phase * 1.05) * 0.19, cy: 0.72 + Math.sin(phase * 0.75) * 0.16, r: 0.65, c: colors[2] },
        { cx: 0.72 + Math.sin(phase * 0.65) * 0.16, cy: 0.70 + Math.cos(phase * 0.95) * 0.17, r: 0.62, c: colors[3] },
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
    };

    const tick = (now) => {
      if (running) drawFrame(now);
    };
    const resume = () => {
      if (liteMode || document.hidden) return;
      if (!running) {
        running = true;
        lastDraw = performance.now();
      }
    };
    const pause = () => {
      running = false;
    };
    const setAlbum = (url) => {
      if (!url) return;
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        try {
          const sc = document.createElement("canvas");
          sc.width = 4;
          sc.height = 4;
          const sctx = sc.getContext("2d");
          if (!sctx) return;
          sctx.drawImage(img, 0, 0, 4, 4);
          const d = sctx.getImageData(0, 0, 4, 4).data;
          const sample = (idx) => {
            const o = idx * 4;
            return [
              Math.min(220, Math.max(24, d[o])),
              Math.min(220, Math.max(24, d[o + 1])),
              Math.min(220, Math.max(24, d[o + 2])),
            ];
          };
          colors = [sample(1), sample(6), sample(9), sample(14)];
          lastDraw = 0;
          drawFrame(performance.now());
          if (!_clockPaused()) resume();
        } catch (_) {}
      };
      img.src = url;
    };
    // Initial static paint so background is never blank
    drawFrame(performance.now());
    return { getElement: () => canvas, setAlbum, resume, pause, tick, setFPS: () => {}, setRenderScale: () => {}, setFlowSpeed: () => {} };
  }

  try {
    bgRender = _createLightweightMeshBackdrop();
    const bgHost = document.getElementById("bg-webgl");
    if (bgHost) {
      bgHost.innerHTML = "";
      bgHost.appendChild(bgRender.getElement());
    }
  } catch (_) {
    webglEnabled = false;
  }

  let lastTime = performance.now();
  let _smoothMs = 0;
  let _lastAudioRaw = -1;
  let _lastAudioMoveMs = 0;
  let _lastCountdownCheckMs = 0;
  let _lastBufBeatMs = 0;
  let _lastBufScale = 1;
  const _bufNpThumbEl = document.getElementById("np-thumb");
  const _bufPlayBtnEl = document.getElementById("btn-play");
  let _lastPausedSyncMs = -1;
  let _lyricRafId = null;
  let _pausedIdleFrames = 0;

  function _wakeLyricLoop() {
    _pausedIdleFrames = 0;
    if (!_lyricRafId && !document.hidden) {
      lastTime = performance.now();
      _lyricRafId = requestAnimationFrame(frame);
    }
    if (bgRender && bgRender.resume && !_clockPaused() && !liteMode) bgRender.resume();
  }
  window._wakeLyricLoop = _wakeLyricLoop;

  function frame(now) {
    _lyricRafId = null;
    if (document.hidden) {
      lastTime = now;
      return;
    }
    const rawDelta = now - lastTime;
    // Ở Chế độ Máy nhẹ (Lite Mode), giới hạn ~30fps để giảm nửa tải vẽ chữ cho máy yếu
    if (liteMode && rawDelta < 32) {
      _lyricRafId = requestAnimationFrame(frame);
      return;
    }
    // Clamp delta to prevent AMLL spring explosions after tab switch or frame stalls
    const delta = Math.max(0, Math.min(rawDelta, 40));
    lastTime = now;

    const clockAudio = _getActiveAudioEl();
    const isPlayingNow = Boolean(clockAudio && !clockAudio.paused && !clockAudio.seeking && clockAudio.readyState >= 2);

    if (lyricPlayer) {
      const rawSec = clockAudio.currentTime || 0;
      // Bù độ trễ đầu ra phần cứng (outputLatency / baseLatency) khi có AudioContext để chữ không chạy trước tiếng nhạc
      const activeCtx = _bufActive() ? _audioEngine().getContext() : _audioCtx;
      const hwLatencyMs = (activeCtx && Number.isFinite(activeCtx.outputLatency) && activeCtx.outputLatency > 0)
        ? Math.min(250, activeCtx.outputLatency * 1000)
        : 0;
      const targetMs = Math.max(0, rawSec * 1000 + syncOffsetMs - hwLatencyMs);
      if (isPlayingNow) {
        _pausedIdleFrames = 0;
        const rate = Number.isFinite(clockAudio.playbackRate) ? clockAudio.playbackRate : 1;
        if (Math.abs(rawSec - _lastAudioRaw) > 0.0005) {
          _lastAudioRaw = rawSec;
          _lastAudioMoveMs = now;
          _smoothMs = Math.abs(_smoothMs - targetMs) > 90
            ? targetMs
            : _smoothMs + (targetMs - _smoothMs) * 0.14;
        } else if (now - _lastAudioMoveMs < 120) {
          // Nội suy mượt ở 120Hz khi audio đang phát bình thường; dừng chữ nếu audio bị khựng
          _smoothMs += delta * rate;
          if (_smoothMs > targetMs + 60) _smoothMs = targetMs;
        } else {
          _smoothMs = targetMs;
        }
        const roundedMs = Math.max(0, Math.round(_smoothMs));
        lyricPlayer.setCurrentTime(roundedMs);
        _lastPausedSyncMs = roundedMs;
      } else {
        _smoothMs = targetMs;
        _lastAudioRaw = rawSec;
        const roundedMs = Math.round(targetMs);
        if (roundedMs !== _lastPausedSyncMs) {
          lyricPlayer.setCurrentTime(roundedMs);
          _lastPausedSyncMs = roundedMs;
          _pausedIdleFrames = 0;
        } else {
          _pausedIdleFrames += 1;
        }
      }
      lyricPlayer.update(delta);
      _applyTv5LineFocusClasses();
    }
    if (bgRender && bgRender.tick && !liteMode && isPlayingNow) {
      bgRender.tick(now);
    }
    if (isPlayingNow && now - _lastCountdownCheckMs >= 100) {
      _lastCountdownCheckMs = now;
      updateVocalCountdown();
    }
    // Beat-reactive pulse & AudioViz aura when KaraokeAudioEngine (AudioBufferSourceNode) is active
    if (!_audioCtx) {
      const eng = _bufActive() ? _audioEngine() : null;
      const bufAnalyser = eng?.getAnalyser?.();
      const bufFreq = eng?.getFreqData?.();
      if (isPlayingNow && !liteMode && bufAnalyser && bufFreq) {
        if (now - _lastBufBeatMs >= 33) {
          _lastBufBeatMs = now;
          bufAnalyser.getByteFrequencyData(bufFreq);
          let sum = 0;
          const bins = Math.min(12, bufFreq.length);
          for (let i = 0; i < bins; i++) sum += bufFreq[i];
          const avg = sum / (bins * 255);
          const scale = 1 + Math.min(0.035, avg * 0.055);
          if (Math.abs(scale - _lastBufScale) > 0.002) {
            _lastBufScale = scale;
            const tf = `scale(${scale.toFixed(4)})`;
            if (_bufNpThumbEl) _bufNpThumbEl.style.transform = tf;
            if (_bufPlayBtnEl && _bufPlayBtnEl.classList.contains("primary")) _bufPlayBtnEl.style.transform = tf;
          }
          window.AudioViz?.onAudioFrame(bufFreq, now);
        }
      } else if (_lastBufScale !== 1 || !isPlayingNow) {
        if (_lastBufScale !== 1) {
          _lastBufScale = 1;
          if (_bufNpThumbEl) _bufNpThumbEl.style.transform = "";
          if (_bufPlayBtnEl) _bufPlayBtnEl.style.transform = "";
        }
        window.AudioViz?.onAudioFrame(null, now);
      }
    }
    // Dừng hoàn toàn vòng RAF sau ~25 frame kể từ lúc Pause để đạt 0% CPU nhàn rỗi (kiểu BitChord-PC)
    if (isPlayingNow || _pausedIdleFrames < 25) {
      _lyricRafId = requestAnimationFrame(frame);
    }
  }
  _wakeLyricLoop();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !_clockPaused()) _wakeLyricLoop();
    else if (document.hidden && bgRender && bgRender.pause) bgRender.pause();
  });
  _syncCrossfadeBtnUI();

  window.addEventListener("resize", () => {
    try { if (lyricPlayer && lyricPlayer.calcLayout) lyricPlayer.calcLayout(); } catch (_) {}
  });
}

function parseEnhancedLrcToAMLL(lrcText) {
  if (!lrcText || !lrcText.trim()) return [];
  const lines = [];
  const rawLines = lrcText.split(/\r?\n/);
  const timeToMs = (m, s) => Math.round((parseInt(m, 10) * 60 + parseFloat(s)) * 1000);

  for (const raw of rawLines) {
    const lineMatch = raw.match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);
    if (!lineMatch) continue;
    const lineStart = timeToMs(lineMatch[1], lineMatch[2]);
    const body = lineMatch[3];
    const wordRegex = /<(\d+):(\d+(?:\.\d+)?)>([^<]*)/g;
    const words = [];
    let m;
    while ((m = wordRegex.exec(body)) !== null) {
      words.push({ startTime: timeToMs(m[1], m[2]), endTime: 0, word: m[3] });
    }

    if (words.length > 0) {
      for (let i = 0; i < words.length; i++) {
        words[i].endTime = i < words.length - 1 ? words[i + 1].startTime : words[i].startTime + 1500;
      }
      lines.push({ words, startTime: words[0].startTime, endTime: words[words.length - 1].endTime, translatedLyric: "", romanLyric: "", isBG: false, isDuet: false });
    } else {
      const text = body.trim();
      if (text) {
        lines.push({ words: [{ startTime: lineStart, endTime: lineStart + 3000, word: text }], startTime: lineStart, endTime: lineStart + 3000, translatedLyric: "", romanLyric: "", isBG: false, isDuet: false });
      }
    }
  }

  for (let i = 0; i < lines.length - 1; i++) {
    const nextStart = lines[i + 1].startTime;
    if (lines[i].words.length === 1) {
      lines[i].endTime = nextStart;
      lines[i].words[0].endTime = nextStart;
    } else {
      const lastW = lines[i].words[lines[i].words.length - 1];
      if (lastW.endTime > nextStart) lastW.endTime = nextStart;
      lines[i].endTime = Math.max(lines[i].endTime, lastW.endTime);
    }
  }
  return lines;
}

function _findTTMLInJson(obj) {
  if (!obj) return "";
  if (typeof obj === "object") {
    if (!Array.isArray(obj)) {
      for (const k of ["ttml", "TTML", "lyrics"]) {
        if (typeof obj[k] === "string" && /<tt\b/i.test(obj[k])) return obj[k];
      }
      for (const v of Object.values(obj)) {
        const hit = _findTTMLInJson(v);
        if (hit) return hit;
      }
    } else {
      for (const item of obj) {
        const hit = _findTTMLInJson(item);
        if (hit) return hit;
      }
    }
  }
  return "";
}

function _isZingLyricsJson(obj) {
  if (!obj || typeof obj !== "object") return false;
  const sentences = obj.data?.sentences ?? obj.sentences;
  return Array.isArray(sentences) && sentences.length > 0;
}

function _zingJsonToTTML(zingData) {
  const rawSentences = zingData?.data?.sentences ?? zingData?.sentences ?? [];
  if (!Array.isArray(rawSentences) || !rawSentences.length) return "";

  const cleanedLines = [];
  for (const sentence of rawSentences) {
    const words = Array.isArray(sentence?.words) ? sentence.words : [];
    const validWords = words.filter((w) => w && w.data && String(w.data).trim() && w.startTime != null);
    if (validWords.length) cleanedLines.push(validWords);
  }
  if (!cleanedLines.length) return "";

  const pNodes = [];
  let maxEndMs = 0;

  for (let li = 0; li < cleanedLines.length; li++) {
    const validWords = cleanedLines[li];
    const nextLineStart = li + 1 < cleanedLines.length ? Number(cleanedLines[li + 1][0].startTime) : null;

    let lineStartMs = null;
    let lineEndMs = 0;
    let prevEndMs = 0;
    const spans = [];

    for (let wi = 0; wi < validWords.length; wi++) {
      const w = validWords[wi];
      const wText = String(w.data).trim();
      if (!wText) continue;

      let wb = Math.round(Number(w.startTime));
      let we = w.endTime != null ? Math.round(Number(w.endTime)) : wb;
      if (!Number.isFinite(wb)) continue;
      if (!Number.isFinite(we)) we = wb;

      // Clamp tiny backward overlaps between consecutive words (e.g. 9098 -> 9090)
      if (wi > 0 && wb < prevEndMs) wb = prevEndMs;

      // Pad zero-duration final/mid words cleanly without crossing next line
      if (we <= wb) {
        if (wi < validWords.length - 1) {
          const nxtWb = Math.round(Number(validWords[wi + 1].startTime));
          we = Number.isFinite(nxtWb) && nxtWb > wb ? Math.max(wb + 60, nxtWb) : wb + 200;
        } else if (nextLineStart != null && Number.isFinite(nextLineStart) && nextLineStart > wb + 60) {
          we = Math.min(wb + 350, Math.round(nextLineStart) - 20);
        } else {
          we = wb + 350;
        }
      }

      if (lineStartMs == null) lineStartMs = wb;
      lineEndMs = Math.max(lineEndMs, we);
      prevEndMs = we;
      maxEndMs = Math.max(maxEndMs, we);

      const displayText = wi < validWords.length - 1 ? wText + " " : wText;
      spans.push(
        `<span begin="${_fmt_ttml_time(wb / 1000)}" end="${_fmt_ttml_time(we / 1000)}">${escapeHtml(displayText)}</span>`
      );
    }

    if (spans.length && lineStartMs != null) {
      pNodes.push(
        `      <p begin="${_fmt_ttml_time(lineStartMs / 1000)}" end="${_fmt_ttml_time(lineEndMs / 1000)}" ` +
        `ttm:agent="v1" itunes:key="L${li + 1}">${spans.join("")}</p>`
      );
    }
  }

  if (!pNodes.length) return "";

  const durMs = _fmt_ttml_time(maxEndMs / 1000);

  return (
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" ' +
    'xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word">\n' +
    '  <head><metadata><ttm:agent type="person" xml:id="v1"/></metadata></head>\n' +
    `  <body dur="${durMs}"><div>\n` +
    pNodes.join("\n") +
    "\n  </div></body>\n</tt>\n"
  );
}

function extractAndNormalizeTTML(rawText) {
  if (!rawText || typeof rawText !== "string") return "";
  let s = rawText.replace(/^\uFEFF/, "").trim();
  if (!s) return "";

  // Check for Zing MP3 JSON format first
  if (s.startsWith("{") || s.startsWith("[")) {
    try {
      const parsed = JSON.parse(s);
      if (_isZingLyricsJson(parsed)) {
        return _zingJsonToTTML(parsed);
      }
      const found = _findTTMLInJson(parsed);
      if (found) s = found.replace(/^\uFEFF/, "").trim();
    } catch (_) {}
  }

  if (!/<\s*(?:\?xml|tt\b)/i.test(s)) return "";

  // Fix stray unescaped '&' that breaks strict XML DOMParser
  s = s.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, "&amp;");

  // Ensure standard Apple Music / TTML namespaces exist on <tt> if prefixes are used
  s = s.replace(/<tt(\b[^>]*)>/i, (full, attrs) => {
    let extra = "";
    if (!/\bxmlns\s*=/.test(attrs)) extra += ' xmlns="http://www.w3.org/ns/ttml"';
    if (/\bitunes:/i.test(s) && !/\bxmlns:itunes\s*=/.test(attrs)) extra += ' xmlns:itunes="http://music.apple.com/lyric-ttml-internal"';
    if (/\bttm:/i.test(s) && !/\bxmlns:ttm\s*=/.test(attrs)) extra += ' xmlns:ttm="http://www.w3.org/ns/ttml#metadata"';
    if (/\btts:/i.test(s) && !/\bxmlns:tts\s*=/.test(attrs)) extra += ' xmlns:tts="http://www.w3.org/ns/ttml#styling"';
    return `<tt${attrs}${extra}>`;
  });

  // Inject itunes:key on <p> tags missing one (AMLL.parseTTML drops <p> without itunes:key)
  let autoIdx = 1;
  s = s.replace(/<p(\b[^>]*)>/gi, (full, attrs) => {
    if (/\bitunes:key\s*=|\bkey\s*=/i.test(attrs)) return full;
    return `<p itunes:key="L${autoIdx++}"${attrs}>`;
  });

  return s;
}

function parseTTMLTimeMs(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (!s) return 0;
  if (/ms$/i.test(s)) return Math.round(parseFloat(s.slice(0, -2)) || 0);
  if (/s$/i.test(s)) return Math.round((parseFloat(s.slice(0, -1)) || 0) * 1000);
  if (/m$/i.test(s)) return Math.round((parseFloat(s.slice(0, -1)) || 0) * 60000);
  if (/h$/i.test(s)) return Math.round((parseFloat(s.slice(0, -1)) || 0) * 3600000);
  const parts = s.split(":");
  if (parts.length === 3) {
    return Math.round(((parseInt(parts[0], 10) || 0) * 3600 + (parseInt(parts[1], 10) || 0) * 60 + (parseFloat(parts[2]) || 0)) * 1000);
  }
  if (parts.length === 2) {
    return Math.round(((parseInt(parts[0], 10) || 0) * 60 + (parseFloat(parts[1]) || 0)) * 1000);
  }
  return Math.round((parseFloat(s) || 0) * 1000);
}

function getAttrLocal(el, name) {
  if (!el || !el.attributes) return "";
  for (const attr of Array.from(el.attributes)) {
    const local = (attr.localName || attr.name.split(":").pop() || "").toLowerCase();
    if (local === name.toLowerCase()) return attr.value || "";
  }
  return "";
}

function parseTTMLToAMLLFallback(xmlText) {
  if (!xmlText) return [];
  const parser = new DOMParser();
  let doc = parser.parseFromString(xmlText, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) {
    doc = parser.parseFromString(xmlText, "text/html");
  }

  // Collect Apple Music sidecar translations & transliterations (if present in <head>)
  const sidecarTrans = {};
  const sidecarRoman = {};
  for (const el of Array.from(doc.getElementsByTagName("*"))) {
    const local = (el.localName || el.tagName || "").toLowerCase();
    if (local === "translation" || local === "transliteration") {
      const targetMap = local === "translation" ? sidecarTrans : sidecarRoman;
      for (const tNode of Array.from(el.getElementsByTagName("*"))) {
        if ((tNode.localName || tNode.tagName || "").toLowerCase() === "text") {
          const forId = getAttrLocal(tNode, "for");
          const txt = (tNode.textContent || "").replace(/\s+/g, " ").trim();
          if (forId && txt && !targetMap[forId]) targetMap[forId] = txt;
        }
      }
    }
  }

  const body = doc.getElementsByTagName("body")[0] || doc.documentElement;
  if (!body) return [];

  const pElements = Array.from(body.getElementsByTagName("*")).filter(
    (el) => (el.localName || el.tagName || "").toLowerCase() === "p"
  );

  let firstAgent = "";
  const lines = [];

  const extractSpans = (container, parentStart, parentEnd) => {
    const words = [];
    const bgSpans = [];
    let inlineTrans = "";
    let inlineRoman = "";

    const walk = (node) => {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === 3) {
          const txt = child.textContent || "";
          if (/^\s+$/.test(txt) && !txt.includes("\n") && words.length > 0) {
            if (!/\s$/.test(words[words.length - 1].word)) {
              words[words.length - 1].word += " ";
            }
          }
          continue;
        }
        if (child.nodeType !== 1) continue;
        const tag = (child.localName || child.tagName || "").toLowerCase();
        if (tag !== "span") continue;

        const role = getAttrLocal(child, "role").toLowerCase();
        if (role === "x-bg") {
          bgSpans.push(child);
          continue;
        }
        if (role === "x-translation") {
          const t = (child.textContent || "").replace(/\s+/g, " ").trim();
          if (t) inlineTrans = t;
          continue;
        }
        if (role === "x-roman") {
          const r = (child.textContent || "").replace(/\s+/g, " ").trim();
          if (r) inlineRoman = r;
          continue;
        }

        const nestedTimed = Array.from(child.children || []).some(
          (c) => (c.localName || c.tagName || "").toLowerCase() === "span" && getAttrLocal(c, "begin")
        );
        if (nestedTimed) {
          walk(child);
          continue;
        }

        const bAttr = getAttrLocal(child, "begin");
        const eAttr = getAttrLocal(child, "end");
        const dAttr = getAttrLocal(child, "dur");
        const rawTxt = (child.textContent || "").replace(/\s+/g, " ");
        if (!rawTxt.trim()) continue;

        const wStart = bAttr ? parseTTMLTimeMs(bAttr) : parentStart;
        const wEnd = eAttr
          ? parseTTMLTimeMs(eAttr)
          : dAttr
            ? wStart + parseTTMLTimeMs(dAttr)
            : parentEnd || (wStart + 500);
        words.push({
          startTime: wStart,
          endTime: Math.max(wStart, wEnd),
          word: rawTxt,
          romanWord: "",
        });
      }
    };

    walk(container);
    return { words, bgSpans, inlineTrans, inlineRoman };
  };

  for (const p of pElements) {
    const pBegin = getAttrLocal(p, "begin");
    const pEnd = getAttrLocal(p, "end");
    const pDur = getAttrLocal(p, "dur");
    const keyId = getAttrLocal(p, "key") || getAttrLocal(p, "id");
    const agent = getAttrLocal(p, "agent");

    let isDuet = false;
    if (agent) {
      if (!firstAgent) firstAgent = agent;
      else if (agent !== firstAgent && agent.toLowerCase() !== "v1000") isDuet = true;
    }

    const lineStart = pBegin ? parseTTMLTimeMs(pBegin) : 0;
    const lineEnd = pEnd ? parseTTMLTimeMs(pEnd) : pDur ? lineStart + parseTTMLTimeMs(pDur) : 0;

    const { words, bgSpans, inlineTrans, inlineRoman } = extractSpans(p, lineStart, lineEnd);

    if (words.length > 0) {
      const start = lineStart || words[0].startTime;
      const end = Math.max(lineEnd, words[words.length - 1].endTime, start);
      lines.push({
        words,
        startTime: start,
        endTime: end,
        translatedLyric: inlineTrans || (keyId ? sidecarTrans[keyId] || "" : ""),
        romanLyric: inlineRoman || (keyId ? sidecarRoman[keyId] || "" : ""),
        isBG: false,
        isDuet,
      });
    } else {
      const clone = p.cloneNode(true);
      for (const rm of Array.from(clone.getElementsByTagName("*"))) {
        const r = getAttrLocal(rm, "role").toLowerCase();
        if (r === "x-bg" || r === "x-translation" || r === "x-roman") rm.remove();
      }
      const plain = (clone.textContent || "").replace(/\s+/g, " ").trim();
      if (plain && (pBegin || pEnd)) {
        const end = Math.max(lineEnd, lineStart + 3000);
        lines.push({
          words: [{ startTime: lineStart, endTime: end, word: plain, romanWord: "" }],
          startTime: lineStart,
          endTime: end,
          translatedLyric: inlineTrans || (keyId ? sidecarTrans[keyId] || "" : ""),
          romanLyric: inlineRoman || (keyId ? sidecarRoman[keyId] || "" : ""),
          isBG: false,
          isDuet,
        });
      }
    }

    for (const bgEl of bgSpans) {
      const bgStart = parseTTMLTimeMs(getAttrLocal(bgEl, "begin")) || lineStart;
      const bgEnd = parseTTMLTimeMs(getAttrLocal(bgEl, "end")) || lineEnd;
      const bgRes = extractSpans(bgEl, bgStart, bgEnd);
      let bgWords = bgRes.words;
      if (!bgWords.length) {
        const bgTxt = (bgEl.textContent || "").replace(/\s+/g, " ").trim().replace(/^[(（]+|[)）]+$/g, "");
        if (bgTxt) {
          bgWords = [{ startTime: bgStart, endTime: Math.max(bgEnd, bgStart + 1500), word: bgTxt, romanWord: "" }];
        }
      } else {
        bgWords[0].word = bgWords[0].word.replace(/^[(（]+/, "");
        bgWords[bgWords.length - 1].word = bgWords[bgWords.length - 1].word.replace(/[)）]+$/, "");
      }
      if (bgWords.length) {
        lines.push({
          words: bgWords,
          startTime: bgWords[0].startTime,
          endTime: Math.max(bgEnd, bgWords[bgWords.length - 1].endTime),
          translatedLyric: bgRes.inlineTrans || "",
          romanLyric: bgRes.inlineRoman || "",
          isBG: true,
          isDuet,
        });
      }
    }
  }

  for (let i = 0; i < lines.length - 1; i++) {
    if (lines[i].endTime <= lines[i].startTime) {
      lines[i].endTime = Math.max(lines[i].startTime + 500, lines[i + 1].startTime);
      if (lines[i].words.length === 1) lines[i].words[0].endTime = lines[i].endTime;
    }
  }
  return lines;
}

function parseAnyTTMLToAMLL(rawText) {
  const cleanTtml = extractAndNormalizeTTML(rawText);
  if (!cleanTtml) return [];

  let lines = [];
  if (window.AMLL && window.AMLL.parseTTML) {
    try {
      const res = window.AMLL.parseTTML(cleanTtml);
      lines = Array.isArray(res) ? res : (res?.lines || []);
    } catch (err) {
      console.warn("[AMLL.parseTTML fallback triggered]", err);
    }
  }
  if (!lines.length) {
    try {
      lines = parseTTMLToAMLLFallback(cleanTtml);
    } catch (err) {
      console.warn("[TTML fallback parser error]", err);
    }
  }
  return lines;
}

async function applyLyricsToPlayer(songData) {
  if (!lyricPlayer) return;
  let parsedLines = [];
  const ttmlSrc = extractAndNormalizeTTML(songData.ttml || "") || extractAndNormalizeTTML(songData.lrc || "");
  if (ttmlSrc) {
    parsedLines = parseAnyTTMLToAMLL(ttmlSrc);
  }
  if (!parsedLines.length && songData.lrc && !ttmlSrc) {
    parsedLines = parseEnhancedLrcToAMLL(songData.lrc);
  }
  if (!parsedLines.length) {
    parsedLines = [{
      words: [{ startTime: 0, endTime: 999999, word: "Chưa có lời bài hát — Mở ☰ → 'Chỉnh / Nhập lời' để tìm hoặc nhập" }],
      startTime: 0, endTime: 999999, translatedLyric: "", romanLyric: "", isBG: false, isDuet: false,
    }];
  }

  if (romanEnabled) {
    const krJpRe = /[\uAC00-\uD7A3\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/;
    const kanaRe = /[\u3040-\u30FF]/;
    const songHasKana = parsedLines.some((l) => kanaRe.test((l.words || []).map(w => w.word).join("")));
    const savedRoman = Array.isArray(songData.roman_lines) ? songData.roman_lines : [];

    // 1. Ưu tiên tuyệt đối: áp dụng Romaji chuẩn đã lưu sẵn (Lyrical Nonsense / Thủ công / MeCab) — 0ms độ trễ!
    if (savedRoman.length > 0) {
      let romIdx = 0;
      parsedLines.forEach((l) => {
        if (l.isBG) return;
        const fullText = (l.words || []).map(w => w.word).join("").trim();
        if (!fullText) return;
        const romVal = (savedRoman[romIdx] || "").trim();
        romIdx += 1;
        if (romVal) {
          l.romanLyric = romVal;
          (l.words || []).forEach((w) => { w.romanWord = ""; });
        }
      });
    }

    const wordRefs = [];
    const lineRefs = [];

    parsedLines.forEach((l) => {
      const words = l.words || [];
      const fullText = words.map(w => w.word).join("");
      if (!krJpRe.test(fullText)) return;
      const hasNativeRoman = Boolean(l.romanLyric) || words.some(w => Boolean(w.romanWord));
      if (hasNativeRoman) return;

      // QUAN TRỌNG: Với tiếng Nhật, LUÔN gửi CẢ CÂU (lineRefs) để MeCab/Cutlet đọc chuẩn ngữ cảnh Kanji & trợ từ (は->wa, へ->e),
      // tuyệt đối không cắt lẻ từng <span> chữ đơn lẻ (sẽ làm sai Kanji ghép & trợ từ)!
      if (songHasKana || words.length <= 1) {
        lineRefs.push({ line: l, text: fullText });
      } else {
        words.forEach((w) => {
          if (krJpRe.test(w.word)) wordRefs.push(w);
        });
      }
    });

    try {
      if (wordRefs.length > 0) {
        const rRes = await fetch("/api/romanize", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lines: wordRefs.map(w => w.word) }),
        });
        const rData = await rRes.json();
        (rData.romanized || []).forEach((rom, idx) => {
          if (rom) {
            const orig = wordRefs[idx].word || "";
            const trail = /\s+$/.exec(orig)?.[0] || "";
            wordRefs[idx].romanWord = rom.trim() + (trail || " ");
          }
        });
        parsedLines.forEach((l) => {
          if ((l.words || []).some(w => w.romanWord)) l.romanLyric = "";
        });
      }

      if (lineRefs.length > 0) {
        const rRes = await fetch("/api/romanize", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lines: lineRefs.map(x => x.text) }),
        });
        const rData = await rRes.json();
        (rData.romanized || []).forEach((rom, idx) => {
          if (rom) {
            lineRefs[idx].line.romanLyric = rom;
            (lineRefs[idx].line.words || []).forEach((w) => { w.romanWord = ""; });
          }
        });
      }
    } catch (_) {}
  } else {
    parsedLines.forEach(l => {
      l.romanLyric = "";
      (l.words || []).forEach(w => { w.romanWord = ""; });
    });
  }

  // Bilingual display: use AMLL's romanizations for secondary line (ruby/sub-text)
  // When toggle OFF: main=original, secondary=romanization (small ruby)
  // When toggle ON: main=romanization, secondary=original (small ruby)
  parsedLines.forEach((l) => {
    if (l.isBG) return;
    const words = l.words || [];
    if (!words.length) return;

    const hasWordRoman = words.some(w => w.romanWord && w.romanWord.trim());
    const hasLineRoman = l.romanLyric && l.romanLyric.trim();

    if (showRomanization) {
      // ON: Show romanization as PRIMARY (big), original as SECONDARY (small sub-line)
      if (hasWordRoman) {
        const origLineText = words.map(w => w.word).join("").trim();
        words.forEach((w) => {
          if (w.romanWord && w.romanWord.trim()) {
            const origWord = w.word;
            const romanWord = w.romanWord.trim();
            const trailingSpace = origWord.endsWith(" ") ? " " : "";
            w.word = romanWord + trailingSpace;
            w.romanWord = origWord.trimEnd() + trailingSpace;
          }
        });
        if (origLineText) l.romanLyric = "";
      } else if (hasLineRoman) {
        const origLineText = words.map(w => w.word).join("").trim();
        const romanWords = l.romanLyric.trim().split(/\s+/);
        if (romanWords.length === words.length) {
          words.forEach((w, i) => {
            const origWord = w.word;
            const romanWord = romanWords[i] || w.word;
            const trailingSpace = origWord.endsWith(" ") ? " " : "";
            w.word = romanWord + trailingSpace;
            w.romanWord = "";
          });
        } else if (romanWords.length > 0) {
          words.forEach((w, i) => {
            const origWord = w.word;
            const trailingSpace = origWord.endsWith(" ") ? " " : "";
            w.word = (i === 0 ? l.romanLyric.trim() : "") + trailingSpace;
            w.romanWord = "";
          });
        }
        // AMLL v2 renders l.romanLyric (NOT l.romanizations!)
        l.romanLyric = origLineText;
      }
    } else {
      // OFF: Show original as PRIMARY (big), romanization as SECONDARY (small sub-line / ruby)
      // AMLL v2 natively renders w.romanWord AND l.romanLyric — do NOT clear l.romanLyric!
      if (hasWordRoman) {
        l.romanLyric = "";
        words.forEach((w) => {
          delete w.translations;
        });
      }
    }
  });

  if (!currentSong || currentSong.video_id !== songData.video_id) return;

  parsedLines.forEach((l) => {
    const lStart = Math.max(0, Number(l.startTime) || 0);
    let maxEnd = lStart;
    (l.words || []).forEach((w) => {
      w.startTime = Math.max(0, Number(w.startTime) || lStart);
      w.endTime = Math.max(w.startTime, Number(w.endTime) || w.startTime);
      if (w.endTime > maxEnd) maxEnd = w.endTime;
    });
    l.startTime = lStart;
    l.endTime = Math.max(maxEnd, Number(l.endTime) || maxEnd);
  });

  window._lastAmllLines = parsedLines;
  lyricPlayer.setLyricLines(parsedLines);
  parsedVocalTimeline = buildVocalTimeline(parsedLines);
  updateSkipIntroButton();
  requestAnimationFrame(() => _applyTv5LineFocusClasses(true));

  document.getElementById("np-artist").textContent = currentSong.artist || "YouTube";

  const curMs = Math.max(0, Math.round(_clockTime() * 1000 + syncOffsetMs));
  lyricPlayer.setCurrentTime(curMs, true);
  if (lyricPlayer.resetScroll) lyricPlayer.resetScroll();
  try { if (lyricPlayer.calcLayout) lyricPlayer.calcLayout(); } catch (_) {}
  if (!_clockPaused() && lyricPlayer.resume) lyricPlayer.resume();
  else if (_clockPaused() && lyricPlayer.pause) lyricPlayer.pause();
}

function returnToHomeStage(showNotice = false, hasPending = false) {
  window.BirthdayFX?.stop();
  window.ArtistFX?.clear();
  window.HostScoreboard?.onSongStarted(null);
  stopGuideVocal();
  window.syncNowPlayingFavBtn?.();
  resetRapAssistForSong(null);
  closeReviewConfirmBar();
  document.body.classList.remove("tv-playing");
  document.body.classList.add("tv-chrome-visible");
  currentSong = null;
  updateReviewQuickButton();
  parsedVocalTimeline = [];
  hasSeparateVocals = false;
  syncOffsetMs = 0;

  clearTimeout(upNextFlashTimer);
  upNextFlashTimer = null;
  document.getElementById("up-next-banner")?.classList.remove("visible");
  updateSkipIntroButton();
  updateVocalCountdown(true);

  try { _audioEngine()?.unload?.(); } catch (_) {}
  try {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  } catch (_) {}
  try {
    vocalAudio.pause();
    vocalAudio.removeAttribute("src");
    vocalAudio.load();
  } catch (_) {}

  if (lyricPlayer) {
    try {
      lyricPlayer.setLyricLines([]);
      lyricPlayer.setCurrentTime(0, true);
      if (lyricPlayer.pause) lyricPlayer.pause();
      if (lyricPlayer.resetScroll) lyricPlayer.resetScroll();
    } catch (_) {}
  }

  document.body.classList.remove("is-playing-song", "stage-idle");
  document.getElementById("app-header")?.classList.remove("search-expanded");
  clearTimeout(stageIdleTimer);
  emptyState?.classList.remove("is-hidden");

  const btnEdit = document.getElementById("btn-edit-lyrics");
  if (btnEdit) btnEdit.disabled = true;
  const btnPlay = document.getElementById("btn-play");
  if (btnPlay) {
    btnPlay.classList.remove("is-playing");
    const lbl = document.getElementById("btn-play-label");
    if (lbl) lbl.textContent = "Phát";
  }
  const timeCur = document.getElementById("time-cur");
  if (timeCur) timeCur.textContent = "0:00";
  const timeDur = document.getElementById("time-dur");
  if (timeDur) timeDur.textContent = "0:00";
  if (seekBar) {
    seekBar.max = 100;
    seekBar.value = 0;
  }

  const npTitle = document.getElementById("np-title");
  if (npTitle) npTitle.textContent = "Chưa chọn bài";
  const npArtist = document.getElementById("np-artist");
  if (npArtist) npArtist.textContent = "—";
  const npThumb = document.getElementById("np-thumb");
  if (npThumb) {
    npThumb.classList.remove("visible");
    npThumb.removeAttribute("src");
  }
  syncOffsetSelect(0);
  setPitch(0, false);

  const bgFallback = document.getElementById("bg-fallback");
  if (bgFallback) bgFallback.style.backgroundImage = "";
  document.documentElement.style.setProperty("--tint-a", "rgba(250, 45, 72, 0.24)");
  document.documentElement.style.setProperty("--tint-b", "rgba(88, 86, 214, 0.22)");

  if (showNotice) {
    showToast(
      hasPending
        ? "⏳ Đã hát xong — đang chờ bài tiếp theo tách beat..."
        : "✨ Đã hoàn tất danh sách hát — quay về màn hình chính"
    );
  }
}

let _activeSongLoadToken = 0;

function _attachAndPlaySongAudio(data, resolvedUrls) {
  const instUrl = resolvedUrls.instrumental_url || data.instrumental_url;
  const vocUrl = resolvedUrls.vocals_url || "";
  const origUrl = resolvedUrls.original_url || "";
  if (vocUrl) data.vocals_url = vocUrl;
  if (origUrl) data.original_url = origUrl;
  hasSeparateVocals = Boolean(vocUrl);

  const guideTrackUrl = hasSeparateVocals ? vocUrl : origUrl;
  const loadTokenAtStart = _activeSongLoadToken;

  const fallbackNativePlay = () => {
    if (loadTokenAtStart !== _activeSongLoadToken || !currentSong || currentSong.video_id !== data.video_id) return;
    audio.pause();
    audio.currentTime = 0;
    audio.src = instUrl;
    audio.load();
    vocalAudio.pause();
    vocalAudio.currentTime = 0;
    // Ở Chế độ Máy nhẹ (liteMode) khi mức giọng 0%: tải lười hẳn để nhẹ RAM/CPU.
    // Ở bản Cloud (!liteMode) khi mức giọng 0%: chờ 0.8s sau khi phát rồi âm thầm đệm trước vocals.mp3.
    if (liteMode && vocalLevel === 0) {
      vocalAudio.removeAttribute("src");
      vocalAudio.load();
    } else if (cloudModeActive && vocalLevel === 0 && !resolvedUrls.cached) {
      vocalAudio.removeAttribute("src");
      vocalAudio.load();
      _scheduleVocalPreload(data, guideTrackUrl);
    } else {
      vocalAudio.preload = "auto";
      vocalAudio.src = guideTrackUrl;
      if (vocalAudio.src) vocalAudio.load();
    }
    if (_pendingCrossfadeIn && crossfadeEnabled) {
      _pendingCrossfadeIn = false;
      _startCrossfadeIn(350);
    } else {
      _resetCrossfadeGain();
      applyAudioMix();
    }
    applyPlaybackRate();
    window._wakeLyricLoop?.();
    if (guideTrackUrl && vocalAudio.getAttribute("src")) {
      _startDualAudioTogether(data.video_id);
    } else {
      audio.play().catch(() => {});
    }
    if (pitchSemitones !== 0 && !_audioCtx) {
      initAudioGraph();
    }
  };

  // Stop any previous playback immediately before decoding the new stems
  try { audio.pause(); audio.removeAttribute("src"); audio.load(); } catch (_) {}
  try { vocalAudio.pause(); vocalAudio.removeAttribute("src"); vocalAudio.load(); } catch (_) {}

  const eng = _audioEngine();
  if (eng && eng.isSupported() && !_audioCtx && !liteMode) {
    _ensureBufEngineConfigured();
    const wantGuide = Boolean(guideTrackUrl);
    const mainVol = hasSeparateVocals ? 1 : Math.max(0, 1 - effectiveVocalLevel);
    const vocVol = effectiveVocalLevel;
    const useFade = _pendingCrossfadeIn && crossfadeEnabled;
    if (useFade) _pendingCrossfadeIn = false;
    eng
      .loadAndPlay({
        instUrl,
        guideUrl: wantGuide ? guideTrackUrl : "",
        rate: playbackTempo,
        mainVol: useFade ? mainVol * 0.25 : mainVol,
        guideVol: useFade ? vocVol * 0.25 : vocVol,
        pitchRatio: Math.pow(2, pitchSemitones / 12),
      })
      .then((res) => {
        if (loadTokenAtStart !== _activeSongLoadToken || !currentSong || currentSong.video_id !== data.video_id) return;
        if (res && res.ok) {
          if (useFade) _startCrossfadeIn(350);
          else {
            _resetCrossfadeGain();
            applyAudioMix();
          }
          applyPlaybackRate();
          _setPlayButtonState(true);
          window._wakeLyricLoop?.();
          return;
        }
        if (res && res.reason === "cancelled") return;
        fallbackNativePlay();
      });
    return;
  }

  try { eng?.unload?.(); } catch (_) {}
  fallbackNativePlay();
}

function loadSong(data, fromAutoplay = false) {
  const loadToken = ++_activeSongLoadToken;
  window.Screensaver?.close();
  window.MicHandoff?.cancel();
  window.BirthdayFX?.onSongLoaded(data);
  window.ArtistFX?.applyForSong(data);
  window.HostScoreboard?.onSongStarted(data);
  if (!fromAutoplay) {
    _autoplayConsecutiveCount = 0;
    _pendingCrossfadeIn = false;
  }
  stopGuideVocal();
  document.body.classList.add("tv-playing");
  _bumpTvChromeVisible();
  dismissShopNudge();
  if (window.innerWidth <= 768) {
    closePanel();
    closeSearchPanel();
  }
  currentSong = data;
  if (data && data.video_id) {
    _recordSongPlayHistory(data);
    _maybeShowShopNudge(data);
  }
  parsedVocalTimeline = [];
  updateSkipIntroButton();
  updateVocalCountdown(true);
  document.body.classList.add("is-playing-song");
  emptyState.classList.add("is-hidden");
  document.getElementById("btn-edit-lyrics").disabled = false;

  document.getElementById("np-title").textContent = data.title || "Không rõ tên";
  window.syncNowPlayingFavBtn?.();
  document.getElementById("np-artist").textContent = data.artist || "YouTube";

  const thumbVer = Math.floor(Number(data.updated_at) || 0);
  const thumbUrl = data.thumbnail || `/api/thumb/${data.video_id}${thumbVer > 0 ? `?v=${thumbVer}` : ""}`;
  const npThumb = document.getElementById("np-thumb");
  npThumb.src = thumbUrl;
  npThumb.classList.add("visible");
  document.getElementById("bg-fallback").style.backgroundImage = `url('${thumbUrl}')`;
  applyCoverTint(thumbUrl);
  if (bgRender && bgRender.setAlbum) bgRender.setAlbum(thumbUrl);

  syncOffsetMs = Number(data.offset_ms || 0);
  syncOffsetSelect(syncOffsetMs);
  setPitch(Number(data.pitch || 0), false);
  hasSeparateVocals = Boolean(data.vocals_url);

  if (lyricPlayer) {
    lyricPlayer.setLyricLines([]);
    lyricPlayer.setCurrentTime(0, true);
    if (lyricPlayer.resetScroll) lyricPlayer.resetScroll();
  }

  clearTimeout(_vocalPreloadTimer);
  _vocalPreloadTimer = null;
  _pendingVocalSeek = null;
  _cancelDualStartWait();
  _cancelVocalMixWait();
  stopGuideVocal();
  try { _audioEngine()?.unload?.(); } catch (_) {}
  audio.pause();
  vocalAudio.pause();

  const useDesktopCache =
    cloudModeActive &&
    Boolean(window.__KARAOKE_TAURI__ && window.__KARAOKE_CACHE_BASE__) &&
    typeof window.karaokeResolveCachedSongUrls === "function";

  if (useDesktopCache) {
    const slowToastTimer = setTimeout(() => {
      if (loadToken === _activeSongLoadToken && typeof showToast === "function") {
        showToast("💾 Đang tải nhạc về cache máy để phát mượt...");
      }
    }, 450);
    window
      .karaokeResolveCachedSongUrls(data)
      .then((resolved) => {
        clearTimeout(slowToastTimer);
        if (loadToken !== _activeSongLoadToken) return;
        _attachAndPlaySongAudio(data, resolved);
      })
      .catch(() => {
        clearTimeout(slowToastTimer);
        if (loadToken !== _activeSongLoadToken) return;
        _attachAndPlaySongAudio(data, data);
      });
  } else {
    _attachAndPlaySongAudio(data, data);
  }

  applyLyricsToPlayer(data);
  resetRapAssistForSong(data);
  closeReviewConfirmBar();
  if (reviewModeActive) {
    _applyReviewVocalIfNeeded(data);
    _preloadNextUnreviewedSongs(data.video_id || "");
  }
  updateReviewQuickButton();
  updateUpNextBanner();
}

// ================= QUEUE + LOCALSTORAGE =================

const QUEUE_STORAGE_KEY = "karaoke_queue_v1";

function persistQueue() {
  try {
    const slim = playQueue
      .filter(i => i.status !== "error")
      .map(i => ({
        url: i.url,
        video_id: i.video_id,
        title: i.title,
        artist: i.artist,
        thumbnail: i.thumbnail,
        source: i.source || "",
        status: i.status === "ready" ? "ready" : "queued",
        data: i.status === "ready" ? i.data : null,
      }));
    localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(slim));
  } catch (_) {}
}

function restoreQueue() {
  try {
    const raw = localStorage.getItem(QUEUE_STORAGE_KEY);
    if (!raw) return;
    const items = JSON.parse(raw);
    if (!Array.isArray(items) || !items.length) return;
    items.forEach(it => {
      playQueue.push({
        uid: Date.now() + Math.random(),
        url: it.url || "",
        video_id: it.video_id || "",
        title: it.title || it.url || "Bài hát",
        artist: it.artist || "YouTube",
        thumbnail: it.thumbnail || (it.video_id ? `/api/thumb/${it.video_id}` : ""),
        source: it.source || "",
        status: it.data ? "ready" : "queued",
        message: it.data ? "Sẵn sàng phát" : "Đang chờ tới lượt tách...",
        queueInfo: null,
        data: it.data || null,
      });
    });
    updateQueueBadge();
    runQueueWorker();
  } catch (_) {}
}

function updateQueueBadge() {
  const badge = document.getElementById("hdr-q-badge");
  if (badge) {
    badge.textContent = ` (${playQueue.length})`;
  } else {
    const btn = document.getElementById("btn-queue");
    if (btn) btn.textContent = `🎶 Hàng chờ (${playQueue.length})`;
  }
  const mLbl = document.getElementById("mnav-q-lbl");
  if (mLbl) mLbl.textContent = playQueue.length ? `Chờ (${playQueue.length})` : "Hàng chờ";
  if (currentPanelMode === "queue") {
    const titleEl = document.getElementById("panel-title");
    if (titleEl && document.getElementById("side-panel")?.classList.contains("open")) {
      titleEl.textContent = `🎶 Hàng chờ (${playQueue.length})`;
    }
    renderQueueList(false);
  }
  persistQueue();
}

function _renderSingleJobHtml(item) {
  const eng = item._engine || item._assignedEngine || "";
  const engTag = eng === "align"
    ? `<span class="src-badge lib">✨ Căn lời AI</span>`
    : eng === "autopilot"
      ? `<span class="src-badge ytm">🤖 Autopilot</span>`
      : eng === "client"
      ? `<span class="src-badge audio">🖥️ Trình duyệt AI</span>`
      : eng === "official"
        ? `<span class="src-badge lib">💿 Official</span>`
        : eng === "local"
          ? `<span class="src-badge audio">⚡ Local</span>`
          : eng === "mvsep"
            ? `<span class="src-badge ytm">☁️ MVSep</span>`
            : "";
  const headHtml = `
    <div class="status-job-head">
      ${engTag}
      <span class="status-job-title">${escapeHtml(item.title || "Đang tách beat")}</span>
    </div>
    <div class="status-job-msg">${escapeHtml(item.message || "Đang xử lý...")}</div>
  `;
  const q = item.queueInfo;
  if (!q) {
    return headHtml;
  }
  let pct = eng === "align" ? 12 : 15;
  const pctMatch = String(item.message || q.detail || "").match(/(\d{1,3})%/);
  if (pctMatch) {
    pct = Math.max(5, Math.min(98, parseInt(pctMatch[1], 10)));
  } else if (q.status === "processing" || q.status === "merging") {
    pct = eng === "align" ? 18 : 88;
  } else if (q.current_order != null && q.queue_count > 0) {
    pct = Math.max(8, Math.min(85, Math.round(((q.queue_count - q.current_order + 1) / q.queue_count) * 80)));
  }
  const orderTxt = (q.current_order != null && q.queue_count)
    ? `Hàng đợi: ${q.current_order} / ${q.queue_count}`
    : `${escapeHtml(q.detail || q.status || "đang xử lý")}`;
  const etaId = `eta-${String(item.uid || "manual").replace(/\W/g, "")}`;
  const etaTxt = item._eta != null ? `~${fmtEta(item._eta).replace(/^~/, "")}` : (pctMatch ? `${pct}%` : "");
  return `
    ${headHtml}
    <div class="queue-bar-wrap"><div class="queue-bar-fill" style="width:${pct}%"></div></div>
    <div class="queue-meta">
      <span>${orderTxt}</span>
      <span id="${etaId}">${etaTxt}</span>
    </div>
  `;
}

function renderStatusBanner(overrideItem) {
  if (overrideItem !== undefined) {
    manualTracker = overrideItem;
  }
  const items = [];
  for (const job of activeJobs) {
    if (!job._cancelled) items.push(job);
  }
  for (const alignJob of activeAlignJobs.values()) {
    items.push(alignJob);
  }
  if (autopilotTracker && !items.includes(autopilotTracker)) {
    items.push(autopilotTracker);
  }
  if (manualTracker && !items.includes(manualTracker)) {
    items.push(manualTracker);
  }
  if (!items.length) {
    statusBanner.classList.remove("visible");
    clearTimeout(statusBanner._clearTimer);
    statusBanner._clearTimer = setTimeout(() => {
      if (!statusBanner.classList.contains("visible")) statusBanner.innerHTML = "";
    }, 320);
    return;
  }
  clearTimeout(statusBanner._clearTimer);
  const prevMsg = statusBanner.dataset.lastMsg || "";
  const nextMsg = items.map(it => it.message || "").join("|");
  statusBanner.innerHTML = items
    .map((it, i) => `<div style="${i > 0 ? "margin-top:10px;padding-top:10px;border-top:1px solid var(--glass-border);" : ""}">${_renderSingleJobHtml(it)}</div>`)
    .join("");
  if (prevMsg && prevMsg !== nextMsg && !liteMode) {
    statusBanner.querySelectorAll(".status-job-msg").forEach(el => el.classList.add("fx-text-blur-swap"));
  }
  statusBanner.dataset.lastMsg = nextMsg;
  statusBanner.classList.add("visible");
}

function bumpQueueButton() {
  const btn = document.getElementById("btn-queue");
  if (!btn) return;
  btn.classList.remove("badge-bump");
  void btn.offsetWidth;
  btn.classList.add("badge-bump");
}

function enqueueSong({ url = "", video_id = "", title = "", artist = "", thumbnail = "", source = "", data = null, requested_by = "" }, playNowIfIdle = true) {
  const isIdle = !currentSong || _clockEnded();
  if (data && playNowIfIdle && isIdle) {
    if (requested_by) data._requested_by = requested_by;
    loadSong(data);
    return;
  }

  const item = {
    uid: Date.now() + Math.random(),
    url: url || (video_id ? `https://www.youtube.com/watch?v=${video_id}` : ""),
    video_id,
    title: title || url,
    artist: artist || "YouTube",
    thumbnail: thumbnail || (video_id ? `/api/thumb/${video_id}` : ""),
    source: source || "",
    requested_by: String(requested_by || "").trim().slice(0, 24),
    status: data ? "ready" : "queued",
    message: data ? "Sẵn sàng phát" : "Đang chờ tới lượt tách...",
    queueInfo: null,
    data,
  };
  playQueue.push(item);
  updateQueueBadge();
  bumpQueueButton();
  showToast(`➕ Đã thêm "${item.title}" vào hàng chờ`);
  runQueueWorker();
}

function pollJobStatus(vid, item) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearInterval(item._etaTimer);
      item._etaTimer = null;
      item._eta = null;
      delete item._cancelPoll;
      resolve(result);
    };

    item._cancelPoll = () => finish({ ok: false, cancelled: true, message: "Đã hủy tác vụ" });
    if (item._cancelled) {
      finish({ ok: false, cancelled: true, message: "Đã hủy tác vụ" });
      return;
    }

    const poll = setInterval(async () => {
      if (item._cancelled) {
        finish({ ok: false, cancelled: true, message: "Đã hủy tác vụ" });
        return;
      }
      try {
        const stRes = await fetch(`/api/status/${encodeURIComponent(vid)}`);
        if (item._cancelled) {
          finish({ ok: false, cancelled: true, message: "Đã hủy tác vụ" });
          return;
        }
        const st = await stRes.json();
        if (st.engine) item._engine = st.engine;
        if (st.status === "done" && st.data) {
          finish({ ok: true, data: st.data });
        } else if (st.status === "cancelled") {
          finish({ ok: false, cancelled: true, message: st.message || "Đã hủy tác vụ" });
        } else if (st.status === "error") {
          finish({ ok: false, message: st.message || "Lỗi tách beat", auto_requested_shop: Boolean(st.auto_requested_shop) });
        } else {
          item.message = st.message || "Đang xử lý...";
          item.queueInfo = st.queue || null;
          if (st.queue && st.queue.eta_seconds != null) {
            item._eta = Number(st.queue.eta_seconds);
            if (!item._etaTimer) {
              const etaId = `eta-${String(item.uid || "manual").replace(/\W/g, "")}`;
              item._etaTimer = setInterval(() => {
                if (item._eta != null && item._eta > 0) {
                  item._eta -= 1;
                  const el = document.getElementById(etaId);
                  if (el) el.textContent = `Dự kiến: ${fmtEta(item._eta)}`;
                }
              }, 1000);
            }
          }
          updateQueueBadge();
          renderStatusBanner();
        }
      } catch (_) {}
    }, 2000);
  });
}

function prefetchNextQueuedSong() {
  const upcoming = playQueue.find(i => i.status === "queued" && !i._cancelled && !i._prefetched && i.url);
  if (!upcoming) return;
  upcoming._prefetched = true;
  const body = { url: upcoming.url };
  if (upcoming.source === "ytmusic") {
    body.custom_title = upcoming.title || "";
    body.custom_artist = upcoming.artist || "";
  }
  fetch("/api/prefetch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});
}

let clientAiReady = false;

async function refreshClientAiRuntimeState() {
  // Trên bản Web (Cloud Mode) ẩn hoàn toàn tách beat trên trình duyệt — việc tách AI do App PC / Kaggle đảm nhiệm
  if (cloudModeActive) {
    clientAiReady = false;
    return false;
  }
  try {
    if (window.KaraokeClientSep) {
      clientAiReady = await window.KaraokeClientSep.shouldUseForCurrentDevice(false);
    } else {
      clientAiReady = false;
    }
  } catch (_) {
    clientAiReady = false;
  }
  return clientAiReady;
}

function _pickEngineSlot() {
  if (clientAiReady && !Array.from(activeJobs).some(j => j._assignedEngine === "client")) {
    return "client";
  }
  if (sepCurrentEngine !== "hybrid" || sepMaxConcurrency < 2) {
    return sepCurrentEngine === "mvsep" ? "mvsep" : "local";
  }
  // Ưu tiên #1 MVSep (Roformer chuẩn phòng thu) cho bài đang thực hiện; nếu MVSep đang bận thì đẩy bài kế song song sang Local Mac GPU!
  const mvsepBusy = Array.from(activeJobs).some(j => j._assignedEngine === "mvsep");
  if (!mvsepBusy) return "mvsep";
  const localBusy = Array.from(activeJobs).some(j => j._assignedEngine === "local");
  if (!localBusy) return "local";
  return "";
}

function _extractYoutubeVideoId(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const m = s.match(/(?:v=|youtu\.be\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{6,20})/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  return "";
}

async function _processSingleQueueItem(nextItem, assignedEngine) {
  activeJobs.add(nextItem);
  nextItem.status = "processing";
  nextItem._assignedEngine = assignedEngine;
  nextItem._engine = assignedEngine;
  nextItem.message = assignedEngine === "client"
    ? "Đang chuẩn bị tách nhạc nền trên trình duyệt..."
    : assignedEngine === "local"
      ? "Đang gửi xử lý trên máy..."
      : assignedEngine === "mvsep"
        ? "Đang gửi xử lý trực tuyến..."
        : "Đang gửi yêu cầu...";
  const abortCtrl = new AbortController();
  nextItem._abortCtrl = abortCtrl;
  updateQueueBadge();
  renderStatusBanner();
  prefetchNextQueuedSong();

  try {
    // Kiểm tra trước xem bài đã có sẵn trong thư viện chưa (tránh lỗi 404 khi gọi /api/process trên web)
    const checkVid = nextItem.video_id || _extractYoutubeVideoId(nextItem.url);
    if (checkVid) {
      try {
        const stRes = await fetch(`/api/status/${encodeURIComponent(checkVid)}`, { signal: abortCtrl.signal });
        if (stRes.ok) {
          const st = await stRes.json();
          if (st.status === "done" && st.data) {
            finishQueueItem(nextItem, st.data);
            return;
          }
        }
      } catch (_) {}
      if (nextItem._cancelled) return;
    }

    // Nhánh tách beat trực tiếp trên trình duyệt (WebGPU / WASM ONNX)
    let serverEngine = assignedEngine;
    if (assignedEngine === "client" && window.KaraokeClientSep) {
      try {
        const clientRes = await window.KaraokeClientSep.separateSong({
          url: nextItem.url,
          title: nextItem.title,
          artist: nextItem.artist,
          source: nextItem.source,
          signal: abortCtrl.signal,
          onProgress: (p) => {
            if (nextItem._cancelled) return;
            if (p.video_id) nextItem.video_id = p.video_id;
            nextItem.message = p.message || nextItem.message;
            nextItem.queueInfo = {
              status: "processing",
              detail: p.stage === "model"
                ? "Tải model AI (1 lần)"
                : p.stage === "upload"
                  ? "Lưu lên Server"
                  : p.provider
                    ? `Trình duyệt ${p.provider}`
                    : "Đang chuẩn bị",
            };
            nextItem._eta = p.etaSeconds != null ? Number(p.etaSeconds) : null;
            updateQueueBadge();
            renderStatusBanner();
          },
        });
        if (nextItem._cancelled) return;
        if (clientRes && clientRes.data) {
          finishQueueItem(nextItem, clientRes.data);
          if (clientRes.provider && clientRes.elapsedSec != null) {
            showToast(`🖥️ Đã tách xong "${clientRes.data.title || nextItem.title}" trên trình duyệt (${clientRes.provider} • ${clientRes.elapsedSec}s)`);
          }
          return;
        }
      } catch (clientErr) {
        if (nextItem._cancelled || clientErr?.name === "AbortError") {
          if (nextItem.video_id) {
            fetch(`/api/cancel/${encodeURIComponent(nextItem.video_id)}`, { method: "POST" }).catch(() => {});
          }
          return;
        }
        console.warn("[ClientAI Fallback -> Server]:", clientErr);
        showToast("⚠️ Trình duyệt AI gặp sự cố — tự chuyển sang tách trên Server...");
        serverEngine = sepCurrentEngine === "mvsep" ? "mvsep" : "local";
        nextItem._assignedEngine = serverEngine;
        nextItem._engine = serverEngine;
        nextItem.queueInfo = null;
        nextItem._eta = null;
        nextItem.message = "Đang chuyển sang tách beat trên Server...";
        renderStatusBanner();
      }
    }

    const processBody = { url: nextItem.url, prefer_engine: serverEngine };
    if (nextItem.source === "ytmusic") {
      processBody.custom_title = nextItem.title || "";
      processBody.custom_artist = nextItem.artist || "";
    }
    const res = await fetch("/api/process", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(processBody),
      signal: abortCtrl.signal,
    });
    const resData = await res.json();
    if (nextItem._cancelled) {
      if (resData?.video_id) {
        fetch(`/api/cancel/${encodeURIComponent(resData.video_id)}`, { method: "POST" }).catch(() => {});
      }
      return;
    }
    if (!res.ok) throw new Error(resData.detail || "Không thể xử lý link này");

    if (resData.status === "done" && resData.data) {
      finishQueueItem(nextItem, resData.data);
      return;
    }

    const vid = resData.video_id;
    nextItem.video_id = vid;
    const outcome = await pollJobStatus(vid, nextItem);
    if (nextItem._cancelled || outcome.cancelled) {
      return;
    }
    if (outcome.ok) {
      finishQueueItem(nextItem, outcome.data);
    } else {
      nextItem.status = "error";
      nextItem.message = outcome.message;
      updateQueueBadge();
      if (cloudModeActive && outcome.auto_requested_shop) {
        showToast(`Đã gửi yêu cầu xử lý bài "${nextItem.title}".`);
      } else {
        showToast(`Không tách được "${nextItem.title}": ${outcome.message}`);
        if (cloudModeActive && nextItem.source !== "library") _showCloudSongErrorShopNudge(nextItem);
      }
    }
  } catch (e) {
    if (nextItem._cancelled || e.name === "AbortError") {
      return;
    }
    nextItem.status = "error";
    nextItem.message = e.message;
    updateQueueBadge();
    if (cloudModeActive && nextItem.source !== "library") _showCloudSongErrorShopNudge(nextItem);
  } finally {
    delete nextItem._abortCtrl;
    activeJobs.delete(nextItem);
    renderStatusBanner();
    runQueueWorker();
  }
}

function runQueueWorker() {
  const maxSlots = Math.max(1, Number(sepMaxConcurrency) || 1);
  while (activeJobs.size < maxSlots) {
    const nextItem = playQueue.find(i => i.status === "queued" && !i._cancelled);
    if (!nextItem) break;
    const slot = _pickEngineSlot();
    if (!slot) break;
    _processSingleQueueItem(nextItem, slot);
  }
  prefetchNextQueuedSong();
  renderStatusBanner();
}

function finishQueueItem(item, songData) {
  if (item._cancelled) return;
  activeJobs.delete(item);
  item.status = "ready";
  item.data = songData;
  item.title = songData.title || item.title;
  item.artist = songData.artist || item.artist;
  item.video_id = songData.video_id;
  item.thumbnail = `/api/thumb/${songData.video_id}`;
  item.message = "Sẵn sàng phát";
  item.queueInfo = null;
  renderStatusBanner();

  if (!currentSong || _clockEnded()) {
    const idx = playQueue.indexOf(item);
    if (idx !== -1) playQueue.splice(idx, 1);
    loadSong(songData);
  } else {
    showToast(`✅ Đã tách xong "${item.title}" (sẵn sàng trong hàng chờ)`);
  }
  updateQueueBadge();
}

function playNextInQueue() {
  const idx = playQueue.findIndex(i => i.status === "ready" && i.data);
  if (idx === -1) {
    if (playQueue.length > 0) showToast("⏳ Bài tiếp theo vẫn đang tách beat, vui lòng đợi...");
    else showToast("Hàng chờ đang trống.");
    return;
  }
  const [item] = playQueue.splice(idx, 1);
  updateQueueBadge();
  if (item.requested_by) item.data._requested_by = item.requested_by;
  loadSong(item.data);
}

function _handlePlaybackEnded() {
  releaseWakeLock();
  if (window.HostScoreboard?.onSongEnded()) {
    return;
  }
  // Chế độ duyệt bài (chỉ PC): khi kết thúc 1 bài chưa duyệt hoặc đang bật Duyệt bài -> hiện nút xác nhận hoàn thiện!
  if (!cloudModeActive && currentSong && (reviewModeActive || !currentSong.approved)) {
    openReviewConfirmForSong(currentSong, true);
    return;
  }
  _advanceAfterSongEnded();
}

audio.addEventListener("ended", _handlePlaybackEnded);

function _advanceAfterSongEnded() {
  if (playQueue.some(i => i.status === "ready" && i.data)) {
    if (window.MicHandoff?.showForNextReady()) return;
    playNextInQueue();
    return;
  }
  const hasPending = playQueue.some(i => i.status === "queued" || i.status === "processing");
  if (!hasPending && autoplayEnabled) {
    _playAutoplayNext();
    return;
  }
  returnToHomeStage(true, hasPending);
}

function openQueuePanel(toggleIfOpen = false) {
  const panel = document.getElementById("side-panel");
  if (toggleIfOpen && panel?.classList.contains("open") && currentPanelMode === "queue") {
    closePanel();
    return;
  }
  const switchingTab = Boolean(panel?.classList.contains("open") && currentPanelMode !== "queue");
  currentPanelMode = "queue";
  document.getElementById("panel-filter").style.display = "none";
  showPanel(`🎶 Hàng chờ (${playQueue.length})`, "queue", switchingTab);
  renderQueueList(true);
}

function renderQueueList(animate = false) {
  const list = document.getElementById("panel-list");
  list.innerHTML = "";

  // Queue summary header with total remaining time
  if (playQueue.length) {
    const totalSec = playQueue.reduce((sum, item) => sum + (item.data?.duration || item.duration || 0), 0);
    const readySec = playQueue.filter(i => i.status === "ready").reduce((sum, item) => sum + (item.data?.duration || item.duration || 0), 0);
    const pendingSec = totalSec - readySec;
    const fmtTotal = fmtTime(totalSec);
    const fmtReady = fmtTime(readySec);
    const fmtPending = fmtTime(pendingSec);

    const summary = document.createElement("div");
    summary.className = "queue-summary";
    summary.style.cssText = "padding:8px 12px;margin-bottom:4px;background:rgba(255,255,255,0.04);border-radius:10px;border:1px solid var(--glass-border);display:flex;flex-wrap:wrap;gap:12px;align-items:center;font-size:12.5px;color:var(--muted)";
    summary.innerHTML = `
      <span>🎵 <strong>${playQueue.length}</strong> bài</span>
      <span>⏱ Tổng: <strong>${fmtTotal}</strong></span>
      <span style="color:#86efac">✅ Sẵn sàng: <strong>${fmtReady}</strong></span>
      <span style="color:#fcd34d">⏳ Đang xử lý: <strong>${fmtPending}</strong></span>
    `;
    list.appendChild(summary);
  }

  if (!playQueue.length) {
    list.innerHTML += "<div style='padding:12px;color:var(--muted)'>Hàng chờ trống. Tìm bài hát hoặc chọn từ Thư viện để thêm vào!</div>";
    return;
  }
  playQueue.forEach((item, idx) => {
    const engPrefix = item._engine === "local" ? "[Local] " : item._engine === "mvsep" ? "[MVSep] " : "";
    const badge = item.status === "ready" ? "✅ Sẵn sàng"
      : item.status === "processing" ? `⏳ ${engPrefix}${item.message}`
      : item.status === "error" ? `❌ ${item.message}`
      : "🕒 Chờ tách";
    const div = document.createElement("div");
    div.className = animate ? "song-item stagger-in" : "song-item";
    div.draggable = true;
    div.dataset.queueIdx = idx;
    if (animate) div.style.animationDelay = `${Math.min(idx, 8) * 24}ms`;
    div.innerHTML = `
      ${item.thumbnail ? `<img src="${escapeHtml(item.thumbnail)}" alt="" onerror="this.style.display='none'" />` : ""}
      <div class="song-meta" style="flex:1;min-width:0;cursor:grab;">
        <div class="song-title">${idx + 1}. ${escapeHtml(item.title)}${item.requested_by ? `<span class="requester-pill">👤 ${escapeHtml(item.requested_by)}</span>` : ""}</div>
        <div class="song-sub">${escapeHtml(badge)}</div>
      </div>
      <div class="song-actions">
        ${item.status === "ready" ? `<button class="icon-btn primary" title="Hát ngay" onclick="playQueueIndex(${idx})">▶</button>` : ""}
        ${(item.status === "error" && cloudModeActive) ? `<button class="icon-btn primary" title="Gửi về máy Mac chủ shop tải & tách hộ" onclick="requestShopForQueueIndex(${idx})">💻 Nhờ tách</button>` : ""}
        ${idx > 0 ? `<button class="icon-btn" title="Đưa lên đầu" onclick="moveQueueTop(${idx})">⬆</button>` : ""}
        <button class="icon-btn danger" title="Xóa khỏi hàng chờ" onclick="removeQueueIndex(${idx})">✕</button>
      </div>
      <div class="drag-handle" title="Kéo thả để sắp xếp" style="width:28px;height:28px;display:flex;align-items:center;justify-content:center;color:var(--muted);cursor:grab;flex-shrink:0;">⋮⋮</div>
    `;
    // Drag & drop handlers
    div.addEventListener("dragstart", (e) => {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", idx);
      div.classList.add("dragging");
    });
    div.addEventListener("dragend", () => {
      div.classList.remove("dragging");
      document.querySelectorAll("#panel-list .song-item.drag-over").forEach(el => el.classList.remove("drag-over"));
    });
    div.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const targetIdx = Number(e.currentTarget.dataset.queueIdx);
      const dragIdx = Number(e.dataTransfer.getData("text/plain"));
      if (dragIdx !== targetIdx) {
        e.currentTarget.classList.add("drag-over");
      }
    });
    div.addEventListener("dragleave", (e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) {
        e.currentTarget.classList.remove("drag-over");
      }
    });
    div.addEventListener("drop", (e) => {
      e.preventDefault();
      e.currentTarget.classList.remove("drag-over");
      const targetIdx = Number(e.currentTarget.dataset.queueIdx);
      const dragIdx = Number(e.dataTransfer.getData("text/plain"));
      if (dragIdx !== targetIdx) {
        const [item] = playQueue.splice(dragIdx, 1);
        playQueue.splice(targetIdx, 0, item);
        renderQueueList(false);
        updateQueueBadge();
        showToast(`🔀 Đã di chuyển "${item.title}" đến vị trí ${targetIdx + 1}`);
      }
    });
    list.appendChild(div);
  });
}

function playQueueIndex(idx) {
  const item = playQueue[idx];
  if (!item || !item.data) return;
  playQueue.splice(idx, 1);
  updateQueueBadge();
  closePanel();
  if (item.requested_by) item.data._requested_by = item.requested_by;
  loadSong(item.data);
}
function moveQueueTop(idx) {
  const [item] = playQueue.splice(idx, 1);
  playQueue.unshift(item);
  updateQueueBadge();
}
function removeQueueIndex(idx) {
  const [item] = playQueue.splice(idx, 1);
  if (item) {
    item._cancelled = true;
    activeJobs.delete(item);
    if (item.status === "processing") {
      item._abortCtrl?.abort();
      item._cancelPoll?.();
      renderStatusBanner();
      if (item.video_id) {
        fetch(`/api/cancel/${encodeURIComponent(item.video_id)}`, { method: "POST" }).catch(() => {});
      }
      showToast(`🛑 Đã dừng và xóa "${item.title}" khỏi hàng chờ`);
    }
  }
  updateQueueBadge();
}

// ================= SEARCH & EXPLORE =================

function closeSearchPanel() {
  const p = document.getElementById("search-results-panel");
  if (p) p.classList.remove("open");
}

function renderSourceBadge(item) {
  if (!item) return "";
  if (item.source === "library" || item.is_cached) {
    return `<span class="src-badge lib">Có sẵn</span>`;
  }
  if (!item.badge) return "";
  const cls = item.source === "ytmusic" ? "ytm"
    : item.source === "official_audio" ? "audio"
    : "";
  return `<span class="src-badge ${cls}">${escapeHtml(item.badge)}</span>`;
}

async function selectSearchResult(item) {
  closeSearchPanel();
  const channelName = item.artist || item.channel || "YouTube Music";
  const isLibItem = Boolean(item.is_cached || item.source === "library");
  const targetVid = (item.is_cached && item.cached_video_id) ? item.cached_video_id : item.video_id;
  if (isLibItem && targetVid) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`/api/status/${encodeURIComponent(targetVid)}`);
        if (!res.ok) continue;
        const st = await res.json();
        if (st.status === "done" && st.data) {
          enqueueSong({
            url: `https://www.youtube.com/watch?v=${targetVid}`,
            video_id: targetVid,
            title: st.data.title || item.title,
            artist: st.data.artist || channelName,
            thumbnail: `/api/thumb/${targetVid}`,
            source: "library",
            data: st.data,
          }, true);
          return;
        }
      } catch (_) {}
    }
    showToast("Không tải được bài hát, vui lòng thử lại.");
    return;
  }
  enqueueSong({
    url: item.url,
    video_id: item.video_id || "",
    title: item.title,
    artist: channelName,
    thumbnail: item.thumbnail,
    source: item.source || "",
  }, true);
}

function buildZunniSecretSearchRow() {
  const isEn = (() => { try { return localStorage.getItem("ks_lang") === "en"; } catch (_) { return false; } })();
  const sub = isEn ? "Zunni Music Player" : "Trình phát nhạc Zunni";
  const row = document.createElement("div");
  row.className = "song-item clickable stagger-in";
  row.style.cssText = "border:1px solid rgba(250,36,60,0.35);background:linear-gradient(90deg,rgba(250,36,60,0.14),rgba(124,58,237,0.08));";
  row.innerHTML = `
    <div style="width:46px;height:46px;border-radius:8px;flex-shrink:0;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,#FF4D64,#FA243C);box-shadow:0 4px 12px rgba(250,36,60,0.35);" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 10l1.5-5h15L21 10"/>
        <path d="M3 10c0 1.4 1.1 2.5 2.5 2.5S8 11.4 8 10c0 1.4 1.1 2.5 2.5 2.5S13 11.4 13 10c0 1.4 1.1 2.5 2.5 2.5S18 11.4 18 10c0 1.4 1.1 2.5 2.5 2.5"/>
        <path d="M5 12.5V20h14v-7.5"/>
        <path d="M9.5 20v-4.5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1V20" fill="rgba(255,255,255,0.28)"/>
        <path d="M3 20h18"/>
      </svg>
    </div>
    <div class="song-meta">
      <div class="song-title">zunni</div>
      <div class="song-sub">${escapeHtml(sub)}</div>
    </div>
  `;
  row.onclick = () => {
    closeSearchPanel();
    openZunniMusicPlayer();
  };
  return row;
}

async function runDirectSearch(queryText) {
  const panel = document.getElementById("search-results-panel");
  if (!panel) return;
  const isZunniSecret = String(queryText || "").trim().toLowerCase().includes("zunni");
  panel.classList.add("open");
  const searchWaitMsg = cloudModeActive
    ? `Đang tìm trong thư viện cho "${escapeHtml(queryText)}"...`
    : `Đang tìm cho "${escapeHtml(queryText)}"...`;
  panel.innerHTML = `<div style="padding:10px;font-size:13px;color:var(--muted);">${searchWaitMsg}</div>`;
  if (isZunniSecret) {
    panel.innerHTML = "";
    panel.appendChild(buildZunniSecretSearchRow());
  }
  try {
    const res = await fetch(`/api/search?q=${encodeURIComponent(queryText)}&limit=8`);
    const data = window.safeJson ? await window.safeJson(res) : await res.json();
    if (!res.ok) throw new Error(data.detail || `Lỗi tìm kiếm (HTTP ${res.status})`);
    const list = data.results || [];
    if (!list.length) {
      if (isZunniSecret) {
        panel.innerHTML = "";
        panel.appendChild(buildZunniSecretSearchRow());
      } else {
        panel.innerHTML = `<div style="padding:10px;font-size:13px;color:var(--muted);">Không tìm thấy bài phù hợp.</div>`;
      }
      return;
    }
    panel.innerHTML = "";
    if (isZunniSecret) {
      panel.appendChild(buildZunniSecretSearchRow());
    }
    const head = document.createElement("div");
    head.style.cssText = "display:flex;justify-content:space-between;align-items:center;padding:4px 8px;font-size:12px;color:var(--muted);";
    const localNote = data.local_count ? ` (${data.local_count} có sẵn)` : "";
    head.innerHTML = `<span>Kết quả tìm kiếm${localNote}</span><button type="button" onclick="closeSearchPanel()" style="padding:3px 8px;font-size:12px;">Đóng</button>`;
    panel.appendChild(head);

    list.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = "song-item clickable stagger-in";
      row.style.animationDelay = `${Math.min(idx, 8) * 22}ms`;
      const channelName = item.artist || item.channel || "YouTube Music";
      const durText = item.duration || (item.duration_sec ? fmtTime(item.duration_sec) : "");
      const srcBadge = renderSourceBadge(item);
      const shopBtnHtml = (cloudModeActive && !item.is_cached)
        ? `<button type="button" class="icon-btn" data-act="shop-song" title="Gửi yêu cầu thêm bài này">Yêu cầu</button>`
        : "";
      row.innerHTML = `
        ${item.thumbnail ? `<img src="${escapeHtml(item.thumbnail)}" alt="" onerror="this.style.display='none'" style="width:46px;height:46px;border-radius:8px;object-fit:cover;" />` : ""}
        <div class="song-meta">
          <div class="song-title">${escapeHtml(item.title)}</div>
          <div class="song-sub">${srcBadge}${escapeHtml(channelName)}${durText ? " • " + escapeHtml(durText) : ""}</div>
        </div>
        ${shopBtnHtml}
      `;
      const sBtn = row.querySelector('[data-act="shop-song"]');
      if (sBtn) {
        sBtn.onclick = (ev) => {
          ev.stopPropagation();
          closeSearchPanel();
          openShopSongRequestModal({
            video_id: item.video_id || "",
            url: item.url || (item.video_id ? `https://www.youtube.com/watch?v=${item.video_id}` : ""),
            title: item.title,
            artist: channelName,
          });
        };
      }
      row.onclick = () => selectSearchResult(item);
      panel.appendChild(row);
    });
  } catch (e) {
    if (isZunniSecret) {
      panel.innerHTML = "";
      panel.appendChild(buildZunniSecretSearchRow());
    } else {
      panel.innerHTML = `<div style="padding:10px;font-size:13px;color:#ff6b81;">Lỗi tìm kiếm: ${escapeHtml(e.message)}</div>`;
    }
  }
}

function isUrlQuery(val) {
  return val.includes("youtube.com") || val.includes("youtu.be") || /^https?:\/\//i.test(val);
}

function updateSubmitHint() {
  const inp = document.getElementById("query-input");
  const btn = document.getElementById("btn-submit-query");
  if (!inp || !btn) return;
  const val = inp.value.trim();
  if (!val) {
    btn.title = "Enter: Tìm kiếm (từ khóa) hoặc Tách beat (link YouTube)";
  } else if (isUrlQuery(val)) {
    btn.title = "Enter để tách beat từ link này";
  } else {
    btn.title = "Enter để tìm kiếm bài hát";
  }
}

async function handleSearchOrUrl() {
  const inp = document.getElementById("query-input");
  const val = (inp ? inp.value : "").trim();
  if (!val) {
    inp?.focus();
    return;
  }
  if (isUrlQuery(val)) {
    inp.value = "";
    updateSubmitHint();
    closeSearchPanel();
    enqueueSong({ url: val, title: val }, true);
    return;
  }
  runDirectSearch(val);
}

async function pasteLinkToQueue() {
  try {
    const txt = (await navigator.clipboard.readText() || "").trim();
    if (txt.includes("youtube.com") || txt.includes("youtu.be")) {
      enqueueSong({ url: txt, title: txt }, true);
    } else {
      showToast("⚠️ Clipboard chưa có link YouTube/YT Music.");
    }
  } catch (_) {
    const manual = await (window.uiPrompt
      ? window.uiPrompt("Dán link bài hát từ YouTube / YT Music:", "", { title: "📋 Dán link YouTube" })
      : Promise.resolve(prompt("Dán link bài hát từ YouTube / YT Music:")));
    if (manual && manual.trim()) {
      enqueueSong({ url: manual.trim(), title: manual.trim() }, true);
    }
  }
}

function openExploreModal() {
  const modal = document.getElementById("explore-modal");
  if (!modal) return;
  if (modal.classList.contains("open")) {
    closeExploreModal();
    return;
  }
  window.AnchoredPopover?.closeOthers("explore-modal");
  const box = modal.querySelector(".modal-box");
  if (box && window.AnchoredPopover) {
    const isPhone = document.body.classList.contains("ui-phone");
    const targetW = isPhone ? Math.min(window.innerWidth - 16, 460) : Math.min(840, window.innerWidth - 28);
    window.AnchoredPopover.anchor(box, ["btn-explore", "mnav-explore"], {
      width: targetW,
      gap: 10,
      preferBottomOnPhone: true,
    });
  }
  modal.classList.add("open");
  document.getElementById("btn-explore")?.classList.add("active");
  loadExploreFeed(currentExploreCategory, false);
}
function closeExploreModal() {
  const modal = document.getElementById("explore-modal");
  modal?.classList.remove("open");
  modal?.querySelector(".modal-box")?.classList.remove("pop-opening");
  document.getElementById("btn-explore")?.classList.remove("active");
}

async function loadExploreFeed(category = "trending", refresh = false) {
  currentExploreCategory = category;
  document.querySelectorAll(".explore-cat-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.cat === category);
  });
  const grid = document.getElementById("explore-grid");
  if (!grid) return;
  grid.innerHTML = `<div style="opacity:0.75;padding:12px;">Đang tải danh sách bài hát...</div>`;

  try {
    const res = await fetch(`/api/explore?category=${encodeURIComponent(category)}&refresh=${refresh ? "1" : "0"}`);
    const data = await res.json();
    const items = data.items || [];
    if (!items.length) {
      grid.innerHTML = `<div style="opacity:0.75;padding:12px;">Không có dữ liệu gợi ý.</div>`;
      return;
    }
    grid.innerHTML = "";
    items.forEach((item, idx) => {
      const card = document.createElement("div");
      card.className = "explore-card";
      card.style.animationDelay = `${Math.min(idx, 10) * 24}ms`;
      const badgeHtml = item.is_cached
        ? `<span style="position:absolute;top:8px;left:8px;padding:2px 7px;border-radius:999px;font-size:10.5px;font-weight:700;background:rgba(16,185,129,0.9);color:#052e16;box-shadow:0 2px 8px rgba(0,0,0,0.35);">✅ Có sẵn</span>`
        : (item.badge
          ? `<span style="position:absolute;top:8px;left:8px;padding:2px 7px;border-radius:999px;font-size:10.5px;font-weight:700;background:rgba(15,15,22,0.78);backdrop-filter:blur(8px);border:1px solid rgba(255,255,255,0.2);color:${item.source === "ytmusic" ? "#ffb4be" : "#86efac"};">${escapeHtml(item.badge)}</span>`
          : "");
      card.innerHTML = `
        <div style="position:relative;width:100%;aspect-ratio:1/1;background:#0d0f17;overflow:hidden;">
          <img src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" style="width:100%;height:100%;object-fit:cover;" />
          ${badgeHtml}
        </div>
        <div style="padding:10px;display:flex;flex-direction:column;gap:4px;">
          <div style="font-size:13px;font-weight:600;line-height:1.35;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${escapeHtml(item.title)}</div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
            <div style="font-size:12px;opacity:0.7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;">${escapeHtml(item.artist || "YouTube Music")}</div>
            ${(cloudModeActive && !item.is_cached) ? `<button type="button" class="icon-btn" data-act="explore-shop" title="Nhờ chủ shop (máy Mac M1) tải & tách bài này hộ" style="padding:3px 6px;font-size:11px;">📩</button>` : ""}
          </div>
        </div>
      `;
      const expShopBtn = card.querySelector('[data-act="explore-shop"]');
      if (expShopBtn) {
        expShopBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          closeExploreModal();
          openShopSongRequestModal({
            video_id: item.video_id,
            url: item.url || `https://www.youtube.com/watch?v=${item.video_id}`,
            title: item.title,
            artist: item.artist || "YouTube Music",
          });
        });
      }
      card.addEventListener("click", async () => {
        closeExploreModal();
        const cachedVid = item.cached_video_id || (item.is_cached ? item.video_id : "");
        if (cachedVid) {
          try {
            const st = await (await fetch(`/api/status/${encodeURIComponent(cachedVid)}`)).json();
            if (st.status === "done" && st.data) {
              enqueueSong({
                url: `https://www.youtube.com/watch?v=${cachedVid}`,
                video_id: cachedVid,
                title: st.data.title || item.title,
                artist: st.data.artist || item.artist || "YouTube Music",
                thumbnail: `/api/thumb/${cachedVid}`,
                source: "library",
                data: st.data,
              }, true);
              return;
            }
          } catch (_) {}
        }
        const watchUrl = item.url || `https://www.youtube.com/watch?v=${item.video_id}`;
        showToast(`🎶 Đã chọn "${item.title}" — bắt đầu tách beat...`);
        enqueueSong({
          url: watchUrl,
          video_id: item.video_id,
          title: item.title,
          artist: item.artist || "YouTube Music",
          thumbnail: item.thumbnail || `/api/thumb/${item.video_id}`,
          source: item.source || "",
        }, true);
      });
      grid.appendChild(card);
    });
  } catch (err) {
    grid.innerHTML = `<div style="color:#f87171;padding:12px;">Lỗi tải Khám phá: ${escapeHtml(err.message)}</div>`;
  }
}

// ================= PLAYBACK & SYNC =================

function togglePlay() {
  if (!_hasActiveAudio()) return;
  if (_clockPaused()) _playPlayback(); else _pausePlayback();
}

let _lastVocalSeekMs = 0;
let _vocalSeekLeadSec = 0;
let _pendingVocalSeek = null;

function _seekVocalToAudio(targetSec) {
  if (!vocalAudio || vocalAudio.readyState < 1) return;
  const dur = Number.isFinite(vocalAudio.duration) && vocalAudio.duration > 0 ? vocalAudio.duration : 0;
  let nextTime = Math.max(0, targetSec);
  if (dur > 0) nextTime = Math.min(dur, nextTime);
  _pendingVocalSeek = null;
  try {
    vocalAudio.currentTime = nextTime;
    _lastVocalSeekMs = Date.now();
  } catch (_) {}
}

function _isSoloOriginalMode() {
  return (
    !hasSeparateVocals &&
    !guideVocalActive &&
    vocalLevel >= 0.99 &&
    Boolean(vocalAudio && vocalAudio.getAttribute("src") && vocalAudio.readyState >= 1)
  );
}

// Returns whichever clock object the user is actually hearing (0.000ms AudioBufferSourceNode or native <audio>).
function _getActiveAudioEl() {
  if (_bufActive()) return _bufClockAdapter;
  return _isSoloOriginalMode() ? vocalAudio : audio;
}

function syncVocalNow(forcePlay = false, tight = false) {
  if (!vocalAudio || !vocalAudio.getAttribute("src")) return;
  if (vocalAudio.readyState < 1 || vocalAudio.seeking) return;
  try {
    const baseRate = Number.isFinite(playbackTempo) ? playbackTempo : 1;
    // LUÔN giữ playbackRate cố định bằng audio chính — tránh Safari/WebAudio bị warble hoặc chạy nhanh hơn lời!
    if (Math.abs((vocalAudio.playbackRate || 1) - baseRate) > 0.002) {
      vocalAudio.preservesPitch = true;
      vocalAudio.webkitPreservesPitch = true;
      vocalAudio.playbackRate = baseRate;
    }

    const nowMs = Date.now();

    // In solo original.mp3 mode, vocalAudio IS what the user hears — never seek it; gently pull silent audio instead.
    if (_isSoloOriginalMode() && !tight) {
      if (
        !audio.paused &&
        audio.readyState >= 1 &&
        !audio.seeking &&
        Math.abs((audio.currentTime || 0) - (vocalAudio.currentTime || 0)) > 0.45 &&
        nowMs - _lastVocalSeekMs > 2500
      ) {
        try {
          audio.currentTime = vocalAudio.currentTime || 0;
          _lastVocalSeekMs = nowMs;
        } catch (_) {}
      }
      if (forcePlay && !audio.paused && vocalAudio.paused && vocalAudio.readyState >= 2) {
        vocalAudio.play().catch(() => {});
      }
      return;
    }

    const target = Math.max(0, audio.currentTime || 0);
    const cur = vocalAudio.currentTime || 0;
    const drift = Math.abs(target - cur);
    const isAudible = effectiveVocalLevel > 0.005 || guideVocalActive;

    // KHÔNG bao giờ pause audio chính khi đang phát để tránh vòng lặp giựt giựt (pause/seek/play liên tục).
    // Trên macOS WKWebView, mỗi lần seek MP3 đang phát bị stall ~300-380ms -> chỉ seek lại khi lệch thực sự lớn (>= 0.50s)!
    if (tight) {
      if (drift > 0.15 && vocalAudio.readyState >= 1) {
        _seekVocalToAudio(target);
      }
    } else if (
      drift > (isAudible ? 0.50 : 0.65) &&
      (vocalAudio.readyState >= 2 || (cur < 0.05 && target > 0.5)) &&
      nowMs - _lastVocalSeekMs > 3000
    ) {
      _seekVocalToAudio(target);
    }

    if (forcePlay && !audio.paused && vocalAudio.paused && vocalAudio.readyState >= 2) {
      vocalAudio.play().catch(() => {});
    }
  } catch (_) {}
}

function _setPlayButtonState(isPlaying) {
  const btn = document.getElementById("btn-play");
  const lbl = document.getElementById("btn-play-label");
  if (!btn) return;
  const changed = btn.classList.contains("is-playing") !== Boolean(isPlaying);
  btn.classList.toggle("is-playing", Boolean(isPlaying));
  if (lbl) {
    lbl.textContent = isPlaying ? "Tạm dừng" : "Phát";
    if (changed && !liteMode) {
      lbl.classList.remove("fx-blur-swap");
      void lbl.offsetWidth;
      lbl.classList.add("fx-blur-swap");
    }
  }
}

audio.addEventListener("play", () => {
  // Chỉ gắn WebAudio (createMediaElementSource) khi thực sự đổi Tone != 0.
  // Tone = 0 phát thẳng native <audio> để tránh lỗi dồn buffer / speed-up của WebKit (Safari & Tauri WKWebView).
  if (pitchSemitones !== 0 && !_audioCtx) initAudioGraph();
  if (_audioCtx && _audioCtx.state === "suspended") _audioCtx.resume().catch(() => {});
  _setPlayButtonState(true);
  syncVocalNow(true, true);
  if (lyricPlayer && lyricPlayer.resume) lyricPlayer.resume();
  window._wakeLyricLoop?.();
});

audio.addEventListener("pause", () => {
  _setPlayButtonState(false);
  vocalAudio.pause();
  if (lyricPlayer && lyricPlayer.pause) lyricPlayer.pause();
  if (bgRender && bgRender.pause) bgRender.pause();
});

audio.addEventListener("waiting", () => {
  if (!_isSoloOriginalMode() && vocalAudio && !vocalAudio.paused) vocalAudio.pause();
});
audio.addEventListener("playing", () => {
  syncVocalNow(true, false);
  window._wakeLyricLoop?.();
});
audio.addEventListener("seeked", () => {
  _resetCrossfadeGain();
  applyAudioMix();
  syncVocalNow(!audio.paused, true);
  window._wakeLyricLoop?.();
});
vocalAudio.addEventListener("canplay", () => {
  if (!audio.paused) syncVocalNow(true, false);
});

function _updateSeekUI() {
  const clockAudio = _getActiveAudioEl();
  if (!isNaN(clockAudio.duration)) {
    seekBar.max = clockAudio.duration;
    seekBar.value = clockAudio.currentTime;
    document.getElementById("time-cur").textContent = fmtTime(clockAudio.currentTime);
    document.getElementById("time-dur").textContent = fmtTime(clockAudio.duration);
  }
  updateSkipIntroButton();
  updateRapAssistTick();
  updateUpNextBanner();
}

function _handlePlaybackTimeUpdate() {
  if (!_clockPaused()) {
    if (!_bufActive()) syncVocalNow(true);
    // Equal-power Crossfade fade-out trong 2.5s cuối khi có bài tiếp theo
    const dur = _clockDuration();
    const cur = _clockTime();
    const hasNext = (Array.isArray(playQueue) && playQueue.length > 0) || Boolean(autoplayEnabled);
    if (crossfadeEnabled && hasNext && dur > 12 && dur - cur <= 2.5 && dur - cur >= 0) {
      const remRatio = Math.max(0, Math.min(1, (dur - cur) / 2.5));
      _crossfadeGain = Math.max(0.05, Math.sin(remRatio * Math.PI * 0.5));
      _pendingCrossfadeIn = true;
      applyAudioMix();
    } else if (_crossfadeGain < 0.99 && !_crossfadeFadeInRaf) {
      _crossfadeGain = 1.0;
      applyAudioMix();
    }
  }
  if (_bufActive() || !_isSoloOriginalMode()) _updateSeekUI();
}

audio.addEventListener("timeupdate", _handlePlaybackTimeUpdate);

vocalAudio.addEventListener("timeupdate", () => {
  if (_isSoloOriginalMode()) _updateSeekUI();
});

seekBar.addEventListener("input", () => {
  const nextSec = parseFloat(seekBar.value);
  if (!Number.isFinite(nextSec)) return;
  _seekPlayback(nextSec);
  if (lyricPlayer) {
    const ms = Math.max(0, Math.round(nextSec * 1000 + syncOffsetMs));
    lyricPlayer.setCurrentTime(ms, true);
  }
  updateSkipIntroButton();
  updateRapAssistTick();
});

seekBar.addEventListener("change", () => {
  const dur = _clockDuration() || Number(currentSong?.duration || 0);
  const val = Number(seekBar.value || 0);
  // Khi vuốt thanh thời gian tới cuối bài (chỉ PC) -> hiện ngay nút xác nhận bài đã hoàn thiện chưa!
  if (!cloudModeActive && currentSong && dur > 10 && val >= dur - 3.5 && (reviewModeActive || !currentSong.approved)) {
    openReviewConfirmForSong(currentSong, false);
  }
});

let offsetSaveTimer = null;
function saveOffsetToServer() {
  if (!currentSong) return;
  currentSong.offset_ms = syncOffsetMs;
  clearTimeout(offsetSaveTimer);
  offsetSaveTimer = setTimeout(() => {
    fetch(`/api/offset/${encodeURIComponent(currentSong.video_id)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ offset_ms: syncOffsetMs }),
    }).catch(() => {});
  }, 400);
}

function syncOffsetSelect(ms) {
  const sel = document.getElementById("offset-select");
  if (!sel) return;
  const valStr = String(Math.round(Number(ms) || 0));
  // Xóa option tùy chỉnh cũ nếu có
  const oldCustom = sel.querySelector('option[data-custom="1"]');
  if (oldCustom) oldCustom.remove();

  const hasExact = Array.from(sel.options).some((o) => o.value === valStr);
  if (!hasExact) {
    const sec = (Number(valStr) / 1000).toFixed(2);
    const opt = document.createElement("option");
    opt.value = valStr;
    opt.dataset.custom = "1";
    opt.textContent = `${Number(valStr) > 0 ? "+" : ""}${sec}s`;
    sel.appendChild(opt);
  }
  sel.value = valStr;
}

function setOffsetFromSelect(val) {
  const ms = Math.round(Number(val) || 0);
  syncOffsetMs = ms;
  syncOffsetSelect(syncOffsetMs);
  if (lyricPlayer) {
    const curMs = Math.max(0, Math.round(_clockTime() * 1000 + syncOffsetMs));
    lyricPlayer.setCurrentTime(curMs, true);
  }
  saveOffsetToServer();
  updateSkipIntroButton();
  updateVocalCountdown(true);
}

function adjustOffset(deltaMs) {
  syncOffsetMs += deltaMs;
  syncOffsetSelect(syncOffsetMs);
  if (lyricPlayer) {
    const ms = Math.max(0, Math.round(_clockTime() * 1000 + syncOffsetMs));
    lyricPlayer.setCurrentTime(ms, true);
  }
  saveOffsetToServer();
  updateSkipIntroButton();
  updateVocalCountdown(true);
}

function resetOffset() {
  syncOffsetMs = 0;
  syncOffsetSelect(0);
  if (lyricPlayer) {
    const ms = Math.max(0, Math.round(_clockTime() * 1000));
    lyricPlayer.setCurrentTime(ms, true);
  }
  saveOffsetToServer();
  updateSkipIntroButton();
  updateVocalCountdown(true);
}

// ================= MENUS, MODALS & SETTINGS =================

function toggleMoreMenu(e) {
  e.stopPropagation();
  const menu = document.getElementById("more-menu");
  if (!menu) return;
  const willOpen = !menu.classList.contains("open");
  if (willOpen) {
    window.AnchoredPopover?.closeOthers("more-menu");
    const menuW = document.body.classList.contains("ui-phone") ? Math.min(320, window.innerWidth - 16) : Math.min(290, window.innerWidth - 24);
    window.AnchoredPopover?.anchor(menu, "btn-menu", { width: menuW, gap: 10, align: "right" });
    menu.classList.add("open");
  } else {
    menu.classList.remove("open");
  }
  document.getElementById("btn-menu")?.classList.toggle("active", willOpen);
}
function closeMoreMenu() {
  const menu = document.getElementById("more-menu");
  menu?.classList.remove("open", "pop-opening");
  document.getElementById("btn-menu")?.classList.remove("active");
}

// Bấm ra ngoài vùng tối của modal để đóng mượt mà
document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
  backdrop.addEventListener("click", (e) => {
    if (e.target !== backdrop) return;
    switch (backdrop.id) {
      case "lyrics-modal": closeLyricsModal(); break;
      case "sep-modal": closeSeparatorModal(); break;
      case "explore-modal": closeExploreModal(); break;
      case "health-modal": closeHealthModal(); break;
      case "shortcuts-modal": closeShortcutsModal(); break;
      case "shutdown-modal": closeShutdownModal(); break;
      case "setup-wizard-modal": closeSetupWizard(); break;
      case "shop-req-modal": closeShopRequestModal(); break;
      case "shop-inbox-modal": closeShopInboxModal(); break;
      case "playlist-picker-modal": closePlaylistPickerModal(); break;
      case "pin-gate": break; // Không đóng màn hình khóa PIN khi bấm ra ngoài
      default: backdrop.classList.remove("open");
    }
  });
});

document.addEventListener("click", (e) => {
  if (!e.target.closest(".menu-wrap")) closeMoreMenu();
  if (!e.target.closest("#search-results-panel") && !e.target.closest(".search-box")) closeSearchPanel();
  if (!e.target.closest("#vocal-popover-wrap")) closeVocalPopover();
});

function toggleRomanization() {
  romanEnabled = !romanEnabled;
  const btn = document.getElementById("btn-roman");
  btn.classList.toggle("active", romanEnabled);
  btn.textContent = `🔤 Phiên âm KR/JP/CN: ${romanEnabled ? "Bật" : "Tắt"}`;
  if (currentSong) applyLyricsToPlayer(currentSong);
}

function toggleWebGL() {
  webglEnabled = !webglEnabled;
  const btn = document.getElementById("btn-webgl");
  if (btn) {
    btn.classList.toggle("active", webglEnabled && !liteMode);
    btn.textContent = `✨ Nền động: ${webglEnabled ? "Bật" : "Tắt"}`;
  }
  const showBg = webglEnabled && !liteMode;
  const bgEl = document.getElementById("bg-webgl");
  if (bgEl) bgEl.style.display = showBg ? "block" : "none";
  if (bgRender) {
    if (showBg && bgRender.resume) bgRender.resume();
    if (!showBg && bgRender.pause) bgRender.pause();
  }
}

function detectDevicePerformanceHint() {
  const mem = Number(navigator.deviceMemory || 0); // GB (Chrome/Edge/Android)
  const cores = Number(navigator.hardwareConcurrency || 0);
  const isMobile = Boolean(window.matchMedia?.("(pointer: coarse)")?.matches || window.innerWidth < 760);
  const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);

  let softwareGpu = false;
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl") || c.getContext("experimental-webgl");
    if (!gl) {
      softwareGpu = true;
    } else {
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      if (dbg) {
        const renderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "").toLowerCase();
        if (/(swiftshader|llvmpipe|software|microsoft basic render)/.test(renderer)) {
          softwareGpu = true;
        }
      }
    }
  } catch (_) {}

  const reasons = [];
  if (mem > 0 && mem <= 4) reasons.push(`RAM ~${mem} GB`);
  if (cores > 0 && cores <= 4) reasons.push(`${cores} nhân CPU`);
  if (isMobile) reasons.push("thiết bị di động");
  if (softwareGpu) reasons.push("không có tăng tốc GPU WebGL");
  if (reducedMotion) reasons.push("hệ thống đang bật giảm chuyển động");

  const suggestLite = reasons.length > 0;
  const summary = suggestLite
    ? `💡 Gợi ý bật Chế độ nhẹ (${reasons.join(", ")}) để hát mượt và mát máy hơn.`
    : `✅ Thiết bị của bạn đủ mạnh (${cores ? cores + " nhân CPU" : "GPU sẵn sàng"}) — cứ để tắt để dùng full hiệu ứng đẹp!`;
  return { suggestLite, summary };
}

function applyLiteMode(enabled, persist = true) {
  liteMode = Boolean(enabled);
  document.body.classList.toggle("lite-mode", liteMode);
  const btn = document.getElementById("btn-lite-mode");
  if (btn) {
    btn.classList.toggle("active", liteMode);
    btn.textContent = `⚡ Chế độ nhẹ: ${liteMode ? "Bật" : "Tắt"}`;
  }
  refreshClientAiRuntimeState();
  const showBg = webglEnabled && !liteMode;
  const bgEl = document.getElementById("bg-webgl");
  if (bgEl) bgEl.style.display = showBg ? "block" : "none";
  if (bgRender) {
    if (showBg && bgRender.resume) bgRender.resume();
    if (!showBg && bgRender.pause) bgRender.pause();
  }
  if (lyricPlayer && lyricPlayer.setEnableBlur) {
    try { lyricPlayer.setEnableBlur(false); } catch (_) {}
  }
  if (liteMode) {
    const _nt = document.getElementById("np-thumb");
    const _bp = document.getElementById("btn-play");
    if (_nt) _nt.style.transform = "";
    if (_bp) _bp.style.transform = "";
    window.AudioViz?.reset?.();
    window.ThemeFX?.stop?.();
    window.ArtistFX?.clear?.();
  } else if (typeof currentSong !== "undefined" && currentSong) {
    window.ArtistFX?.applyForSong?.(currentSong);
    window.ThemeFX?.onSongLoaded?.(currentSong);
  }
  if (persist) {
    try { localStorage.setItem("karaoke_lite_mode", liteMode ? "1" : "0"); } catch (_) {}
  }
}

function toggleLiteMode() {
  applyLiteMode(!liteMode, true);
  showToast(liteMode ? "⚡ Đã bật Chế độ nhẹ (tắt nền động, bass glow, hiệu ứng đặc biệt & blur nặng)" : "✨ Đã tắt Chế độ nhẹ (bật full hiệu ứng)");
}

// Lyrics Modal + Background AI Auto-Align Progress
function _syncLyricsModalAlignUI() {
  if (!currentSong) return;
  const btn = document.getElementById("btn-auto-align");
  const st = document.getElementById("refetch-status");
  const btnRestore = document.getElementById("btn-restore-lrc");
  if (btnRestore) {
    const canRestore = Boolean(currentSong.original_ttml || currentSong.original_lrc);
    btnRestore.style.display = canRestore ? "inline-flex" : "none";
  }
  const activeJob = activeAlignJobs.get(currentSong.video_id);
  if (activeJob) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ Đang căn từng chữ...";
    }
    if (st) {
      st.style.display = "block";
      st.style.color = "#fcd34d";
      st.textContent = activeJob.message || "✨ Đang căn từng chữ...";
    }
  } else {
    if (btn) {
      if (cloudModeActive) {
        btn.style.display = "none";
      } else {
        btn.style.display = "";
        btn.disabled = false;
        btn.textContent = "✨ Tự đồng bộ từng chữ (AI)";
      }
    }
  }
}

async function openLyricsModal() {
  if (!currentSong) return;
  document.getElementById("lyrics-textarea").value = currentSong.ttml || currentSong.lrc || "";
  document.getElementById("refetch-title").value = currentSong.title || "";
  document.getElementById("refetch-artist").value = currentSong.artist || "";
  const st = document.getElementById("refetch-status");
  if (st) {
    st.style.display = "none";
    st.textContent = "";
  }
  _syncLyricsModalAlignUI();
  renderRapEditorList();
  renderRomanEditorBox();
  document.getElementById("lyrics-modal").classList.add("open");

  // Nếu trước đó user tải lại trang khi server vẫn đang căn lời -> nối lại thanh tiến trình ngay
  const vid = currentSong.video_id;
  if (!activeAlignJobs.has(vid)) {
    try {
      const res = await fetch(`/api/lyrics/${encodeURIComponent(vid)}/align-status`);
      if (res.ok) {
        const sData = await res.json();
        if (sData.status === "aligning") {
          _trackAlignJob(vid, currentSong.title || vid, sData.message || "✨ Đang căn từng chữ...");
        }
      }
    } catch (_) {}
  }
}

function closeLyricsModal() {
  // Chỉ đóng hộp thoại — KHÔNG hủy tiến trình căn lời đang chạy ngầm ở thanh góc trái dưới!
  closeTapSyncPanel();
  document.getElementById("lyrics-modal").classList.remove("open");
}

function _trackAlignJob(targetVid, title, initialMessage) {
  if (activeAlignJobs.has(targetVid)) {
    _syncLyricsModalAlignUI();
    return;
  }

  const tracker = {
    uid: `align-${targetVid}`,
    video_id: targetVid,
    title: title || targetVid,
    _engine: "align",
    message: initialMessage || "✨ Đang khởi chạy AI căn lời từng chữ...",
    queueInfo: { status: "processing", detail: "Đang căn từng chữ (MMS_FA)" },
    _timer: null,
  };
  activeAlignJobs.set(targetVid, tracker);
  renderStatusBanner();
  _syncLyricsModalAlignUI();

  const finishJob = () => {
    clearInterval(tracker._timer);
    tracker._timer = null;
    activeAlignJobs.delete(targetVid);
    renderStatusBanner();
    _syncLyricsModalAlignUI();
  };

  tracker._timer = setInterval(async () => {
    try {
      const sRes = await fetch(`/api/lyrics/${encodeURIComponent(targetVid)}/align-status`);
      if (!sRes.ok) return;
      const sData = await sRes.json();

      if (sData.status === "aligning") {
        tracker.message = sData.message || "✨ Đang căn từng chữ...";
        renderStatusBanner();
        if (currentSong && currentSong.video_id === targetVid) {
          const st = document.getElementById("refetch-status");
          if (st && document.getElementById("lyrics-modal")?.classList.contains("open")) {
            st.style.display = "block";
            st.style.color = "#fcd34d";
            st.textContent = tracker.message;
          }
        }
      } else if (sData.status === "done") {
        finishJob();
        if (sData.data && currentSong && currentSong.video_id === targetVid) {
          currentSong = sData.data;
          const ta = document.getElementById("lyrics-textarea");
          if (ta) ta.value = currentSong.ttml || currentSong.lrc || "";
          await applyLyricsToPlayer(currentSong);
          const st = document.getElementById("refetch-status");
          if (st && document.getElementById("lyrics-modal")?.classList.contains("open")) {
            st.style.display = "block";
            st.style.color = "#86efac";
            st.textContent = sData.message || "✅ Đã đồng bộ lời từng chữ (Word-by-Word) và áp dụng ngay!";
          }
        }
        showToast(`✅ Đã chuyển lời từng chữ cho "${tracker.title}"!`);
      } else if (sData.status === "error") {
        finishJob();
        if (currentSong && currentSong.video_id === targetVid) {
          const st = document.getElementById("refetch-status");
          if (st && document.getElementById("lyrics-modal")?.classList.contains("open")) {
            st.style.display = "block";
            st.style.color = "#fca5a5";
            st.textContent = `❌ ${sData.message || "Lỗi căn lời AI"}`;
          }
        }
        showToast(`❌ Lỗi căn lời "${tracker.title}": ${sData.message || "Lỗi không xác định"}`);
      } else if (sData.status === "idle") {
        finishJob();
      }
    } catch (_) {}
  }, 1200);
}

async function autoAlignLyricsAI() {
  if (!currentSong) return;
  if (!shopCanProcessLocal && cloudModeActive) {
    closeLyricsModal();
    openShopRequestModal();
    return;
  }
  const targetVid = currentSong.video_id;
  if (activeAlignJobs.has(targetVid)) {
    showToast("⏳ Bài này đang được AI căn từng chữ ở góc màn hình...");
    return;
  }

  const ta = document.getElementById("lyrics-textarea");
  const st = document.getElementById("refetch-status");
  const text = (ta?.value || "").trim();
  if (!text) {
    showToast("⚠️ Vui lòng nhập hoặc tìm lời bài hát trước khi căn từng chữ.");
    return;
  }

  const targetTitle = currentSong.title || targetVid;
  _trackAlignJob(targetVid, targetTitle, "✨ Đang khởi chạy AI (MMS_FA) căn lời từng chữ...");

  try {
    const res = await fetch(`/api/lyrics/${encodeURIComponent(targetVid)}/auto-align`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lyrics: text }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Không thể khởi chạy AI căn lời.");
    const job = activeAlignJobs.get(targetVid);
    if (job && data.message) {
      job.message = data.message;
      renderStatusBanner();
    }
    showToast("✨ Đang căn lời từng chữ ở nền — bạn có thể đóng bảng và hát bình thường!");
  } catch (e) {
    const job = activeAlignJobs.get(targetVid);
    if (job) {
      clearInterval(job._timer);
      activeAlignJobs.delete(targetVid);
      renderStatusBanner();
    }
    _syncLyricsModalAlignUI();
    if (st) {
      st.style.display = "block";
      st.style.color = "#fca5a5";
      st.textContent = `❌ ${e.message}`;
    }
  }
}

async function restoreOriginalLyrics() {
  if (!currentSong) return;
  try {
    const res = await fetch(`/api/lyrics/${encodeURIComponent(currentSong.video_id)}/restore-original`, { method: "POST" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Không thể khôi phục lời gốc.");
    currentSong = data.data;
    const ta = document.getElementById("lyrics-textarea");
    if (ta) ta.value = currentSong.ttml || currentSong.lrc || "";
    await applyLyricsToPlayer(currentSong);
    _syncLyricsModalAlignUI();
    renderRomanEditorBox();
    const st = document.getElementById("refetch-status");
    if (st) {
      st.style.display = "block";
      st.style.color = "#86efac";
      st.textContent = "↩️ Đã khôi phục về bản lời gốc!";
    }
    showToast("↩️ Đã khôi phục về bản lời gốc!");
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

function exportCurrentTTML() {
  if (!currentSong) return;
  const raw = (document.getElementById("lyrics-textarea")?.value || currentSong.ttml || "").trim();
  const cleanTtml = extractAndNormalizeTTML(raw);
  if (!cleanTtml) {
    showToast("⚠️ Chưa có nội dung TTML — hãy bấm '✨ Tự đồng bộ từng chữ (AI)' trước!");
    return;
  }
  const safeName = (currentSong.title || currentSong.video_id || "lyrics")
    .replace(/[\\/:*?"<>|]/g, "_")
    .trim();
  const blob = new Blob([cleanTtml], { type: "application/ttml+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${safeName}.ttml`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`⬇️ Đã xuất ${safeName}.ttml`);
}

let _videoExportJobId = null;
let _videoExportPollTimer = null;
let _videoExportSongTitle = "";

function _updateVideoExportUI({ visible, pct = 0, msg = "", elapsed = null, cancellable = true, title = "" }) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct || 0)));
  const tStr = typeof elapsed === "number" && elapsed > 0 ? ` • ${Math.round(elapsed)}s` : "";
  const fullMsg = msg ? `${msg}${tStr}` : "";
  if (title) _videoExportSongTitle = title;

  // Inside lyrics modal
  const wrap = document.getElementById("video-export-progress");
  const bar = document.getElementById("video-export-bar");
  const pctEl = document.getElementById("video-export-pct");
  const msgEl = document.getElementById("video-export-msg");
  const cancelBtn = document.getElementById("btn-export-cancel");
  const btn = document.getElementById("btn-export-video");

  if (wrap) wrap.style.display = visible ? "flex" : "none";
  if (bar) bar.style.width = `${clamped}%`;
  if (pctEl) pctEl.textContent = `${clamped}%`;
  if (msgEl && fullMsg) msgEl.textContent = fullMsg;
  if (cancelBtn) {
    cancelBtn.style.display = cancellable ? "" : "none";
    cancelBtn.disabled = false;
  }

  // Floating status card outside modal (always visible while singing/browsing other songs)
  const fWrap = document.getElementById("video-export-float");
  const fTitle = document.getElementById("video-export-float-title");
  const fPct = document.getElementById("video-export-float-pct");
  const fMsg = document.getElementById("video-export-float-msg");
  const fBar = document.getElementById("video-export-float-bar");
  const fCancel = document.getElementById("btn-export-float-cancel");

  if (fWrap) fWrap.style.display = visible ? "flex" : "none";
  if (fTitle) fTitle.textContent = _videoExportSongTitle ? `🎬 ${_videoExportSongTitle}` : "🎬 Xuất video karaoke";
  if (fPct) fPct.textContent = `${clamped}%`;
  if (fMsg && fullMsg) fMsg.textContent = fullMsg;
  if (fBar) fBar.style.width = `${clamped}%`;
  if (fCancel) {
    fCancel.style.display = cancellable ? "" : "none";
    fCancel.disabled = false;
  }

  if (btn && visible) {
    btn.textContent = clamped >= 100 ? "✅ Hoàn tất 100%" : `⏳ Đang xuất ${clamped}%`;
  }
}

async function cancelVideoExport() {
  const jid = _videoExportJobId;
  const cancelBtn = document.getElementById("btn-export-cancel");
  const fCancel = document.getElementById("btn-export-float-cancel");
  if (cancelBtn) cancelBtn.disabled = true;
  if (fCancel) fCancel.disabled = true;
  if (!jid) return;
  try {
    await fetch(`/api/export/video/cancel/${encodeURIComponent(jid)}`, { method: "POST" });
  } catch (_) {}
}

async function exportCurrentVideo() {
  if (cloudModeActive) {
    showToast("ℹ️ Xuất video karaoke chỉ hỗ trợ trên bản Local.");
    return;
  }
  if (_videoExportJobId) {
    showToast("⏳ Đang có tác vụ xuất video chạy rồi.");
    return;
  }
  if (!currentSong) {
    showToast("ℹ️ Hãy chọn 1 bài hát trước.");
    return;
  }
  if (!currentSong.ttml && !currentSong.lrc) {
    showToast("⚠️ Bài này chưa có lời để xuất video.");
    return;
  }
  if (!currentSong.instrumental_url) {
    showToast("⚠️ Bài này chưa có nhạc nền (instrumental.mp3).");
    return;
  }

  const exportTitle = currentSong.title || currentSong.video_id || "karaoke";
  const btn = document.getElementById("btn-export-video");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "⏳ Đang xuất 0%";
  }
  _updateVideoExportUI({
    visible: true,
    pct: 1,
    msg: "⏳ Đang khởi tạo tác vụ xuất video...",
    cancellable: true,
    title: exportTitle,
  });

  const resetBtn = () => {
    _videoExportJobId = null;
    if (_videoExportPollTimer) {
      clearTimeout(_videoExportPollTimer);
      _videoExportPollTimer = null;
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = "🎬 Xuất Video Karaoke";
    }
  };

  try {
    const rawPreset = document.getElementById("video-export-preset")?.value || "1080p:30";
    const sepIdx = rawPreset.lastIndexOf(":");
    const qVal = sepIdx >= 0 ? rawPreset.slice(0, sepIdx) : rawPreset;
    const fpsVal = sepIdx >= 0 ? rawPreset.slice(sepIdx + 1) : "30";
    const quality = qVal === "720p" ? "720p" : (qVal === "9:16" ? "9:16" : "1080p");
    const fps = parseInt(fpsVal, 10) === 60 ? 60 : 30;
    const audioMode = document.getElementById("video-export-audio")?.value || "beat";
    const includeVocals = audioMode === "vocals";
    const includeGuideVocal = audioMode === "guide";
    const startRaw = parseFloat(document.getElementById("video-export-start")?.value || "");
    const endRaw = parseFloat(document.getElementById("video-export-end")?.value || "");
    const startSec = Number.isFinite(startRaw) && startRaw > 0 ? startRaw : 0;
    const endSec = Number.isFinite(endRaw) && endRaw > startSec ? endRaw : null;
    const includeRoman = document.getElementById("video-export-roman")?.checked !== false;
    const startRes = await fetch("/api/export/video/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        video_id: currentSong.video_id,
        include_vocals: includeVocals,
        include_guide_vocal: includeGuideVocal,
        quality,
        fps,
        include_romanization: includeRoman,
        start_sec: startSec,
        end_sec: endSec,
      }),
    });

    if (!startRes.ok) {
      const err = await startRes.json().catch(() => ({ detail: "Lỗi không rõ" }));
      throw new Error(err.detail || `Lỗi HTTP ${startRes.status}`);
    }

    const { job_id: jobId, filename } = await startRes.json();
    _videoExportJobId = jobId;
    const safeName = exportTitle.replace(/[\\/:*?"<>|]/g, "_").trim();
    const outName = filename || `${safeName}_karaoke.mp4`;

    const poll = async () => {
      try {
        const stRes = await fetch(`/api/export/video/status/${encodeURIComponent(jobId)}`, { cache: "no-store" });
        if (!stRes.ok) {
          const err = await stRes.json().catch(() => ({ detail: "Mất kết nối tác vụ xuất video" }));
          throw new Error(err.detail || `Lỗi HTTP ${stRes.status}`);
        }
        const st = await stRes.json();
        if (st.status === "running") {
          _updateVideoExportUI({
            visible: true,
            pct: st.progress || 0,
            msg: st.message || "⏳ Đang xuất video...",
            elapsed: st.elapsed_sec,
            cancellable: true,
          });
          _videoExportPollTimer = setTimeout(poll, 350);
          return;
        }
        if (st.status === "cancelled") {
          _updateVideoExportUI({ visible: true, pct: st.progress || 0, msg: "🛑 Đã hủy xuất video.", cancellable: false });
          showToast("🛑 Đã hủy xuất video.");
          resetBtn();
          setTimeout(() => _updateVideoExportUI({ visible: false }), 1600);
          return;
        }
        if (st.status === "error") {
          throw new Error(st.error || st.message || "Lỗi xuất video.");
        }
        if (st.status === "done") {
          _updateVideoExportUI({
            visible: true,
            pct: 100,
            msg: "✅ Hoàn tất! Đang tải file MP4...",
            elapsed: st.elapsed_sec,
            cancellable: false,
          });
          const dlRes = await fetch(`/api/export/video/download/${encodeURIComponent(jobId)}`, { cache: "no-store" });
          if (!dlRes.ok) {
            const err = await dlRes.json().catch(() => ({ detail: "Không tải được file video" }));
            throw new Error(err.detail || `Lỗi HTTP ${dlRes.status}`);
          }
          const blob = await dlRes.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = outName;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          showToast(`⬇️ Đã xuất video ${outName}`);
          resetBtn();
          setTimeout(() => _updateVideoExportUI({ visible: false }), 2200);
          return;
        }
      } catch (pollErr) {
        showToast("❌ " + pollErr.message);
        _updateVideoExportUI({ visible: true, pct: 0, msg: `❌ ${pollErr.message}`, cancellable: false });
        resetBtn();
        setTimeout(() => _updateVideoExportUI({ visible: false }), 3000);
      }
    };

    poll();
  } catch (e) {
    showToast("❌ " + e.message);
    _updateVideoExportUI({ visible: false });
    resetBtn();
  }
}

let _adminLyricsCandidates = [];

async function fetchLyricsCandidatesAdmin() {
  if (!currentSong || cloudModeActive) return;
  const title = (document.getElementById("refetch-title")?.value || currentSong.title || "").trim();
  const artist = (document.getElementById("refetch-artist")?.value || currentSong.artist || "").trim();
  const btn = document.getElementById("btn-lyrics-candidates");
  const bar = document.getElementById("lyrics-candidates-bar");
  const stEl = document.getElementById("refetch-status");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang quét các nguồn..."; }
  if (bar) {
    bar.style.display = "flex";
    bar.innerHTML = `<div style="font-size:12px;color:var(--muted);">⏳ Đang tìm song song trên Unison, LyricsPlus, BetterLyrics, NetEase, BiniLyrics, LRCLIB, lrc.red, YouTube Music...</div>`;
  }
  try {
    const res = await fetch(`/api/lyrics/${encodeURIComponent(currentSong.video_id)}/candidates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, artist }),
    });
    const data = window.safeJson ? await window.safeJson(res) : await res.json();
    if (!res.ok) throw new Error(data.detail || "Không tìm được ứng viên lời.");
    _adminLyricsCandidates = Array.isArray(data.candidates) ? data.candidates : [];
    if (!_adminLyricsCandidates.length) {
      if (bar) bar.innerHTML = `<div style="font-size:12px;color:#fda4af;">Không tìm thấy nguồn lời nào khớp cho "${escapeHtml(title)}".</div>`;
      return;
    }
    if (bar) {
      bar.innerHTML = `
        <div style="font-size:11.5px;font-weight:700;color:rgba(255,255,255,0.8);">📚 Chọn nguồn lời (${_adminLyricsCandidates.length} kết quả — bấm để nạp vào khung chỉnh sửa hoặc chạy ✨ AI Căn lời):</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${_adminLyricsCandidates.map((c, i) => `
            <button type="button" class="st-pill-btn ${c.is_word ? "active" : ""}" style="padding:5px 10px;font-size:12px;" onclick="selectLyricsCandidate(${i})" title="${escapeHtml(c.preview || "")}">
              ${c.is_word ? "✨" : "📝"} ${escapeHtml(c.source)} (${c.is_word ? "Word" : "Line"} • ${c.line_count} câu)
            </button>
          `).join("")}
        </div>
        <div id="lyrics-candidate-preview" style="font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
      `;
    }
    if (stEl) {
      stEl.style.display = "block";
      stEl.textContent = `✅ Đã tìm thấy ${_adminLyricsCandidates.length} nguồn lời — bấm chọn nguồn bên dưới rồi nhấn Lưu hoặc ✨ Tự đồng bộ từng chữ (AI).`;
    }
  } catch (err) {
    if (bar) bar.innerHTML = `<div style="font-size:12px;color:#fda4af;">⚠️ ${escapeHtml(err.message || String(err))}</div>`;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "📚 So sánh nhiều nguồn"; }
  }
}

function selectLyricsCandidate(idx) {
  const c = _adminLyricsCandidates[idx];
  if (!c) return;
  const ta = document.getElementById("lyrics-textarea");
  if (ta) ta.value = c.content || "";
  const prev = document.getElementById("lyrics-candidate-preview");
  if (prev) prev.textContent = `Đang nạp [${c.source} • ${c.is_word ? "Word-by-Word" : "Line-by-Line"}]: ${c.preview || ""}`;
  showToast(`✅ Đã nạp lời từ ${c.source} (${c.is_word ? "Word" : "Line"}) — bấm Lưu hoặc ✨ AI Căn lời`);
}

async function refetchLyricsOnline(force = false) {
  if (!currentSong) return;
  const btn = document.getElementById("btn-refetch");
  const st = document.getElementById("refetch-status");
  const title = document.getElementById("refetch-title").value.trim();
  const artist = document.getElementById("refetch-artist").value.trim();

  btn.disabled = true;
  st.style.display = "block";
  st.style.color = "var(--muted)";
  st.textContent = "⏳ Đang tìm TTML trên Unison và các nguồn lời khác...";
  try {
    const res = await fetch(`/api/lyrics/${encodeURIComponent(currentSong.video_id)}/refetch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, artist, force }),
    });
    const data = await res.json();
    if (res.status === 409) {
      const okForce = await (window.uiConfirm
        ? window.uiConfirm(data.message, { title: "⚠️ Ghi đè lời bài hát?" })
        : Promise.resolve(confirm(data.message)));
      if (okForce) return await refetchLyricsOnline(true);
      st.style.color = "#fcd34d";
      st.textContent = "⏸️ Đã giữ bản lời Word-by-Word hiện tại.";
      return;
    }
    if (!res.ok) throw new Error(data.detail || "Không tìm thấy lời.");
    currentSong = data.data;
    document.getElementById("lyrics-textarea").value = currentSong.ttml || currentSong.lrc || "";
    _syncLyricsModalAlignUI();
    renderRomanEditorBox();
    applyLyricsToPlayer(currentSong);
    st.style.color = "#86efac";
    st.textContent = `✅ Đã tìm thấy từ ${data.source} (${data.is_word ? "Word-by-Word" : "Line-by-Line"}) và áp dụng ngay!`;
    if (data.source && currentSong?.video_id) {
      _recordTriedLyricSource(currentSong.video_id, data.source);
    }
  } catch (e) {
    st.style.color = "#fca5a5";
    st.textContent = `❌ ${e.message}`;
  } finally { btn.disabled = false; }
}

const _triedLyricSources = new Map();
function _recordTriedLyricSource(vid, source) {
  if (!vid || !source) return;
  if (!_triedLyricSources.has(vid)) _triedLyricSources.set(vid, new Set());
  _triedLyricSources.get(vid).add(String(source).trim());
}

async function cycleNextLyricSource() {
  if (!currentSong) return;
  const vid = currentSong.video_id;
  if (currentSong.lyrics_source) _recordTriedLyricSource(vid, currentSong.lyrics_source);
  const exclude = Array.from(_triedLyricSources.get(vid) || []);

  const btn = document.getElementById("btn-refetch-next");
  const st = document.getElementById("refetch-status");
  const title = document.getElementById("refetch-title").value.trim();
  const artist = document.getElementById("refetch-artist").value.trim();

  if (btn) btn.disabled = true;
  if (st) {
    st.style.display = "block";
    st.style.color = "var(--muted)";
    st.textContent = exclude.length
      ? `⏳ Đang thử nguồn lời khác (bỏ qua: ${exclude.join(", ")})...`
      : "⏳ Đang tìm nguồn lời thay thế...";
  }
  try {
    const res = await fetch(`/api/lyrics/${encodeURIComponent(vid)}/refetch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, artist, force: true, exclude_sources: exclude }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 404 && exclude.length) {
        _triedLyricSources.delete(vid);
        throw new Error("Đã thử hết các nguồn lời khác. Bấm lại để quay vòng từ đầu.");
      }
      throw new Error(data.detail || "Không còn nguồn lời khác.");
    }
    currentSong = data.data;
    document.getElementById("lyrics-textarea").value = currentSong.ttml || currentSong.lrc || "";
    _syncLyricsModalAlignUI();
    renderRomanEditorBox();
    applyLyricsToPlayer(currentSong);
    _recordTriedLyricSource(vid, data.source);
    if (st) {
      st.style.color = "#86efac";
      st.textContent = `🔁 Đã đổi sang ${data.source} (${data.is_word ? "Word-by-Word" : "Line-by-Line"})!`;
    }
  } catch (e) {
    if (st) {
      st.style.color = "#fcd34d";
      st.textContent = `⚠️ ${e.message}`;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function fetchAndApplyItunesMeta() {
  if (!currentSong) return;
  const btn = document.getElementById("btn-itunes-meta");
  const st = document.getElementById("refetch-status");
  const titleIn = document.getElementById("refetch-title");
  const artistIn = document.getElementById("refetch-artist");
  const title = (titleIn?.value || "").trim();
  const artist = (artistIn?.value || "").trim();

  if (btn) btn.disabled = true;
  if (st) {
    st.style.display = "block";
    st.style.color = "var(--muted)";
    st.textContent = "⏳ Đang tra cứu metadata chuẩn trên iTunes...";
  }
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(currentSong.video_id)}/itunes-meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, artist, apply: false }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không tìm thấy trên iTunes.");
    const m = d.meta;
    const summary = `Tìm thấy trên iTunes:\n• Tên bài: ${m.title}\n• Ca sĩ: ${m.artist}${m.album ? `\n• Album: ${m.album}` : ""}${m.year ? `\n• Năm: ${m.year}` : ""}\n\nÁp dụng luôn cho bài hát này?`;
    const okApply = await (window.uiConfirm
      ? window.uiConfirm(summary, { title: "🍎 Áp dụng metadata chuẩn?", okText: "Áp dụng" })
      : Promise.resolve(confirm(summary)));
    if (!okApply) {
      if (st) {
        st.style.color = "#fcd34d";
        st.textContent = "⏸️ Đã hủy áp dụng metadata iTunes.";
      }
      return;
    }
    const applyRes = await fetch(`/api/library/${encodeURIComponent(currentSong.video_id)}/itunes-meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, artist, apply: true }),
    });
    const applied = await applyRes.json();
    if (!applyRes.ok) throw new Error(applied.detail || "Không lưu được metadata.");
    currentSong = applied.data;
    if (titleIn) titleIn.value = currentSong.title || "";
    if (artistIn) artistIn.value = currentSong.artist || "";
    const npTitle = document.getElementById("np-title");
    const npArtist = document.getElementById("np-artist");
    if (npTitle) npTitle.textContent = currentSong.title || "";
    if (npArtist) npArtist.textContent = currentSong.artist || "";
    if (applied.artwork_updated) {
      const ver = Math.floor(Number(currentSong.updated_at) || Date.now() / 1000);
      const freshThumb = currentSong.thumbnail || `/api/thumb/${encodeURIComponent(currentSong.video_id)}?v=${ver}`;
      const npThumb = document.getElementById("np-thumb");
      if (npThumb) {
        npThumb.src = freshThumb;
        npThumb.classList.add("visible");
      }
      const bgFb = document.getElementById("bg-fallback");
      if (bgFb) bgFb.style.backgroundImage = `url('${freshThumb}')`;
      if (typeof applyCoverTint === "function") applyCoverTint(freshThumb);
      if (bgRender && bgRender.setAlbum) bgRender.setAlbum(freshThumb);
    }
    if (typeof invalidateLibraryCache === "function") invalidateLibraryCache();
    if (st) {
      st.style.color = "#86efac";
      const artNote = applied.artwork_updated ? " + ảnh bìa vuông mới" : "";
      st.textContent = `🍎 Đã cập nhật metadata chuẩn${artNote}: "${m.title}" — ${m.artist}`;
    }
    showToast(`🍎 Đã cập nhật: ${m.title} — ${m.artist}`);
  } catch (e) {
    if (st) {
      st.style.color = "#fca5a5";
      st.textContent = `❌ ${e.message}`;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function handleLyricsFile(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => { document.getElementById("lyrics-textarea").value = reader.result; };
  reader.readAsText(file, "utf-8");
  e.target.value = "";
}

async function saveLyrics() {
  if (!currentSong) return;
  const text = document.getElementById("lyrics-textarea").value;
  const cleanTtml = extractAndNormalizeTTML(text);
  try {
    const res = await fetch(`/api/lyrics/${encodeURIComponent(currentSong.video_id)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cleanTtml ? { ttml: cleanTtml, lrc: "" } : { lrc: text, ttml: "" }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Lỗi lưu lời");
    currentSong = data.data;
    const savedTtml = currentSong.ttml || cleanTtml;
    const savedLrc = currentSong.lrc || text;
    const previewCount = savedTtml ? parseAnyTTMLToAMLL(savedTtml).length : parseEnhancedLrcToAMLL(savedLrc).length;
    await applyLyricsToPlayer(currentSong);
    closeLyricsModal();
    if (previewCount > 0) {
      showToast(`✅ Đã lưu & áp dụng ${previewCount} dòng lời (${savedTtml ? "TTML" : "LRC"})`);
    } else {
      showToast("⚠️ Đã lưu nhưng không nhận diện được dòng lời có mốc thời gian.");
    }
  } catch (e) { showToast("❌ Lỗi: " + e.message); }
}

// Separator Config Modal
let _sepSelectedEngine = "hybrid";
let _sepSelectedKaraokeMode = "backing";
let _localAiInfoCache = null;
let _localAiPollTimer = null;

async function syncSepRuntimeConfig() {
  try {
    const res = await fetch("/api/separator-config");
    if (!res.ok) return;
    const cfg = await res.json();
    sepCurrentEngine = cfg.engine || "hybrid";
    sepMaxConcurrency = Number(cfg.max_concurrency || (sepCurrentEngine === "hybrid" ? 2 : 1));
    _sepSelectedKaraokeMode = cfg.karaoke_mode === "instrumental" ? "instrumental" : "backing";
  } catch (_) {}
}

function selectSepEngine(eng) {
  // Colab tạm đóng trên UI (giữ code để cải tiến sau)
  _sepSelectedEngine = (eng === "local" || eng === "mvsep" || eng === "hybrid") ? eng : "hybrid";
  document.getElementById("sep-opt-hybrid")?.classList.toggle("active", _sepSelectedEngine === "hybrid");
  document.getElementById("sep-opt-local")?.classList.toggle("active", _sepSelectedEngine === "local");
  document.getElementById("sep-opt-mvsep")?.classList.toggle("active", _sepSelectedEngine === "mvsep");
  document.getElementById("sep-opt-colab")?.classList.remove("active");

  const hybridNote = document.getElementById("sep-hybrid-note");
  if (hybridNote) hybridNote.style.display = _sepSelectedEngine === "hybrid" ? "block" : "none";
  const localBox = document.getElementById("sep-local-box");
  if (localBox) localBox.style.display = (_sepSelectedEngine === "local" || _sepSelectedEngine === "hybrid") ? "flex" : "none";
  const colabBox = document.getElementById("sep-colab-box");
  if (colabBox) colabBox.style.display = "none";
}

function populateLocalModelSelect(info, mode, preferredModelId = "") {
  const sel = document.getElementById("sep-local-model");
  if (!sel || !info || !Array.isArray(info.models)) return;
  const normMode = mode === "instrumental" ? "instrumental" : "backing";
  const allModels = info.models;
  const filtered = allModels.filter((m) => (m.mode || "backing") === normMode);
  const list = filtered.length ? filtered : allModels;
  const dlSet = new Set(info.models_downloaded || []);

  // Giữ nguyên cấp chất lượng (fast vs hq) khi người dùng chuyển qua lại giữa 2 phong cách
  const prevId = preferredModelId || sel.value || "";
  const prevMeta = allModels.find((m) => m.id === prevId);
  let nextVal = "";
  if (prevId && list.some((m) => m.id === prevId)) {
    nextVal = prevId;
  } else if (prevMeta?.tier) {
    const sameTier = list.find((m) => m.tier === prevMeta.tier);
    nextVal = sameTier ? sameTier.id : (list[0]?.id || "");
  } else {
    nextVal = list[0]?.id || "";
  }

  sel.innerHTML = "";
  list.forEach((m) => {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = (dlSet.has(m.id) ? "✅ " : "") + m.name;
    sel.appendChild(opt);
  });
  if (nextVal) sel.value = nextVal;
}

function selectKaraokeMode(mode, explicitModelId = "") {
  _sepSelectedKaraokeMode = mode === "instrumental" ? "instrumental" : "backing";
  document.getElementById("sep-mode-backing")?.classList.toggle("active", _sepSelectedKaraokeMode === "backing");
  document.getElementById("sep-mode-instrumental")?.classList.toggle("active", _sepSelectedKaraokeMode === "instrumental");

  const note = document.getElementById("sep-mode-note");
  if (note) {
    if (_sepSelectedKaraokeMode === "instrumental") {
      note.innerHTML = `🎹 <strong>Thuần Instrumental (không bè):</strong> Tách sạch cả giọng chính lẫn bè — hợp bài nhóm nhạc K-Pop / US-UK nhiều bè hoặc muốn nhạc nền trống hoàn toàn.<br><span style="opacity:0.8;">Local: Inst_HQ_5 (~55MB ONNX) / BS-Roformer • MVSep: BS-Roformer (sep_type=40).</span>`;
    } else {
      note.innerHTML = `🎤 <strong>Giữ lời bè (Karaoke):</strong> Tách giọng ca sĩ chính và giữ lại giọng hát bè/hòa âm — hợp bài solo/ballad (bài nhóm nhạc nhiều bè có thể còn sót giọng bè).<br><span style="opacity:0.8;">Local: KARA_2 (~50MB ONNX) / Mel-Karaoke • MVSep: Karaoke (sep_type=49).</span>`;
    }
  }

  if (_localAiInfoCache) {
    populateLocalModelSelect(_localAiInfoCache, _sepSelectedKaraokeMode, explicitModelId);
  }
}

function renderLocalAIStatus(info, selectedModel) {
  if (!info) return;
  _localAiInfoCache = info;
  const badge = document.getElementById("local-ai-badge");
  const wrap = document.getElementById("local-ai-install-wrap");
  const btn = document.getElementById("btn-install-local-ai");
  const msg = document.getElementById("local-ai-install-msg");

  if (badge) {
    badge.innerHTML = info.installed
      ? `✅ Sẵn sàng • Thiết bị: <strong>${escapeHtml(info.device || "Apple Silicon")}</strong>`
      : `⚠️ Chưa cài thư viện AI Local • Phát hiện: <strong>${escapeHtml(info.device || "Apple Silicon")}</strong>`;
    badge.style.color = info.installed ? "#86efac" : "#fcd34d";
  }

  populateLocalModelSelect(info, _sepSelectedKaraokeMode, selectedModel || "");

  if (wrap) {
    wrap.style.display = (!info.installed || info.installing || info.install_status === "error") ? "flex" : "none";
  }
  if (btn) {
    btn.disabled = Boolean(info.installing);
    btn.textContent = info.installing ? "⏳ Đang cài đặt (khoảng 1–3 phút)..." : "⬇️ Cài đặt AI Local trên máy Mac (1 chạm)";
  }
  if (msg) {
    msg.textContent = info.install_message || "";
  }
}

function pollLocalAIInstall() {
  clearInterval(_localAiPollTimer);
  _localAiPollTimer = setInterval(async () => {
    try {
      const res = await fetch("/api/local-ai/status");
      if (!res.ok) return;
      const info = await res.json();
      renderLocalAIStatus(info);
      if (!info.installing) {
        clearInterval(_localAiPollTimer);
        _localAiPollTimer = null;
        if (info.installed) showToast("✅ Đã cài xong AI Local! Bạn có thể lưu cấu hình để dùng ngay.");
      }
    } catch (_) {}
  }, 2500);
}

async function installLocalAI() {
  try {
    const res = await fetch("/api/local-ai/install", { method: "POST" });
    const data = await res.json();
    const msg = document.getElementById("local-ai-install-msg");
    if (msg) msg.textContent = data.message || "Đang cài đặt...";
    const btn = document.getElementById("btn-install-local-ai");
    if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang cài đặt (khoảng 1–3 phút)..."; }
    pollLocalAIInstall();
  } catch (e) {
    showToast("❌ Lỗi bắt đầu cài đặt: " + e.message);
  }
}

function closeSeparatorModal() {
  clearInterval(_localAiPollTimer);
  _localAiPollTimer = null;
  document.getElementById("sep-modal")?.classList.remove("open");
}

async function _renderClientAiModalBox() {
  const cb = document.getElementById("sep-client-ai-toggle");
  const badge = document.getElementById("client-ai-cap-badge");
  const cacheRow = document.getElementById("client-ai-cache-row");
  const cacheTxt = document.getElementById("client-ai-cache-txt");
  if (!window.KaraokeClientSep) return;

  const cap = await window.KaraokeClientSep.detectCapability();
  const active = await window.KaraokeClientSep.shouldUseForCurrentDevice(cloudModeActive);
  if (cb) {
    cb.checked = active;
    cb.disabled = !cap.enoughHw;
  }
  if (badge) {
    badge.textContent = cap.label;
    badge.style.color = cap.hasWebGPU ? "#86efac" : (cap.enoughHw ? "#fcd34d" : "var(--muted)");
  }

  const cacheInfo = await window.KaraokeClientSep.getCachedModelsSummary();
  if (cacheRow && cacheTxt) {
    if (cacheInfo.models.length > 0) {
      cacheRow.style.display = "flex";
      cacheTxt.textContent = `💾 Model đã cache trên trình duyệt: ${cacheInfo.models.map(m => m.name).join(", ")} (${cacheInfo.totalMb} MB)`;
    } else {
      cacheRow.style.display = "none";
    }
  }
}

async function clearClientAiModelCache() {
  if (!window.KaraokeClientSep) return;
  await window.KaraokeClientSep.clearModelCache();
  await _renderClientAiModalBox();
  showToast("🗑️ Đã xóa cache model ONNX trên trình duyệt.");
}

async function configureSeparator() {
  let cur = { engine: "hybrid", colab_url: "", local_model: "", karaoke_mode: "backing", auto_align_lyrics: true, prefer_official_inst: true };
  try {
    const res = await fetch("/api/separator-config");
    if (res.ok) cur = await res.json();
  } catch (_) {}
  document.getElementById("sep-colab-url").value = cur.colab_url || "";
  const offCb = document.getElementById("sep-official-inst");
  if (offCb) offCb.checked = cur.prefer_official_inst !== false;
  const alignCb = document.getElementById("sep-auto-align");
  if (alignCb) alignCb.checked = cur.auto_align_lyrics !== false;
  _sepSelectedKaraokeMode = cur.karaoke_mode === "instrumental" ? "instrumental" : "backing";
  if (cur.local_ai) {
    renderLocalAIStatus(cur.local_ai, cur.local_model);
    if (cur.local_ai.installing) pollLocalAIInstall();
  }
  selectKaraokeMode(_sepSelectedKaraokeMode, cur.local_model || "");
  selectSepEngine(cur.engine || "hybrid");
  _renderClientAiModalBox();
  loadKaggleConfigUI(false);
  document.getElementById("sep-modal").classList.add("open");
}

async function saveSeparatorConfig() {
  const engine = (_sepSelectedEngine === "local" || _sepSelectedEngine === "mvsep" || _sepSelectedEngine === "hybrid")
    ? _sepSelectedEngine
    : "hybrid";
  const karaoke_mode = _sepSelectedKaraokeMode === "instrumental" ? "instrumental" : "backing";
  const colab_url = (document.getElementById("sep-colab-url").value || "").trim();
  const local_model = (document.getElementById("sep-local-model")?.value || "").trim();
  const auto_align_lyrics = Boolean(document.getElementById("sep-auto-align")?.checked ?? true);
  const prefer_official_inst = Boolean(document.getElementById("sep-official-inst")?.checked ?? true);
  const clientAiCb = document.getElementById("sep-client-ai-toggle");
  if (clientAiCb && !clientAiCb.disabled && window.KaraokeClientSep) {
    window.KaraokeClientSep.setEnabled(Boolean(clientAiCb.checked));
    await refreshClientAiRuntimeState();
  }
  try {
    const res = await fetch("/api/separator-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine, colab_url, local_model, karaoke_mode, auto_align_lyrics, prefer_official_inst }),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    sepCurrentEngine = data.config?.engine || engine;
    sepMaxConcurrency = Number(data.config?.max_concurrency || (sepCurrentEngine === "hybrid" ? 2 : 1));
    _sepSelectedKaraokeMode = data.config?.karaoke_mode || karaoke_mode;
    closeSeparatorModal();
    const label = clientAiReady
      ? "🖥️ TRÌNH DUYỆT AI (WEBGPU/WASM)"
      : sepCurrentEngine === "hybrid"
        ? "SONG SONG (MVSEP #1 + LOCAL #2)"
        : sepCurrentEngine === "local"
          ? "LOCAL MAC GPU"
          : sepCurrentEngine.toUpperCase();
    const modeLabel = _sepSelectedKaraokeMode === "instrumental" ? "🎹 Thuần Instrumental" : "🎤 Giữ lời bè";
    showToast(`✅ Đã lưu: ${label} • ${modeLabel}`);
    runQueueWorker();
  } catch (e) {
    showToast("❌ Lỗi lưu cấu hình: " + e.message);
  }
}

// System Health Modal
let _ytdlpPollTimer = null;

function closeHealthModal() {
  clearInterval(_ytdlpPollTimer);
  _ytdlpPollTimer = null;
  document.getElementById("health-modal")?.classList.remove("open");
}

function renderHealthBody(h) {
  const body = document.getElementById("health-body");
  if (!body || !h) return;
  const row = (icon, label, val, ok = true) => `
    <div style="display:flex;justify-content:space-between;gap:10px;padding:7px 10px;border-radius:9px;background:rgba(255,255,255,0.05);border:1px solid var(--glass-border);">
      <span style="color:var(--muted);">${icon} ${escapeHtml(label)}</span>
      <strong style="text-align:right;color:${ok ? "#86efac" : "#fca5a5"};">${escapeHtml(val)}</strong>
    </div>
  `;
  const cookieTxt = h.cookies?.exists
    ? `Có (${h.cookies.age_days != null ? h.cookies.age_days + " ngày trước" : "OK"})`
    : "Chưa có cookies.txt";
  const localTxt = h.local_ai?.installed
    ? `${h.local_ai.device} • ${h.local_ai.models_downloaded?.length || 0} model (${h.local_ai.models_mb || 0} MB)`
    : "Chưa cài đặt";
  const modeTxt = h.separator?.karaoke_mode === "instrumental"
    ? "🎹 Thuần Instrumental (không bè)"
    : "🎤 Giữ lời bè (Karaoke)";
  const alignTxt = h.auto_align?.installed
    ? `MMS_FA (${h.auto_align.enabled ? "Tự động bật" : "Chỉ chạy tay"})`
    : "Chưa cài torchaudio";
  const offInstTxt = h.separator?.prefer_official_inst !== false
    ? "Bật (ưu tiên mọi bài)"
    : "Tắt";
  const cloudSyncTxt = h.cloud_sync?.enabled
    ? `HF Dataset (${h.cloud_sync.repo} • ${h.cloud_sync.synced_songs || 0} bài)`
    : h.cloud_sync?.configured
      ? "Thiếu thư viện huggingface_hub"
      : "Chưa bật (Local)";
  body.innerHTML = [
    row("⚙️", "Engine đang chọn", String(h.separator?.engine || "hybrid").toUpperCase(), true),
    row("🎚️", "Phong cách tách beat", modeTxt, true),
    row("💿", "Official Instrumental", offInstTxt, h.separator?.prefer_official_inst !== false),
    row("⚡", "Local AI", localTxt, Boolean(h.local_ai?.installed)),
    row("✨", "AI căn lời từng chữ", alignTxt, Boolean(h.auto_align?.installed)),
    row("☁️", "Đồng bộ Cloud", cloudSyncTxt, Boolean(h.cloud_sync?.enabled || !h.cloud_mode)),
    row("🎬", "FFmpeg", h.ffmpeg?.ok ? (h.ffmpeg.version.split("Copyright")[0].trim() || "OK") : "Thiếu FFmpeg", Boolean(h.ffmpeg?.ok)),
    row("📥", "yt-dlp", h.yt_dlp?.version || "—", Boolean(h.yt_dlp?.version)),
    row("🍪", "YouTube Cookies", cookieTxt, Boolean(h.cookies?.exists)),
    row("☁️", "MVSep API Key", h.mvsep?.configured ? "Đã cấu hình" : "Chưa cấu hình", Boolean(h.mvsep?.configured)),
    row("📚", "Thư viện nhạc", `${h.library?.songs_count || 0} bài • ${h.library?.cache_mb || 0} MB`, true),
  ].join("");

  const msgEl = document.getElementById("ytdlp-update-msg");
  const btn = document.getElementById("btn-update-ytdlp");
  if (btn) btn.disabled = Boolean(h.yt_dlp?.updating);
  if (msgEl) {
    if (h.yt_dlp?.update_message) {
      msgEl.style.display = "block";
      msgEl.textContent = h.yt_dlp.update_message;
    } else {
      msgEl.style.display = "none";
    }
  }
}

async function openHealthModal() {
  document.getElementById("health-modal")?.classList.add("open");
  const body = document.getElementById("health-body");
  if (body) body.innerHTML = "<div style='color:var(--muted)'>Đang kiểm tra hệ thống...</div>";
  try {
    const res = await fetch("/api/system-health");
    const h = await res.json();
    renderHealthBody(h);
  } catch (e) {
    if (body) body.innerHTML = `<div style='color:#fca5a5'>Lỗi: ${escapeHtml(e.message)}</div>`;
  }
}

async function triggerCleanupStorage() {
  const btn = document.getElementById("btn-cleanup-storage");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang dọn..."; }
  try {
    const res = await fetch("/api/system/cleanup-storage", { method: "POST" });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi dọn dung lượng");
    showToast(
      d.total_freed_mb > 0
        ? `🧹 Đã giải phóng ${d.total_freed_mb} MB (nén ${d.compressed_songs || 0} bài, xóa ${d.originals_removed} gốc & ${d.models_removed.length} model cũ)!`
        : "✅ Bộ nhớ đã tối ưu sẵn, không có file thừa."
    );
    await openHealthModal();
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🧹 Dọn dung lượng"; }
  }
}

async function triggerUpdateYtdlp() {
  const btn = document.getElementById("btn-update-ytdlp");
  const msgEl = document.getElementById("ytdlp-update-msg");
  if (btn) btn.disabled = true;
  if (msgEl) { msgEl.style.display = "block"; msgEl.textContent = "⏳ Đang cập nhật yt-dlp..."; }
  try {
    await fetch("/api/system/update-ytdlp", { method: "POST" });
    clearInterval(_ytdlpPollTimer);
    _ytdlpPollTimer = setInterval(async () => {
      try {
        const res = await fetch("/api/system-health");
        const h = await res.json();
        renderHealthBody(h);
        if (!h.yt_dlp?.updating) {
          clearInterval(_ytdlpPollTimer);
          _ytdlpPollTimer = null;
        }
      } catch (_) {}
    }, 2000);
  } catch (e) {
    if (btn) btn.disabled = false;
    showToast("❌ Lỗi cập nhật yt-dlp: " + e.message);
  }
}

// Shortcuts Modal
function openShortcutsModal() { document.getElementById("shortcuts-modal")?.classList.add("open"); }
function closeShortcutsModal() { document.getElementById("shortcuts-modal")?.classList.remove("open"); }

// ================= FULLSCREEN & STAGE AUTO-HIDE =================

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
}

function resetStageIdle() {
  document.body.classList.remove("stage-idle");
  clearTimeout(stageIdleTimer);
  if (document.fullscreenElement && currentSong && !_clockPaused()) {
    stageIdleTimer = setTimeout(() => {
      if (document.fullscreenElement && !_clockPaused()) {
        document.body.classList.add("stage-idle");
      }
    }, 3500);
  }
}

document.addEventListener("mousemove", resetStageIdle);
document.addEventListener("fullscreenchange", () => {
  const btn = document.getElementById("btn-fullscreen");
  if (btn) btn.classList.toggle("active", Boolean(document.fullscreenElement));
  resetStageIdle();
});

// ================= KEYBOARD SHORTCUTS =================

// Hidden shortcut: Karaoke Studio -> Zunni Music Web Player
function openZunniMusicPlayer() {
  const h = window.location.hostname || "";
  const target = (h === "localhost" || h === "127.0.0.1") ? "/static/zunni.html" : "/zunni";
  window.location.href = target;
}
(function bindHiddenZunniShortcut() {
  let taps = 0;
  let lastTapAt = 0;
  const onTap = () => {
    const now = Date.now();
    taps = now - lastTapAt <= 900 ? taps + 1 : 1;
    lastTapAt = now;
    if (taps >= 3) {
      taps = 0;
      openZunniMusicPlayer();
    }
  };
  document.addEventListener("click", (e) => {
    if (e.target && e.target.closest("#empty-state .idle-orb, #empty-state h2")) {
      onTap();
    }
  });
})();

document.addEventListener("keydown", (e) => {
  const tag = (e.target?.tagName || "").toLowerCase();
  if (e.key === "Escape") {
    closeMoreMenu();
    closeSearchPanel();
    closeVocalPopover();
    closePanel();
    closeLyricsModal();
    closeExploreModal();
    closeSeparatorModal();
    closeHealthModal();
    closeShortcutsModal();
    closeShutdownModal();
    closeSetupWizard();
    closeShopRequestModal();
    closeShopInboxModal();
    closePlaylistPickerModal();
    closeReviewConfirmBar();
    return;
  }
  if (tapSyncActive && e.key === " ") {
    e.preventDefault();
    tapSyncStampCurrent();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "m" || e.key === "M")) {
    e.preventDefault();
    openZunniMusicPlayer();
    return;
  }
  if (tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  switch (e.key) {
    case " ":
      e.preventDefault();
      togglePlay();
      break;
    case "ArrowLeft":
      if (_hasActiveAudio()) {
        e.preventDefault();
        _seekPlayback(Math.max(0, _clockTime() - 5));
        if (!_bufActive()) syncVocalNow(!audio.paused);
      }
      break;
    case "ArrowRight":
      if (_hasActiveAudio()) {
        e.preventDefault();
        const dur = _clockDuration();
        const cur = _clockTime();
        _seekPlayback(dur > 0 ? Math.min(dur, cur + 5) : cur + 5);
        if (!_bufActive()) syncVocalNow(!audio.paused);
      }
      break;
    case "ArrowUp":
      e.preventDefault();
      setVocalLevel(Math.round(vocalLevel * 100) + 10);
      break;
    case "ArrowDown":
      e.preventDefault();
      setVocalLevel(Math.round(vocalLevel * 100) - 10);
      break;
    case "[":
      adjustOffset(-250);
      showToast(`⏱ Offset lời: ${(syncOffsetMs / 1000).toFixed(2)}s`);
      break;
    case "]":
      adjustOffset(250);
      showToast(`⏱ Offset lời: ${(syncOffsetMs / 1000).toFixed(2)}s`);
      break;
    case "g":
    case "G":
      if (!e.repeat) triggerGuideVocal3s();
      break;
    case "f":
    case "F":
      toggleFullscreen();
      break;
    case "n":
    case "N":
      playNextInQueue();
      break;
    case "s":
    case "S":
      skipIntroNow();
      break;
    case "r":
    case "R":
      if (!cloudModeActive) {
        e.preventDefault();
        toggleReviewMode();
      }
      break;
    case "1":
    case "2":
    case "3": {
      const revBar = document.getElementById("review-confirm-bar");
      const revBarOpen = revBar && revBar.style.display !== "none";
      if (!cloudModeActive && (revBarOpen || reviewModeActive) && currentSong) {
        e.preventDefault();
        reviewJumpTo(e.key === "1" ? "first" : e.key === "2" ? "chorus" : "late");
      }
      break;
    }
    case "d":
    case "D": {
      const revBar = document.getElementById("review-confirm-bar");
      const revBarOpen = revBar && revBar.style.display !== "none";
      if (!cloudModeActive && (revBarOpen || reviewModeActive)) {
        e.preventDefault();
        confirmReviewSong(true);
      }
      break;
    }
    case "e":
    case "E": {
      const revBar = document.getElementById("review-confirm-bar");
      const revBarOpen = revBar && revBar.style.display !== "none";
      if (!cloudModeActive && (revBarOpen || reviewModeActive) && currentSong) {
        e.preventDefault();
        openLyricsFromReview();
      }
      break;
    }
    case "x":
    case "X": {
      const revBar = document.getElementById("review-confirm-bar");
      const revBarOpen = revBar && revBar.style.display !== "none";
      if (!cloudModeActive && (revBarOpen || reviewModeActive) && currentSong) {
        e.preventDefault();
        deleteSongFromReview();
      }
      break;
    }
    case "k":
    case "K": {
      const revBar = document.getElementById("review-confirm-bar");
      const revBarOpen = revBar && revBar.style.display !== "none";
      if (!cloudModeActive && revBarOpen) {
        e.preventDefault();
        dismissReviewConfirm();
      } else if (!cloudModeActive && reviewModeActive) {
        e.preventDefault();
        _playNextUnreviewedSong(currentSong?.video_id || "");
      }
      break;
    }
    case "?":
      openShortcutsModal();
      break;
    case "m":
    case "M":
      e.preventDefault();
      toggleGuideVocalMute();
      break;
  }
});

// Phím G & nút "Nhắc giọng (3s)" dùng chế độ bấm 1 lần nhắc 3s rồi tự tắt (không cần giữ)

// ================= SHUTDOWN & BOOTSTRAP =================

function openShutdownModal() {
  const modal = document.getElementById("shutdown-modal");
  if (!modal) return;
  if (modal.classList.contains("open")) {
    closeShutdownModal();
    return;
  }
  window.AnchoredPopover?.closeOthers("shutdown-modal");
  const warn = document.getElementById("shutdown-active-warn");
  const busyCount = activeJobs.size + activeAlignJobs.size + (manualTracker ? 1 : 0);
  if (warn) {
    if (busyCount > 0) {
      warn.style.display = "block";
      warn.textContent = `⚠️ Đang có ${busyCount} tiến trình xử lý AI (tách beat / căn lời) — tắt ngay sẽ hủy tiến trình đang chạy.`;
    } else {
      warn.style.display = "none";
      warn.textContent = "";
    }
  }
  const box = modal.querySelector(".shutdown-popover-box");
  if (box && window.AnchoredPopover) {
    window.AnchoredPopover.anchor(box, "btn-power", { width: Math.min(370, window.innerWidth - 24), gap: 10, align: "right" });
  }
  modal.classList.add("open");
}

function closeShutdownModal() {
  const modal = document.getElementById("shutdown-modal");
  modal?.classList.remove("open");
  modal?.querySelector(".shutdown-popover-box")?.classList.remove("pop-opening");
}

function confirmShutdownServer() {
  closeShutdownModal();
  try { _audioEngine()?.pause?.(); } catch (_) {}
  try { audio.pause(); } catch (_) {}
  try { vocalAudio.pause(); } catch (_) {}

  let sent = false;
  try {
    if (navigator.sendBeacon) sent = navigator.sendBeacon("/api/shutdown");
  } catch (_) {}
  if (!sent) {
    fetch("/api/shutdown", { method: "POST", keepalive: true }).catch(() => {});
  }

  // Đóng ngay cửa sổ App / tab trong cùng user-gesture click
  try { window.open("", "_self"); } catch (_) {}
  try { window.close(); } catch (_) {}

  // Nếu trình duyệt chặn đóng tab mở thủ công, thử đóng lại sau 450ms rồi hiện thông báo
  setTimeout(() => {
    try { window.close(); } catch (_) {}
    document.body.innerHTML =
      "<div style='margin:auto;text-align:center;padding:24px;display:flex;flex-direction:column;gap:8px;'>" +
      "<h2>🔴 Karaoke Studio đã tắt</h2>" +
      "<p style='opacity:0.75;font-size:14px;'>Nhấn <strong>Cmd + W</strong> để đóng cửa sổ này.</p>" +
      "</div>";
  }, 450);
}

// Nút "Nhắc giọng (3s)" gắn trực tiếp onclick="triggerGuideVocal3s()" trong HTML (bấm 1 lần nhắc 3s rồi tự tắt)

function dismissIntro() {
  document.getElementById("app-intro")?.classList.add("hide");
}

const _qInputEl = document.getElementById("query-input");
_qInputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") handleSearchOrUrl();
});
_qInputEl.addEventListener("input", updateSubmitHint);

// ================= FIRST-TIME SETUP WIZARD =================

const SETUP_DONE_KEY = "karaoke_setup_done_v1";
let _wizStep = 1;
let _wizEngine = "hybrid";
let _wizMode = "backing";
let _wizFontSize = "md";
let _wizColabUrl = "";

const _WIZ_PREVIEW_SIZE = { sm: "15px", md: "19px", lg: "23px", tv: "27px" };

function wizardGoStep(step) {
  _wizStep = Math.max(1, Math.min(3, step));
  document.querySelectorAll("#setup-wizard-modal .wizard-pane").forEach((p) => {
    p.classList.toggle("active", Number(p.dataset.wpane) === _wizStep);
  });
  document.querySelectorAll("#setup-wizard-modal .wizard-step-dot").forEach((d) => {
    const s = Number(d.dataset.wstep);
    d.classList.toggle("active", s === _wizStep);
    d.classList.toggle("done", s < _wizStep);
    d.textContent = s < _wizStep ? "✓" : String(s);
  });
  const btnPrev = document.getElementById("wiz-btn-prev");
  const btnNext = document.getElementById("wiz-btn-next");
  const btnFinish = document.getElementById("wiz-btn-finish");
  const btnSkip = document.getElementById("wiz-btn-skip");
  if (btnPrev) btnPrev.style.display = _wizStep > 1 ? "inline-flex" : "none";
  if (btnNext) btnNext.style.display = _wizStep < 3 ? "inline-flex" : "none";
  if (btnFinish) btnFinish.style.display = _wizStep === 3 ? "inline-flex" : "none";
  if (btnSkip) btnSkip.style.visibility = _wizStep === 1 ? "visible" : "hidden";
}

function wizardStepDelta(delta) {
  wizardGoStep(_wizStep + delta);
}

function wizardSelectEngine(eng) {
  _wizEngine = (eng === "local" || eng === "mvsep" || eng === "hybrid") ? eng : "hybrid";
  document.querySelectorAll("#setup-wizard-modal [data-weng]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.weng === _wizEngine);
  });
}

function wizardSelectMode(mode) {
  _wizMode = mode === "instrumental" ? "instrumental" : "backing";
  document.querySelectorAll("#setup-wizard-modal [data-wmode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.wmode === _wizMode);
  });
}

function wizardSelectFontSize(sz) {
  _wizFontSize = FONT_SIZE_MAP[sz] ? sz : "md";
  document.querySelectorAll("#setup-wizard-modal [data-wsize]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.wsize === _wizFontSize);
  });
  const prev = document.getElementById("wizard-lyric-preview");
  if (prev) prev.style.fontSize = _WIZ_PREVIEW_SIZE[_wizFontSize] || "19px";
}

async function openSetupWizard(manual = false) {
  if (!manual) {
    try {
      if (localStorage.getItem(SETUP_DONE_KEY) === "1") return;
    } catch (_) {}
  }

  let cfg = { engine: "hybrid", karaoke_mode: "backing", prefer_official_inst: true, auto_align_lyrics: true };
  let health = null;
  try {
    const [cRes, hRes] = await Promise.all([fetch("/api/separator-config"), fetch("/api/system-health")]);
    if (cRes.ok) cfg = await cRes.json();
    if (hRes.ok) health = await hRes.json();
  } catch (_) {}

  const hwPill = document.getElementById("wizard-hw-pill");
  if (hwPill) {
    const parts = [];
    if (health?.local_ai?.installed) parts.push(`⚡ Local AI (${health.local_ai.device})`);
    else parts.push("⚠️ Chưa cài Local AI");
    if (health?.mvsep?.configured) parts.push("☁️ MVSep API sẵn sàng");
    if (health?.auto_align?.installed) parts.push("✨ AI căn lời từng chữ sẵn sàng");
    hwPill.textContent = parts.join(" • ") || "✅ Hệ thống đã sẵn sàng";
  }

  _wizColabUrl = cfg.colab_url || "";
  wizardSelectEngine(cfg.engine || "hybrid");
  wizardSelectMode(cfg.karaoke_mode || "backing");
  const curSize = (() => { try { return localStorage.getItem("karaoke_font_size") || "md"; } catch (_) { return "md"; } })();
  wizardSelectFontSize(curSize);

  const offCb = document.getElementById("wiz-official-inst");
  if (offCb) offCb.checked = cfg.prefer_official_inst !== false;
  const alignCb = document.getElementById("wiz-auto-align");
  if (alignCb) alignCb.checked = cfg.auto_align_lyrics !== false;
  const wglCb = document.getElementById("wiz-webgl");
  if (wglCb) wglCb.checked = webglEnabled;
  const romCb = document.getElementById("wiz-roman");
  if (romCb) romCb.checked = romanEnabled;
  const liteCb = document.getElementById("wiz-lite-mode");
  if (liteCb) liteCb.checked = liteMode;
  const perfHint = document.getElementById("wizard-perf-hint");
  if (perfHint) {
    const info = detectDevicePerformanceHint();
    perfHint.textContent = info.summary;
  }

  const wizClientRow = document.getElementById("wizard-client-ai-row");
  const wizClientCb = document.getElementById("wiz-client-ai");
  const wizClientSub = document.getElementById("wizard-client-ai-sub");
  if (wizClientRow && wizClientCb && window.KaraokeClientSep) {
    const cap = await window.KaraokeClientSep.detectCapability();
    if (cap.enoughHw) {
      wizClientRow.style.display = "flex";
      wizClientCb.checked = await window.KaraokeClientSep.shouldUseForCurrentDevice(cloudModeActive);
      if (wizClientSub) wizClientSub.textContent = cap.label;
    } else {
      wizClientRow.style.display = "none";
    }
  }

  wizardGoStep(1);
  document.getElementById("setup-wizard-modal")?.classList.add("open");
}

function closeSetupWizard() {
  document.getElementById("setup-wizard-modal")?.classList.remove("open");
}

function skipSetupWizard() {
  try { localStorage.setItem(SETUP_DONE_KEY, "1"); } catch (_) {}
  closeSetupWizard();
}

async function finishSetupWizard() {
  const prefer_official_inst = Boolean(document.getElementById("wiz-official-inst")?.checked ?? true);
  const auto_align_lyrics = Boolean(document.getElementById("wiz-auto-align")?.checked ?? true);
  const wantWebgl = Boolean(document.getElementById("wiz-webgl")?.checked ?? true);
  const wantRoman = Boolean(document.getElementById("wiz-roman")?.checked ?? true);
  const wantLite = Boolean(document.getElementById("wiz-lite-mode")?.checked ?? false);
  const wizClientRow = document.getElementById("wizard-client-ai-row");
  const wizClientCb = document.getElementById("wiz-client-ai");
  if (wizClientRow && wizClientRow.style.display !== "none" && wizClientCb && window.KaraokeClientSep) {
    window.KaraokeClientSep.setEnabled(Boolean(wizClientCb.checked));
    await refreshClientAiRuntimeState();
  }

  try {
    const res = await fetch("/api/separator-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        engine: _wizEngine,
        colab_url: _wizColabUrl,
        local_model: "",
        karaoke_mode: _wizMode,
        auto_align_lyrics,
        prefer_official_inst,
      }),
    });
    if (res.ok) {
      const data = await res.json();
      sepCurrentEngine = data.config?.engine || _wizEngine;
      sepMaxConcurrency = Number(data.config?.max_concurrency || (sepCurrentEngine === "hybrid" ? 2 : 1));
      _sepSelectedKaraokeMode = data.config?.karaoke_mode || _wizMode;
    }
  } catch (_) {}

  setLyricFontSize(_wizFontSize);
  if (wantWebgl !== webglEnabled) toggleWebGL();
  if (wantRoman !== romanEnabled) toggleRomanization();
  applyLiteMode(wantLite, true);

  try { localStorage.setItem(SETUP_DONE_KEY, "1"); } catch (_) {}
  closeSetupWizard();
  showToast("🎉 Đã lưu thiết lập! Chúc bạn hát karaoke thật đã nhé!");
}

let cloudModeActive = false;
let cloudPinRequired = false;

function handleLyricsMenuAction() {
  if (!currentSong) return;
  if (cloudModeActive) {
    openShopRequestModal();
  } else {
    openLyricsModal();
  }
}

function applyCloudModeUI(authInfo) {
  cloudModeActive = Boolean(authInfo?.cloud_mode);
  cloudPinRequired = false; // Đã bỏ khóa mã PIN phòng
  const btnPower = document.getElementById("btn-power");
  if (btnPower) btnPower.style.display = cloudModeActive ? "none" : "";
  const btnYtdlp = document.getElementById("btn-update-ytdlp");
  if (btnYtdlp) btnYtdlp.style.display = cloudModeActive ? "none" : "";
  const btnLogout = document.getElementById("btn-logout-pin");
  if (btnLogout) btnLogout.style.display = "none";

  // Đổi nút "Chỉnh / Nhập lời" thành "🙋 Nhắc chủ shop sửa lời" trên bản Web
  const btnEditLyr = document.getElementById("btn-edit-lyrics");
  if (btnEditLyr) {
    btnEditLyr.textContent = cloudModeActive ? "Yêu cầu sửa lời" : "Chỉnh / Nhập lời";
    btnEditLyr.title = cloudModeActive
      ? "Gửi yêu cầu chỉnh sửa hoặc đồng bộ lại lời bài hát"
      : "Chỉnh sửa hoặc nhập lời bài hát (TTML / LRC / YAML)";
  }

  // Trên bản Web: ẩn toàn bộ setting thừa (Bộ tách beat, Đồng bộ lời, Nhập Playlist, Yêu cầu xử lý, Duyệt bài PC, Dọn cache...)
  const webHiddenIds = [
    "btn-menu-sep",
    "btn-menu-wizard",
    "btn-menu-clean-cache",
    "btn-menu-admin-pro",
    "btn-menu-batch-import",
    "btn-menu-shop-inbox",
    "settings-admin-group",
    "settings-local-tools-group",
    "menu-ctrl-offset-row",
    "btn-lib-admin-pro",
    "btn-lib-review-mode",
    "btn-lib-batch-import",
    "btn-lib-audit",
    "btn-lib-import-audio",
    "btn-lib-recover",
    "sep-client-ai-box",
    "wizard-client-ai-row",
    "btn-auto-align",
    "btn-lyrics-candidates",
    "btn-batch-run-kaggle",
    "btn-shop-badge",
    "btn-review-quick",
    "review-offset-ctrl",
    "review-shortcuts-hud",
    "btn-export-video",
    "video-export-preset",
    "video-export-roman-wrap",
    "video-export-audio",
    "video-export-start",
    "video-export-end",
  ];
  for (const id of webHiddenIds) {
    const el = document.getElementById(id);
    if (el) el.style.display = cloudModeActive ? "none" : "";
  }
  refreshClientAiRuntimeState();
}

function updateHomeLibraryBadge(count) {
  const el = document.getElementById("home-lib-badge");
  if (!el) return;
  if (typeof count === "number" && count > 0) {
    el.textContent = `✨ ${count} bài chất lượng cao sẵn sàng hát`;
  } else {
    el.textContent = "✨ Đề xuất • Sẵn sàng hát ngay";
  }
}

async function playRandomFromLibrary() {
  try {
    if (!libraryCache.length) {
      try {
        libraryCache = await fetchLibraryCached();
        updateHomeLibraryBadge(libraryCache.length);
      } catch (_) {}
    }
    if (!libraryCache.length) {
      showToast("📚 Thư viện chưa có bài nào — hãy vào Khám phá để chọn bài mới nhé!");
      openExploreModal();
      return;
    }
    let pool = libraryCache.filter(s => !_autoplayRecentIds.includes(s.video_id));
    if (!pool.length) pool = libraryCache;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (!pick) return;
    _autoplayRecentIds.push(pick.video_id);
    if (_autoplayRecentIds.length > Math.min(15, Math.max(1, libraryCache.length - 1))) {
      _autoplayRecentIds.shift();
    }
    showToast(`🎲 Đang mở ngẫu nhiên: "${pick.title}"...`);
    const stRes = await fetch(`/api/status/${encodeURIComponent(pick.video_id)}`);
    const st = await stRes.json();
    if (st.data) {
      loadSong(st.data, false);
    } else {
      enqueueSong({ video_id: pick.video_id, url: `https://www.youtube.com/watch?v=${pick.video_id}`, title: pick.title, artist: pick.artist }, true);
    }
  } catch (e) {
    showToast("⚠️ Không mở được bài ngẫu nhiên: " + e.message);
  }
}

function _startAppAfterAuth() {
  Promise.all([syncSepRuntimeConfig(), refreshClientAiRuntimeState()]).then(() => restoreQueue());
  // Tải ngầm số lượng bài để hiện ngay trên thẻ Thư viện giữa màn hình chính (và sẵn sàng cho nút Chọn ngẫu nhiên)
  fetchLibraryCached()
    .then(songs => {
      if (Array.isArray(songs)) {
        libraryCache = songs;
        updateHomeLibraryBadge(libraryCache.length);
      }
    })
    .catch(() => {});
  refreshShopRequestsState(false);
  if (!cloudModeActive) {
    pollAutopilotProgressOnce();
    setInterval(() => refreshShopRequestsState(false), 30000);
  }
  setTimeout(() => {
    dismissIntro();
    const playParam = (new URLSearchParams(window.location.search).get("play") || "").trim();
    if (playParam && /^[A-Za-z0-9_-]{3,64}$/.test(playParam)) {
      fetch(`/api/status/${encodeURIComponent(playParam)}`)
        .then(r => (r.ok ? r.json() : null))
        .then(st => {
          if (st && st.data) loadSong(st.data, false);
        })
        .catch(() => {});
    }
    // Không tự bung Setup Wizard chặn màn hình lần đầu — người dùng có thể mở lại trong Cài đặt → Tách beat & Cache.
    if (activeDeviceProfile === "tv" && !activeHostRoom && !activeGuestRoom) {
      createKaraokeRoom().then(() => _syncTvQrCornerUI()).catch(() => {});
    }
  }, 1300);
}

async function submitPinLogin(e) {
  if (e) e.preventDefault();
  const inp = document.getElementById("pin-input");
  const errEl = document.getElementById("pin-error");
  const btn = document.getElementById("btn-pin-submit");
  const pin = (inp?.value || "").trim();
  if (!pin) return;

  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang xác thực..."; }
  if (errEl) { errEl.style.display = "none"; errEl.textContent = ""; }
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Mã PIN không đúng.");
    if (inp) inp.value = "";
    document.getElementById("pin-gate")?.classList.remove("open");
    showToast("🔓 Đã mở khóa Karaoke Studio!");
    _startAppAfterAuth();
  } catch (err) {
    if (errEl) {
      errEl.style.display = "block";
      errEl.textContent = err.message || "Mã PIN không đúng.";
    }
    inp?.select?.();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🔓 Mở khóa vào phòng hát"; }
  }
}

async function logoutPinSession() {
  try {
    await fetch("/api/auth/logout", { method: "POST" });
  } catch (_) {}
  returnToHomeStage(false, false);
  const gate = document.getElementById("pin-gate");
  gate?.classList.add("open");
  setTimeout(() => document.getElementById("pin-input")?.focus(), 180);
}

async function bootstrapApp() {
  initAMLL();
  try {
    setLyricFontSize(localStorage.getItem("karaoke_font_size") || "md");
    applyLiteMode(localStorage.getItem("karaoke_lite_mode") === "1", false);
    const apSaved = localStorage.getItem("karaoke_autoplay_v1");
    applyAutoplayUI(apSaved === null ? true : apSaved === "1");
    initDeviceProfileUI();
    initShowRomanizationFromStorage();
  } catch (_) {
    setLyricFontSize("md");
    applyLiteMode(false, false);
    applyAutoplayUI(true);
    initDeviceProfileUI();
    initShowRomanizationFromStorage();
  }

  let authInfo = { cloud_mode: false, pin_required: false, authenticated: true };
  try {
    const res = await fetch("/api/auth/status");
    if (res.ok) authInfo = await res.json();
  } catch (_) {}
  applyCloudModeUI(authInfo);

  // Nếu mở từ mã QR Phòng hát (?room=CODE) -> vào thẳng giao diện Remote Khách không cần PIN quản trị!
  const urlRoom = (new URLSearchParams(window.location.search).get("room") || "").trim().toUpperCase();
  if (urlRoom && /^[A-Z0-9]{6}$/.test(urlRoom)) {
    dismissIntro();
    const entered = await enterGuestRoomMode(urlRoom);
    if (entered) return;
  }

  if (authInfo.pin_required && !authInfo.authenticated) {
    dismissIntro();
    document.getElementById("pin-gate")?.classList.add("open");
    setTimeout(() => document.getElementById("pin-input")?.focus(), 180);
    return;
  }

  _startAppAfterAuth();
}

// ================= SCREEN WAKE LOCK (GIỮ SÁNG MÀN HÌNH KHI HÁT) =================
let _wakeLockSentinel = null;

async function acquireWakeLock() {
  if (!("wakeLock" in navigator)) return;
  if (_wakeLockSentinel && !_wakeLockSentinel.released) return;
  try {
    _wakeLockSentinel = await navigator.wakeLock.request("screen");
    _wakeLockSentinel.addEventListener("release", () => {
      _wakeLockSentinel = null;
    });
  } catch (_) {}
}

function releaseWakeLock() {
  if (_wakeLockSentinel) {
    try { _wakeLockSentinel.release(); } catch (_) {}
    _wakeLockSentinel = null;
  }
}

audio.addEventListener("play", () => acquireWakeLock());
audio.addEventListener("pause", () => releaseWakeLock());
let _lastUserActivityMs = Date.now();
for (const evt of ["pointerdown", "keydown", "touchstart", "mousemove"]) {
  document.addEventListener(evt, () => { _lastUserActivityMs = Date.now(); }, { passive: true });
}
const _HOST_IDLE_PAUSE_MS = 10 * 60 * 1000; // 10 phút không thao tác & không có khách -> ngừng sync để Render free tự ngủ

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    _lastUserActivityMs = Date.now();
    if (!_clockPaused() && _hasActiveAudio()) acquireWakeLock();
    if (activeHostRoom) _syncHostRoomTick();
    if (activeGuestRoom) _pollGuestRoomState();
  }
});

// ================= AUTOPLAY THÔNG MINH =================
let autoplayEnabled = false;
const _autoplayRecentIds = [];
let _autoplayConsecutiveCount = 0;
const CLOUD_AUTOPLAY_MAX = 3;

function applyAutoplayUI(enabled) {
  autoplayEnabled = Boolean(enabled);
  if (!autoplayEnabled) _autoplayConsecutiveCount = 0;
  const btn = document.getElementById("btn-autoplay");
  if (btn) {
    btn.classList.toggle("active", autoplayEnabled);
    btn.textContent = `🔁 Tự phát tiếp (Autoplay): ${autoplayEnabled ? "Bật" : "Tắt"}`;
  }
}

function toggleAutoplay() {
  applyAutoplayUI(!autoplayEnabled);
  try { localStorage.setItem("karaoke_autoplay_v1", autoplayEnabled ? "1" : "0"); } catch (_) {}
  showToast(
    autoplayEnabled
      ? (cloudModeActive ? "🔁 Đã bật Tự phát tiếp (tối đa 3 bài liên tiếp khi hàng chờ trống)!" : "🔁 Đã bật Tự phát tiếp khi hết hàng chờ!")
      : "🔁 Đã tắt Tự phát tiếp."
  );
}

async function _playAutoplayNext() {
  try {
    // Chỉ áp dụng giới hạn 3 bài liên tiếp trên bản Web Cloud để tiết kiệm băng thông; máy Mac Local giữ nguyên
    if (cloudModeActive && _autoplayConsecutiveCount >= CLOUD_AUTOPLAY_MAX) {
      _autoplayConsecutiveCount = 0;
      returnToHomeStage(true, false);
      showToast("🎵 Đã tự phát 3 bài liên tiếp — hãy thêm bài yêu thích vào Hàng chờ để hát tiếp nhé!");
      return;
    }
    if (!libraryCache.length) {
      try { libraryCache = await fetchLibraryCached(); } catch (_) {}
    }
    if (!libraryCache.length) {
      returnToHomeStage(true, false);
      return;
    }
    if (currentSong?.video_id) {
      _autoplayRecentIds.push(currentSong.video_id);
      if (_autoplayRecentIds.length > Math.min(12, Math.max(1, libraryCache.length - 1))) {
        _autoplayRecentIds.shift();
      }
    }
    const smartRes = window.SmartAutoplay
      ? window.SmartAutoplay.pickNext(libraryCache, currentSong, _autoplayRecentIds)
      : null;
    let pick = smartRes?.song || null;
    const smartReason = smartRes?.reason || "random";
    if (!pick) {
      let pool = libraryCache.filter(s => !_autoplayRecentIds.includes(s.video_id));
      if (!pool.length) pool = libraryCache;
      pick = pool[Math.floor(Math.random() * pool.length)];
    }
    if (!pick) {
      returnToHomeStage(true, false);
      return;
    }
    const stRes = await fetch(`/api/status/${encodeURIComponent(pick.video_id)}`);
    const st = await stRes.json();
    if (st.data) {
      const reasonTag = smartReason === "artist" ? " • cùng ca sĩ" : smartReason === "category" ? " • cùng gu" : "";
      if (cloudModeActive) {
        _autoplayConsecutiveCount += 1;
        const tail = _autoplayConsecutiveCount >= CLOUD_AUTOPLAY_MAX
          ? " — hãy thêm bài vào Hàng chờ để hát tiếp nhé!"
          : "";
        showToast(`🔁 Autoplay (${_autoplayConsecutiveCount}/${CLOUD_AUTOPLAY_MAX}${reasonTag}): đang phát "${st.data.title}"${tail}`);
      } else {
        showToast(`🔁 Autoplay${reasonTag}: đang phát "${st.data.title}"`);
      }
      loadSong(st.data, true);
      return;
    }
  } catch (_) {}
  returnToHomeStage(true, false);
}

// ================= NHẮC CHỦ SHOP LÀM LỜI CHẠY CHỮ + AUTOPILOT =================
let shopRequestsCache = [];
let shopCanProcessLocal = true;
let _shopNudgeTimer = null;
let autopilotTracker = null;
let _autopilotLastDoneAt = 0;
let _autopilotPollTimer = null;

async function pollAutopilotProgressOnce() {
  if (cloudModeActive) return;
  try {
    const res = await fetch("/api/shop-requests/progress");
    if (!res.ok) return;
    const p = await res.json();

    const badgeBtn = document.getElementById("btn-shop-badge");
    const badgeCnt = document.getElementById("shop-badge-count");
    if (badgeBtn && badgeCnt) {
      const pending = Number(p.pending_count || 0);
      badgeCnt.textContent = String(pending);
      badgeBtn.style.display = (!cloudModeActive && (pending > 0 || p.running)) ? "inline-flex" : "none";
    }

    if (p.last_finished_at && p.last_finished_at > _autopilotLastDoneAt) {
      const firstInit = _autopilotLastDoneAt === 0;
      _autopilotLastDoneAt = p.last_finished_at;
      if (!firstInit && p.last_finished_title) {
        showToast(`🤖 Autopilot đã hoàn tất "${p.last_finished_title}" & đồng bộ lên Cloud!`);
        refreshShopRequestsState(false);
        if (currentPanelMode === "library" && document.getElementById("side-panel")?.classList.contains("open")) {
          openLibrary(false);
        }
        if (document.getElementById("shop-inbox-modal")?.classList.contains("open")) {
          loadShopInbox(false);
        }
      }
    }

    if (p.running) {
      const stepLabel = p.total > 1 ? `(${p.index}/${p.total}) ` : "";
      const kindTxt = p.kind === "song" ? "Tải & tách bài mới" : "Căn lời chạy chữ";
      autopilotTracker = {
        uid: "autopilot-active",
        _engine: "autopilot",
        title: `${stepLabel}${p.title || p.video_id || "Đang xử lý..."}`,
        message: p.message || "🤖 Autopilot đang xử lý...",
        queueInfo: p.queue || { status: "processing", detail: kindTxt },
      };
      renderStatusBanner();
      _scheduleAutopilotPoll(2000);
    } else {
      if (autopilotTracker) {
        autopilotTracker = null;
        renderStatusBanner();
      }
      _scheduleAutopilotPoll(5000);
    }
  } catch (_) {
    _scheduleAutopilotPoll(8000);
  }
}

function _scheduleAutopilotPoll(ms) {
  clearTimeout(_autopilotPollTimer);
  _autopilotPollTimer = setTimeout(pollAutopilotProgressOnce, ms);
}

function _isWordSyncedLyrics(song) {
  if (!song) return true;
  const ttml = String(song.ttml || "");
  if (ttml.includes("<span") && ttml.includes("begin=")) return true;
  const lrc = String(song.lrc || "");
  if (lrc.includes("<span") && lrc.includes("begin=")) return true;
  if (/\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]\s*[^\n]*<\d{1,2}:\d{2}(?:\.\d{1,3})?>/.test(lrc)) return true;
  return false;
}

async function refreshShopRequestsState(force = false) {
  try {
    const res = await fetch(`/api/shop-requests?refresh=${force ? "true" : "false"}`);
    if (!res.ok) return null;
    const data = await res.json();
    shopRequestsCache = data.requests || [];
    shopCanProcessLocal = Boolean(data.can_process_local);
    const pending = Number(data.pending_count || 0);

    const badgeBtn = document.getElementById("btn-shop-badge");
    const badgeCnt = document.getElementById("shop-badge-count");
    if (badgeBtn && badgeCnt) {
      badgeCnt.textContent = String(pending);
      badgeBtn.style.display = (!cloudModeActive && pending > 0) ? "inline-flex" : "none";
    }
    const menuBtn = document.getElementById("btn-menu-shop-inbox");
    if (menuBtn) {
      menuBtn.textContent = pending > 0
        ? `📩 Yêu cầu làm lời (${pending} chờ)`
        : "📩 Yêu cầu làm lời chạy chữ";
    }
    return data;
  } catch (_) {
    return null;
  }
}

function dismissShopNudge() {
  clearTimeout(_shopNudgeTimer);
  _shopNudgeTimer = null;
  document.getElementById("shop-nudge-banner")?.classList.remove("visible");
}

function _maybeShowShopNudge(song) {
  dismissShopNudge();
  if (!song || !song.video_id) return;
  const hasAnyLyrics = Boolean((song.ttml || "").trim() || (song.lrc || "").trim());
  if (!hasAnyLyrics || _isWordSyncedLyrics(song)) return;
  if (shopCanProcessLocal && !cloudModeActive) return;

  const alreadyPending = shopRequestsCache.some(
    r => r.video_id === song.video_id && r.status === "pending"
  );
  const banner = document.getElementById("shop-nudge-banner");
  if (!banner) return;
  const txt = banner.querySelector(".shop-nudge-txt");
  const cta = banner.querySelector(".shop-nudge-cta");
  if (txt) {
    txt.textContent = alreadyPending
      ? "Đã gửi yêu cầu đồng bộ lời cho bài này."
      : "Bài này chưa có lời chạy theo chữ.";
  }
  if (cta) {
    cta.textContent = alreadyPending ? "Xem trạng thái" : "Yêu cầu đồng bộ lời";
    cta.onclick = alreadyPending ? openShopInboxModal : openShopRequestModal;
  }
  setTimeout(() => {
    if (currentSong && currentSong.video_id === song.video_id) {
      banner.classList.add("visible");
      _shopNudgeTimer = setTimeout(() => dismissShopNudge(), 11000);
    }
  }, 1500);
}

let _shopReqDraft = { kind: "align", video_id: "", url: "", title: "", artist: "" };

function _showCloudSongErrorShopNudge(queueItem) {
  if (!queueItem) return;
  dismissShopNudge();
  const banner = document.getElementById("shop-nudge-banner");
  if (!banner) return;
  const txt = banner.querySelector(".shop-nudge-txt");
  const cta = banner.querySelector(".shop-nudge-cta");
  if (txt) txt.textContent = `Chưa tải được bài "${queueItem.title || queueItem.video_id}".`;
  if (cta) {
    cta.textContent = "Yêu cầu thêm bài";
    cta.onclick = () => {
      dismissShopNudge();
      openShopSongRequestModal({
        video_id: queueItem.video_id || "",
        url: queueItem.url || "",
        title: queueItem.title || queueItem.url,
        artist: queueItem.artist || "YouTube",
      });
    };
  }
  banner.classList.add("visible");
  _shopNudgeTimer = setTimeout(() => dismissShopNudge(), 18000);
}

function requestShopForQueueIndex(idx) {
  const item = playQueue[idx];
  if (!item) return;
  openShopSongRequestModal({
    video_id: item.video_id || "",
    url: item.url || "",
    title: item.title || item.url,
    artist: item.artist || "YouTube",
  });
}

function _openShopRequestModalWithDraft(draft) {
  dismissShopNudge();
  _shopReqDraft = draft;
  const isSong = draft.kind === "song";
  const titleEl = document.getElementById("shop-req-title");
  if (titleEl) {
    titleEl.textContent = isSong
      ? "Yêu cầu thêm bài mới"
      : "Yêu cầu đồng bộ lời";
  }
  const descEl = document.getElementById("shop-req-desc");
  if (descEl) {
    descEl.textContent = isSong
      ? "Gửi yêu cầu để thêm bài này vào thư viện kèm lời đồng bộ."
      : "Bài này hiện chỉ có lời theo từng dòng. Gửi yêu cầu để đồng bộ lời theo từng chữ.";
  }
  const chipsEl = document.getElementById("shop-req-chips");
  if (chipsEl) {
    const presets = isSong
      ? [
          ["Ưu tiên giúp mình", "Ưu tiên thêm bài này giúp mình."],
          ["Mong sớm có bài", "Mong sớm có bài này trong thư viện."],
          ["Cảm ơn bạn", "Cảm ơn bạn."],
        ]
      : [
          ["Ưu tiên giúp mình", "Ưu tiên đồng bộ lời bài này giúp mình."],
          ["Mong sớm có lời", "Mong sớm có lời đồng bộ cho bài này."],
          ["Cảm ơn bạn", "Cảm ơn bạn."],
        ];
    chipsEl.innerHTML = presets
      .map(([lbl, val]) => `<button type="button" class="chip-btn" onclick="pickShopNotePreset('${escapeHtml(val).replace(/'/g, "\\'")}')">${escapeHtml(lbl)}</button>`)
      .join("");
  }
  const label = document.getElementById("shop-req-song-label");
  if (label) {
    label.innerHTML = `<strong>${escapeHtml(draft.title || draft.video_id || draft.url)}</strong><br><span style="color:var(--muted);font-size:12px;">${escapeHtml(draft.artist || "YouTube")}</span>`;
  }
  const inp = document.getElementById("shop-req-note");
  if (inp) inp.value = "";
  document.getElementById("shop-req-modal")?.classList.add("open");
}

function openShopRequestModal() {
  if (!currentSong) return;
  _openShopRequestModalWithDraft({
    kind: "align",
    video_id: currentSong.video_id || "",
    url: currentSong.video_id ? `https://www.youtube.com/watch?v=${currentSong.video_id}` : "",
    title: currentSong.title || currentSong.video_id,
    artist: currentSong.artist || "YouTube",
  });
}

function openShopSongRequestModal({ video_id = "", url = "", title = "", artist = "YouTube" }) {
  _openShopRequestModalWithDraft({
    kind: "song",
    video_id,
    url,
    title: title || video_id || url,
    artist: artist || "YouTube",
  });
}

function closeShopRequestModal() {
  document.getElementById("shop-req-modal")?.classList.remove("open");
}

function pickShopNotePreset(text) {
  const inp = document.getElementById("shop-req-note");
  if (inp) inp.value = text;
}

async function submitShopRequestNow() {
  const d = _shopReqDraft;
  if (!d || (!d.video_id && !d.url)) return;
  const btn = document.getElementById("btn-submit-shop-req");
  const note = (document.getElementById("shop-req-note")?.value || "").trim();
  if (btn) { btn.disabled = true; btn.textContent = "Đang gửi..."; }
  try {
    const res = await fetch("/api/shop-requests", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: d.kind || "align",
        video_id: d.video_id || "",
        url: d.url || "",
        title: d.title || d.video_id || "",
        artist: d.artist || "YouTube",
        note,
      }),
    });
    const data = window.safeJson ? await window.safeJson(res) : await res.json();
    if (!res.ok) throw new Error(data.detail || "Không gửi được yêu cầu");
    closeShopRequestModal();
    await refreshShopRequestsState(false);
    const reqInfo = data.request || {};
    const actionTxt = d.kind === "song" ? "thêm bài mới" : "đồng bộ lời";
    if (reqInfo.discord_sent) {
      showToast(`Đã gửi yêu cầu ${actionTxt}.`);
    } else {
      showToast(`Đã lưu yêu cầu ${actionTxt}.`);
    }
  } catch (e) {
    showToast("Không gửi được yêu cầu: " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "Gửi yêu cầu"; }
  }
}

function closeShopInboxModal() {
  document.getElementById("shop-inbox-modal")?.classList.remove("open");
}

async function openShopInboxModal() {
  document.getElementById("shop-inbox-modal")?.classList.add("open");
  await loadShopInbox(true);
}

async function loadShopInbox(force = true) {
  const listEl = document.getElementById("shop-inbox-list");
  if (listEl) listEl.innerHTML = "<div style='padding:10px;color:var(--muted);'>Đang tải danh sách yêu cầu từ Cloud...</div>";
  const data = await refreshShopRequestsState(force);
  if (!data) {
    if (listEl) listEl.innerHTML = "<div style='padding:10px;color:#fca5a5;'>Không thể tải danh sách yêu cầu.</div>";
    return;
  }

  const apCb = document.getElementById("shop-autopilot-cb");
  if (apCb) apCb.checked = Boolean(data.autopilot_enabled);
  const discEl = document.getElementById("shop-discord-status");
  if (discEl) {
    discEl.textContent = data.discord_configured ? "✅ Discord Bot đã nối" : "ℹ️ Chưa gắn Discord Webhook";
  }
  const procAllBtn = document.getElementById("btn-shop-process-all");
  if (procAllBtn) {
    procAllBtn.style.display = data.can_process_local ? "inline-flex" : "none";
    procAllBtn.disabled = Boolean(data.processing?.running || !data.pending_count);
    procAllBtn.textContent = data.processing?.running
      ? "⏳ Đang xử lý..."
      : `✨ Làm tất cả (${data.pending_count || 0})`;
  }

  const items = data.requests || [];
  if (!items.length) {
    listEl.innerHTML = "<div style='padding:14px;text-align:center;color:var(--muted);font-size:13px;'>Chưa có yêu cầu làm lời chạy chữ nào. 🎉</div>";
    return;
  }

  listEl.innerHTML = "";
  items.forEach((it) => {
    const row = document.createElement("div");
    row.className = "song-item";
    const kindBadge = it.kind === "song"
      ? `<span class="src-badge ytm">💿 Tách bài mới</span>`
      : `<span class="src-badge audio">✨ Làm lời</span>`;
    const stBadge = it.status === "done"
      ? `<span class="src-badge lib">✅ Đã xong</span>`
      : it.status === "error"
        ? `<span class="src-badge" style="background:rgba(239,68,68,0.28);color:#fca5a5;">⚠️ Lỗi</span>`
        : `<span class="src-badge">⏳ Chờ</span>`;
    const noteHtml = it.note ? `<div style="font-size:11.5px;color:#fde68a;margin-top:2px;">💬 "${escapeHtml(it.note)}"</div>` : "";
    const errHtml = it.error ? `<div style="font-size:11px;color:#fca5a5;margin-top:2px;">${escapeHtml(it.error)}</div>` : "";
    const actionBtn = (data.can_process_local && it.status !== "done")
      ? `<button class="icon-btn primary" data-act="run" title="Xử lý ngay trên máy Mac">✨ Làm</button>`
      : "";
    row.innerHTML = `
      <img src="/api/thumb/${escapeHtml(it.video_id)}" alt="" onerror="this.style.display='none'" />
      <div class="song-meta">
        <div class="song-title">${kindBadge}${stBadge} ${escapeHtml(it.title || it.video_id)}</div>
        <div class="song-sub">${escapeHtml(it.artist || "YouTube")}</div>
        ${noteHtml}${errHtml}
      </div>
      <div class="song-actions">
        ${actionBtn}
        <button class="icon-btn danger" data-act="del" title="Xóa yêu cầu">✕</button>
      </div>
    `;
    const runBtn = row.querySelector('[data-act="run"]');
    if (runBtn) runBtn.onclick = () => processShopRequestsNow(it.video_id);
    row.querySelector('[data-act="del"]').onclick = () => deleteShopRequestItem(it.video_id);
    listEl.appendChild(row);
  });
}

async function toggleShopAutopilot(enabled) {
  try {
    const res = await fetch("/api/shop-requests/autopilot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: Boolean(enabled) }),
    });
    if (res.ok) {
      showToast(enabled ? "🤖 Đã bật Autopilot: máy Mac sẽ tự làm lời khi mở app!" : "Đã tắt Autopilot tự động.");
    }
  } catch (_) {}
}

async function processShopRequestsNow(vid) {
  try {
    const res = await fetch("/api/shop-requests/process", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ video_id: vid || "" }),
    });
    const data = await res.json();
    showToast(data.message || "Đang xử lý yêu cầu...");
    setTimeout(pollAutopilotProgressOnce, 400);
    setTimeout(() => loadShopInbox(true), 2500);
  } catch (e) {
    showToast("❌ Lỗi: " + e.message);
  }
}

async function deleteShopRequestItem(vid) {
  try {
    await fetch(`/api/shop-requests/${encodeURIComponent(vid)}`, { method: "DELETE" });
    await loadShopInbox(false);
  } catch (_) {}
}

async function testDiscordWebhookNow() {
  const btn = document.getElementById("btn-test-discord");
  if (btn) { btn.disabled = true; btn.textContent = "Đang gửi..."; }
  try {
    const res = await fetch("/api/shop-requests/test-discord", { method: "POST" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Không gửi được Discord");
    showToast("✅ Đã gửi tin thử nghiệm vào Discord — mở Discord kiểm tra nhé!");
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🔔 Test Discord"; }
  }
}

// ================= PLAYLISTS & LỊCH SỬ VỪA HÁT =================
let playlistsCache = [];
let playHistoryCache = [];
let activeLibraryView = "all"; // all | fav | recent | pl:<id>
let _pickerTargetVid = "";

function _recordSongPlayHistory(song) {
  if (!song || !song.video_id) return;
  fetch("/api/history", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      video_id: song.video_id,
      title: song.title || song.video_id,
      artist: song.artist || "YouTube",
    }),
  })
    .then(r => r.ok ? r.json() : null)
    .then(d => {
      if (d && typeof d.play_count === "number") {
        const hit = libraryCache.find(x => x.video_id === song.video_id);
        if (hit) hit.play_count = d.play_count;
        if (currentSong && currentSong.video_id === song.video_id) {
          currentSong.play_count = d.play_count;
        }
        renderPlaylistTabs();
        if (currentPanelMode === "library") renderLibraryList(false);
      }
    })
    .catch(() => {});
}

function renderPlaylistTabs() {
  const bar = document.getElementById("playlist-tabs-bar");
  const activeBar = document.getElementById("playlist-active-bar");
  if (!bar) return;

  const unrevCount = libraryCache.filter(s => !s.approved).length;
  const tabs = [
    { id: "all", label: `📚 Tất cả (${libraryCache.length})` },
    { id: "recent", label: `🕘 Gần đây (${playHistoryCache.length})` },
  ];
  if (!cloudModeActive) {
    tabs.push({ id: "unreviewed", label: `🧐 Chưa duyệt (${unrevCount})` });
  }
  playlistsCache.forEach((pl) => {
    tabs.push({ id: `pl:${pl.id}`, label: `${pl.icon || "🎵"} ${pl.name} (${(pl.songs || []).length})` });
  });

  bar.innerHTML = "";
  tabs.forEach((t) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pl-tab" + (activeLibraryView === t.id ? " active" : "");
    btn.textContent = t.label;
    btn.onclick = () => selectLibraryView(t.id);
    bar.appendChild(btn);
  });

  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "pl-tab add-btn";
  addBtn.textContent = "＋ Tạo Playlist";
  addBtn.onclick = promptCreatePlaylist;
  bar.appendChild(addBtn);

  if (activeBar) {
    if (activeLibraryView.startsWith("pl:")) {
      const pid = activeLibraryView.slice(3);
      const pl = playlistsCache.find(p => p.id === pid);
      if (pl) {
        activeBar.style.display = "flex";
        activeBar.innerHTML = `
          <span style="font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(pl.icon || "🎵")} ${escapeHtml(pl.name)}</span>
          <div style="display:flex;gap:4px;flex-shrink:0;">
            <button type="button" class="icon-btn primary" onclick="playActivePlaylist()">▶ Hát list</button>
            <button type="button" class="icon-btn" onclick="renameActivePlaylist()">✏️</button>
            <button type="button" class="icon-btn danger" onclick="deleteActivePlaylist()">🗑️</button>
          </div>
        `;
      } else {
        activeBar.style.display = "none";
      }
    } else {
      activeBar.style.display = "none";
    }
  }
}

function selectLibraryView(viewId) {
  activeLibraryView = viewId || "all";
  libraryFavOnly = activeLibraryView === "fav";
  renderPlaylistTabs();
  renderLibraryList(false);
}

async function promptCreatePlaylist() {
  const name = await (window.uiPrompt
    ? window.uiPrompt("Nhập tên Playlist mới (VD: Ballad buồn, Quẩy cuối tuần):", "", { title: "📂 Tạo Playlist mới" })
    : Promise.resolve(prompt("Nhập tên Playlist mới (VD: Ballad buồn, Quẩy cuối tuần):")));
  if (!name || !name.trim()) return;
  try {
    const res = await fetch("/api/playlists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim(), icon: "🎵" }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Không tạo được playlist");
    playlistsCache.push(data.playlist);
    selectLibraryView(`pl:${data.playlist.id}`);
    showToast(`✅ Đã tạo Playlist "${data.playlist.name}"!`);
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

function closePlaylistPickerModal() {
  document.getElementById("playlist-picker-modal")?.classList.remove("open");
}

async function openPlaylistPicker(vid, title) {
  _pickerTargetVid = vid;
  const titleEl = document.getElementById("pl-picker-song-name");
  if (titleEl) titleEl.textContent = `Bài hát: ${title || vid}`;
  const inp = document.getElementById("pl-new-name-input");
  if (inp) inp.value = "";
  try {
    const res = await fetch("/api/playlists");
    if (res.ok) {
      const d = await res.json();
      playlistsCache = d.playlists || [];
    }
  } catch (_) {}
  _renderPlaylistPickerList();
  document.getElementById("playlist-picker-modal")?.classList.add("open");
}

function _renderPlaylistPickerList() {
  const listEl = document.getElementById("pl-picker-list");
  if (!listEl) return;
  if (!playlistsCache.length) {
    listEl.innerHTML = "<div style='font-size:12.5px;color:var(--muted);padding:6px 0;'>Chưa có Playlist nào — tạo nhanh ngay bên dưới nhé!</div>";
    return;
  }
  listEl.innerHTML = "";
  playlistsCache.forEach((pl) => {
    const has = (pl.songs || []).includes(_pickerTargetVid);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = has ? "active" : "";
    btn.style.cssText = "display:flex;justify-content:space-between;align-items:center;width:100%;text-align:left;padding:9px 11px;";
    btn.innerHTML = `<span>${escapeHtml(pl.icon || "🎵")} ${escapeHtml(pl.name)} <small style="opacity:0.65;">(${(pl.songs || []).length})</small></span><span>${has ? "✅ Đã có" : "＋ Thêm"}</span>`;
    btn.onclick = () => toggleSongInPlaylist(pl.id);
    listEl.appendChild(btn);
  });
}

async function toggleSongInPlaylist(pid) {
  if (!_pickerTargetVid) return;
  try {
    const res = await fetch(`/api/playlists/${encodeURIComponent(pid)}/songs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ video_id: _pickerTargetVid, action: "toggle" }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Lỗi cập nhật playlist");
    const idx = playlistsCache.findIndex(p => p.id === pid);
    if (idx !== -1) playlistsCache[idx] = data.playlist;
    _renderPlaylistPickerList();
    renderPlaylistTabs();
    if (activeLibraryView === `pl:${pid}`) renderLibraryList(false);
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

async function createPlaylistQuickFromPicker() {
  const inp = document.getElementById("pl-new-name-input");
  const name = (inp?.value || "").trim();
  if (!name) return;
  try {
    const res = await fetch("/api/playlists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, icon: "🎵" }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Không tạo được playlist");
    playlistsCache.push(data.playlist);
    if (inp) inp.value = "";
    if (_pickerTargetVid) {
      await toggleSongInPlaylist(data.playlist.id);
    } else {
      _renderPlaylistPickerList();
      renderPlaylistTabs();
    }
    showToast(`✅ Đã tạo Playlist "${data.playlist.name}"!`);
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

async function playActivePlaylist() {
  if (!activeLibraryView.startsWith("pl:")) return;
  const pid = activeLibraryView.slice(3);
  const pl = playlistsCache.find(p => p.id === pid);
  if (!pl || !(pl.songs || []).length) {
    showToast("Playlist đang trống!");
    return;
  }
  closePanel();
  let added = 0;
  for (const vid of pl.songs) {
    try {
      const st = await (await fetch(`/api/status/${encodeURIComponent(vid)}`)).json();
      if (st.data) {
        enqueueSong({
          video_id: vid,
          title: st.data.title,
          artist: st.data.artist,
          thumbnail: `/api/thumb/${vid}`,
          data: st.data,
        }, added === 0);
        added++;
      }
    } catch (_) {}
  }
  if (added > 0) showToast(`▶ Đã nạp ${added} bài từ "${pl.name}" vào hàng chờ!`);
}

async function renameActivePlaylist() {
  if (!activeLibraryView.startsWith("pl:")) return;
  const pid = activeLibraryView.slice(3);
  const pl = playlistsCache.find(p => p.id === pid);
  if (!pl) return;
  const name = await (window.uiPrompt
    ? window.uiPrompt("Đổi tên Playlist:", pl.name, { title: "✏️ Đổi tên Playlist" })
    : Promise.resolve(prompt("Đổi tên Playlist:", pl.name)));
  if (!name || !name.trim()) return;
  try {
    const res = await fetch("/api/playlists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: pid, name: name.trim(), icon: pl.icon || "🎵" }),
    });
    const data = await res.json();
    if (res.ok && data.playlist) {
      const idx = playlistsCache.findIndex(p => p.id === pid);
      if (idx !== -1) playlistsCache[idx] = data.playlist;
      renderPlaylistTabs();
      showToast(`✏️ Đã đổi tên thành "${data.playlist.name}"`);
    }
  } catch (_) {}
}

async function deleteActivePlaylist() {
  if (!activeLibraryView.startsWith("pl:")) return;
  const pid = activeLibraryView.slice(3);
  const pl = playlistsCache.find(p => p.id === pid);
  if (!pl) return;
  const okDel = await (window.uiConfirm
    ? window.uiConfirm(`Xóa Playlist "${pl.name}"? (Các bài hát trong Thư viện vẫn giữ nguyên)`, { title: "🗑️ Xóa Playlist", okText: "Xóa", danger: true })
    : Promise.resolve(confirm(`Xóa Playlist "${pl.name}"? (Các bài hát trong Thư viện vẫn giữ nguyên)`)));
  if (!okDel) return;
  try {
    await fetch(`/api/playlists/${encodeURIComponent(pid)}`, { method: "DELETE" });
    playlistsCache = playlistsCache.filter(p => p.id !== pid);
    selectLibraryView("all");
    showToast(`🗑️ Đã xóa Playlist "${pl.name}"`);
  } catch (_) {}
}

// ================= GÕ NHỊP CHỈNH LỜI NHANH (TAP-TO-SYNC) =================
let tapSyncActive = false;
let _tapSyncLines = [];
let _tapSyncTimes = [];
let _tapSyncIdx = 0;
let _tapSyncTimer = null;

function _fmtLrcTimestamp(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return `[${String(m).padStart(2, "0")}:${rem.toFixed(2).padStart(5, "0")}]`;
}

function _extractPlainLinesForTapSync(rawText) {
  const txt = String(rawText || "").trim();
  if (!txt) return [];
  if (txt.includes("<tt") && txt.includes("<p")) {
    const doc = new DOMParser().parseFromString(txt, "text/xml");
    const ps = Array.from(doc.querySelectorAll("p"));
    return ps.map(p => (p.textContent || "").replace(/\s+/g, " ").trim()).filter(Boolean);
  }
  return txt
    .split(/\r?\n/)
    .map(l => l.replace(/\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]/g, "").replace(/<\d{1,2}:\d{2}(?:\.\d{1,3})?>/g, "").trim())
    .filter(l => l && !/^\[(ti|ar|al|by|offset|length):/i.test(l));
}

function _renderTapSyncUI() {
  const meta = document.getElementById("tap-sync-meta");
  const prevEl = document.getElementById("tap-line-prev");
  const curEl = document.getElementById("tap-line-cur");
  const nextEl = document.getElementById("tap-line-next");
  if (!curEl) return;

  const total = _tapSyncLines.length;
  const tNow = _fmtLrcTimestamp(_clockTime());
  if (meta) {
    meta.textContent = _tapSyncIdx < total
      ? `Câu ${_tapSyncIdx + 1} / ${total} • ${tNow}`
      : `✅ Đã gõ xong ${total}/${total} câu! Bấm "Áp dụng vào lời"`;
  }
  if (prevEl) {
    prevEl.textContent = _tapSyncIdx > 0
      ? `${_fmtLrcTimestamp(_tapSyncTimes[_tapSyncIdx - 1] || 0)} ${_tapSyncLines[_tapSyncIdx - 1]}`
      : "";
  }
  if (curEl) {
    curEl.textContent = _tapSyncIdx < total
      ? _tapSyncLines[_tapSyncIdx]
      : "🎉 Hoàn tất toàn bộ câu hát! Hãy bấm ✅ Áp dụng vào lời.";
  }
  if (nextEl) {
    nextEl.textContent = (_tapSyncIdx + 1) < total ? `Tiếp: ${_tapSyncLines[_tapSyncIdx + 1]}` : "";
  }
}

function toggleTapSyncPanel() {
  if (tapSyncActive) {
    closeTapSyncPanel();
    return;
  }
  const ta = document.getElementById("lyrics-textarea");
  const lines = _extractPlainLinesForTapSync(ta?.value || "");
  if (!lines.length) {
    showToast("⚠️ Vui lòng dán hoặc tìm lời bài hát vào ô bên dưới trước khi gõ nhịp.");
    return;
  }
  _tapSyncLines = lines;
  _tapSyncTimes = new Array(lines.length).fill(null);
  _tapSyncIdx = 0;
  tapSyncActive = true;
  const panel = document.getElementById("tap-sync-panel");
  if (panel) panel.style.display = "flex";
  _renderTapSyncUI();
  clearInterval(_tapSyncTimer);
  _tapSyncTimer = setInterval(_renderTapSyncUI, 120);
  if (_clockPaused() && _hasActiveAudio()) {
    togglePlay();
  }
  showToast("🥁 Chế độ Gõ nhịp đã bật! Bấm Space hoặc nút đỏ mỗi khi ca sĩ bắt đầu câu hát.");
}

function closeTapSyncPanel() {
  tapSyncActive = false;
  clearInterval(_tapSyncTimer);
  _tapSyncTimer = null;
  const panel = document.getElementById("tap-sync-panel");
  if (panel) panel.style.display = "none";
}

function tapSyncStampCurrent() {
  if (!tapSyncActive || _tapSyncIdx >= _tapSyncLines.length) return;
  _tapSyncTimes[_tapSyncIdx] = _clockTime();
  _tapSyncIdx++;
  _renderTapSyncUI();
}

function tapSyncStepBack() {
  if (!tapSyncActive || _tapSyncIdx <= 0) return;
  _tapSyncIdx--;
  const prevT = _tapSyncIdx > 0 ? (_tapSyncTimes[_tapSyncIdx - 1] || 0) : 0;
  if (_hasActiveAudio()) {
    _seekPlayback(Math.max(0, prevT - 1.5));
    if (!_bufActive()) syncVocalNow(!audio.paused);
  }
  _renderTapSyncUI();
}

function tapSyncRewindAudio() {
  if (!_hasActiveAudio()) return;
  _seekPlayback(Math.max(0, _clockTime() - 5));
  if (!_bufActive()) syncVocalNow(!audio.paused);
  _renderTapSyncUI();
}

function applyTapSyncToEditor() {
  if (!_tapSyncLines.length) return;
  let lastT = 0;
  const out = _tapSyncLines.map((line, i) => {
    const t = _tapSyncTimes[i] != null ? _tapSyncTimes[i] : (lastT + 3.0);
    lastT = t;
    return `${_fmtLrcTimestamp(t)} ${line}`;
  });
  const ta = document.getElementById("lyrics-textarea");
  if (ta) ta.value = out.join("\n");
  closeTapSyncPanel();
  showToast("✅ Đã áp dụng mốc giờ Gõ nhịp vào ô lời — bấm 💾 Lưu & Áp dụng để lưu lại!");
}

// ================= CẬP NHẬT YOUTUBE COOKIES TRỰC TIẾP TRÊN WEB =================
function handleCookiesFilePick(ev) {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const ta = document.getElementById("cookies-textarea");
    if (ta) ta.value = String(reader.result || "");
    showToast(`📂 Đã đọc "${file.name}" — bấm 💾 Lưu & Áp dụng Cookies để kích hoạt.`);
  };
  reader.readAsText(file);
  ev.target.value = "";
}

async function saveRuntimeCookiesFromUI() {
  const ta = document.getElementById("cookies-textarea");
  const txt = (ta?.value || "").trim();
  if (!txt) {
    showToast("⚠️ Vui lòng chọn file cookies.txt hoặc dán nội dung cookies trước.");
    return;
  }
  try {
    const res = await fetch("/api/system/cookies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cookies_text: txt }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Không thể lưu cookies");
    if (ta) ta.value = "";
    showToast(data.message || "✅ Đã cập nhật cookies YouTube thành công!");
    openHealthModal();
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

async function recoverIncompleteLibrary() {
  try {
    const res = await fetch("/api/library/recover", { method: "POST" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Không thể khôi phục");
    showToast(data.message || "🔧 Đang khôi phục thư viện...");
    const items = Array.isArray(data.items) && data.items.length
      ? data.items
      : (data.video_ids || []).map(v => ({ video_id: v, title: v }));
    if (items.length > 0) {
      const tracker = { title: `Khôi phục ${items.length} bài`, message: data.message, queueInfo: null };
      renderStatusBanner(tracker);
      let doneCount = 0;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        tracker.title = `(${i + 1}/${items.length}) ${it.title || it.video_id}`;
        tracker.queueInfo = null;
        renderStatusBanner(tracker);
        const outcome = await pollJobStatus(it.video_id, tracker);
        if (outcome.ok) doneCount++;
      }
      renderStatusBanner(null);
      showToast(`✅ Đã khôi phục xong ${doneCount}/${items.length} bài hát!`);
      invalidateLibraryCache();
      openLibrary(false);
    }
  } catch (e) {
    showToast("❌ Lỗi khôi phục: " + e.message);
  }
}

// ================= NHẬP PLAYLIST SPOTIFY / YOUTUBE -> HÀNG CHỜ KAGGLE GPU =================
function openBatchImportModal() {
  const modal = document.getElementById("batch-import-modal");
  if (!modal) return;
  modal.classList.add("open");
  loadBatchQueueList(true);
}

function closeBatchImportModal() {
  document.getElementById("batch-import-modal")?.classList.remove("open");
}

function _renderBatchQueueItems(items) {
  const box = document.getElementById("batch-queue-list");
  const hdr = document.getElementById("batch-queue-header");
  if (!box) return;
  const pendingCnt = items.filter(x => x.status === "pending").length;
  const doneCnt = items.length - pendingCnt;
  if (hdr) hdr.textContent = `📋 Hàng chờ Kaggle GPU (${pendingCnt} đang chờ • ${doneCnt} đã xong)`;
  if (!items.length) {
    box.innerHTML = `<div style="font-size:12.5px;color:var(--muted);padding:8px 0;">Chưa có bài nào trong hàng chờ Kaggle. Dán link Spotify/YouTube ở trên để thêm nhé!</div>`;
    return;
  }
  box.innerHTML = "";
  for (const it of items.slice(0, 120)) {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 9px;border-radius:9px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.07);";
    const isDone = it.status === "done";
    const badge = isDone
      ? `<span style="font-size:11px;color:#6ee7b7;background:rgba(16,185,129,0.16);padding:2px 6px;border-radius:6px;">✅ Xong</span>`
      : `<span style="font-size:11px;color:#fcd34d;background:rgba(245,158,11,0.16);padding:2px 6px;border-radius:6px;">⏳ Chờ Kaggle</span>`;
    row.innerHTML = `
      <div style="min-width:0;flex:1;">
        <div style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(it.title || it.video_id)}</div>
        <div style="font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(it.artist || "")}${it.source ? " • " + escapeHtml(it.source) : ""}</div>
      </div>
      ${badge}
      <button type="button" style="padding:3px 7px;font-size:11.5px;" onclick="deleteBatchQueueItem('${escapeHtml(it.video_id)}')" title="Xóa khỏi hàng chờ">✕</button>
    `;
    box.appendChild(row);
  }
}

async function loadBatchQueueList(refresh = false) {
  const box = document.getElementById("batch-queue-list");
  if (box && !box.children.length) {
    box.innerHTML = `<div style="font-size:12.5px;color:var(--muted);padding:6px 0;">⏳ Đang tải hàng chờ từ Hugging Face...</div>`;
  }
  try {
    const res = await fetch(`/api/batch-queue?refresh=${refresh ? "true" : "false"}`);
    if (!res.ok) return;
    const d = await res.json();
    _renderBatchQueueItems(d.items || []);
  } catch (_) {}
}

async function submitBatchImport() {
  const ta = document.getElementById("batch-import-input");
  const cb = document.getElementById("batch-prefer-audio");
  const btn = document.getElementById("btn-batch-submit");
  const st = document.getElementById("batch-import-status");
  const text = (ta?.value || "").trim();
  if (!text) {
    showToast("⚠️ Vui lòng dán link Spotify, Playlist YouTube hoặc tên bài hát!");
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang phân giải Spotify / YouTube..."; }
  if (st) { st.style.display = "block"; st.textContent = "⏳ Đang đọc danh sách và ghép bản Official Audio trên YouTube Music..."; }
  try {
    const res = await fetch("/api/batch-queue/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, prefer_audio_over_mv: Boolean(cb?.checked ?? true) }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không thể nhập playlist");
    if (ta && d.added > 0) ta.value = "";
    const msg = `✅ Đã thêm ${d.added} bài vào hàng chờ Kaggle (bỏ qua ${d.skipped_existing} bài có sẵn${d.upgraded_mv ? `, nâng cấp ${d.upgraded_mv} MV → Official Audio` : ""}). Tổng đang chờ: ${d.pending_total} bài!`;
    if (st) st.textContent = msg + (d.errors?.length ? ` • ⚠️ ${d.errors.length} mục không tìm thấy.` : "");
    showToast(msg);
    _renderBatchQueueItems(d.items || []);
  } catch (e) {
    if (st) st.textContent = "❌ " + e.message;
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "📥 Phân giải & Đẩy vào hàng chờ Kaggle"; }
  }
}

async function deleteBatchQueueItem(videoId) {
  try {
    const res = await fetch(`/api/batch-queue/${encodeURIComponent(videoId)}`, { method: "DELETE" });
    if (res.ok) {
      const d = await res.json();
      _renderBatchQueueItems(d.items || []);
    }
  } catch (_) {}
}

async function clearBatchQueue(mode) {
  try {
    const res = await fetch(`/api/batch-queue/${encodeURIComponent(mode)}`, { method: "DELETE" });
    if (res.ok) {
      const d = await res.json();
      _renderBatchQueueItems(d.items || []);
      showToast(mode === "__clear_done__" ? "🧹 Đã dọn các bài đã tách xong." : "🗑 Đã xóa các bài đang chờ.");
    }
  } catch (_) {}
}

// ================= PHÒNG HÁT KARAOKE QR SYNC (HOST + GUEST REMOTE) =================
let activeHostRoom = null; // { code, host_token, join_url, last_cmd_id, timer }
let activeGuestRoom = null; // { code, guest_id, timer, tab, cat, lib }

function openRoomModal() {
  const modal = document.getElementById("room-modal");
  if (!modal) return;
  if (modal.classList.contains("open")) {
    closeRoomModal();
    return;
  }
  window.AnchoredPopover?.closeOthers("room-modal");
  const box = modal.querySelector(".qr-popover-box");
  if (box && window.AnchoredPopover) {
    window.AnchoredPopover.anchor(box, ["btn-room-qr", "mnav-room"], {
      width: Math.min(336, window.innerWidth - 24),
      gap: 10,
      align: "right",
      preferBottomOnPhone: true,
    });
  }
  modal.classList.add("open");
  _renderHostRoomModalUI();
}

function closeRoomModal() {
  const modal = document.getElementById("room-modal");
  modal?.classList.remove("open");
  modal?.querySelector(".qr-popover-box")?.classList.remove("pop-opening");
}

function _roomHttpsBase() {
  const isTauri = Boolean(window.__KARAOKE_TAURI__ || window.__TAURI__);
  const loc = window.location;
  // On normal HTTPS web deployments (Cloudflare Pages / Render / custom domain), stay same-origin.
  if (!isTauri && loc.protocol === "https:") return "";
  // Inside Tauri or local HTTP (127.0.0.1:8000), route QR & /api/rooms/* via Cloudflare Pages/Worker HTTPS
  // (has CORS for 127.0.0.1:8000 & never sleeps, and HTTPS lets phones open the scoring mic!).
  let candidate = String(window.KARAOKE_ROOM_BASE_URL || "").trim();
  if (!candidate) {
    try {
      const saved = JSON.parse(localStorage.getItem("karaoke_desktop_profile_v1") || "{}");
      if (saved && typeof saved.gateway_url === "string" && saved.gateway_url.startsWith("https://")) {
        candidate = saved.gateway_url.trim();
      }
    } catch (_) {}
  }
  if (!candidate || !candidate.startsWith("https://") || candidate.includes("karaoke.is-local.org")) {
    candidate = "https://karaoke-studio-el8.pages.dev";
  }
  return candidate.replace(/\/+$/, "");
}

function _roomApiUrl(path, baseOverride = undefined) {
  const base = baseOverride !== undefined ? baseOverride : _roomHttpsBase();
  return base ? `${base}${path}` : path;
}

function _buildRoomJoinUrl(code, lanIp = "", baseOverride = undefined) {
  const httpsBase = baseOverride !== undefined ? baseOverride : _roomHttpsBase();
  if (httpsBase) {
    return `${httpsBase}/?room=${encodeURIComponent(code)}`;
  }
  const loc = window.location;
  let origin = loc.origin;
  if (lanIp && (loc.hostname === "localhost" || loc.hostname === "127.0.0.1")) {
    origin = `${loc.protocol}//${lanIp}${loc.port ? ":" + loc.port : ""}`;
  }
  return `${origin}/?room=${encodeURIComponent(code)}`;
}

function _renderHostRoomModalUI() {
  const idleEl = document.getElementById("room-idle-view");
  const activeEl = document.getElementById("room-active-view");
  const btnHdr = document.getElementById("btn-room-qr");
  if (!activeHostRoom) {
    if (idleEl) idleEl.style.display = "flex";
    if (activeEl) activeEl.style.display = "none";
    if (btnHdr) {
      btnHdr.classList.remove("room-live");
      const lbl = btnHdr.querySelector(".hdr-lbl");
      if (lbl) lbl.textContent = " Phòng QR";
      else btnHdr.textContent = "📱 Phòng QR";
    }
    return;
  }
  if (idleEl) idleEl.style.display = "none";
  if (activeEl) activeEl.style.display = "flex";
  const codeEl = document.getElementById("room-code-display");
  const qrImg = document.getElementById("room-qr-img");
  const urlHint = document.getElementById("room-url-hint");
  if (codeEl) codeEl.textContent = activeHostRoom.code;
  if (qrImg) {
    qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=10&data=${encodeURIComponent(activeHostRoom.join_url)}`;
  }
  if (urlHint) urlHint.textContent = activeHostRoom.join_url;
  if (btnHdr) {
    btnHdr.classList.add("room-live");
    const lbl = btnHdr.querySelector(".hdr-lbl");
    if (lbl) lbl.textContent = ` Phòng ${activeHostRoom.code} (${activeHostRoom.guest_count || 0})`;
    else btnHdr.textContent = `📱 Phòng ${activeHostRoom.code} (${activeHostRoom.guest_count || 0})`;
  }
  _syncTvQrCornerUI();
}

async function createKaraokeRoom() {
  const payload = JSON.stringify({ host_name: cloudModeActive ? "Karaoke Studio Web" : "Karaoke Studio Mac" });
  const primaryBase = _roomHttpsBase();
  let usedBase = primaryBase;
  try {
    let res;
    try {
      res = await fetch(_roomApiUrl("/api/rooms/create", primaryBase), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      });
    } catch (netErr) {
      // Offline / CORS fallback to same-origin local LAN room when running on local HTTP backend
      if (!primaryBase) throw netErr;
      usedBase = "";
      res = await fetch("/api/rooms/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      });
    }
    const d = window.safeJson ? await window.safeJson(res) : await res.json();
    if (!res.ok) throw new Error(d.detail || "Không thể mở phòng hát");
    const joinUrl = _buildRoomJoinUrl(d.code, d.lan_ip || "", usedBase);
    activeHostRoom = {
      code: d.code,
      host_token: d.host_token,
      join_url: joinUrl,
      api_base: usedBase,
      last_cmd_id: 0,
      guest_count: 0,
      timer: null,
    };
    _renderHostRoomModalUI();
    activeHostRoom.intervalMs = 8000;
    activeHostRoom.timer = setInterval(_syncHostRoomTick, 8000);
    _syncHostRoomTick();
    showToast(`📱 Đã mở phòng hát ${d.code} — đưa điện thoại quét QR để chọn bài chung!`);
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

function copyRoomJoinUrl() {
  if (!activeHostRoom?.join_url) return;
  navigator.clipboard?.writeText(activeHostRoom.join_url).then(
    () => showToast("📋 Đã copy link phòng hát — gửi Zalo/Messenger cho bạn bè vào chọn bài!"),
    () => showToast(activeHostRoom.join_url)
  );
}

async function closeActiveKaraokeRoom() {
  if (!activeHostRoom) return;
  const { code, host_token, timer, api_base } = activeHostRoom;
  if (timer) clearInterval(timer);
  activeHostRoom = null;
  _renderHostRoomModalUI();
  closeRoomModal();
  try {
    await fetch(_roomApiUrl(`/api/rooms/${encodeURIComponent(code)}`, api_base), {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host_token }),
    });
  } catch (_) {}
  showToast("🚪 Đã đóng phòng hát QR.");
}

async function _syncHostRoomTick() {
  if (!activeHostRoom) return;
  const noGuests = (activeHostRoom.guest_count || 0) === 0;
  const isPaused = _clockPaused();
  // Tạm ngừng sync khi tab ẩn hoặc bỏ máy không thao tác >10 phút để Render free ngủ đúng lịch (15 phút)
  if (document.hidden && (isPaused || noGuests)) return;
  if (noGuests && isPaused && (Date.now() - _lastUserActivityMs) > _HOST_IDLE_PAUSE_MS) return;
  const nowPlaying = currentSong
    ? {
        video_id: currentSong.video_id,
        title: currentSong.title || "",
        artist: currentSong.artist || "",
        is_playing: !_clockPaused(),
        current_time: Number(_clockTime().toFixed(2)),
        duration: Number((_clockDuration() > 0 ? _clockDuration() : (currentSong.duration || 0)).toFixed(2)),
        playback_rate: Number(_clockRate().toFixed(2)),
        vocal_on: Boolean(guideVocalActive) || Boolean(rapAssistState?.activeId) || (typeof vocalLevel === "number" ? vocalLevel : 0) > 0,
        pitch: typeof currentPitch === "number" ? currentPitch : 0,
        rap_sections: (rapAssistState?.sections || []).slice(0, 12).map(s => ({
          id: s.id,
          start: s.start,
          end: s.end,
        })),
        rap_full: Boolean(rapAssistState?.isFullRap),
        rap_assist: {
          armed_id: rapAssistState?.armedId || null,
          active_id: rapAssistState?.activeId || null,
          dismissed_ids: Array.from(rapAssistState?.dismissedIds || []),
          auto_all: Boolean(rapAssistState?.autoAll),
        },
      }
    : null;
  const queuePreview = playQueue.slice(0, 30).map(it => ({
    video_id: it.video_id || it.data?.video_id || "",
    title: it.title || it.data?.title || "Đang xử lý...",
    artist: it.artist || it.data?.artist || "",
    requested_by: it.requested_by || "",
    status: it.status || "ready",
  }));
  try {
    const res = await fetch(_roomApiUrl(`/api/rooms/${encodeURIComponent(activeHostRoom.code)}/sync`, activeHostRoom.api_base), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        host_token: activeHostRoom.host_token,
        now_playing: nowPlaying,
        queue_preview: queuePreview,
        since_cmd: activeHostRoom.last_cmd_id,
      }),
    });
    if (res.status === 404) {
      if (activeHostRoom?.timer) clearInterval(activeHostRoom.timer);
      activeHostRoom = null;
      _renderHostRoomModalUI();
      return;
    }
    if (!res.ok) return;
    const d = await res.json();
    const prevGuests = activeHostRoom.guest_count || 0;
    activeHostRoom.guest_count = d.guest_count || 0;
    // Khi có điện thoại kết nối, tăng tốc đồng bộ Host lên 1.2s; khi chưa có khách, giãn lên 8s để nhẹ server
    const wantInterval = activeHostRoom.guest_count > 0 ? 1200 : 8000;
    if (activeHostRoom.intervalMs !== wantInterval) {
      if (activeHostRoom.timer) clearInterval(activeHostRoom.timer);
      activeHostRoom.intervalMs = wantInterval;
      activeHostRoom.timer = setInterval(_syncHostRoomTick, wantInterval);
    }
    const pill = document.getElementById("room-guests-pill");
    if (pill) {
      const names = (d.guests || []).length ? ` (${d.guests.slice(0, 4).join(", ")})` : "";
      pill.textContent = `👥 ${d.guest_count || 0} điện thoại đang kết nối${names}`;
    }
    const btnHdr = document.getElementById("btn-room-qr");
    if (btnHdr) {
      btnHdr.classList.add("room-live");
      const lbl = btnHdr.querySelector(".hdr-lbl");
      if (lbl) lbl.textContent = ` Phòng ${activeHostRoom.code} (${d.guest_count || 0})`;
      else btnHdr.textContent = `📱 Phòng ${activeHostRoom.code} (${d.guest_count || 0})`;
    }
    _syncTvQrCornerUI();
    for (const cmd of d.commands || []) {
      if (cmd.id > activeHostRoom.last_cmd_id) {
        activeHostRoom.last_cmd_id = cmd.id;
        _handleIncomingRoomCommand(cmd);
      }
    }
  } catch (_) {}
}

function _handleIncomingRoomCommand(cmd) {
  const who = cmd.sender || "Khách";
  const p = cmd.payload || {};
  switch (cmd.action) {
    case "add_song":
      if (p.video_id || p.url) {
        window.Screensaver?.close();
        enqueueSong(
          {
            video_id: p.video_id || "",
            url: p.url || (p.video_id ? `https://www.youtube.com/watch?v=${p.video_id}` : ""),
            title: p.title || "",
            artist: p.artist || "",
            requested_by: who,
          },
          true
        );
        showToast(`📱 ${who} vừa chọn bài "${p.title || p.video_id}"!`);
      }
      break;
    case "react":
      window.PartyMode?.spawnReaction({
        emoji: p.emoji || "❤️",
        text: p.text || "",
        sender: who,
      });
      break;
    case "score_update":
      window.HostScoreboard?.onScoreUpdate(cmd);
      break;
    case "play_pause":
      if (currentSong) {
        togglePlay();
        showToast(`📱 ${who}: ${_clockPaused() ? "Tạm dừng" : "Tiếp tục phát"}`);
      }
      break;
    case "next":
      playNextInQueue();
      showToast(`📱 ${who}: Chuyển bài tiếp theo`);
      break;
    case "skip_intro":
      skipIntroNow();
      showToast(`📱 ${who}: Bỏ qua nhạc dạo`);
      break;
    case "toggle_vocal": {
      if (currentSong) {
        triggerGuideVocal3s();
        showToast(`📱 ${who}: ${guideVocalActive ? "✨ Nhắc giọng (3s)" : "Tắt nhắc giọng"}`);
      }
      break;
    }
    case "pitch_up":
      adjustPitch(1);
      showToast(`📱 ${who}: Tăng Tone (+1)`);
      break;
    case "pitch_down":
      adjustPitch(-1);
      showToast(`📱 ${who}: Hạ Tone (-1)`);
      break;
    case "replay":
      if (currentSong) {
        _seekPlayback(0);
        showToast(`📱 ${who}: Hát lại từ đầu`);
        setTimeout(_syncHostRoomTick, 150);
      }
      break;
    case "seek": {
      const t = Number(p.time);
      if (currentSong && Number.isFinite(t) && t >= 0) {
        const dur = _clockDuration() > 0 ? _clockDuration() : Number(currentSong.duration || 0);
        const clamped = dur > 0 ? Math.min(dur, t) : t;
        _seekPlayback(clamped);
        if (lyricPlayer) {
          const ms = Math.max(0, Math.round(clamped * 1000 + syncOffsetMs));
          lyricPlayer.setCurrentTime(ms, true);
        }
        updateSkipIntroButton();
        showToast(`📱 ${who}: Tua tới ${fmtTime(clamped)}`);
        setTimeout(_syncHostRoomTick, 150);
      }
      break;
    }
    case "rap_assist": {
      const mode = String(p.mode || "");
      const secId = p.section_id || null;
      if (mode === "arm") {
        armRapAssist(secId);
        showToast(`📱 ${who}: 🔥 Bật "Rap giúp tui"!`);
      } else if (mode === "auto_all") {
        enableRapAssistAutoAll();
        showToast(`📱 ${who}: 🔥 Tự động rap giúp cả bài!`);
      } else if (mode === "dismiss") {
        dismissRapAssist(secId);
      } else if (mode === "cancel") {
        cancelRapAssist();
        showToast(`📱 ${who}: Đã tắt hỗ trợ Rap`);
      }
      setTimeout(_syncHostRoomTick, 120);
      break;
    }
  }
}

// --- GUEST REMOTE MODE (điện thoại quét QR mở /?room=CODE) ---
function _guestFetch(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (activeGuestRoom?.code) headers["X-Room-Code"] = activeGuestRoom.code;
  return fetch(url, { ...opts, headers });
}

async function enterGuestRoomMode(code) {
  let gid = "";
  let gname = "Khách";
  try {
    gid = localStorage.getItem("karaoke_guest_id") || ("g_" + Math.random().toString(36).slice(2, 10));
    localStorage.setItem("karaoke_guest_id", gid);
    gname = localStorage.getItem("karaoke_guest_name") || "Khách";
  } catch (_) {
    gid = "g_" + Math.random().toString(36).slice(2, 10);
  }
  activeGuestRoom = {
    code,
    guest_id: gid,
    name: gname,
    tab: "lib",
    cat: "all",
    lib: [],
    timer: null,
    tickTimer: null,
    track: null,
  };
  _bindGuestTimelineControls();

  try {
    const res = await _guestFetch(
      _roomApiUrl(`/api/rooms/${encodeURIComponent(code)}/state?guest_id=${encodeURIComponent(gid)}&guest_name=${encodeURIComponent(gname)}`)
    );
    if (!res.ok) {
      activeGuestRoom = null;
      showToast("⚠️ Phòng hát không tồn tại hoặc đã đóng.");
      return false;
    }
    const state = await res.json();
    const view = document.getElementById("guest-remote-view");
    if (view) view.style.display = "flex";
    const cEl = document.getElementById("guest-room-code");
    if (cEl) cEl.textContent = code;
    const nIn = document.getElementById("guest-name-input");
    if (nIn) nIn.value = gname === "Khách" ? "" : gname;
    window.syncGuestNameBanner?.();
    _applyGuestRoomState(state);

    // Tải danh sách kho nhạc ngay
    const lRes = await _guestFetch("/api/library");
    if (lRes.ok) {
      const ld = await lRes.json();
      activeGuestRoom.lib = (ld.songs || []).sort((a, b) =>
        _sortTitleKey(a.title).localeCompare(_sortTitleKey(b.title), "vi", { sensitivity: "base", numeric: true })
      );
      renderGuestCategoryBar();
      renderGuestLibrary();
    }
    activeGuestRoom.timer = setInterval(_pollGuestRoomState, 2500);
    activeGuestRoom.tickTimer = setInterval(_renderGuestTimelineTick, 250);
    return true;
  } catch (_) {
    activeGuestRoom = null;
    return false;
  }
}

function _bindGuestTimelineControls() {
  const bar = document.getElementById("guest-seek-bar");
  if (!bar || bar.dataset.bound === "1") return;
  bar.dataset.bound = "1";
  bar.addEventListener("input", () => {
    if (!activeGuestRoom?.track) return;
    activeGuestRoom.track.dragging = true;
    const val = Number(bar.value) || 0;
    const dur = Math.max(1, activeGuestRoom.track.duration || 1);
    const curEl = document.getElementById("guest-time-cur");
    if (curEl) curEl.textContent = fmtTime(val);
    bar.style.setProperty("--pct", `${Math.min(100, Math.max(0, (val / dur) * 100)).toFixed(2)}%`);
  });
  bar.addEventListener("change", () => {
    if (!activeGuestRoom?.track) return;
    const val = Number(bar.value) || 0;
    activeGuestRoom.track.dragging = false;
    activeGuestRoom.track.baseTime = val;
    activeGuestRoom.track.syncedAtMs = Date.now();
    _renderGuestTimelineTick();
    sendGuestCmd("seek", { time: Number(val.toFixed(1)) });
  });
}

function _renderGuestTimelineTick() {
  const wrap = document.getElementById("guest-timeline-wrap");
  const tr = activeGuestRoom?.track;
  if (!wrap || !tr || !tr.duration || tr.duration <= 0) {
    if (wrap) wrap.style.display = "none";
    return;
  }
  wrap.style.display = "flex";
  if (tr.dragging) return;
  const elapsed = tr.isPlaying ? ((Date.now() - tr.syncedAtMs) / 1000) * (tr.rate || 1) : 0;
  const cur = Math.max(0, Math.min(tr.duration, tr.baseTime + elapsed));
  const curEl = document.getElementById("guest-time-cur");
  const durEl = document.getElementById("guest-time-dur");
  const bar = document.getElementById("guest-seek-bar");
  if (curEl) curEl.textContent = fmtTime(cur);
  if (durEl) durEl.textContent = fmtTime(tr.duration);
  if (bar) {
    bar.max = String(tr.duration);
    bar.value = String(cur);
    bar.style.setProperty("--pct", `${Math.min(100, Math.max(0, (cur / tr.duration) * 100)).toFixed(2)}%`);
  }
  _renderGuestRapPopup(cur);
}

function saveGuestName() {
  if (!activeGuestRoom) return;
  const v = (document.getElementById("guest-name-input")?.value || "").trim() || "Khách";
  activeGuestRoom.name = v;
  try { localStorage.setItem("karaoke_guest_name", v); } catch (_) {}
  window.syncGuestNameBanner?.();
}

function leaveGuestRoom() {
  const prevCode = activeGuestRoom?.code || new URLSearchParams(window.location.search).get("room") || "";
  window.RemoteMicScorer?.stop(false);
  if (activeGuestRoom?.timer) clearInterval(activeGuestRoom.timer);
  if (activeGuestRoom?.tickTimer) clearInterval(activeGuestRoom.tickTimer);
  activeGuestRoom = null;

  // Thử đóng thẳng tab trình duyệt (hoạt động với tab mở từ app/link ngoài)
  try { window.open("", "_self"); } catch (_) {}
  try { window.close(); } catch (_) {}

  // Safari / Chrome trên điện thoại thường chặn JS tự đóng tab mở từ Camera QR
  // -> Hiện màn hình "Đã rời phòng" sạch sẽ thay vì chuyển hướng sang trang Host!
  const view = document.getElementById("guest-remote-view");
  if (view) {
    const safeCode = escapeHtml(prevCode);
    const rejoinBtn = prevCode
      ? `<button type="button" class="primary" style="padding:10px 18px;font-size:14px;border-radius:12px;" onclick="window.location.href='${escapeHtml(window.location.pathname + "?room=" + encodeURIComponent(prevCode))}'">🔄 Vào lại phòng ${safeCode}</button>`
      : "";
    view.innerHTML = `
      <div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:24px;gap:14px;">
        <div style="width:68px;height:68px;border-radius:20px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.14);display:flex;align-items:center;justify-content:center;font-size:32px;">🚪</div>
        <div style="font-size:20px;font-weight:800;color:#fff;">Đã thoát phòng hát QR</div>
        <div style="font-size:13.5px;color:rgba(226,232,240,0.78);max-width:300px;line-height:1.5;">
          Cảm ơn bạn đã hát cùng mọi người! Bạn có thể đóng tab trình duyệt này lại nhé.
        </div>
        ${rejoinBtn}
      </div>
    `;
    view.style.display = "flex";
  }
}

function switchGuestTab(tab) {
  if (!activeGuestRoom) return;
  activeGuestRoom.tab = tab;
  for (const t of ["lib", "search", "queue"]) {
    document.getElementById(`gtab-${t}`)?.classList.toggle("active", t === tab);
    const pane = document.getElementById(`guest-pane-${t}`);
    if (pane) pane.style.display = t === tab ? "flex" : "none";
  }
}

function _applyGuestRoomState(st) {
  const sub = document.getElementById("guest-host-sub");
  if (sub) sub.textContent = `${st.host_name || "Màn hình chính"} • 👥 ${st.guest_count || 1} kết nối`;
  const nt = document.getElementById("guest-now-title");
  const na = document.getElementById("guest-now-artist");
  const ppBtn = document.getElementById("guest-btn-playpause");
  if (st.now_playing) {
    if (nt) nt.textContent = `${st.now_playing.is_playing ? "▶" : "⏸"} ${st.now_playing.title || ""}`;
    const pTxt = st.now_playing.pitch ? ` • Tone ${st.now_playing.pitch > 0 ? "+" : ""}${st.now_playing.pitch}` : "";
    const vTxt = st.now_playing.vocal_on ? " • 🎤 Nhắc giọng: Bật" : "";
    if (na) na.textContent = `${st.now_playing.artist || ""}${pTxt}${vTxt}`;
    const gCov = document.getElementById("guest-now-cover");
    const gCovPh = document.getElementById("guest-now-cover-ph");
    if (gCov && st.now_playing.video_id) {
      gCov.src = `/api/thumb/${encodeURIComponent(st.now_playing.video_id)}`;
      gCov.style.display = "block";
      if (gCovPh) gCovPh.style.display = "none";
      gCov.onerror = () => {
        gCov.style.display = "none";
        if (gCovPh) gCovPh.style.display = "block";
      };
    }
    if (ppBtn) ppBtn.textContent = st.now_playing.is_playing ? "⏸ Tạm dừng" : "▶ Tiếp tục";
    if (activeGuestRoom) {
      const wasDragging = Boolean(activeGuestRoom.track?.dragging);
      const prevVid = activeGuestRoom.track?.video_id || "";
      const newVid = st.now_playing.video_id || "";
      if (prevVid !== newVid) {
        activeGuestRoom.rapOptimistic = null;
      }
      activeGuestRoom.track = {
        video_id: newVid,
        baseTime: Number(st.now_playing.current_time || 0),
        duration: Number(st.now_playing.duration || 0),
        isPlaying: Boolean(st.now_playing.is_playing),
        rate: Number(st.now_playing.playback_rate || 1) || 1,
        pitch: Number(st.now_playing.pitch || 0) || 0,
        syncedAtMs: Date.now(),
        dragging: wasDragging,
        rapSections: Array.isArray(st.now_playing.rap_sections) ? st.now_playing.rap_sections : [],
        rapFull: Boolean(st.now_playing.rap_full),
        rapAssist: st.now_playing.rap_assist || { armed_id: null, active_id: null, dismissed_ids: [], auto_all: false },
      };
    }
  } else {
    if (nt) nt.textContent = "Chưa phát bài nào";
    if (na) na.textContent = "Chuyển sang Chọn nhạc để đẩy bài nhé!";
    if (ppBtn) ppBtn.textContent = "⏯ Phát/Dừng";
    const gCov = document.getElementById("guest-now-cover");
    const gCovPh = document.getElementById("guest-now-cover-ph");
    if (gCov) gCov.style.display = "none";
    if (gCovPh) gCovPh.style.display = "block";
    if (activeGuestRoom) {
      activeGuestRoom.track = null;
      activeGuestRoom.rapOptimistic = null;
      if (!activeGuestRoom._autoTabbed) {
        activeGuestRoom._autoTabbed = true;
        window.switchGuestMainTab?.("pick");
      }
    }
    const grPop = document.getElementById("guest-rap-popup");
    if (grPop) grPop.style.display = "none";
  }
  _renderGuestTimelineTick();
  const qList = st.queue_preview || [];
  const qCnt = document.getElementById("guest-q-count");
  if (qCnt) qCnt.textContent = String(qList.length);
  const qBox = document.getElementById("guest-queue-list");
  if (qBox) {
    if (!qList.length) {
      qBox.innerHTML = `<div style="text-align:center;color:var(--muted);padding:20px;font-size:13px;">Hàng chờ đang trống — qua tab Kho nhạc chọn bài nhé!</div>`;
    } else {
      qBox.innerHTML = qList
        .map(
          (it, i) => `
          <div class="guest-song-row">
            <span style="font-weight:700;color:var(--accent);width:22px;text-align:center;">${i + 1}</span>
            <div class="guest-song-info">
              <div class="guest-song-title">${escapeHtml(it.title || it.video_id)}${it.requested_by ? `<span class="requester-pill">👤 ${escapeHtml(it.requested_by)}</span>` : ""}</div>
              <div class="guest-song-artist">${escapeHtml(it.artist || "")}</div>
            </div>
            <span style="font-size:11px;color:var(--muted);">${it.status === "ready" ? "✅ Sẵn sàng" : "⏳ Đang tách"}</span>
          </div>`
        )
        .join("");
    }
  }
}

async function _pollGuestRoomState() {
  if (!activeGuestRoom) return;
  if (document.hidden) return;
  try {
    const res = await _guestFetch(
      _roomApiUrl(`/api/rooms/${encodeURIComponent(activeGuestRoom.code)}/state?guest_id=${encodeURIComponent(activeGuestRoom.guest_id)}&guest_name=${encodeURIComponent(activeGuestRoom.name)}`)
    );
    if (res.status === 404) {
      if (activeGuestRoom?.timer) clearInterval(activeGuestRoom.timer);
      if (activeGuestRoom?.tickTimer) clearInterval(activeGuestRoom.tickTimer);
      const sub = document.getElementById("guest-host-sub");
      if (sub) sub.textContent = "⚠️ Chủ phòng đã đóng phòng hát này.";
      return;
    }
    if (res.ok) _applyGuestRoomState(await res.json());
  } catch (_) {}
}

function renderGuestCategoryBar() {
  if (!activeGuestRoom) return;
  const bar = document.getElementById("guest-cat-bar");
  if (!bar) return;
  const counts = { all: activeGuestRoom.lib.length, vi: 0, en: 0, kr: 0, jp: 0, cn: 0 };
  for (const s of activeGuestRoom.lib) {
    const c = s.category || "en";
    if (counts[c] != null) counts[c]++;
  }
  bar.innerHTML = "";
  const tabs = [{ id: "all", label: "🌐 Tất cả" }];
  for (const meta of _LIB_CAT_META) {
    if (meta.id !== "all") tabs.push(meta);
  }
  for (const meta of tabs) {
    if (meta.id !== "all" && counts[meta.id] === 0) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pl-tab" + (activeGuestRoom.cat === meta.id ? " active" : "");
    btn.textContent = `${meta.label} (${counts[meta.id]})`;
    btn.onclick = () => {
      activeGuestRoom.cat = meta.id;
      renderGuestCategoryBar();
      renderGuestLibrary();
    };
    bar.appendChild(btn);
  }
}

const _guestRecentRandomIds = [];

function _getGuestCatDisplayName(catId) {
  if (catId === "hot") return "🔥 Hot Pick";
  const found = _LIB_CAT_META.find((m) => m.id === catId);
  return found ? found.label : "🌐 Tất cả";
}

function guestPickRandomFromList(rows, label) {
  if (!activeGuestRoom || !Array.isArray(rows) || !rows.length) {
    showToast("Không có bài nào trong mục này để chọn ngẫu nhiên.");
    return;
  }
  // Tránh lặp lại bài vừa random hoặc bài đang phát / đang trong hàng chờ
  const busyIds = new Set();
  if (activeGuestRoom.state?.current?.video_id) busyIds.add(activeGuestRoom.state.current.video_id);
  for (const qItem of (activeGuestRoom.state?.queue || [])) {
    if (qItem?.video_id) busyIds.add(qItem.video_id);
  }
  const recentSet = new Set(_guestRecentRandomIds);
  let pool = rows.filter((s) => !busyIds.has(s.video_id) && !recentSet.has(s.video_id));
  if (!pool.length) pool = rows.filter((s) => !recentSet.has(s.video_id));
  if (!pool.length) pool = rows;

  const pick = pool[Math.floor(Math.random() * pool.length)];
  _guestRecentRandomIds.push(pick.video_id);
  const maxRemember = Math.min(12, Math.max(1, rows.length - 1));
  while (_guestRecentRandomIds.length > maxRemember) _guestRecentRandomIds.shift();

  sendGuestCmd("add_song", {
    video_id: pick.video_id,
    title: pick.title,
    artist: pick.artist,
    url: `https://www.youtube.com/watch?v=${pick.video_id}`,
  });
  showToast(`🎲 Random (${label}): "${pick.title}" — ${pick.artist || ""}`);
}

function renderGuestLibrary() {
  if (!activeGuestRoom) return;
  const box = document.getElementById("guest-lib-list");
  if (!box) return;
  const q = _normSearchVi(document.getElementById("guest-lib-filter")?.value || "");
  let rows = activeGuestRoom.lib.filter(s => {
    if (activeGuestRoom.cat === "hot" && !(Number(s.play_count) > 0)) return false;
    else if (activeGuestRoom.cat !== "all" && activeGuestRoom.cat !== "hot" && (s.category || "en") !== activeGuestRoom.cat) return false;
    if (q && !_normSearchVi(s.title).includes(q) && !_normSearchVi(s.artist).includes(q)) return false;
    return true;
  });
  if (activeGuestRoom.cat === "hot") {
    rows = rows.slice().sort((a, b) => (Number(b.play_count) || 0) - (Number(a.play_count) || 0));
  }
  if (!rows.length) {
    box.innerHTML = `<div style="text-align:center;color:var(--muted);padding:20px;font-size:13px;">Không tìm thấy bài phù hợp trong kho nhạc.</div>`;
    return;
  }
  box.innerHTML = "";

  // Nút Random ở ngay đầu mỗi mục thể loại trên Remote điện thoại
  const catLabel = _getGuestCatDisplayName(activeGuestRoom.cat || "all");
  const randCard = document.createElement("button");
  randCard.type = "button";
  randCard.className = "guest-random-row";
  randCard.innerHTML = `
    <span class="guest-random-icon">🎲</span>
    <span class="guest-random-text">
      <span class="guest-random-title">Chọn ngẫu nhiên 1 bài • ${escapeHtml(catLabel)}</span>
      <span class="guest-random-sub">${q ? `Trong ${rows.length} bài đang lọc` : `Chưa biết hát gì? Bấm chọn đại trong ${rows.length} bài`}</span>
    </span>
    <span class="guest-random-cta">＋ Random</span>
  `;
  randCard.onclick = () => guestPickRandomFromList(rows, catLabel);
  box.appendChild(randCard);

  for (const s of rows.slice(0, 150)) {
    const el = document.createElement("div");
    el.className = "guest-song-row";
    const plays = Number(s.play_count) || 0;
    const hotSuffix = plays > 0 ? ` • 🔥 ${plays}` : "";
    el.innerHTML = `
      <img src="/api/thumb/${encodeURIComponent(s.video_id)}?room=${encodeURIComponent(activeGuestRoom.code)}" loading="lazy" alt="" onerror="this.style.visibility='hidden'" />
      <div class="guest-song-info">
        <div class="guest-song-title">${escapeHtml(s.title)}</div>
        <div class="guest-song-artist">${escapeHtml(s.artist || "")}${hotSuffix}</div>
      </div>
      <button type="button" class="primary" style="padding:6px 10px;font-size:12px;flex-shrink:0;">＋ Chọn</button>
    `;
    el.querySelector("button").onclick = () => guestPickSong(s.video_id, s.title, s.artist);
    box.appendChild(el);
  }
}

async function runGuestSearch() {
  if (!activeGuestRoom) return;
  const q = (document.getElementById("guest-search-input")?.value || "").trim();
  const box = document.getElementById("guest-search-list");
  if (!q || !box) return;
  box.innerHTML = `<div style="text-align:center;color:var(--muted);padding:16px;font-size:13px;">🔍 Đang tìm trên YouTube Music...</div>`;
  try {
    const res = await _guestFetch(`/api/search?q=${encodeURIComponent(q)}`);
    const d = await res.json();
    const items = d.results || [];
    if (!items.length) {
      box.innerHTML = `<div style="text-align:center;color:var(--muted);padding:16px;font-size:13px;">Không tìm thấy kết quả.</div>`;
      return;
    }
    box.innerHTML = "";
    for (const s of items) {
      const el = document.createElement("div");
      el.className = "guest-song-row";
      el.innerHTML = `
        <img src="${escapeHtml(s.thumbnail || "")}" loading="lazy" alt="" onerror="this.style.visibility='hidden'" />
        <div class="guest-song-info">
          <div class="guest-song-title">${escapeHtml(s.title || "")}${s.is_cached ? " ✅" : ""}</div>
          <div class="guest-song-artist">${escapeHtml(s.artist || "")}</div>
        </div>
        <button type="button" class="primary" style="padding:6px 10px;font-size:12px;flex-shrink:0;">＋ Chọn</button>
      `;
      el.querySelector("button").onclick = () => guestPickSong(s.video_id, s.title, s.artist, s.url);
      box.appendChild(el);
    }
  } catch (e) {
    box.innerHTML = `<div style="color:#fca5a5;padding:12px;font-size:13px;">Lỗi tìm kiếm: ${escapeHtml(e.message)}</div>`;
  }
}

async function sendGuestCmd(action, payload = {}) {
  if (!activeGuestRoom) return;
  try {
    const res = await _guestFetch(_roomApiUrl(`/api/rooms/${encodeURIComponent(activeGuestRoom.code)}/command`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, payload, sender: activeGuestRoom.name || "Khách" }),
    });
    if (!res.ok) throw new Error("Phòng hát không còn mở.");
    if (action === "toggle_vocal") showToast("✨ Đã bật Nhắc giọng (3s) trên màn hình chính!");
    else if (action === "seek") showToast(`⏩ Đã tua tới ${fmtTime(payload.time || 0)}!`);
    else if (action === "rap_assist") {
      if (payload.mode === "arm") showToast("🔥 Đã hẹn ca sĩ rap giúp trên màn hình chính!");
      else if (payload.mode === "auto_all") showToast("🔥 Đã bật Tự động rap giúp cả bài!");
      else if (payload.mode === "cancel") showToast("Đã tắt hỗ trợ Rap.");
    }
    else if (action !== "add_song") showToast("✅ Đã gửi lệnh lên màn hình chính!");
    setTimeout(_pollGuestRoomState, 350);
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

function guestPickSong(videoId, title, artist, url = "") {
  sendGuestCmd("add_song", { video_id: videoId, title, artist, url: url || `https://www.youtube.com/watch?v=${videoId}` });
  showToast(`🎶 Đã gửi "${title}" lên hàng chờ màn hình chính!`);
}

// ================= KAGGLE GPU API TỰ ĐỘNG (CÂY #3) =================
function scrollToKaggleSettings() {
  document.getElementById("sep-kaggle-box")?.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function loadKaggleConfigUI(checkLive = false) {
  const pill = document.getElementById("kaggle-status-pill");
  const liveMsg = document.getElementById("kaggle-live-msg");
  try {
    const res = await fetch(`/api/kaggle-config?check_live=${checkLive ? "true" : "false"}`);
    if (!res.ok) return;
    const d = await res.json();
    const cfg = d.config || {};
    const uEl = document.getElementById("kaggle-username");
    const kEl = document.getElementById("kaggle-apikey");
    const sEl = document.getElementById("kaggle-slug");
    const aEl = document.getElementById("kaggle-auto-trigger");
    const mEl = document.getElementById("kaggle-min-batch");
    if (uEl && !uEl.value) uEl.value = cfg.username || "";
    if (kEl) kEl.placeholder = cfg.has_token ? `Đã lưu (${cfg.token_masked})` : "Dán Kaggle API Token (KGAT_...)";
    if (sEl) sEl.value = cfg.kernel_slug || (cfg.username ? `${cfg.username}/karaoke-studio-gpu-batch` : "");
    if (aEl) aEl.checked = Boolean(cfg.auto_trigger);
    if (mEl) mEl.value = String(cfg.min_batch_size || 3);

    if (pill) {
      if (cfg.configured) {
        pill.textContent = cfg.auth_mode === "bearer" ? "🟢 Đã nối API Token" : "🟢 Đã nối API (Legacy)";
        pill.style.background = "rgba(16,185,129,0.2)";
        pill.style.color = "#6ee7b7";
      } else {
        pill.textContent = "⚪ Chưa nối";
        pill.style.background = "rgba(255,255,255,0.08)";
        pill.style.color = "var(--muted)";
      }
    }

    if (liveMsg) {
      if (d.live && d.live.ok) {
        const st = String(d.live.status || "").toUpperCase();
        liveMsg.style.display = "block";
        liveMsg.style.color = st === "RUNNING" ? "#fcd34d" : (st === "COMPLETE" ? "#6ee7b7" : "#fca5a5");
        liveMsg.textContent = `📡 Trạng thái Kaggle GPU: ${st}${d.live.failure_message ? " • " + d.live.failure_message : ""}`;
      } else if (checkLive && d.live) {
        liveMsg.style.display = "block";
        liveMsg.style.color = "var(--muted)";
        liveMsg.textContent = `ℹ️ Kaggle: ${d.live.status} ${d.live.message || ""}`;
      } else if (cfg.last_pushed_at) {
        liveMsg.style.display = "block";
        liveMsg.style.color = "var(--muted)";
        liveMsg.textContent = `🕒 Lần kích hoạt gần nhất: ${new Date(cfg.last_pushed_at * 1000).toLocaleString("vi-VN")}`;
      }
    }
  } catch (_) {}
}

function handleKaggleJsonUpload(ev) {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const obj = JSON.parse(String(reader.result || "{}"));
      if (obj.username) document.getElementById("kaggle-username").value = obj.username;
      if (obj.key) document.getElementById("kaggle-apikey").value = obj.key;
      const sEl = document.getElementById("kaggle-slug");
      if (sEl && !sEl.value && obj.username) sEl.value = `${obj.username}/karaoke-studio-gpu-batch`;
      showToast("📂 Đã nạp kaggle.json — bấm 💾 Lưu Kaggle API để hoàn tất!");
    } catch (_) {
      showToast("⚠️ File không đúng định dạng kaggle.json.");
    }
  };
  reader.readAsText(file);
  ev.target.value = "";
}

async function saveKaggleConfigFromUI() {
  const username = (document.getElementById("kaggle-username")?.value || "").trim();
  const api_token = (document.getElementById("kaggle-apikey")?.value || "").trim();
  const kernel_slug = (document.getElementById("kaggle-slug")?.value || "").trim();
  const auto_trigger = Boolean(document.getElementById("kaggle-auto-trigger")?.checked);
  const min_batch_size = Math.max(1, Number(document.getElementById("kaggle-min-batch")?.value || 3));
  try {
    const res = await fetch("/api/kaggle-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, api_token, kernel_slug, auto_trigger, min_batch_size }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không thể lưu cấu hình Kaggle");
    const kEl = document.getElementById("kaggle-apikey");
    if (kEl) kEl.value = "";
    showToast("✅ Đã lưu Kaggle API Token an toàn (~/.kaggle/access_token)!");
    loadKaggleConfigUI(false);
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

async function triggerKaggleGpuNow() {
  const btn = document.getElementById("btn-trigger-kaggle");
  const btn2 = document.getElementById("btn-batch-run-kaggle");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang gửi lệnh..."; }
  if (btn2) { btn2.disabled = true; btn2.textContent = "⏳ Đang kích hoạt..."; }
  try {
    const res = await fetch("/api/kaggle/trigger", { method: "POST" });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không thể kích hoạt Kaggle GPU");
    showToast(d.message || "🔥 Đã kích hoạt Kaggle GPU chạy ngầm!");
    loadKaggleConfigUI(true);
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🔥 Kích hoạt Kaggle chạy ngay"; }
    if (btn2) { btn2.disabled = false; btn2.textContent = "🔥 Chạy Kaggle ngay"; }
  }
}

// ================= GIAO DIỆN TỰ NHẬN DIỆN NỀN TẢNG (PHONE / PC / TV) =================
let deviceProfileMode = "auto"; // "auto" | "pc" | "phone" | "tv"
let activeDeviceProfile = "pc";
let _tvChromeTimer = null;

function detectAutoDeviceProfile() {
  const ua = navigator.userAgent || "";
  const isTvUa = /(Tizen|Web0S|WebOS|BRAVIA|Android TV|GoogleTV|SMART-TV|SmartTV|AFT[A-Z]|FireTV|AppleTV|CrKey|PlayStation|Xbox|HbbTV)/i.test(ua);
  const coarsePointer = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  const w = window.innerWidth || 1280;
  if (isTvUa || (w >= 1900 && coarsePointer)) return "tv";
  if (w <= 768 || (coarsePointer && w <= 900)) return "phone";
  return "pc";
}

function _bumpTvChromeVisible() {
  if (activeDeviceProfile !== "tv") return;
  document.body.classList.add("tv-chrome-visible");
  clearTimeout(_tvChromeTimer);
  _tvChromeTimer = setTimeout(() => {
    if (activeDeviceProfile === "tv" && document.body.classList.contains("tv-playing")) {
      document.body.classList.remove("tv-chrome-visible");
    }
  }, 4200);
}

function toggleTvQrCollapsed() {
  document.getElementById("tv-qr-corner")?.classList.toggle("collapsed");
}

function _syncTvQrCornerUI() {
  const corner = document.getElementById("tv-qr-corner");
  if (!corner) return;
  if (activeDeviceProfile !== "tv") {
    corner.style.display = "none";
    return;
  }
  corner.style.display = "flex";
  const img = document.getElementById("tv-qr-img");
  const codeEl = document.getElementById("tv-qr-code");
  const gEl = document.getElementById("tv-qr-guests");
  if (activeHostRoom) {
    if (img) img.src = `https://api.qrserver.com/v1/create-qr-code/?size=140x140&margin=6&data=${encodeURIComponent(activeHostRoom.join_url)}`;
    if (codeEl) codeEl.textContent = activeHostRoom.code;
    if (gEl) gEl.textContent = `👥 ${activeHostRoom.guest_count || 0} ĐT kết nối`;
  } else {
    if (codeEl) codeEl.textContent = "Đang mở...";
  }
}

function _applyEffectiveDeviceProfile(profile, showNotice = false) {
  activeDeviceProfile = profile;
  document.body.classList.remove("ui-pc", "ui-phone", "ui-tv");
  document.body.classList.add(`ui-${profile}`);

  if (profile === "tv") {
    setLyricFontSize("tv");
    _bumpTvChromeVisible();
    // Chế độ TV tự mở phòng QR sẵn khi người dùng chủ động chuyển sang TV (lúc khởi động sẽ gọi sau khi qua bước PIN)
    if (showNotice && !activeHostRoom && !activeGuestRoom) {
      createKaraokeRoom().then(() => _syncTvQrCornerUI()).catch(() => {});
    } else {
      _syncTvQrCornerUI();
    }
    if (showNotice) showToast("📺 Đã chuyển sang Giao diện Smart TV (Chữ lớn + QR góc màn hình + Điều khiển phím mũi tên)!");
  } else {
    document.body.classList.remove("tv-chrome-visible");
    if (showNotice && _currentFontSizeKey === "tv") {
      setLyricFontSize("md");
    } else {
      setLyricFontSize(_currentFontSizeKey);
    }
    _syncTvQrCornerUI();
    if (profile === "phone") {
      if (showNotice) showToast("📱 Đã chuyển sang Giao diện Điện thoại (Thanh điều hướng dưới đáy gọn tay)!");
    } else if (showNotice) {
      showToast("💻 Đã chuyển sang Giao diện Máy tính (Studio đầy đủ)!");
    }
  }
}

function setDeviceProfileMode(mode, persist = true) {
  const norm = ["auto", "pc", "phone", "tv"].includes(mode) ? mode : "auto";
  deviceProfileMode = norm;
  const sel = document.getElementById("device-profile-select");
  if (sel && sel.value !== norm) sel.value = norm;
  if (persist) {
    try { localStorage.setItem("karaoke_device_profile_v1", norm); } catch (_) {}
  }
  const effective = norm === "auto" ? detectAutoDeviceProfile() : norm;
  _applyEffectiveDeviceProfile(effective, persist);
}

function initDeviceProfileUI() {
  let saved = "auto";
  try { saved = localStorage.getItem("karaoke_device_profile_v1") || "auto"; } catch (_) {}
  setDeviceProfileMode(saved, false);

  window.addEventListener("resize", () => {
    if (deviceProfileMode === "auto") {
      const next = detectAutoDeviceProfile();
      if (next !== activeDeviceProfile) _applyEffectiveDeviceProfile(next, false);
    }
  });
  window.addEventListener("mousemove", _bumpTvChromeVisible, { passive: true });
  window.addEventListener("keydown", (e) => {
    if (activeDeviceProfile !== "tv") return;
    _bumpTvChromeVisible();
    // Điều hướng D-Pad / phím mũi tên qua lại 3 thẻ lớn ở Home khi không đang gõ chữ
    if (!currentSong && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName || "")) {
      const cards = Array.from(document.querySelectorAll(".home-hero-card"));
      if (cards.length === 3 && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        const curIdx = cards.indexOf(document.activeElement);
        const nextIdx = curIdx === -1 ? 1 : (e.key === "ArrowRight" ? (curIdx + 1) % 3 : (curIdx + 2) % 3);
        cards[nextIdx]?.focus();
      }
    }
  });
}

function mobileNavGo(tab) {
  for (const id of ["home", "library", "explore", "queue", "room"]) {
    document.getElementById(`mnav-${id}`)?.classList.toggle("active", id === tab);
  }
  if (tab === "home") {
    closePanel();
    closeExploreModal?.();
    closeRoomModal();
  } else if (tab === "library") {
    openLibrary(false);
  } else if (tab === "explore") {
    closePanel();
    openExploreModal();
  } else if (tab === "queue") {
    openQueuePanel(false);
  } else if (tab === "room") {
    openRoomModal();
  }
}

// ================= CLEAN CACHE (LOCAL MAC/PC) =================

async function openCleanCacheModal() {
  if (cloudModeActive) return;
  const modal = document.getElementById("clean-cache-modal");
  if (!modal) return;
  modal.classList.add("open");
  const resEl = document.getElementById("clean-cache-result");
  if (resEl) { resEl.style.display = "none"; resEl.textContent = ""; }
  await refreshCleanCacheStats();
}

function closeCleanCacheModal() {
  document.getElementById("clean-cache-modal")?.classList.remove("open");
}

function _renderCleanCacheStats(d) {
  const sum = document.getElementById("clean-cache-summary");
  if (sum) {
    sum.innerHTML = `
      <div>💾 <strong>Tổng dung lượng bộ nhớ đệm:</strong> <strong style="color:#fff;">${d.total_mb} MB</strong></div>
      <div style="margin-top:3px;">🎵 Thư viện nhạc (<code>songs_cache</code>): <strong>${d.songs_cache_mb} MB</strong> &nbsp;•&nbsp; 🤖 Model AI (<code>models_cache</code>): <strong>${d.models_cache_mb} MB</strong></div>
    `;
  }
  const descModels = document.getElementById("cc-desc-models");
  if (descModels) {
    descModels.textContent = d.old_models_mb > 0
      ? `Có thể giải phóng ngay ~${d.old_models_mb} MB (${(d.old_models_items || []).join(", ")}). Giữ nguyên TuneStudio AI & MDX-Net đang dùng.`
      : "Đã sạch sẽ (0 MB model cũ dư thừa).";
  }
  const descTemp = document.getElementById("cc-desc-temp");
  if (descTemp) {
    descTemp.textContent = d.temp_and_orig_mb > 0
      ? `Có ${d.temp_and_orig_count} tệp tạm/bản gốc thừa (~${d.temp_and_orig_mb} MB).`
      : "Đã sạch sẽ (0 MB tệp tạm/bản gốc thừa).";
  }
  const rowCloud = document.getElementById("cc-row-cloud");
  const optCloud = document.getElementById("cc-opt-cloud");
  const descCloud = document.getElementById("cc-desc-cloud");
  if (rowCloud && optCloud && descCloud) {
    if (!d.cloud_enabled) {
      optCloud.checked = false;
      optCloud.disabled = true;
      descCloud.textContent = "Chưa bật đồng bộ Hugging Face nên tính năng này tạm khóa để bảo vệ bài hát của bạn.";
    } else {
      optCloud.disabled = false;
      descCloud.textContent = d.cloud_audio_songs > 0
        ? `Hiện có ${d.cloud_audio_songs} bài có MP3 trên máy (~${d.cloud_audio_mb} MB). Chỉ xóa những bài ĐÃ xác nhận sao lưu trên Hugging Face; giữ danh sách & lời, bấm hát sẽ tự tải mượt từ Cloud.`
        : "Không còn file MP3 cục bộ (đang ở chế độ siêu nhẹ Cloud).";
    }
  }
}

async function refreshCleanCacheStats() {
  const sum = document.getElementById("clean-cache-summary");
  if (sum) sum.textContent = "Đang quét dung lượng bộ nhớ đệm...";
  try {
    const res = await fetch("/api/cache/stats");
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không đọc được thông tin cache.");
    _renderCleanCacheStats(d);
  } catch (err) {
    if (sum) sum.textContent = `⚠️ ${err.message}`;
  }
}

async function runCleanCache() {
  const clean_old_models = Boolean(document.getElementById("cc-opt-models")?.checked);
  const clean_temp_and_orig = Boolean(document.getElementById("cc-opt-temp")?.checked);
  const clean_cloud_audio = Boolean(document.getElementById("cc-opt-cloud")?.checked);
  if (!clean_old_models && !clean_temp_and_orig && !clean_cloud_audio) {
    showToast("Hãy chọn ít nhất 1 mục cần dọn nhé!");
    return;
  }
  const btn = document.getElementById("btn-run-clean-cache");
  const resEl = document.getElementById("clean-cache-result");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang dọn..."; }
  try {
    const res = await fetch("/api/cache/clean", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clean_old_models, clean_temp_and_orig, clean_cloud_audio }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Dọn bộ nhớ đệm thất bại.");
    if (d.stats) _renderCleanCacheStats(d.stats);
    const parts = [];
    if (d.freed_models_mb > 0) parts.push(`Model cũ: -${d.freed_models_mb} MB`);
    if (d.freed_temp_mb > 0) parts.push(`Tệp tạm: -${d.freed_temp_mb} MB`);
    if (d.evicted_cloud_songs > 0) parts.push(`MP3 đã sao lưu Cloud: -${d.freed_cloud_mb} MB (${d.evicted_cloud_songs} bài)`);
    const skipNote = d.skipped_unbacked_songs > 0 ? ` (giữ lại an toàn ${d.skipped_unbacked_songs} bài chưa đồng bộ Cloud)` : "";
    const msg = d.total_freed_mb > 0
      ? `✅ Đã giải phóng ${d.total_freed_mb} MB! ${parts.join(" • ")}${skipNote}`
      : `✅ Bộ nhớ đệm vốn đã gọn sạch rồi!${skipNote}`;
    if (resEl) { resEl.style.display = "block"; resEl.textContent = msg; }
    showToast(msg);
  } catch (err) {
    showToast(`❌ ${err.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🧹 Dọn ngay"; }
  }
}

// ================= 🔥 RAP GIÚP TUI (AUTO-RAP ASSIST — HOST + REMOTE BÙ ĐỘ TRỄ) =================

const rapAssistState = {
  videoId: "",
  sections: [],
  isFullRap: false,
  armedId: null,
  activeId: null,
  dismissedIds: new Set(),
  autoAll: false,
  lastHostRenderSig: "",
  lastGuestRenderSig: "",
};

let _rapEditorDraft = [];

function resetRapAssistForSong(song) {
  const wasActive = Boolean(rapAssistState.activeId);
  rapAssistState.videoId = song?.video_id || "";
  rapAssistState.sections = Array.isArray(song?.rap_sections)
    ? song.rap_sections.map((s, i) => ({
        id: s.id || `rap_${i + 1}`,
        start: Number(s.start || 0),
        end: Number(s.end || 0),
        confidence: Number(s.confidence || 0.8),
        source: s.source || "auto",
        preview: s.preview || "",
      })).filter(s => s.end > s.start + 1.0)
    : [];
  rapAssistState.isFullRap = Boolean(song?.rap_meta?.is_full_rap);
  rapAssistState.armedId = null;
  rapAssistState.activeId = null;
  rapAssistState.dismissedIds = new Set();
  rapAssistState.autoAll = false;
  rapAssistState.lastHostRenderSig = "";
  const pop = document.getElementById("rap-assist-popup");
  if (pop) {
    pop.style.display = "none";
    pop.innerHTML = "";
    pop.classList.remove("active-mode");
  }
  if (wasActive && !guideVocalActive) {
    _animateVocalMixTo(vocalLevel, 200);
  }
}

function _hasAnyGuideTrack() {
  return Boolean(currentSong && (currentSong.vocals_url || currentSong.original_url));
}

function armRapAssist(sectionId) {
  if (!currentSong || !_hasAnyGuideTrack()) {
    showToast("⚠️ Bài này chưa có track giọng gốc để rap giúp.");
    return;
  }
  const sec = rapAssistState.sections.find(s => s.id === sectionId) || rapAssistState.sections[0];
  if (!sec) return;
  rapAssistState.armedId = sec.id;
  rapAssistState.dismissedIds.delete(sec.id);
  // Đệm sẵn vocalAudio ngay lập tức để vào đúng nhịp 0ms!
  _ensureVocalTrackActive();
  updateRapAssistTick();
}

function enableRapAssistAutoAll() {
  if (!currentSong || !_hasAnyGuideTrack()) {
    showToast("⚠️ Bài này chưa có track giọng gốc để rap giúp.");
    return;
  }
  rapAssistState.autoAll = true;
  rapAssistState.dismissedIds.clear();
  _ensureVocalTrackActive();
  showToast("🔥 Đã bật Tự động rap giúp cho cả bài!");
  updateRapAssistTick();
}

function dismissRapAssist(sectionId) {
  if (sectionId) {
    rapAssistState.dismissedIds.add(sectionId);
    if (rapAssistState.armedId === sectionId) rapAssistState.armedId = null;
  }
  if (sectionId === "__full__") {
    rapAssistState.dismissedIds.add("__full__");
  }
  updateRapAssistTick();
}

function cancelRapAssist() {
  const wasActive = Boolean(rapAssistState.activeId);
  const curId = rapAssistState.activeId || rapAssistState.armedId;
  if (curId) rapAssistState.dismissedIds.add(curId);
  rapAssistState.armedId = null;
  rapAssistState.activeId = null;
  rapAssistState.autoAll = false;
  if (wasActive && !guideVocalActive) {
    _animateVocalMixTo(vocalLevel, 260);
  }
  updateRapAssistTick();
}

function updateRapAssistTick() {
  const pop = document.getElementById("rap-assist-popup");
  if (!currentSong || !rapAssistState.sections.length || !_hasAnyGuideTrack()) {
    if (pop && pop.style.display !== "none") pop.style.display = "none";
    return;
  }
  const t = _clockTime();
  const secs = rapAssistState.sections;

  // 1. Kiểm tra xem đang ở trong một đoạn Rap đã được hẹn/auto hay không
  let activeSec = null;
  for (const s of secs) {
    const isWanted = rapAssistState.autoAll || rapAssistState.armedId === s.id || rapAssistState.activeId === s.id;
    if (isWanted && !rapAssistState.dismissedIds.has(s.id) && t >= s.start - 0.28 && t <= s.end + 0.25) {
      activeSec = s;
      break;
    }
  }

  if (activeSec) {
    if (rapAssistState.activeId !== activeSec.id) {
      rapAssistState.activeId = activeSec.id;
      rapAssistState.armedId = activeSec.id;
      _ensureVocalTrackActive();
      const target = hasSeparateVocals ? Math.max(vocalLevel, GUIDE_TARGET_LEVEL) : 1.0;
      _animateVocalMixTo(target, 220);
    }
    const rem = Math.max(1, Math.ceil(activeSec.end - t));
    const sig = `active:${activeSec.id}:${rem}`;
    if (pop && rapAssistState.lastHostRenderSig !== sig) {
      rapAssistState.lastHostRenderSig = sig;
      pop.classList.add("active-mode");
      pop.style.display = "flex";
      pop.innerHTML = `
        <div class="rap-pop-head">
          <span>🔥 Ca sĩ đang rap giúp bạn... (${rem}s)</span>
          <button type="button" onclick="cancelRapAssist()" style="padding:3px 9px;font-size:11.5px;">Tắt</button>
        </div>
        <div class="rap-pop-sub">Hết đoạn (${fmtTime(activeSec.end)}) sẽ tự tắt giọng trả lại beat sạch!</div>
      `;
    }
    return;
  }

  // Nếu vừa rời khỏi đoạn Rap (hết đoạn hoặc user tua ra ngoài) -> fade-out mượt về vocalLevel gốc
  if (rapAssistState.activeId) {
    const prevId = rapAssistState.activeId;
    rapAssistState.activeId = null;
    if (rapAssistState.armedId === prevId) rapAssistState.armedId = null;
    if (!guideVocalActive) {
      _animateVocalMixTo(vocalLevel, 300);
    }
  }

  // 2. Xử lý bài Full-Rap (>68% bài là rap): chỉ hỏi nhẹ 1 lần ở đầu bài (1.5s - 12s)
  if (rapAssistState.isFullRap) {
    if (!rapAssistState.autoAll && !rapAssistState.dismissedIds.has("__full__") && t >= 1.5 && t <= 12.0) {
      const sig = "full_prompt";
      if (pop && rapAssistState.lastHostRenderSig !== sig) {
        rapAssistState.lastHostRenderSig = sig;
        pop.classList.remove("active-mode");
        pop.style.display = "flex";
        pop.innerHTML = `
          <div class="rap-pop-head"><span>🔥 Bài này chủ yếu là Rap!</span></div>
          <div class="rap-pop-sub">Bạn có muốn ca sĩ tự động rap giúp các đoạn rap trong bài không?</div>
          <div class="rap-pop-actions">
            <button type="button" class="primary" onclick="enableRapAssistAutoAll()">🎤 Rap giúp cả bài</button>
            <button type="button" onclick="dismissRapAssist('__full__')">Để tui tự rap 💪</button>
          </div>
        `;
      }
      return;
    }
    if (pop && pop.style.display !== "none") {
      pop.style.display = "none";
      rapAssistState.lastHostRenderSig = "";
    }
    return;
  }

  // 3. Nếu đang có đoạn sắp vào đã được hẹn (armed) -> hiện badge gọn đã hẹn
  if (rapAssistState.armedId) {
    const armed = secs.find(s => s.id === rapAssistState.armedId);
    if (armed && t >= armed.start - 14.0 && t < armed.start - 0.28) {
      const eta = Math.max(1, Math.ceil(armed.start - t));
      const sig = `armed:${armed.id}:${eta}`;
      if (pop && rapAssistState.lastHostRenderSig !== sig) {
        rapAssistState.lastHostRenderSig = sig;
        pop.classList.add("active-mode");
        pop.style.display = "flex";
        pop.innerHTML = `
          <div class="rap-pop-head">
            <span>✅ Đã hẹn ca sĩ rap giúp sau ${eta}s</span>
            <button type="button" onclick="cancelRapAssist()" style="padding:3px 9px;font-size:11.5px;">Hủy</button>
          </div>
          <div class="rap-pop-sub">Đoạn Rap ${fmtTime(armed.start)} – ${fmtTime(armed.end)}</div>
        `;
      }
      return;
    } else if (armed && t > armed.end + 1.0) {
      rapAssistState.armedId = null;
    }
  }

  // 4. Hiện Pop-up hỏi trên Host trước 5.5 giây (T - 5.5s đến T + 3.0s)
  let upcoming = null;
  if (!rapAssistState.autoAll) {
    for (const s of secs) {
      if (rapAssistState.dismissedIds.has(s.id)) continue;
      if (t >= s.start - 5.5 && t <= Math.min(s.end - 2.0, s.start + 3.0)) {
        upcoming = s;
        break;
      }
    }
  }

  if (upcoming) {
    const eta = Math.ceil(upcoming.start - t);
    const etaTxt = eta > 0 ? `sau ${eta}s` : "đang bắt đầu!";
    const sig = `prompt:${upcoming.id}:${eta}`;
    if (pop && rapAssistState.lastHostRenderSig !== sig) {
      rapAssistState.lastHostRenderSig = sig;
      pop.classList.remove("active-mode");
      pop.style.display = "flex";
      pop.innerHTML = `
        <div class="rap-pop-head">
          <span>🔥 Sắp tới đoạn Rap ${etaTxt}</span>
          <span style="font-size:11.5px;color:#fed7aa;">${fmtTime(upcoming.start)} – ${fmtTime(upcoming.end)}</span>
        </div>
        <div class="rap-pop-actions">
          <button type="button" class="primary" onclick="armRapAssist('${escapeHtml(upcoming.id)}')">🎤 Rap giúp tui</button>
          <button type="button" onclick="dismissRapAssist('${escapeHtml(upcoming.id)}')">Để tui tự rap 💪</button>
          ${secs.length > 1 ? `<button type="button" onclick="enableRapAssistAutoAll()" title="Tự bật giọng cho tất cả đoạn Rap trong bài này">✨ Cả bài</button>` : ""}
        </div>
      `;
    }
    return;
  }

  if (pop && pop.style.display !== "none") {
    pop.style.display = "none";
    rapAssistState.lastHostRenderSig = "";
  }
}

// --- POP-UP RAP GIÚP TUI TRÊN REMOTE ĐIỆN THOẠI (HIỆN SỚM HƠN 3.5S ĐỂ BÙ ĐỘ TRỄ MẠNG!) ---
function guestSendRapAssist(mode, sectionId = null) {
  if (!activeGuestRoom) return;
  // Cập nhật lạc quan (optimistic) ngay trên điện thoại để người dùng thấy phản hồi 0ms
  activeGuestRoom.rapOptimistic = { mode, sectionId, at: Date.now() };
  sendGuestCmd("rap_assist", { mode, section_id: sectionId });
  _renderGuestTimelineTick();
}

function _renderGuestRapPopup(curSec) {
  const box = document.getElementById("guest-rap-popup");
  if (!box) return;
  const tr = activeGuestRoom?.track;
  const secs = tr?.rapSections || [];
  if (!tr || !secs.length) {
    if (box.style.display !== "none") {
      box.style.display = "none";
      rapAssistState.lastGuestRenderSig = "";
    }
    return;
  }

  const ra = tr.rapAssist || { armed_id: null, active_id: null, dismissed_ids: [], auto_all: false };
  const dismissed = new Set(ra.dismissed_ids || []);
  let armedId = ra.armed_id;
  let activeId = ra.active_id;
  let autoAll = Boolean(ra.auto_all);

  // Áp dụng optimistic state trong 4.5s chờ Host đồng bộ về
  const opt = activeGuestRoom?.rapOptimistic;
  if (opt && (Date.now() - opt.at) < 4500) {
    if (opt.mode === "arm") armedId = opt.sectionId;
    else if (opt.mode === "auto_all") autoAll = true;
    else if (opt.mode === "dismiss") dismissed.add(opt.sectionId);
    else if (opt.mode === "cancel") { armedId = null; activeId = null; autoAll = false; }
  }

  // 1. Đang rap giúp hoặc đã hẹn
  const liveSec = secs.find(s => (s.id === activeId || (autoAll && curSec >= s.start - 0.3 && curSec <= s.end + 0.3)));
  if (liveSec && curSec <= liveSec.end + 0.5) {
    const rem = Math.max(1, Math.ceil(liveSec.end - curSec));
    const sig = `g_active:${liveSec.id}:${rem}`;
    if (rapAssistState.lastGuestRenderSig !== sig) {
      rapAssistState.lastGuestRenderSig = sig;
      box.classList.add("active-mode");
      box.style.display = "flex";
      box.innerHTML = `
        <div class="rap-pop-head">
          <span>🔥 Ca sĩ đang rap giúp trên màn hình (${rem}s)</span>
          <button type="button" onclick="guestSendRapAssist('cancel')" style="padding:4px 9px;font-size:11.5px;">Tắt</button>
        </div>
      `;
    }
    return;
  }

  if (armedId) {
    const armed = secs.find(s => s.id === armedId);
    if (armed && curSec >= armed.start - 15.0 && curSec < armed.start + 1.0) {
      const eta = Math.max(1, Math.ceil(armed.start - curSec));
      const sig = `g_armed:${armed.id}:${eta}`;
      if (rapAssistState.lastGuestRenderSig !== sig) {
        rapAssistState.lastGuestRenderSig = sig;
        box.classList.add("active-mode");
        box.style.display = "flex";
        box.innerHTML = `
          <div class="rap-pop-head">
            <span>✅ Đã hẹn ca sĩ rap giúp sau ${eta}s</span>
            <button type="button" onclick="guestSendRapAssist('cancel')" style="padding:4px 9px;font-size:11.5px;">Hủy</button>
          </div>
        `;
      }
      return;
    }
  }

  // 2. Bài Full-Rap: hiện 1 lần ở đầu bài
  if (tr.rapFull) {
    if (!autoAll && !dismissed.has("__full__") && curSec >= 0.5 && curSec <= 12.0) {
      const sig = "g_full";
      if (rapAssistState.lastGuestRenderSig !== sig) {
        rapAssistState.lastGuestRenderSig = sig;
        box.classList.remove("active-mode");
        box.style.display = "flex";
        box.innerHTML = `
          <div class="rap-pop-head"><span>🔥 Bài này chủ yếu là Rap — bật rap giúp cả bài?</span></div>
          <div class="rap-pop-actions">
            <button type="button" class="primary" onclick="guestSendRapAssist('auto_all')">🎤 Rap giúp cả bài</button>
            <button type="button" onclick="guestSendRapAssist('dismiss', '__full__')">Tự rap 💪</button>
          </div>
        `;
      }
      return;
    }
    if (box.style.display !== "none") {
      box.style.display = "none";
      rapAssistState.lastGuestRenderSig = "";
    }
    return;
  }

  // 3. Hiện sớm trên Remote TRƯỚC 9.0 GIÂY (sớm hơn máy tính 3.5s để bù độ trễ poll/mạng!)
  let upcoming = null;
  if (!autoAll) {
    for (const s of secs) {
      if (dismissed.has(s.id)) continue;
      if (curSec >= s.start - 9.0 && curSec <= Math.min(s.end - 2.0, s.start + 1.5)) {
        upcoming = s;
        break;
      }
    }
  }

  if (upcoming) {
    const eta = Math.ceil(upcoming.start - curSec);
    const etaTxt = eta > 0 ? `sau ${eta}s` : "đang vào!";
    const sig = `g_prompt:${upcoming.id}:${eta}`;
    if (rapAssistState.lastGuestRenderSig !== sig) {
      rapAssistState.lastGuestRenderSig = sig;
      box.classList.remove("active-mode");
      box.style.display = "flex";
      box.innerHTML = `
        <div class="rap-pop-head">
          <span>🔥 Sắp tới đoạn Rap ${etaTxt}</span>
          <span style="font-size:11px;color:#fed7aa;">${fmtTime(upcoming.start)} – ${fmtTime(upcoming.end)}</span>
        </div>
        <div class="rap-pop-actions">
          <button type="button" class="primary" onclick="guestSendRapAssist('arm', '${escapeHtml(upcoming.id)}')">🎤 Rap giúp tui</button>
          <button type="button" onclick="guestSendRapAssist('dismiss', '${escapeHtml(upcoming.id)}')">Tự rap 💪</button>
          ${secs.length > 1 ? `<button type="button" onclick="guestSendRapAssist('auto_all')">✨ Cả bài</button>` : ""}
        </div>
      `;
    }
    return;
  }

  if (box.style.display !== "none") {
    box.style.display = "none";
    rapAssistState.lastGuestRenderSig = "";
  }
}

// --- TRÌNH CHỈNH SỬA ĐOẠN RAP THỦ CÔNG TRONG MODAL SỬA LỜI ---
function _parseTimeInputToSec(raw) {
  const s = String(raw || "").trim();
  if (!s) return NaN;
  if (s.includes(":")) {
    const parts = s.split(":").map(Number);
    if (parts.some(Number.isNaN)) return NaN;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return NaN;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function renderRapEditorList() {
  if (!currentSong) return;
  _rapEditorDraft = Array.isArray(currentSong.rap_sections)
    ? currentSong.rap_sections.map(s => ({ ...s }))
    : [];
  _drawRapEditorDraft();
}

function _drawRapEditorDraft() {
  const listEl = document.getElementById("rap-editor-list");
  const cntEl = document.getElementById("rap-editor-count");
  if (cntEl) {
    const mode = currentSong?.rap_meta?.mode || "";
    const tag = mode === "manual" ? "thủ công" : ((mode === "vocal_melody_v2" || mode === "audio+lyrics") ? "AI giai điệu vocal" : (mode ? "lời" : ""));
    cntEl.textContent = _rapEditorDraft.length
      ? `(${_rapEditorDraft.length} đoạn${tag ? " • " + tag : ""})`
      : "(chưa có đoạn Rap)";
  }
  if (!listEl) return;
  if (!_rapEditorDraft.length) {
    listEl.innerHTML = `<div style="font-size:11.5px;color:var(--muted);">Chưa phát hiện đoạn Rap — cậu có thể thêm mốc thủ công hoặc bấm "Phân tích lại".</div>`;
    return;
  }
  listEl.innerHTML = _rapEditorDraft
    .map(
      (s, idx) => `
      <div class="rap-editor-row">
        <span>🔥 <strong>${fmtTime(s.start)} – ${fmtTime(s.end)}</strong> <span style="color:var(--muted);">(${Math.round(s.end - s.start)}s${s.preview ? " • " + escapeHtml(s.preview.slice(0, 32)) : ""})</span></span>
        <button type="button" onclick="removeManualRapSection(${idx})" style="padding:2px 7px;font-size:11px;">✕</button>
      </div>`
    )
    .join("");
}

function fillRapStartFromAudio() {
  const cur = _clockTime();
  const stEl = document.getElementById("rap-add-start");
  const enEl = document.getElementById("rap-add-end");
  if (stEl && !stEl.value.trim()) {
    stEl.value = fmtTime(cur);
  } else if (enEl) {
    enEl.value = fmtTime(cur);
  }
}

function addManualRapSection() {
  const stEl = document.getElementById("rap-add-start");
  const enEl = document.getElementById("rap-add-end");
  const st = _parseTimeInputToSec(stEl?.value);
  const en = _parseTimeInputToSec(enEl?.value);
  if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st + 1) {
    showToast("⚠️ Nhập mốc bắt đầu & kết thúc hợp lệ (VD: 02:01 → 02:13).");
    return;
  }
  _rapEditorDraft.push({
    id: `rap_${_rapEditorDraft.length + 1}`,
    start: Number(st.toFixed(2)),
    end: Number(en.toFixed(2)),
    source: "manual",
    preview: "Đoạn Rap thủ công",
  });
  _rapEditorDraft.sort((a, b) => a.start - b.start);
  if (stEl) stEl.value = "";
  if (enEl) enEl.value = "";
  _drawRapEditorDraft();
}

function removeManualRapSection(idx) {
  _rapEditorDraft.splice(idx, 1);
  _drawRapEditorDraft();
}

async function reanalyzeRapSectionsNow() {
  if (!currentSong) return;
  const btn = document.getElementById("btn-rap-reanalyze");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang phân tích..."; }
  try {
    const res = await fetch(`/api/song/${encodeURIComponent(currentSong.video_id)}/rap-sections`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reanalyze" }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không thể phân tích lại đoạn Rap.");
    currentSong = d.data;
    resetRapAssistForSong(currentSong);
    renderRapEditorList();
    showToast(`🔥 Đã phân tích xong: tìm thấy ${(currentSong.rap_sections || []).length} đoạn Rap!`);
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🤖 Phân tích lại"; }
  }
}

async function saveManualRapSections() {
  if (!currentSong) return;
  try {
    const res = await fetch(`/api/song/${encodeURIComponent(currentSong.video_id)}/rap-sections`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "save", rap_sections: _rapEditorDraft }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi lưu đoạn Rap.");
    currentSong = d.data;
    resetRapAssistForSong(currentSong);
    renderRapEditorList();
    showToast(`✅ Đã lưu ${(currentSong.rap_sections || []).length} đoạn Rap (đồng bộ Cloud)!`);
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

// ================= 🔤 CHỈNH PHIÊN ÂM ROMAJI TIẾNG NHẬT =================
function renderRomanEditorBox() {
  const box = document.getElementById("roman-editor-box");
  if (!box || !currentSong) return;
  const rawLyrics = (currentSong.ttml || currentSong.lrc || "");
  const isJp = /[\u3040-\u30FF]/.test(rawLyrics) || (Array.isArray(currentSong.roman_lines) && currentSong.roman_lines.length > 0);
  box.style.display = (!cloudModeActive && isJp) ? "" : "none";

  const lines = Array.isArray(currentSong.roman_lines) ? currentSong.roman_lines : [];
  const src = currentSong.roman_source || "";
  const badge = document.getElementById("roman-editor-badge");
  if (badge) {
    const srcLabel = src === "lyrical_nonsense"
      ? "Lyrical Nonsense chuẩn"
      : src === "manual"
        ? "Thủ công"
        : src === "cutlet"
          ? "MeCab (Cutlet)"
          : "";
    badge.textContent = lines.length
      ? `(${lines.length} dòng${srcLabel ? " • " + srcLabel : ""})`
      : "(chưa lưu sẵn)";
  }
  const linkEl = document.getElementById("roman-source-link");
  if (linkEl) {
    if (currentSong.roman_url) {
      linkEl.href = currentSong.roman_url;
      linkEl.style.display = "";
    } else {
      linkEl.style.display = "none";
    }
  }
  const ta = document.getElementById("roman-textarea");
  if (ta) ta.value = lines.join("\n");
}

async function fetchSongRomajiOnline() {
  if (!currentSong) return;
  const btn = document.getElementById("btn-roman-online");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang tìm trên Lyrical Nonsense..."; }
  try {
    const res = await fetch(`/api/song/${encodeURIComponent(currentSong.video_id)}/romanize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "fetch_online" }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không thể lấy Romaji chuẩn.");
    currentSong = d.data;
    renderRomanEditorBox();
    await applyLyricsToPlayer(currentSong);
    const pct = Math.round((Number(d.matched_rate) || 0) * 100);
    if (d.roman_source === "lyrical_nonsense") {
      showToast(`🌐 Đã lấy Romaji chuẩn từ Lyrical Nonsense (khớp ${pct}% câu)!`);
    } else {
      showToast(`🤖 Chưa có trên Lyrical Nonsense — đã tạo bản Romaji MeCab (${d.count || 0} dòng)!`);
    }
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🌐 Lấy Romaji chuẩn (Lyrical Nonsense)"; }
  }
}

async function regenerateSongRomajiAuto() {
  if (!currentSong) return;
  const btn = document.getElementById("btn-roman-auto");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang tạo..."; }
  try {
    const res = await fetch(`/api/song/${encodeURIComponent(currentSong.video_id)}/romanize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "auto" }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi tạo Romaji bằng MeCab.");
    currentSong = d.data;
    renderRomanEditorBox();
    await applyLyricsToPlayer(currentSong);
    showToast(`🤖 Đã tạo lại Romaji bằng MeCab (${d.count || 0} dòng)!`);
  } catch (e) {
    showToast("❌ " + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🤖 Tạo lại (MeCab)"; }
  }
}

async function saveManualSongRomaji() {
  if (!currentSong) return;
  const ta = document.getElementById("roman-textarea");
  const raw = (ta?.value || "").replace(/\r\n/g, "\n");
  const lines = raw.trim() ? raw.split("\n") : [];
  try {
    const res = await fetch(`/api/song/${encodeURIComponent(currentSong.video_id)}/romanize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "save", roman_lines: lines }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Lỗi lưu Romaji.");
    currentSong = d.data;
    renderRomanEditorBox();
    await applyLyricsToPlayer(currentSong);
    showToast(lines.length ? `✅ Đã lưu ${lines.length} dòng Romaji thủ công & đồng bộ Cloud!` : "🗑️ Đã xóa Romaji lưu sẵn.");
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

// ================= 🧐 CHẾ ĐỘ DUYỆT BÀI (PC ONLY) =================
let reviewModeActive = false;
let _reviewConfirmSong = null;
let _reviewAfterEnded = false;
let _reviewHudHidden = false;
const _reviewPreloadCache = new Map();
const _reviewPreloadInFlight = new Set();
const _REVIEW_PRELOAD_TTL_MS = 240000;
let _reviewPreloadInst = null;
let _reviewPreloadVoc = null;
let _reviewPreloadedAudioVid = "";

function _clearReviewAudioPreload() {
  if (_reviewPreloadInst) {
    try { _reviewPreloadInst.removeAttribute("src"); _reviewPreloadInst.load(); } catch (_) {}
  }
  if (_reviewPreloadVoc) {
    try { _reviewPreloadVoc.removeAttribute("src"); _reviewPreloadVoc.load(); } catch (_) {}
  }
  _reviewPreloadedAudioVid = "";
}

async function _preloadNextUnreviewedSongs(excludeVid = "") {
  if (cloudModeActive || !reviewModeActive) return;
  const targets = libraryCache.filter(s => !s.approved && s.video_id && s.video_id !== excludeVid).slice(0, 2);
  if (!targets.length) return;
  const now = Date.now();
  for (let i = 0; i < targets.length; i++) {
    const vid = targets[i].video_id;
    let entry = _reviewPreloadCache.get(vid);
    let data = (entry && (now - entry.ts < _REVIEW_PRELOAD_TTL_MS)) ? entry.data : null;
    if (!data && !_reviewPreloadInFlight.has(vid)) {
      _reviewPreloadInFlight.add(vid);
      try {
        const res = await fetch(`/api/status/${encodeURIComponent(vid)}`);
        if (res.ok) {
          const st = await res.json();
          if (st?.status === "done" && st.data) {
            data = st.data;
            _reviewPreloadCache.set(vid, { data, ts: Date.now() });
            while (_reviewPreloadCache.size > 6) {
              const oldest = _reviewPreloadCache.keys().next().value;
              _reviewPreloadCache.delete(oldest);
            }
          }
        }
      } catch (_) {} finally {
        _reviewPreloadInFlight.delete(vid);
      }
    }
    if (!reviewModeActive) return;
    if (i === 0 && data && _reviewPreloadedAudioVid !== vid) {
      _reviewPreloadedAudioVid = vid;
      const thumbUrl = data.thumbnail || `/api/thumb/${encodeURIComponent(vid)}`;
      const im = new Image();
      im.src = thumbUrl;
      if (!_reviewPreloadInst) {
        _reviewPreloadInst = new Audio();
        _reviewPreloadInst.preload = "auto";
        _reviewPreloadInst.muted = true;
        _reviewPreloadInst.crossOrigin = "anonymous";
      }
      if (!_reviewPreloadVoc) {
        _reviewPreloadVoc = new Audio();
        _reviewPreloadVoc.preload = "auto";
        _reviewPreloadVoc.muted = true;
        _reviewPreloadVoc.crossOrigin = "anonymous";
      }
      if (data.instrumental_url) {
        _reviewPreloadInst.src = data.instrumental_url;
        try { _reviewPreloadInst.load(); } catch (_) {}
      }
      const vocUrl = data.vocals_url || data.original_url || "";
      if (vocUrl) {
        _reviewPreloadVoc.src = vocUrl;
        try { _reviewPreloadVoc.load(); } catch (_) {}
      }
    }
  }
}

function hideReviewShortcutsHud() {
  _reviewHudHidden = true;
  const hud = document.getElementById("review-shortcuts-hud");
  if (hud) hud.style.display = "none";
}

async function toggleReviewMode() {
  if (cloudModeActive) return;
  reviewModeActive = !reviewModeActive;
  if (reviewModeActive) _reviewHudHidden = false;
  const btn = document.getElementById("btn-lib-review-mode");
  if (btn) {
    btn.classList.toggle("active", reviewModeActive);
    btn.textContent = reviewModeActive ? "Duyệt bài: Bật" : "Duyệt bài: Tắt";
  }
  updateReviewQuickButton();
  if (reviewModeActive) {
    if (!libraryCache.length && typeof fetchLibraryCached === "function") {
      try {
        const lib = await fetchLibraryCached();
        if (Array.isArray(lib?.songs)) libraryCache = lib.songs;
      } catch (_) {}
    }
    selectLibraryView("unreviewed");
    const unrev = libraryCache.filter(s => !s.approved);
    showToast(`Đã bật duyệt bài (${unrev.length} bài chưa duyệt) — 1/2/3 nhảy đoạn, [ ] chỉnh lệch lời, D duyệt, E sửa, X xóa, K bỏ qua.`);
    if (!currentSong && unrev.length) {
      playLibrarySong(unrev[0].video_id);
    } else if (currentSong) {
      _applyReviewVocalIfNeeded(currentSong);
      syncOffsetSelect(syncOffsetMs);
    }
    _preloadNextUnreviewedSongs(currentSong?.video_id || "");
  } else {
    _clearReviewAudioPreload();
    _reviewPreloadCache.clear();
    closeReviewConfirmBar();
    _restoreReviewVocalIfNeeded();
    showToast("Đã tắt chế độ duyệt bài.");
  }
}

function updateReviewQuickButton() {
  const btn = document.getElementById("btn-review-quick");
  const offsetCtrl = document.getElementById("review-offset-ctrl");
  const hud = document.getElementById("review-shortcuts-hud");
  const bar = document.getElementById("review-confirm-bar");
  const barOpen = Boolean(bar && bar.style.display !== "none");
  if (cloudModeActive || !currentSong) {
    if (btn) btn.style.display = "none";
    if (offsetCtrl) offsetCtrl.style.display = "none";
    if (hud) hud.style.display = "none";
    return;
  }
  const libItem = libraryCache.find(s => s.video_id === currentSong.video_id);
  const isApproved = currentSong.approved === true || (libItem && libItem.approved === true);
  currentSong.approved = Boolean(isApproved);
  if (offsetCtrl) {
    const showOffset = reviewModeActive || barOpen;
    offsetCtrl.style.display = showOffset ? "inline-flex" : "none";
    if (showOffset) syncOffsetSelect(syncOffsetMs);
  }
  if (hud) {
    hud.style.display = (reviewModeActive && !barOpen && !_reviewHudHidden) ? "block" : "none";
  }
  if (!btn) return;
  if (reviewModeActive || !isApproved) {
    btn.style.display = "inline-flex";
    btn.classList.toggle("active", reviewModeActive || !isApproved);
    btn.textContent = reviewModeActive ? "Đang duyệt" : (isApproved ? "Đã duyệt" : "Duyệt bài");
  } else {
    btn.style.display = "none";
  }
}

function openReviewConfirmForCurrent() {
  if (cloudModeActive || !currentSong) return;
  openReviewConfirmForSong(currentSong, false);
}

let _reviewSavedVocalLevel = null;

function _applyReviewVocalIfNeeded(song) {
  if (cloudModeActive || !song) return;
  if (_reviewSavedVocalLevel === null && vocalLevel < 0.05 && (song.vocals_url || song.original_url)) {
    _reviewSavedVocalLevel = vocalLevel;
    setVocalLevel(0.25, false);
  }
}

function _restoreReviewVocalIfNeeded() {
  const bar = document.getElementById("review-confirm-bar");
  const barOpen = Boolean(bar && bar.style.display !== "none");
  if (!reviewModeActive && !barOpen && _reviewSavedVocalLevel !== null) {
    const restore = _reviewSavedVocalLevel;
    _reviewSavedVocalLevel = null;
    setVocalLevel(restore, false);
  }
}

function reviewJumpTo(point = "first") {
  if (!currentSong) return;
  const dur = _clockDuration() || Number(currentSong.duration || 0);
  let targetSec = 0;
  if (point === "first") {
    const firstMs = Array.isArray(parsedVocalTimeline) && parsedVocalTimeline.length
      ? Number(parsedVocalTimeline[0].startMs || 0)
      : 0;
    targetSec = firstMs > 1200 ? Math.max(0, firstMs / 1000 - 1.2) : (dur > 0 ? dur * 0.12 : 10);
  } else if (point === "chorus") {
    targetSec = dur > 0 ? dur * 0.40 : 60;
  } else if (point === "late") {
    targetSec = dur > 0 ? dur * 0.75 : 120;
  }
  if (dur > 2) targetSec = Math.max(0, Math.min(dur - 2, targetSec));
  try {
    _seekPlayback(targetSec);
    if (_clockPaused()) _playPlayback();
    window._wakeLyricLoop?.();
  } catch (_) {}
}

function openReviewConfirmForSong(song, afterEnded = false) {
  if (cloudModeActive || !song) return;
  _reviewConfirmSong = song;
  _reviewAfterEnded = Boolean(afterEnded);
  const bar = document.getElementById("review-confirm-bar");
  if (!bar) return;
  // Tự bật giọng gốc 25% để nghe đối chiếu beat & lời ngay (lưu lại mức cũ để khôi phục khi thoát duyệt bài)
  _applyReviewVocalIfNeeded(song);
  const libItem = libraryCache.find(s => s.video_id === song.video_id);
  const isApp = song.approved === true || (libItem && libItem.approved === true);
  bar.style.display = "flex";
  bar.innerHTML = `
    <div class="review-confirm-head">
      <span>Xác nhận duyệt bài hát</span>
      <button type="button" onclick="dismissReviewConfirm()" style="padding:3px 8px;font-size:12px;">✕</button>
    </div>
    <div class="review-confirm-sub">
      <strong>${escapeHtml(song.title || song.video_id)}</strong> — ${escapeHtml(song.artist || "YouTube")}<br/>
      Nhạc nền và lời chạy chữ của bài này đã hoàn thiện chưa? ${isApp ? "(Đã duyệt)" : "(Chưa duyệt)"}
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;">
      <button type="button" class="st-pill-btn" style="flex:1;padding:5px 8px;font-size:12px;" onclick="reviewJumpTo('first')" title="Phím tắt: 1">Câu đầu (1)</button>
      <button type="button" class="st-pill-btn" style="flex:1;padding:5px 8px;font-size:12px;" onclick="reviewJumpTo('chorus')" title="Phím tắt: 2">Điệp khúc (2)</button>
      <button type="button" class="st-pill-btn" style="flex:1;padding:5px 8px;font-size:12px;" onclick="reviewJumpTo('late')" title="Phím tắt: 3">Cuối bài (3)</button>
    </div>
    <div class="review-confirm-actions">
      <button type="button" class="primary" onclick="confirmReviewSong(true)" title="Phím tắt: D">Đã hoàn thiện (D)</button>
      <button type="button" onclick="openLyricsFromReview()" title="Phím tắt: E">Sửa lời (E)</button>
      <button type="button" class="danger" onclick="deleteSongFromReview()" title="Phím tắt: X">Xóa (X)</button>
      <button type="button" onclick="dismissReviewConfirm()" title="Phím tắt: K">Để sau (K)</button>
    </div>
  `;
  updateReviewQuickButton();
  syncOffsetSelect(syncOffsetMs);
}

function closeReviewConfirmBar() {
  _reviewConfirmSong = null;
  _reviewAfterEnded = false;
  const bar = document.getElementById("review-confirm-bar");
  if (bar) {
    bar.style.display = "none";
    bar.innerHTML = "";
  }
  _restoreReviewVocalIfNeeded();
  updateReviewQuickButton();
}

function dismissReviewConfirm() {
  const wasEnded = _reviewAfterEnded;
  closeReviewConfirmBar();
  if (wasEnded) {
    if (reviewModeActive) _playNextUnreviewedSong();
    else _advanceAfterSongEnded();
  }
}

function openLyricsFromReview() {
  const song = _reviewConfirmSong || currentSong;
  closeReviewConfirmBar();
  if (song && currentSong && song.video_id === currentSong.video_id) {
    openLyricsModal();
  }
}

async function confirmReviewSong(approved = true) {
  const song = _reviewConfirmSong || currentSong;
  if (!song || !song.video_id) return;
  const vid = song.video_id;
  const wasEnded = _reviewAfterEnded;
  try {
    const res = await fetch(`/api/song/${encodeURIComponent(vid)}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: Boolean(approved) }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || "Không thể lưu trạng thái duyệt.");
    if (currentSong && currentSong.video_id === vid) currentSong.approved = Boolean(d.approved);
    const hit = libraryCache.find(s => s.video_id === vid);
    if (hit) hit.approved = Boolean(d.approved);
    invalidateLibraryCache();
    renderPlaylistTabs();
    if (currentPanelMode === "library") renderLibraryList(false);
    updateReviewQuickButton();
    closeReviewConfirmBar();
    showToast(d.approved ? `Đã duyệt bài "${song.title}".` : `Đã giữ trạng thái chưa duyệt cho "${song.title}".`);
    if (reviewModeActive) {
      _playNextUnreviewedSong(vid);
    } else if (wasEnded) {
      _advanceAfterSongEnded();
    }
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

async function deleteSongFromReview() {
  const song = _reviewConfirmSong || currentSong;
  if (!song || !song.video_id) return;
  const vid = song.video_id;
  const okDel = await (window.uiConfirm
    ? window.uiConfirm(`Xóa vĩnh viễn bài "${song.title || vid}" khỏi máy & Cloud?`, { title: "🗑️ Xác nhận xóa", okText: "Xóa vĩnh viễn", danger: true })
    : Promise.resolve(confirm(`Xóa vĩnh viễn bài "${song.title || vid}" khỏi máy & Cloud?`)));
  if (!okDel) return;
  closeReviewConfirmBar();
  try {
    const res = await fetch(`/api/library/${encodeURIComponent(vid)}`, { method: "DELETE" });
    if (!res.ok) throw new Error("Xóa bài thất bại.");
    libraryCache = libraryCache.filter(s => s.video_id !== vid);
    invalidateLibraryCache();
    renderLibraryCategoryBar();
    renderPlaylistTabs();
    if (currentPanelMode === "library") renderLibraryList(false);
    showToast(`🗑️ Đã xóa "${song.title}".`);
    if (reviewModeActive) {
      _playNextUnreviewedSong(vid);
    } else {
      returnToHomeStage(false, false);
    }
  } catch (e) {
    showToast("❌ " + e.message);
  }
}

function _playNextUnreviewedSong(excludeVid = "") {
  const next = libraryCache.find(s => !s.approved && s.video_id !== excludeVid);
  if (next) {
    showToast(`Chuyển sang bài tiếp theo: "${next.title}"`);
    const cached = _reviewPreloadCache.get(next.video_id);
    if (cached && (Date.now() - cached.ts < _REVIEW_PRELOAD_TTL_MS) && cached.data) {
      _reviewPreloadCache.delete(next.video_id);
      loadSong(cached.data);
      return;
    }
    playLibrarySong(next.video_id);
  } else {
    _clearReviewAudioPreload();
    _reviewPreloadCache.clear();
    showToast("Đã duyệt xong tất cả bài trong thư viện.");
    reviewModeActive = false;
    const btn = document.getElementById("btn-lib-review-mode");
    if (btn) {
      btn.classList.remove("active");
      btn.textContent = "Duyệt bài: Tắt";
    }
    _advanceAfterSongEnded();
  }
}

bootstrapApp();
