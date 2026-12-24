#!/usr/bin/env node
/**
 * Local-only Karaoke Video Exporter using the REAL AMLL engine (static/amll-bundle.js)
 * rendered inside headless Chromium via Playwright, piped frame-by-frame to ffmpeg.
 *
 * Usage: node scripts/amll_export_worker.js <config.json>
 * Config JSON:
 *   {
 *     "amll_bundle_path": "/abs/path/static/amll-bundle.js",
 *     "output_path": "/abs/path/out.mp4",
 *     "ffmpeg_path": "/opt/homebrew/bin/ffmpeg",
 *     "inst_path": "/abs/path/instrumental.mp3",
 *     "voc_path": "/abs/path/vocals.mp3" | "",
 *     "include_vocals": false,
 *     "include_guide_vocal": false,
 *     "cover_path": "/abs/path/thumb.jpg" | "",
 *     "title": "Song Title",
 *     "artist": "Artist Name",
 *     "ttml": "<tt>...</tt>",
 *     "lrc": "...",
 *     "roman_lines": [],
 *     "offset_ms": 0,
 *     "duration_sec": 210.5,
 *     "width": 1920,
 *     "height": 1080,
 *     "fps": 30,
 *     "playwright_path": "/Users/zunlogi/node_modules/playwright"
 *   }
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

function emitProgress(pct, msg) {
  process.stdout.write(`PROGRESS:${Math.max(0, Math.min(100, Math.round(pct)))}:${msg}\n`);
}

function loadPlaywright(preferredPath) {
  const candidates = [
    preferredPath,
    path.join(process.cwd(), "node_modules", "playwright"),
    path.join(process.env.HOME || "", "node_modules", "playwright"),
    "playwright",
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      return require(c);
    } catch (_) {}
  }
  throw new Error("Không tìm thấy Playwright (Node.js).");
}

function fileToDataUrl(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    ext === ".png" ? "image/png" :
    ext === ".webp" ? "image/webp" :
    "image/jpeg";
  const buf = fs.readFileSync(filePath);
  if (buf.length < 100) return "";
  return `data:${mime};base64,${buf.toString("base64")}`;
}

function buildHtml({ width, height, scale, title, artist, coverDataUrl }) {
  const esc = (s) => String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  const isPortrait = height > width;
  const fontSizePx = Math.round((isPortrait ? 46 : 58) * scale);
  const padX = Math.round((isPortrait ? 42 : 54) * scale);
  const padY = Math.round((isPortrait ? 48 : 36) * scale);
  const thumbSz = Math.round((isPortrait ? 68 : 78) * scale);
  const thumbRadius = Math.round(14 * scale);
  const titleSz = Math.round((isPortrait ? 24 : 28) * scale);
  const artistSz = Math.round((isPortrait ? 17 : 19) * scale);
  const badgeSz = Math.round((isPortrait ? 13 : 16) * scale);
  const barMargin = Math.round((isPortrait ? 42 : 54) * scale);
  const barBottom = Math.round((isPortrait ? 44 : 32) * scale);
  const barH = Math.max(4, Math.round(6 * scale));

  const fallbackBg = "radial-gradient(circle at 22% 18%, #3c1b6b 0%, transparent 55%), radial-gradient(circle at 78% 82%, #7a1c4f 0%, transparent 55%), linear-gradient(155deg, #0b0c18 0%, #170e28 100%)";

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    background: ${fallbackBg};
    color: #fff;
    font-family: "SF Pro Display", -apple-system, BlinkMacSystemFont, "Helvetica Neue", "Arial Unicode MS", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  #bg-layer {
    position: fixed;
    inset: 0;
    z-index: 0;
    overflow: hidden;
    background: ${fallbackBg};
  }
  #bg-cover-blur {
    position: absolute;
    inset: -8%;
    width: 116%;
    height: 116%;
    object-fit: cover;
    filter: blur(${Math.round(52 * scale)}px) saturate(1.45) brightness(0.46);
    transform: scale(1.04);
    transform-origin: center center;
    opacity: ${coverDataUrl ? 0.92 : 0};
  }
  #bg-webgl {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0.95;
  }
  #bg-webgl canvas {
    width: 100% !important;
    height: 100% !important;
    display: block;
  }
  #bg-vignette {
    position: fixed;
    inset: 0;
    z-index: 1;
    background:
      linear-gradient(180deg, rgba(6,6,14,0.52) 0%, rgba(8,8,18,0.22) 22%, rgba(8,8,18,0.20) 78%, rgba(6,6,14,0.58) 100%),
      radial-gradient(ellipse at center, transparent 42%, rgba(5,5,12,0.55) 100%);
    pointer-events: none;
  }
  #header {
    position: fixed;
    top: ${padY}px;
    left: ${padX}px;
    right: ${padX}px;
    z-index: 10;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${Math.round(20 * scale)}px;
  }
  #song-info {
    display: flex;
    align-items: center;
    gap: ${Math.round(18 * scale)}px;
    min-width: 0;
  }
  #cover-thumb {
    width: ${thumbSz}px;
    height: ${thumbSz}px;
    border-radius: ${thumbRadius}px;
    object-fit: cover;
    box-shadow: 0 ${Math.round(10 * scale)}px ${Math.round(28 * scale)}px rgba(0,0,0,0.45);
    flex-shrink: 0;
    display: ${coverDataUrl ? "block" : "none"};
  }
  #meta-text {
    display: flex;
    flex-direction: column;
    gap: ${Math.round(4 * scale)}px;
    min-width: 0;
  }
  #song-title {
    font-size: ${titleSz}px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: rgba(255,255,255,0.96);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: ${Math.round(width * 0.6)}px;
    text-shadow: 0 2px 12px rgba(0,0,0,0.35);
  }
  #song-artist {
    font-size: ${artistSz}px;
    font-weight: 600;
    color: rgba(255,255,255,0.68);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: ${Math.round(width * 0.6)}px;
  }
  #brand-pill {
    font-size: ${badgeSz}px;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: rgba(255,222,235,0.88);
    background: rgba(255,77,141,0.18);
    border: 1px solid rgba(255,140,190,0.42);
    border-radius: 999px;
    padding: ${Math.round(8 * scale)}px ${Math.round(18 * scale)}px;
    backdrop-filter: blur(10px);
    flex-shrink: 0;
  }
  #amll-container {
    position: fixed;
    top: ${Math.round(height * 0.14)}px;
    bottom: ${Math.round(height * 0.08)}px;
    left: 0;
    right: 0;
    z-index: 5;
    padding: 0 ${Math.round(width * 0.065)}px;
    overflow: hidden;
    --amll-lp-font-size: ${fontSizePx}px;
    --amll-lyric-player-font-size: ${fontSizePx}px;
    --amll-lp-color: #ffffff;
    --amll-lp-hover-bg-color: transparent;
    -webkit-mask-image: linear-gradient(180deg, transparent 0%, #000 13%, #000 84%, transparent 100%);
    mask-image: linear-gradient(180deg, transparent 0%, #000 13%, #000 84%, transparent 100%);
  }
  #amll-container .amll-lyric-player {
    font-size: var(--amll-lp-font-size) !important;
    width: 100% !important;
    height: 100% !important;
  }
  #amll-container, #amll-container * {
    font-family: "SF Pro Display", -apple-system, BlinkMacSystemFont, "Helvetica Neue", "Arial Unicode MS", sans-serif !important;
    font-weight: 800 !important;
    letter-spacing: -0.022em;
  }
  /* Make active line bright/dim swap instantaneous on virtual clock (no stalled CSS transitions) */
  .FmKaba_lyricLine.FmKaba_gradientMask > .FmKaba_lyricMainLineBright {
    opacity: 1 !important;
    transition: none !important;
  }
  .FmKaba_lyricLine.FmKaba_gradientMask > .FmKaba_lyricMainLineDim {
    opacity: 0 !important;
    transition: none !important;
  }
  .FmKaba_lyricLine > .FmKaba_lyricMainLineBright,
  .FmKaba_lyricLine > .FmKaba_lyricMainLineDim {
    transition: none !important;
  }
  #amll-container .FmKaba_lyricLineWrapper {
    transition: none !important;
  }
  /* Subtle crispness boost for romanization / pinyin subtitle lines */
  #amll-container .FmKaba_lyricSubLine {
    opacity: 0.45 !important;
    font-size: max(0.46em, 16px) !important;
    font-weight: 600 !important;
    line-height: 1.35em !important;
  }
  #amll-container .FmKaba_lyricLine.FmKaba_active .FmKaba_lyricSubLine,
  #amll-container .FmKaba_lyricLine.FmKaba_gradientMask .FmKaba_lyricSubLine {
    opacity: 0.78 !important;
  }
  #amll-container .FmKaba_romanWord {
    font-weight: 600 !important;
    font-size: 0.42em !important;
    line-height: 1.15em !important;
    letter-spacing: 0.01em;
  }
  /* Subtle TV depth feel while letting AMLL drive exact spring physics & blur */
  #progress-track {
    position: fixed;
    left: ${barMargin}px;
    right: ${barMargin}px;
    bottom: ${barBottom}px;
    height: ${barH}px;
    border-radius: 999px;
    background: rgba(255,255,255,0.20);
    overflow: hidden;
    z-index: 12;
  }
  #progress-fill {
    height: 100%;
    width: 0%;
    border-radius: 999px;
    background: linear-gradient(90deg, #a855f7 0%, #ff5e9c 100%);
  }
</style>
<script>
  // Deterministic virtual clock + Web Animations lockstep so AMLL renders IDENTICAL to Apple Music Sing
  (function () {
    window.__simTimeMs = 0;
    window.__rafCallbacks = [];
    window.__virtAnims = new Set();
    let nextRafId = 1;
    const origNow = performance.now.bind(performance);
    performance.now = function () { return window.__simTimeMs; };
    Date.now = function () { return 1700000000000 + Math.floor(window.__simTimeMs); };
    window.requestAnimationFrame = function (cb) {
      const id = nextRafId++;
      window.__rafCallbacks.push({ id, cb });
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      window.__rafCallbacks = window.__rafCallbacks.filter((item) => item.id !== id);
    };
    window.__flushRaf = function () {
      const cbs = window.__rafCallbacks.splice(0, window.__rafCallbacks.length);
      for (const item of cbs) {
        try { item.cb(window.__simTimeMs); } catch (_) {}
      }
    };
    // Hook Web Animations API so word-sweep, glow-bloom, and float-word seek in exact lockstep with tMs
    const origPlay = Animation.prototype.play;
    const origPause = Animation.prototype.pause;
    Animation.prototype.play = function () {
      if (this.__virtPlaying) return;
      this.__virtPlaying = true;
      this.__virtStartMs = window.__simTimeMs;
      window.__virtAnims.add(this);
      try { origPause.call(this); } catch (_) {}
      try { this.currentTime = 0; } catch (_) {}
    };
    Animation.prototype.pause = function () {
      this.__virtPlaying = false;
      window.__virtAnims.delete(this);
      return origPause.call(this);
    };
    window.__syncVirtAnims = function (tMs) {
      for (const a of window.__virtAnims) {
        try {
          const endT = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming().endTime : null;
          const elapsed = Math.max(0, tMs - (a.__virtStartMs || 0));
          if (typeof endT === "number" && Number.isFinite(endT)) {
            a.currentTime = Math.min(endT, elapsed);
            if (elapsed > endT + 400) {
              a.__virtPlaying = false;
              window.__virtAnims.delete(a);
            }
          } else {
            a.currentTime = elapsed;
          }
        } catch (_) {
          window.__virtAnims.delete(a);
        }
      }
    };
    window.__origNow = origNow;
  })();
</script>
</head>
<body>
  <div id="bg-layer">
    <img id="bg-cover-blur" src="${coverDataUrl}" alt="" />
    <div id="bg-webgl"></div>
  </div>
  <div id="bg-vignette"></div>
  <div id="header">
    <div id="song-info">
      <img id="cover-thumb" src="${coverDataUrl}" alt="" />
      <div id="meta-text">
        <div id="song-title">${esc(title)}</div>
        <div id="song-artist">${esc(artist)}</div>
      </div>
    </div>
    <div id="brand-pill">KARAOKE STUDIO</div>
  </div>
  <div id="amll-container"></div>
  <div id="progress-track"><div id="progress-fill"></div></div>
</body>
</html>`;
}

async function main() {
  const cfgPath = process.argv[2];
  if (!cfgPath || !fs.existsSync(cfgPath)) {
    throw new Error("Thiếu file config JSON.");
  }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
  const width = Math.max(640, Number(cfg.width || 1920));
  const height = Math.max(360, Number(cfg.height || 1080));
  const fps = Math.max(15, Math.min(60, Number(cfg.fps || 30)));
  const isPortrait = height > width;
  const scale = isPortrait ? (width / 720.0) : (width / 1280.0);
  const startSec = Math.max(0, Number(cfg.start_sec || 0));
  const durationSec = Math.max(1, Number(cfg.duration_sec || 10));
  const totalFrames = Math.max(1, Math.round(durationSec * fps));
  const dtMs = 1000.0 / fps;
  const offsetMs = Number(cfg.offset_ms || 0);
  const useHwEncoder = Boolean(cfg.use_hw_encoder);

  emitProgress(3, "Đang khởi động engine Apple Music (AMLL)...");

  const { chromium } = loadPlaywright(cfg.playwright_path);
  const coverDataUrl = fileToDataUrl(cfg.cover_path);
  const html = buildHtml({
    width,
    height,
    scale,
    title: cfg.title || "Karaoke",
    artist: cfg.artist || "",
    coverDataUrl,
  });

  // Launch headless Chromium with WebGL enabled (SwiftShader fallback guarantees MeshGradientRenderer works)
  const launchArgs = [
    "--disable-dev-shm-usage",
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-gpu-sandbox",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--hide-scrollbars",
    "--mute-audio",
  ];
  let browser;
  try {
    browser = await chromium.launch({ headless: true, args: launchArgs });
  } catch (err) {
    browser = await chromium.launch({
      headless: true,
      args: [...launchArgs, "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
    });
  }

  let ff = null;
  let cancelled = false;
  const onStop = () => {
    cancelled = true;
    try { if (ff) ff.kill("SIGKILL"); } catch (_) {}
  };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);

  try {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      reducedMotion: "no-preference",
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "domcontentloaded" });

    // Inject static/amll-bundle.css (critical for word mask / glow / position / blur / spring layout!)
    const amllCssPath = cfg.amll_css_path || path.join(path.dirname(cfg.amll_bundle_path), "amll-bundle.css");
    if (amllCssPath && fs.existsSync(amllCssPath)) {
      await page.addStyleTag({ content: fs.readFileSync(amllCssPath, "utf-8") });
    }

    // Inject static/amll-bundle.js directly off disk
    const amllSource = fs.readFileSync(cfg.amll_bundle_path, "utf-8");
    await page.addScriptTag({ content: amllSource });

    const initResult = await page.evaluate(async (payload) => {
      const { ttml, lrc, includeRomanization, romanLines, autoRomanLines, wordRomanMap, coverDataUrl, fontSizePx, fps, offsetMs, startMs } = payload;

      if (!window.AMLL || !window.AMLL.LyricPlayer) {
        return { ok: false, error: "amll-bundle.js không cung cấp window.AMLL.LyricPlayer" };
      }

      // Normalize TTML exactly like static/app.js
      function extractAndNormalizeTTML(rawText) {
        if (!rawText) return "";
        let s = String(rawText).replace(/^\uFEFF/, "").trim();
        if (!/<\s*(?:\?xml|tt\b)/i.test(s)) return "";
        s = s.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, "&amp;");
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
            const wt = timeToMs(m[1], m[2]);
            const wtxt = m[3];
            if (wtxt.trim()) words.push({ startTime: wt, endTime: wt + 400, word: wtxt });
          }
          if (words.length > 0) {
            for (let i = 0; i < words.length - 1; i++) words[i].endTime = Math.max(words[i].startTime + 60, words[i + 1].startTime);
            lines.push({ startTime: lineStart, endTime: words[words.length - 1].endTime, words, translatedLyric: "", romanLyric: "", isBG: false, isDuet: false });
          } else {
            const text = body.trim();
            if (text) lines.push({ startTime: lineStart, endTime: lineStart + 3500, words: [{ startTime: lineStart, endTime: lineStart + 3500, word: text }], translatedLyric: "", romanLyric: "", isBG: false, isDuet: false });
          }
        }
        for (let i = 0; i < lines.length - 1; i++) {
          const nxt = lines[i + 1].startTime;
          if (lines[i].endTime > nxt) lines[i].endTime = Math.max(lines[i].startTime + 300, nxt);
          if (lines[i].words.length === 1) lines[i].words[0].endTime = lines[i].endTime;
        }
        return lines;
      }

      function parseTTMLFallback(xmlText) {
        const parser = new DOMParser();
        const doc = parser.parseFromString(xmlText, "application/xml");
        const toMs = (raw) => {
          if (!raw) return 0;
          const s = String(raw).trim();
          if (/ms$/i.test(s)) return Math.round(parseFloat(s.slice(0, -2)) || 0);
          if (/s$/i.test(s)) return Math.round((parseFloat(s.slice(0, -1)) || 0) * 1000);
          const p = s.split(":");
          if (p.length === 3) return Math.round(((+p[0]) * 3600 + (+p[1]) * 60 + parseFloat(p[2])) * 1000);
          if (p.length === 2) return Math.round(((+p[0]) * 60 + parseFloat(p[1])) * 1000);
          return Math.round((parseFloat(s) || 0) * 1000);
        };
        const out = [];
        for (const pEl of Array.from(doc.getElementsByTagName("*")).filter((el) => (el.localName || el.tagName).toLowerCase() === "p")) {
          const ps = toMs(pEl.getAttribute("begin"));
          const pe = toMs(pEl.getAttribute("end")) || (ps + 3000);
          const words = [];
          for (const sp of Array.from(pEl.children)) {
            if ((sp.localName || sp.tagName).toLowerCase() !== "span") continue;
            const ws = toMs(sp.getAttribute("begin")) || ps;
            const we = toMs(sp.getAttribute("end")) || Math.max(ws + 120, pe);
            const txt = (sp.textContent || "");
            const tail = sp.nextSibling && sp.nextSibling.nodeType === 3 ? sp.nextSibling.nodeValue : "";
            if (txt.trim()) words.push({ startTime: ws, endTime: we, word: txt + (tail && /^\s+$/.test(tail) ? " " : "") });
          }
          if (!words.length) {
            const txt = (pEl.textContent || "").trim();
            if (txt) words.push({ startTime: ps, endTime: pe, word: txt });
          }
          if (words.length) out.push({ startTime: ps, endTime: pe, words, translatedLyric: "", romanLyric: "", isBG: false, isDuet: false });
        }
        return out;
      }

      const cleanTtml = extractAndNormalizeTTML(ttml) || extractAndNormalizeTTML(lrc);
      let lines = [];
      if (cleanTtml && window.AMLL.parseTTML) {
        try {
          const res = window.AMLL.parseTTML(cleanTtml);
          lines = Array.isArray(res) ? res : (res?.lines || []);
        } catch (_) {}
      }
      if (!lines.length && cleanTtml) {
        try { lines = parseTTMLFallback(cleanTtml); } catch (_) {}
      }
      if (!lines.length && lrc && !cleanTtml) {
        lines = parseEnhancedLrcToAMLL(lrc);
      }
      if (!lines.length) {
        return { ok: false, error: "Không parse được lời bài hát sang định dạng AMLL." };
      }

      // Áp dụng Romanization / Pinyin (ưu tiên roman_lines đã lưu, fallback tự động per-word Trung/Hàn & per-line Nhật)
      if (includeRomanization) {
        const krJpZhRe = /[\uAC00-\uD7A3\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/;
        const kanaRe = /[\u3040-\u30FF]/;
        const songHasKana = lines.some((l) => kanaRe.test((l.words || []).map((w) => w.word).join("")));

        // 1. Ưu tiên roman_lines đã lưu sẵn (Lyrical Nonsense / Manual / MeCab)
        if (Array.isArray(romanLines) && romanLines.length > 0) {
          let rIdx = 0;
          for (const l of lines) {
            if (l.isBG) continue;
            const full = (l.words || []).map((w) => w.word).join("").trim();
            if (!full) continue;
            const rv = String(romanLines[rIdx] || "").trim();
            rIdx += 1;
            if (rv) {
              l.romanLyric = rv;
              (l.words || []).forEach((w) => { w.romanWord = ""; });
            }
          }
        }

        // 2. Bổ sung tự động cho các dòng chưa có romanization (Trung Pinyin / Hàn / Nhật)
        let nonBgIdx = 0;
        for (const l of lines) {
          if (l.isBG) continue;
          const words = l.words || [];
          const full = words.map((w) => w.word).join("").trim();
          if (!full) continue;
          const curIdx = nonBgIdx++;
          if (!krJpZhRe.test(full)) continue;
          if ((l.romanLyric && l.romanLyric.trim()) || words.some((w) => w.romanWord && w.romanWord.trim())) {
            continue;
          }

          if (!songHasKana && words.length > 1 && wordRomanMap && typeof wordRomanMap === "object") {
            let anyWord = false;
            for (const w of words) {
              const key = String(w.word || "").trim();
              const rw = key && wordRomanMap[key] ? String(wordRomanMap[key]).trim() : "";
              if (rw) {
                const trail = /\s+$/.exec(String(w.word || ""))?.[0] || "";
                w.romanWord = rw + (trail || " ");
                anyWord = true;
              }
            }
            if (anyWord) {
              l.romanLyric = "";
              continue;
            }
          }

          const autoRv = Array.isArray(autoRomanLines) ? String(autoRomanLines[curIdx] || "").trim() : "";
          if (autoRv) {
            l.romanLyric = autoRv;
            words.forEach((w) => { w.romanWord = ""; });
          }
        }
      } else {
        for (const l of lines) {
          l.romanLyric = "";
          (l.words || []).forEach((w) => { w.romanWord = ""; });
        }
      }

      // 1. Khởi tạo nền động MeshGradientRenderer (giống hệt app)
      let bgOk = false;
      try {
        const Renderer = window.AMLL.MeshGradientRenderer || window.AMLL.PixiRenderer || window.AMLL.EplorRenderer;
        if (window.AMLL.BackgroundRender && Renderer && coverDataUrl) {
          const bgRender = window.AMLL.BackgroundRender.new(Renderer);
          document.getElementById("bg-webgl").appendChild(bgRender.getElement());
          if (bgRender.setFPS) bgRender.setFPS(fps);
          if (bgRender.setRenderScale) bgRender.setRenderScale(0.5);
          if (bgRender.setFlowSpeed) bgRender.setFlowSpeed(2.0);
          if (bgRender.setAlbum) {
            await Promise.race([
              Promise.resolve(bgRender.setAlbum(coverDataUrl)),
              new Promise((resolve) => setTimeout(resolve, 1500)),
            ]);
          }
          if (bgRender.resume) bgRender.resume();
          window.__bgRender = bgRender;
          bgOk = true;
        }
      } catch (_) {}

      // 2. Khởi tạo LyricPlayer thật của Apple Music (AMLL)
      const container = document.getElementById("amll-container");
      const lp = new window.AMLL.LyricPlayer();
      const el = lp.getElement();
      el.style.width = "100%";
      el.style.height = "100%";
      el.style.setProperty("--amll-lp-font-size", `${fontSizePx}px`);
      el.style.setProperty("--amll-lyric-player-font-size", `${fontSizePx}px`);
      container.appendChild(el);

      if (lp.setEnableSpring) lp.setEnableSpring(true);
      if (lp.setEnableBlur) lp.setEnableBlur(true);
      if (lp.setEnableScale) lp.setEnableScale(true);
      if (lp.setAlignPosition) lp.setAlignPosition(0.45);
      if (lp.setLyricLines) lp.setLyricLines(lines);
      if (lp.resume) lp.resume();

      // Warm up AMLL layout, Web Animations & initial spring positions at startSec
      window.__simTimeMs = startMs;
      for (let w = 0; w < 4; w++) {
        window.__flushRaf();
      }
      await new Promise((r) => setTimeout(r, 60));
      window.__flushRaf();
      lp.setCurrentTime(Math.max(0, Math.round(startMs + offsetMs)), true);
      lp.update(16);
      window.__flushRaf();
      window.__lp = lp;

      window.__stepFrame = (tMs, dtMs, progressPct, isFirst) => {
        window.__simTimeMs = tMs;
        // Slowly breathe the fallback blurred cover in case WebGL isn't active
        const coverEl = document.getElementById("bg-cover-blur");
        if (coverEl && !window.__bgRender) {
          const drift = Math.sin(tMs * 0.00025);
          const drift2 = Math.cos(tMs * 0.00018);
          coverEl.style.transform = `scale(${1.08 + 0.04 * drift}) translate(${drift * 1.8}%, ${drift2 * 1.4}%) rotate(${drift * 2.2}deg)`;
        }
        window.__flushRaf();
        lp.setCurrentTime(Math.max(0, Math.round(tMs + offsetMs)), isFirst);
        window.__syncVirtAnims(tMs);
        lp.update(dtMs);
        const pf = document.getElementById("progress-fill");
        if (pf) pf.style.width = `${progressPct}%`;
      };

      return { ok: true, lineCount: lines.length, bgOk };
    }, {
      ttml: cfg.ttml || "",
      lrc: cfg.lrc || "",
      includeRomanization: cfg.include_romanization !== false,
      romanLines: cfg.roman_lines || [],
      autoRomanLines: cfg.auto_roman_lines || [],
      wordRomanMap: cfg.word_roman_map || {},
      coverDataUrl,
      fontSizePx: Math.round((isPortrait ? 46 : 58) * scale),
      fps,
      offsetMs,
      startMs: Math.round(startSec * 1000),
    });

    if (!initResult || !initResult.ok) {
      throw new Error(initResult?.error || "Không thể khởi tạo AMLL LyricPlayer.");
    }

    // Wait briefly for cover image & fonts to finish decoding before capturing frame 0
    await page.evaluate(() => document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve());

    emitProgress(6, `Đã nạp ${initResult.lineCount} dòng AMLL${initResult.bgOk ? " + nền động WebGL" : ""}, đang khởi động ffmpeg...`);

    const ffArgs = [
      "-y",
      "-f", "image2pipe",
      "-vcodec", "mjpeg",
      "-framerate", String(fps),
      "-i", "pipe:0",
    ];
    if (startSec > 0.05) {
      ffArgs.push("-ss", startSec.toFixed(3));
    }
    ffArgs.push("-t", durationSec.toFixed(3), "-i", cfg.inst_path);

    const hasVoc = Boolean((cfg.include_vocals || cfg.include_guide_vocal) && cfg.voc_path && fs.existsSync(cfg.voc_path));
    if (hasVoc) {
      if (startSec > 0.05) {
        ffArgs.push("-ss", startSec.toFixed(3));
      }
      ffArgs.push("-t", durationSec.toFixed(3), "-i", cfg.voc_path);
      const gain = cfg.include_vocals ? "1.0" : "0.35";
      ffArgs.push(
        "-filter_complex",
        `[1:a]volume=1.0[inst];[2:a]volume=${gain}[voc];[inst][voc]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]`,
        "-map", "0:v",
        "-map", "[aout]"
      );
    } else {
      ffArgs.push("-map", "0:v", "-map", "1:a");
    }

    const vCodecArgs = useHwEncoder
      ? ["-c:v", "h264_videotoolbox", "-b:v", (width * height >= 1920 * 1080) ? "8M" : "5M", "-profile:v", "high"]
      : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"];

    ffArgs.push(
      "-vf", "format=yuv420p",
      "-color_range", "tv",
      ...vCodecArgs,
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      "-c:a", "aac",
      "-b:a", "192k",
      "-shortest",
      cfg.output_path
    );

    ff = spawn(cfg.ffmpeg_path || "ffmpeg", ffArgs, { stdio: ["pipe", "ignore", "pipe"] });
    let ffErr = "";
    ff.stderr.on("data", (chunk) => {
      if (ffErr.length < 4000) ffErr += chunk.toString("utf-8");
    });
    const ffDone = new Promise((resolve, reject) => {
      ff.on("error", reject);
      ff.on("close", (code) => resolve(code));
    });

    const cdp = await context.newCDPSession(page);
    let lastPct = -1;
    let lastTs = 0;

    for (let f = 0; f < totalFrames; f++) {
      if (cancelled) break;
      const relMs = f * dtMs;
      const tMs = startSec * 1000 + relMs;
      const progPct = Math.min(100, (relMs / Math.max(1, durationSec * 1000)) * 100);

      await page.evaluate(
        ([t, d, p, first]) => window.__stepFrame(t, d, p, first),
        [tMs, dtMs, progPct, f === 0]
      );

      // Fast CDP JPEG capture (much faster than page.screenshot PNG)
      const shot = await cdp.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: 92,
        fromSurface: true,
        optimizeForSpeed: true,
      });
      const buf = Buffer.from(shot.data, "base64");
      if (!ff.stdin.write(buf)) {
        await new Promise((res) => ff.stdin.once("drain", res));
      }

      const now = Date.now();
      const pct = 7 + Math.floor(((f + 1) * 88) / totalFrames);
      if ((pct > lastPct && now - lastTs >= 250) || f + 1 === totalFrames) {
        const curS = Math.floor(relMs / 1000);
        const totS = Math.round(durationSec);
        emitProgress(
          pct,
          `AMLL ${isPortrait ? "9:16 " : ""}${width}×${height} ${fps}fps (${Math.floor(curS / 60)}:${String(curS % 60).padStart(2, "0")} / ${Math.floor(totS / 60)}:${String(totS % 60).padStart(2, "0")})`
        );
        lastPct = pct;
        lastTs = now;
      }
    }

    if (cancelled) {
      throw new Error("CANCELLED");
    }

    emitProgress(96, "Đang hoàn tất đóng gói MP4...");
    ff.stdin.end();
    const rc = await ffDone;
    if (rc !== 0) {
      throw new Error(`ffmpeg exited with code ${rc}: ${ffErr.slice(0, 400)}`);
    }
    emitProgress(100, "Xuất video Apple Music (AMLL) hoàn tất!");
  } finally {
    if (browser) {
      try { await browser.close(); } catch (_) {}
    }
  }
}

main().catch((err) => {
  if (err && err.message === "CANCELLED") {
    process.stderr.write("CANCELLED\n");
    process.exit(130);
  }
  process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
