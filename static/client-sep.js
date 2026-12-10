/* Karaoke Studio — Client-Side ONNX Separation Controller (Main Thread)
 * Manages device capability checks, audio decoding to 44.1kHz stereo,
 * Web Worker lifecycle, cancellation, and result upload to server.
 */

(function () {
  const STORAGE_KEY = "karaoke_client_ai_v1";
  const MODEL_CACHE_NAME = "karaoke-onnx-models-v1";
  const TARGET_SR = 44100;

  let _capPromise = null;
  let _activeWorker = null;

  function _isMobileDevice() {
    const ua = navigator.userAgent || "";
    const touch = navigator.maxTouchPoints > 1 && window.innerWidth <= 900;
    return /Android|iPhone|iPad|iPod|Mobile|Opera Mini|IEMobile/i.test(ua) || touch;
  }

  async function detectCapability() {
    if (_capPromise) return _capPromise;
    _capPromise = (async () => {
      const mobile = _isMobileDevice();
      const cores = Number(navigator.hardwareConcurrency || 2);
      const memGb = Number(navigator.deviceMemory || 0);
      const hasWasm = typeof WebAssembly === "object" && typeof Worker !== "undefined";
      let hasWebGPU = false;
      let gpuName = "";

      if (!mobile && typeof navigator !== "undefined" && navigator.gpu) {
        try {
          const adapter = await navigator.gpu.requestAdapter();
          if (adapter) {
            hasWebGPU = true;
            try {
              const info = adapter.info || (typeof adapter.requestAdapterInfo === "function" ? await adapter.requestAdapterInfo() : null);
              if (info) {
                gpuName = [info.vendor, info.architecture, info.description].filter(Boolean).join(" ").trim();
              }
            } catch (_) {}
          }
        } catch (_) {
          hasWebGPU = false;
        }
      }

      const liteMode = document.body && document.body.classList.contains("lite-mode");
      const enoughHw = !mobile && hasWasm && (hasWebGPU || (cores >= 4 && (memGb === 0 || memGb >= 4)));
      const supported = enoughHw && !liteMode;

      let label = "";
      if (mobile) {
        label = "📱 Thiết bị di động — khuyên dùng tách trên Server để tránh nóng máy/tràn RAM";
      } else if (!hasWasm) {
        label = "⚠️ Trình duyệt không hỗ trợ WebAssembly / Web Worker";
      } else if (hasWebGPU) {
        label = `✅ WebGPU sẵn sàng${gpuName ? ` (${gpuName})` : ""} — tách beat cực nhanh ngay trên GPU máy này!`;
      } else if (enoughHw) {
        label = `⚡ WASM CPU sẵn sàng (${cores} luồng${memGb ? `, ~${memGb}GB RAM` : ""}) — chạy ổn định không cần GPU`;
      } else {
        label = `⚠️ Máy cấu hình nhẹ (${cores} luồng${memGb ? `, ${memGb}GB RAM` : ""}) — khuyên dùng Server`;
      }

      return {
        mobile,
        cores,
        memGb,
        hasWasm,
        hasWebGPU,
        gpuName,
        enoughHw,
        supported,
        label,
      };
    })();
    return _capPromise;
  }

  function getSavedPreference() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw === "1") return true;
      if (raw === "0") return false;
    } catch (_) {}
    return null; // null = auto
  }

  function setEnabled(enabled) {
    try {
      localStorage.setItem(STORAGE_KEY, enabled ? "1" : "0");
    } catch (_) {}
  }

  async function shouldUseForCurrentDevice(isCloudMode) {
    if (document.body && document.body.classList.contains("lite-mode")) return false;
    const cap = await detectCapability();
    if (!cap.enoughHw) return false;
    const pref = getSavedPreference();
    if (pref !== null) return pref;
    // Auto default: OFF on Local Mac (native CoreML/MPS is already instant), ON on capable desktop in Cloud Mode!
    return Boolean(isCloudMode && cap.hasWebGPU);
  }

  async function getCachedModelsSummary() {
    const models = [];
    let totalBytes = 0;
    try {
      if (typeof caches !== "undefined") {
        const cache = await caches.open(MODEL_CACHE_NAME);
        const keys = await cache.keys();
        for (const req of keys) {
          const resp = await cache.match(req);
          const sz = Number(resp?.headers?.get("Content-Length") || 0);
          const name = decodeURIComponent((req.url.split("/").pop() || "").split("?")[0]);
          models.push({ name, url: req.url, size_bytes: sz });
          totalBytes += sz;
        }
      }
    } catch (_) {}
    return { models, totalBytes, totalMb: Math.round((totalBytes / (1024 * 1024)) * 10) / 10 };
  }

  async function clearModelCache() {
    try {
      if (typeof caches !== "undefined") {
        await caches.delete(MODEL_CACHE_NAME);
      }
    } catch (_) {}
    if (_activeWorker) {
      try { _activeWorker.terminate(); } catch (_) {}
      _activeWorker = null;
    }
  }

  async function _decodeAudioTo44kStereo(audioUrl, signal) {
    const resp = await fetch(audioUrl, { credentials: "same-origin", signal });
    if (!resp.ok) throw new Error(`Không tải được nhạc gốc (HTTP ${resp.status})`);
    const arrayBuf = await resp.arrayBuffer();

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error("Trình duyệt không hỗ trợ Web Audio API.");

    // Decode using temporary AudioContext, then resample to 44100 Hz stereo via OfflineAudioContext if needed
    const tmpCtx = new AudioCtx();
    let decoded;
    try {
      decoded = await tmpCtx.decodeAudioData(arrayBuf.slice(0));
    } finally {
      tmpCtx.close().catch(() => {});
    }

    let rendered = decoded;
    if (decoded.sampleRate !== TARGET_SR || decoded.numberOfChannels < 2) {
      const targetFrames = Math.max(1, Math.ceil(decoded.duration * TARGET_SR));
      const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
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
  }

  function _runWorkerSeparation({ left, right, sampleRate, modelUrl, modelId, mdxParams, preferWebGPU, onProgress, signal }) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }

      // Reuse warm worker when idle so the ONNX WebGPU/WASM session stays loaded between songs!
      if (!_activeWorker) {
        _activeWorker = new Worker("/static/client-sep-worker.js?v=2");
      }
      const worker = _activeWorker;

      const cleanup = () => {
        worker.onmessage = null;
        worker.onerror = null;
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        cleanup();
        try { worker.terminate(); } catch (_) {}
        if (_activeWorker === worker) _activeWorker = null;
        reject(new DOMException("Aborted", "AbortError"));
      };

      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      worker.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.type === "progress") {
          if (onProgress) onProgress(msg);
        } else if (msg.type === "done") {
          cleanup();
          resolve(msg);
        } else if (msg.type === "error") {
          cleanup();
          reject(new Error(msg.message || "Lỗi tách beat trên trình duyệt"));
        }
      };

      worker.onerror = (err) => {
        cleanup();
        try { worker.terminate(); } catch (_) {}
        if (_activeWorker === worker) _activeWorker = null;
        reject(new Error(err?.message || "Worker tách beat gặp sự cố"));
      };

      worker.postMessage(
        {
          type: "separate",
          leftBuf: left.buffer,
          rightBuf: right.buffer,
          sampleRate,
          modelUrl,
          modelId,
          mdxParams,
          preferWebGPU,
        },
        [left.buffer, right.buffer]
      );
    });
  }

  function _uploadResultsWithProgress(videoId, formData, onProgress, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }

      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/client-sep/complete/${encodeURIComponent(videoId)}`, true);
      xhr.withCredentials = true;

      const onAbort = () => {
        try { xhr.abort(); } catch (_) {}
        reject(new DOMException("Aborted", "AbortError"));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0 && onProgress) {
          const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
          onProgress({
            stage: "upload",
            pct,
            message: `📤 Đang lưu beat đã tách lên server (${pct}%)...`,
          });
        }
      };

      xhr.onload = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
        let parsed = null;
        try { parsed = JSON.parse(xhr.responseText || "{}"); } catch (_) {}
        if (xhr.status >= 200 && xhr.status < 300 && parsed && parsed.data) {
          resolve(parsed.data);
        } else {
          reject(new Error(parsed?.detail || `Lỗi lưu kết quả (HTTP ${xhr.status})`));
        }
      };

      xhr.onerror = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(new Error("Mất kết nối khi tải beat đã tách lên server"));
      };

      xhr.onabort = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(new DOMException("Aborted", "AbortError"));
      };

      xhr.send(formData);
    });
  }

  async function separateSong({ url, title, artist, source, onProgress, signal }) {
    const emit = (p) => { if (onProgress) onProgress(p); };
    const cap = await detectCapability();

    emit({
      stage: "prepare",
      pct: 5,
      message: "📥 Server đang tải nhạc gốc, kiểm tra Official Inst & tìm lời...",
    });

    const prepBody = { url };
    if (source === "ytmusic") {
      prepBody.custom_title = title || "";
      prepBody.custom_artist = artist || "";
    }

    const prepRes = await fetch("/api/client-sep/prepare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(prepBody),
      signal,
    });
    const prepData = await prepRes.json();
    if (!prepRes.ok) {
      throw new Error(prepData.detail || `Prepare failed (HTTP ${prepRes.status})`);
    }
    if (prepData.status === "cancelled") {
      throw new DOMException("Aborted", "AbortError");
    }
    if (prepData.status === "done" && prepData.data) {
      return { data: prepData.data, video_id: prepData.video_id, viaOfficial: prepData.data.karaoke_mode === "official_inst" };
    }

    const vid = prepData.video_id;
    const modelInfo = prepData.model || {};
    emit({
      stage: "decode",
      pct: 8,
      video_id: vid,
      message: "🎧 Đang tải & giải mã sóng âm 44.1kHz trên trình duyệt...",
    });

    const decoded = await _decodeAudioTo44kStereo(prepData.audio_url, signal);

    const sepRes = await _runWorkerSeparation({
      left: decoded.left,
      right: decoded.right,
      sampleRate: decoded.sampleRate,
      modelUrl: modelInfo.model_url || "/api/client-ai/model/UVR_MDXNET_KARA_2.onnx",
      modelId: modelInfo.model_id || "UVR_MDXNET_KARA_2.onnx",
      mdxParams: modelInfo.mdx_params || null,
      preferWebGPU: cap.hasWebGPU,
      onProgress: (p) => emit({ ...p, video_id: vid }),
      signal,
    });

    emit({
      stage: "upload",
      pct: 97,
      video_id: vid,
      message: `📤 Đã tách xong trong ${sepRes.elapsedSec}s (${sepRes.provider}) — đang lưu & nén 160k MP3...`,
    });

    const fd = new FormData();
    fd.append("instrumental", new Blob([sepRes.instWav], { type: "audio/wav" }), "instrumental.wav");
    if (sepRes.vocWav) {
      fd.append("vocals", new Blob([sepRes.vocWav], { type: "audio/wav" }), "vocals.wav");
    }
    fd.append("karaoke_mode", prepData.karaoke_mode || "backing");
    fd.append("title", prepData.title || title || "");
    fd.append("artist", prepData.artist || artist || "");
    fd.append("duration", String(prepData.duration || 0));

    const finalMeta = await _uploadResultsWithProgress(
      vid,
      fd,
      (p) => emit({ ...p, video_id: vid }),
      signal
    );

    return {
      data: finalMeta,
      video_id: vid,
      provider: sepRes.provider,
      elapsedSec: sepRes.elapsedSec,
    };
  }

  window.KaraokeClientSep = {
    detectCapability,
    getSavedPreference,
    setEnabled,
    shouldUseForCurrentDevice,
    getCachedModelsSummary,
    clearModelCache,
    separateSong,
  };
})();
