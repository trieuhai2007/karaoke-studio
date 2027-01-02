/* Karaoke Studio — Client-Side MDX-Net ONNX Separator Worker (WebGPU / WASM)
 * Implements exact UVR5 / audio-separator MDX-Net STFT, ONNX inference, iSTFT,
 * chunk overlap-add, and Cache Storage model persistence.
 */

const ORT_VERSION = "1.21.0";
const ORT_CDN_LIST = [
  `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`,
  `https://unpkg.com/onnxruntime-web@${ORT_VERSION}/dist/`,
];
const MODEL_CACHE_NAME = "karaoke-onnx-models-v1";

let _ortLoaded = false;
let _ortBaseUrl = "";
let _cachedSession = null;
let _cachedModelId = "";
let _cachedProvider = "";
let _cancelRequested = false;

const _yieldTick = (ms = 12) => new Promise((r) => setTimeout(r, ms));

// ================= MIXED-RADIX FFT (N = M * 2^p) =================
class MixedRadixFFT {
  constructor(size) {
    this.n = size;
    let k = 1;
    let m = size;
    while ((m & 1) === 0) {
      k <<= 1;
      m >>= 1;
    }
    this.k = k; // power of 2
    this.m = m; // odd factor (1, 3, 5, 15, ...)

    // Bit-reversal table for size K
    const bits = Math.round(Math.log2(k));
    this.bitrev = new Int32Array(k);
    for (let i = 0; i < k; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      this.bitrev[i] = r;
    }

    // Radix-2 twiddles for each stage len = 2, 4, ..., K
    this.r2CosFwd = new Float64Array(k);
    this.r2SinFwd = new Float64Array(k);
    let offset = 0;
    for (let len = 2; len <= k; len <<= 1) {
      const half = len >> 1;
      const angStep = (-2 * Math.PI) / len;
      for (let j = 0; j < half; j++) {
        const a = angStep * j;
        this.r2CosFwd[offset + j] = Math.cos(a);
        this.r2SinFwd[offset + j] = Math.sin(a);
      }
      offset += half;
    }

    // Outer twiddles W_N^(k2 * n1)
    this.twCos = new Float64Array(m * k);
    this.twSin = new Float64Array(m * k);
    for (let n1 = 0; n1 < m; n1++) {
      for (let k2 = 0; k2 < k; k2++) {
        const a = (-2 * Math.PI * k2 * n1) / size;
        this.twCos[n1 * k + k2] = Math.cos(a);
        this.twSin[n1 * k + k2] = Math.sin(a);
      }
    }

    // Small M-point DFT matrix W_M^(k1 * n1)
    this.mCos = new Float64Array(m * m);
    this.mSin = new Float64Array(m * m);
    for (let k1 = 0; k1 < m; k1++) {
      for (let n1 = 0; n1 < m; n1++) {
        const a = (-2 * Math.PI * k1 * n1) / m;
        this.mCos[k1 * m + n1] = Math.cos(a);
        this.mSin[k1 * m + n1] = Math.sin(a);
      }
    }

    // Reusable scratch buffers
    this.subRe = new Float64Array(m * k);
    this.subIm = new Float64Array(m * k);
  }

  _fftRadix2(re, im, base, inverse) {
    const k = this.k;
    const bitrev = this.bitrev;
    for (let i = 0; i < k; i++) {
      const j = bitrev[i];
      if (i < j) {
        const a = base + i;
        const b = base + j;
        let t = re[a]; re[a] = re[b]; re[b] = t;
        t = im[a]; im[a] = im[b]; im[b] = t;
      }
    }

    const cosTab = this.r2CosFwd;
    const sinTab = this.r2SinFwd;
    const sinSign = inverse ? -1 : 1;
    let tabOff = 0;
    for (let len = 2; len <= k; len <<= 1) {
      const half = len >> 1;
      for (let i = 0; i < k; i += len) {
        const i0 = base + i;
        for (let j = 0; j < half; j++) {
          const wr = cosTab[tabOff + j];
          const wi = sinTab[tabOff + j] * sinSign;
          const u = i0 + j;
          const v = u + half;
          const vr = re[v];
          const vi = im[v];
          const tr = vr * wr - vi * wi;
          const ti = vr * wi + vi * wr;
          re[v] = re[u] - tr;
          im[v] = im[u] - ti;
          re[u] += tr;
          im[u] += ti;
        }
      }
      tabOff += half;
    }
  }

  transform(inRe, inIm, outRe, outIm, inverse = false) {
    const n = this.n;
    const m = this.m;
    const k = this.k;

    if (m === 1) {
      for (let i = 0; i < n; i++) {
        outRe[i] = inRe[i];
        outIm[i] = inIm[i];
      }
      this._fftRadix2(outRe, outIm, 0, inverse);
      if (inverse) {
        const invN = 1 / n;
        for (let i = 0; i < n; i++) {
          outRe[i] *= invN;
          outIm[i] *= invN;
        }
      }
      return;
    }

    const subRe = this.subRe;
    const subIm = this.subIm;
    const sinSign = inverse ? -1 : 1;

    // Step 1: M sub-FFTs of length K
    for (let n1 = 0; n1 < m; n1++) {
      const base = n1 * k;
      for (let n2 = 0; n2 < k; n2++) {
        const idx = n2 * m + n1;
        subRe[base + n2] = inRe[idx];
        subIm[base + n2] = inIm[idx];
      }
      this._fftRadix2(subRe, subIm, base, inverse);

      // Step 2: Multiply by outer twiddle W_N^(k2 * n1)
      if (n1 > 0) {
        for (let k2 = 0; k2 < k; k2++) {
          const p = base + k2;
          const wr = this.twCos[p];
          const wi = this.twSin[p] * sinSign;
          const sr = subRe[p];
          const si = subIm[p];
          subRe[p] = sr * wr - si * wi;
          subIm[p] = sr * wi + si * wr;
        }
      }
    }

    // Step 3: Combine via M-point DFT for each k2
    const mCos = this.mCos;
    const mSin = this.mSin;
    const scale = inverse ? (1 / n) : 1;
    for (let k1 = 0; k1 < m; k1++) {
      const outBase = k1 * k;
      const mRow = k1 * m;
      for (let k2 = 0; k2 < k; k2++) {
        let sumR = subRe[k2];
        let sumI = subIm[k2];
        for (let n1 = 1; n1 < m; n1++) {
          const p = n1 * k + k2;
          const sr = subRe[p];
          const si = subIm[p];
          const cr = mCos[mRow + n1];
          const ci = mSin[mRow + n1] * sinSign;
          sumR += sr * cr - si * ci;
          sumI += sr * ci + si * cr;
        }
        outRe[outBase + k2] = sumR * scale;
        outIm[outBase + k2] = sumI * scale;
      }
    }
  }
}

// ================= MDX STFT / iSTFT (matches torch.stft center=True) =================
class MdxSTFT {
  constructor(nFft, hopLength, dimF) {
    this.nFft = nFft;
    this.hop = hopLength;
    this.dimF = dimF;
    this.nBins = (nFft >> 1) + 1;
    this.pad = nFft >> 1;
    this.fft = new MixedRadixFFT(nFft);

    // Periodic Hann window matching torch.hann_window(n_fft, periodic=True)
    this.win = new Float64Array(nFft);
    this.winSq = new Float64Array(nFft);
    for (let i = 0; i < nFft; i++) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / nFft));
      this.win[i] = w;
      this.winSq[i] = w * w;
    }

    // Scratch frame buffers
    this.inRe = new Float64Array(nFft);
    this.inIm = new Float64Array(nFft);
    this.outRe = new Float64Array(nFft);
    this.outIm = new Float64Array(nFft);
  }

  _reflectPad(signal, outPadded) {
    const len = signal.length;
    const pad = this.pad;
    // Left reflect: signal[pad - i] for i = 0..pad-1
    for (let i = 0; i < pad; i++) {
      outPadded[i] = signal[pad - i];
    }
    // Center copy
    outPadded.set(signal, pad);
    // Right reflect: signal[len - 2 - i] for i = 0..pad-1
    const base = pad + len;
    for (let i = 0; i < pad; i++) {
      outPadded[base + i] = signal[len - 2 - i];
    }
  }

  // Computes [1, 4, dimF, dimT] float32 spectrum for stereo chunk (left, right)
  forwardStereo(left, right, dimT, outSpec, paddedBuf) {
    const nFft = this.nFft;
    const hop = this.hop;
    const dimF = this.dimF;
    const win = this.win;
    const inRe = this.inRe;
    const inIm = this.inIm;
    const outRe = this.outRe;
    const outIm = this.outIm;
    const planeSize = dimF * dimT;

    const channels = [left, right];
    for (let ch = 0; ch < 2; ch++) {
      this._reflectPad(channels[ch], paddedBuf);
      const rePlane = (ch * 2) * planeSize;
      const imPlane = (ch * 2 + 1) * planeSize;

      for (let t = 0; t < dimT; t++) {
        const start = t * hop;
        for (let i = 0; i < nFft; i++) {
          inRe[i] = paddedBuf[start + i] * win[i];
          inIm[i] = 0;
        }
        this.fft.transform(inRe, inIm, outRe, outIm, false);

        // Zero first 3 bins matching MDXSeparator.run_model: spek[:, :, :3, :] *= 0
        for (let f = 0; f < 3 && f < dimF; f++) {
          const idx = f * dimT + t;
          outSpec[rePlane + idx] = 0;
          outSpec[imPlane + idx] = 0;
        }
        for (let f = 3; f < dimF; f++) {
          const idx = f * dimT + t;
          outSpec[rePlane + idx] = outRe[f];
          outSpec[imPlane + idx] = outIm[f];
        }
      }
    }
  }

  // Inverse STFT from [1, 4, dimF, dimT] float32 spectrum -> stereo Float32Array pair
  inverseStereo(spec, dimT, chunkLen, outLeft, outRight, accBuf, winAccBuf) {
    const nFft = this.nFft;
    const half = nFft >> 1;
    const hop = this.hop;
    const dimF = this.dimF;
    const win = this.win;
    const winSq = this.winSq;
    const inRe = this.inRe;
    const inIm = this.inIm;
    const outRe = this.outRe;
    const outIm = this.outIm;
    const planeSize = dimF * dimT;
    const paddedLen = chunkLen + nFft;

    // Precompute window envelope once
    winAccBuf.fill(0);
    for (let t = 0; t < dimT; t++) {
      const start = t * hop;
      for (let i = 0; i < nFft; i++) {
        winAccBuf[start + i] += winSq[i];
      }
    }

    const outs = [outLeft, outRight];
    for (let ch = 0; ch < 2; ch++) {
      accBuf.fill(0);
      const rePlane = (ch * 2) * planeSize;
      const imPlane = (ch * 2 + 1) * planeSize;

      for (let t = 0; t < dimT; t++) {
        // Fill positive frequencies 0..dimF-1, zero pad dimF..half
        for (let f = 0; f < dimF; f++) {
          const idx = f * dimT + t;
          inRe[f] = spec[rePlane + idx];
          inIm[f] = spec[imPlane + idx];
        }
        for (let f = dimF; f <= half; f++) {
          inRe[f] = 0;
          inIm[f] = 0;
        }
        // Conjugate symmetry for real iFFT
        for (let f = 1; f < half; f++) {
          inRe[nFft - f] = inRe[f];
          inIm[nFft - f] = -inIm[f];
        }

        this.fft.transform(inRe, inIm, outRe, outIm, true);

        const start = t * hop;
        for (let i = 0; i < nFft; i++) {
          accBuf[start + i] += outRe[i] * win[i];
        }
      }

      const dst = outs[ch];
      for (let i = 0; i < chunkLen; i++) {
        const p = i + half;
        const denom = winAccBuf[p];
        dst[i] = denom > 1e-8 ? (accBuf[p] / denom) : 0;
      }
    }
  }
}

// ================= WAV ENCODERS (ZERO DEPENDENCY) =================
function encodeWavStereo16(left, right, sampleRate) {
  const numSamples = left.length;
  const dataBytes = numSamples * 2 * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  _writeWavHeader(view, 2, sampleRate, 16, dataBytes);
  let off = 44;
  for (let i = 0; i < numSamples; i++) {
    let l = left[i];
    if (l > 1) l = 1; else if (l < -1) l = -1;
    let r = right[i];
    if (r > 1) r = 1; else if (r < -1) r = -1;
    view.setInt16(off, l < 0 ? l * 0x8000 : l * 0x7fff, true);
    view.setInt16(off + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
    off += 4;
  }
  return buf;
}

function encodeWavMonoHalfRate16(left, right, sampleRate) {
  // Mono + 2x downsampled (22050 Hz): 4x smaller upload while preserving >16kHz vocal bandwidth
  const outSamples = Math.floor(left.length / 2);
  const outRate = Math.round(sampleRate / 2);
  const dataBytes = outSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  _writeWavHeader(view, 1, outRate, 16, dataBytes);
  let off = 44;
  for (let i = 0; i < outSamples; i++) {
    const j = i * 2;
    let v = 0.25 * (left[j] + right[j] + left[j + 1] + right[j + 1]);
    if (v > 1) v = 1; else if (v < -1) v = -1;
    view.setInt16(off, v < 0 ? v * 0x8000 : v * 0x7fff, true);
    off += 2;
  }
  return buf;
}

function _writeWavHeader(view, numChannels, sampleRate, bitsPerSample, dataBytes) {
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * (bitsPerSample >> 3), true);
  view.setUint16(32, numChannels * (bitsPerSample >> 3), true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
}

// ================= ONNX RUNTIME WEB + MODEL CACHE =================
function ensureOrtLoaded() {
  if (_ortLoaded && typeof self.ort !== "undefined") return;
  let lastErr = null;
  for (const base of ORT_CDN_LIST) {
    try {
      importScripts(base + "ort.all.min.js");
      if (typeof self.ort !== "undefined") {
        _ortLoaded = true;
        _ortBaseUrl = base;
        self.ort.env.wasm.wasmPaths = base;
        self.ort.env.wasm.simd = true;
        // Multi-threaded WASM requires SharedArrayBuffer (COOP/COEP); cap threads safely so CPU never locks up
        self.ort.env.wasm.numThreads = self.crossOriginIsolated
          ? Math.max(1, Math.min(2, ((self.navigator && self.navigator.hardwareConcurrency) || 4) - 2))
          : 1;
        self.ort.env.logLevel = "error";
        return;
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`Không thể tải onnxruntime-web từ CDN (${lastErr ? lastErr.message : "unknown"})`);
}

async function fetchModelBytesWithCache(modelUrl, modelId, onProgress) {
  let cache = null;
  try {
    if (typeof caches !== "undefined") {
      cache = await caches.open(MODEL_CACHE_NAME);
      const cachedResp = await cache.match(modelUrl);
      if (cachedResp && cachedResp.ok) {
        onProgress({ stage: "model", pct: 100, message: `⚡ Đã nạp model ${modelId} từ bộ nhớ trình duyệt` });
        const headerParams = cachedResp.headers.get("X-MDX-Params");
        const buf = await cachedResp.arrayBuffer();
        return { bytes: new Uint8Array(buf), headerParams };
      }
    }
  } catch (_) {
    cache = null;
  }

  const sizeHint = modelId === "UVR_MDXNET_1_9703.onnx" ? "~28MB" : modelId === "umxhq_vocals.onnx" ? "~35MB" : "~50MB";
  onProgress({ stage: "model", pct: 2, message: `⬇️ Lần đầu: đang tải model AI ${modelId} (${sizeHint}, chỉ tải 1 lần)...` });
  const isCrossOrigin = /^https?:\/\//i.test(modelUrl);
  const resp = await fetch(modelUrl, { credentials: isCrossOrigin ? "omit" : "same-origin" });
  if (!resp.ok) {
    throw new Error(`Tải model ONNX thất bại (HTTP ${resp.status})`);
  }
  const headerParams = resp.headers.get("X-MDX-Params");
  const total = Number(resp.headers.get("Content-Length") || 0);

  let bytes;
  if (resp.body && total > 0) {
    const reader = resp.body.getReader();
    const chunks = [];
    let loaded = 0;
    let lastEmit = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      const now = Date.now();
      if (now - lastEmit > 250 || loaded >= total) {
        lastEmit = now;
        const pct = Math.min(99, Math.round((loaded / total) * 100));
        const mbDone = (loaded / (1024 * 1024)).toFixed(1);
        const mbTot = (total / (1024 * 1024)).toFixed(1);
        onProgress({
          stage: "model",
          pct,
          message: `⬇️ Đang tải model AI (${mbDone}/${mbTot} MB — ${pct}%, lưu vĩnh viễn trên trình duyệt)...`,
        });
      }
    }
    bytes = new Uint8Array(loaded);
    let pos = 0;
    for (const c of chunks) {
      bytes.set(c, pos);
      pos += c.byteLength;
    }
  } else {
    const buf = await resp.arrayBuffer();
    bytes = new Uint8Array(buf);
  }

  if (cache && bytes.byteLength > 1_000_000) {
    try {
      const headers = new Headers({
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
      });
      if (headerParams) headers.set("X-MDX-Params", headerParams);
      await cache.put(modelUrl, new Response(bytes.buffer.slice(0), { status: 200, headers }));
    } catch (_) {}
  }

  return { bytes, headerParams };
}

async function getOrCreateSession(modelUrl, modelId, preferWebGPU, onProgress) {
  if (_cachedSession && _cachedModelId === modelId) {
    return { session: _cachedSession, provider: _cachedProvider, headerParams: null };
  }

  ensureOrtLoaded();
  const { bytes, headerParams } = await fetchModelBytesWithCache(modelUrl, modelId, onProgress);

  // Release previous model session before loading a different one
  if (_cachedSession && typeof _cachedSession.release === "function") {
    try { await _cachedSession.release(); } catch (_) {}
  }
  _cachedSession = null;
  _cachedModelId = "";
  _cachedProvider = "";

  const tryProviders = [];
  if (preferWebGPU && typeof navigator !== "undefined" && navigator.gpu) {
    tryProviders.push("webgpu");
  }
  tryProviders.push("wasm");

  let lastErr = null;
  for (const ep of tryProviders) {
    try {
      onProgress({
        stage: "init",
        pct: 5,
        message: ep === "webgpu"
          ? "🖥️ Đang khởi tạo AI trên GPU trình duyệt (WebGPU)..."
          : "🖥️ Đang khởi tạo AI trên CPU trình duyệt (WASM SIMD)...",
      });
      const session = await self.ort.InferenceSession.create(bytes, {
        executionProviders: [ep],
        graphOptimizationLevel: "all",
        enableCpuMemArena: true,
        enableMemPattern: true,
      });
      _cachedSession = session;
      _cachedModelId = modelId;
      _cachedProvider = ep;
      return { session, provider: ep, headerParams };
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`Không thể khởi tạo ONNX Runtime (${lastErr ? lastErr.message : "unknown"})`);
}

// ================= FULL MDX-NET DEMIX PIPELINE =================
async function runMdxSeparation(msg) {
  const { leftBuf, rightBuf, sampleRate, modelUrl, modelId, mdxParams, preferWebGPU } = msg;
  const origLeft = new Float32Array(leftBuf);
  const origRight = new Float32Array(rightBuf);
  const mixLen = origLeft.length;

  const postProg = (p) => self.postMessage({ type: "progress", ...p });

  const { session, provider, headerParams } = await getOrCreateSession(
    modelUrl,
    modelId,
    preferWebGPU !== false,
    postProg
  );

  let params = Object.assign(
    { n_fft: 5120, hop_length: 1024, dim_f: 2048, dim_t: 256, compensate: 1.065, primary_stem: "Instrumental" },
    mdxParams || {}
  );
  if (headerParams) {
    try {
      const parsed = JSON.parse(headerParams);
      if (parsed && parsed.n_fft) params = Object.assign(params, parsed);
    } catch (_) {}
  }

  const nFft = Number(params.n_fft);
  const hop = Number(params.hop_length || 1024);
  const dimF = Number(params.dim_f);
  const dimT = Number(params.dim_t || 256);
  const compensate = Number(params.compensate || 1.035);
  const primaryStem = String(params.primary_stem || "Instrumental").toLowerCase();

  // Normalize peak to 0.9 if exceeding 0.9 (matches spec_utils.normalize)
  let peak = 0;
  for (let i = 0; i < mixLen; i++) {
    const a = Math.abs(origLeft[i]);
    const b = Math.abs(origRight[i]);
    if (a > peak) peak = a;
    if (b > peak) peak = b;
  }
  const normScale = peak > 0.9 ? (0.9 / peak) : 1.0;
  const invNormScale = normScale > 0 ? (1.0 / normScale) : 1.0;

  const trim = nFft >> 1;
  const chunkSize = hop * (dimT - 1);
  const genSize = chunkSize - 2 * trim;
  const pad = genSize + trim - (mixLen % genSize);
  const totalLen = trim + mixLen + pad;

  const mixL = new Float32Array(totalLen);
  const mixR = new Float32Array(totalLen);
  for (let i = 0; i < mixLen; i++) {
    mixL[trim + i] = origLeft[i] * normScale;
    mixR[trim + i] = origRight[i] * normScale;
  }

  const overlap = Math.max(0.05, Math.min(0.5, Number(params.overlap) || 0.10));
  const step = Math.floor((1 - overlap) * chunkSize);
  const totalChunks = Math.ceil(totalLen / step);

  const resL = new Float32Array(totalLen);
  const resR = new Float32Array(totalLen);
  const divider = new Float32Array(totalLen);

  // Reusable per-chunk buffers
  const stft = new MdxSTFT(nFft, hop, dimF);
  const chunkInL = new Float32Array(chunkSize);
  const chunkInR = new Float32Array(chunkSize);
  const chunkOutL = new Float32Array(chunkSize);
  const chunkOutR = new Float32Array(chunkSize);
  const paddedBuf = new Float32Array(chunkSize + nFft);
  const accBuf = new Float64Array(chunkSize + nFft);
  const winAccBuf = new Float64Array(chunkSize + nFft);
  const specData = new Float32Array(4 * dimF * dimT);

  // Full chunk Hanning window (matches np.hanning(chunk_size_actual))
  const fullWin = new Float32Array(chunkSize);
  for (let i = 0; i < chunkSize; i++) {
    fullWin[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (chunkSize - 1)));
  }

  const inputName = (session.inputNames && session.inputNames[0]) || "input";
  const outputName = (session.outputNames && session.outputNames[0]) || "output";
  const providerLabel = provider === "webgpu" ? "WebGPU" : "WASM";

  const t0 = Date.now();
  let chunkIdx = 0;

  for (let start = 0; start < totalLen; start += step) {
    if (_cancelRequested) {
      self.postMessage({ type: "cancelled" });
      return;
    }
    chunkIdx++;
    const end = Math.min(start + chunkSize, totalLen);
    const actualLen = end - start;

    chunkInL.fill(0);
    chunkInR.fill(0);
    chunkInL.set(mixL.subarray(start, end), 0);
    chunkInR.set(mixR.subarray(start, end), 0);

    stft.forwardStereo(chunkInL, chunkInR, dimT, specData, paddedBuf);

    const inputTensor = new self.ort.Tensor("float32", specData, [1, 4, dimF, dimT]);
    const outputs = await session.run({ [inputName]: inputTensor });
    const outTensor = outputs[outputName];
    const predSpec = outTensor.data;

    stft.inverseStereo(predSpec, dimT, chunkSize, chunkOutL, chunkOutR, accBuf, winAccBuf);

    if (typeof outTensor.dispose === "function") outTensor.dispose();
    if (typeof inputTensor.dispose === "function") inputTensor.dispose();

    if (actualLen === chunkSize) {
      for (let i = 0; i < actualLen; i++) {
        const w = fullWin[i];
        resL[start + i] += chunkOutL[i] * w;
        resR[start + i] += chunkOutR[i] * w;
        divider[start + i] += w;
      }
    } else if (actualLen > 1) {
      const denom = actualLen - 1;
      for (let i = 0; i < actualLen; i++) {
        const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
        resL[start + i] += chunkOutL[i] * w;
        resR[start + i] += chunkOutR[i] * w;
        divider[start + i] += w;
      }
    }

    const elapsedSec = (Date.now() - t0) / 1000;
    const avgPerChunk = elapsedSec / chunkIdx;
    const etaSec = Math.max(0, Math.round(avgPerChunk * (totalChunks - chunkIdx)));
    const pct = Math.min(96, Math.round((chunkIdx / totalChunks) * 92) + 4);
    postProg({
      stage: "separate",
      provider: providerLabel,
      pct,
      chunk: chunkIdx,
      totalChunks,
      etaSeconds: etaSec,
      message: `🖥️ Trình duyệt AI (${providerLabel}) đang tách beat: ${pct}% (${chunkIdx}/${totalChunks})...`,
    });
    await _yieldTick(8);
  }

  // Normalize overlap-add and apply compensate scaling
  const primaryL = new Float32Array(mixLen);
  const primaryR = new Float32Array(mixLen);
  const finalScale = compensate * invNormScale;
  for (let i = 0; i < mixLen; i++) {
    const d = divider[trim + i];
    const factor = d > 1e-8 ? (finalScale / d) : 0;
    primaryL[i] = resL[trim + i] * factor;
    primaryR[i] = resR[trim + i] * factor;
  }

  let instL, instR, vocL, vocR;
  if (primaryStem === "vocals") {
    vocL = primaryL;
    vocR = primaryR;
    instL = new Float32Array(mixLen);
    instR = new Float32Array(mixLen);
    for (let i = 0; i < mixLen; i++) {
      instL[i] = origLeft[i] - vocL[i];
      instR[i] = origRight[i] - vocR[i];
    }
  } else {
    instL = primaryL;
    instR = primaryR;
    vocL = new Float32Array(mixLen);
    vocR = new Float32Array(mixLen);
    for (let i = 0; i < mixLen; i++) {
      vocL[i] = origLeft[i] - instL[i];
      vocR[i] = origRight[i] - instR[i];
    }
  }

  postProg({
    stage: "encode",
    provider: providerLabel,
    pct: 97,
    message: "📦 Đang đóng gói nhạc nền & giọng hát...",
  });

  const instWav = encodeWavStereo16(instL, instR, sampleRate);
  const vocWav = encodeWavMonoHalfRate16(vocL, vocR, sampleRate);

  self.postMessage(
    {
      type: "done",
      provider: providerLabel,
      elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
      instWav,
      vocWav,
    },
    [instWav, vocWav]
  );
}

// ================= LIGHTWEIGHT OPEN-UNMIX HQ (UMX-HQ) PIPELINE =================
// Chunked streaming implementation:
// - Uses WASM SIMD CPU (avoids WebGPU BiLSTM CPU<->GPU sync storms & compositor freezes).
// - Uses MixedRadixFFT.transform() (matches class API).
// - Fixed-size scratch buffers (~15MB RAM instead of ~800MB full-song STFT).
// - Yields to event loop between chunks & supports cooperative cancellation.
async function runUmxSeparation(msg) {
  const { leftBuf, rightBuf, sampleRate, modelUrl, modelId, skipVocalsWav } = msg;
  const origLeft = new Float32Array(leftBuf);
  const origRight = new Float32Array(rightBuf);
  const mixLen = origLeft.length;

  const postProg = (p) => self.postMessage({ type: "progress", ...p });
  // Force WASM SIMD CPU for UMX-HQ BiLSTM model (never WebGPU)
  const { session, provider } = await getOrCreateSession(
    modelUrl,
    modelId,
    false,
    postProg
  );

  if (_cancelRequested) {
    self.postMessage({ type: "cancelled" });
    return;
  }

  const nFft = 4096;
  const hop = 1024;
  const nBins = (nFft >> 1) + 1; // 2049
  const half = nFft >> 1; // 2048
  const fft = new MixedRadixFFT(nFft);

  // Periodic Hann window matching torch.hann_window(n_fft, periodic=True)
  const win = new Float64Array(nFft);
  const winSq = new Float64Array(nFft);
  for (let i = 0; i < nFft; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / nFft));
    win[i] = w;
    winSq[i] = w * w;
  }

  // Reflect-pad both channels by half on each end
  const totalPadLen = mixLen + nFft;
  const padL = new Float32Array(totalPadLen);
  const padR = new Float32Array(totalPadLen);
  padL.set(origLeft, half);
  padR.set(origRight, half);
  for (let i = 0; i < half; i++) {
    const srcL = Math.min(mixLen - 1, half - i);
    const srcR = Math.max(0, mixLen - 2 - i);
    padL[i] = origLeft[srcL];
    padR[i] = origRight[srcL];
    padL[half + mixLen + i] = origLeft[srcR];
    padR[half + mixLen + i] = origRight[srcR];
  }

  const totalFrames = Math.floor((totalPadLen - nFft) / hop) + 1;
  const chunkFrames = 192; // ~4.5s context for BiLSTM
  const overlapFrames = 48; // ~1.1s smooth overlap
  const stepFrames = chunkFrames - overlapFrames; // 144
  const chunkSamples = (chunkFrames - 1) * hop + nFft;
  const totalChunks = Math.max(1, Math.ceil(totalFrames / stepFrames));

  // Fixed-size reusable scratch buffers (~15MB total)
  const inRe = new Float64Array(nFft);
  const inIm = new Float64Array(nFft);
  const outRe = new Float64Array(nFft);
  const outIm = new Float64Array(nFft);
  const specReL = new Float32Array(nBins * chunkFrames);
  const specImL = new Float32Array(nBins * chunkFrames);
  const specReR = new Float32Array(nBins * chunkFrames);
  const specImR = new Float32Array(nBins * chunkFrames);
  const magBuf = new Float32Array(2 * nBins * chunkFrames);
  const chunkAccL = new Float64Array(chunkSamples);
  const chunkAccR = new Float64Array(chunkSamples);
  const chunkWinAcc = new Float64Array(chunkSamples);

  // Output vocal accumulators (length = mixLen)
  const vocL = new Float32Array(mixLen);
  const vocR = new Float32Array(mixLen);
  const outWeight = new Float32Array(mixLen);

  const inputName = (session.inputNames && session.inputNames[0]) || "magnitude";
  const outputName = (session.outputNames && session.outputNames[0]) || "vocals_magnitude";
  const providerLabel = provider === "webgpu" ? "WebGPU" : "WASM CPU";

  const t0 = Date.now();
  let chunkIdx = 0;

  for (let startFrame = 0; startFrame < totalFrames; startFrame += stepFrames) {
    if (_cancelRequested) {
      self.postMessage({ type: "cancelled" });
      return;
    }
    chunkIdx++;
    const endFrame = Math.min(startFrame + chunkFrames, totalFrames);
    const fLen = endFrame - startFrame;
    const isFirstChunk = startFrame === 0;
    const isLastChunk = endFrame >= totalFrames;

    // 1) Forward STFT for this chunk only
    for (let ch = 0; ch < 2; ch++) {
      const src = ch === 0 ? padL : padR;
      const dstRe = ch === 0 ? specReL : specReR;
      const dstIm = ch === 0 ? specImL : specImR;
      const chMagOff = ch * nBins * fLen;
      for (let f = 0; f < fLen; f++) {
        const off = (startFrame + f) * hop;
        for (let i = 0; i < nFft; i++) {
          inRe[i] = src[off + i] * win[i];
          inIm[i] = 0;
        }
        fft.transform(inRe, inIm, outRe, outIm, false);
        for (let b = 0; b < nBins; b++) {
          const idx = b * fLen + f;
          const re = outRe[b];
          const im = outIm[b];
          dstRe[idx] = re;
          dstIm[idx] = im;
          magBuf[chMagOff + idx] = Math.hypot(re, im);
        }
      }
    }

    // 2) Run UMX-HQ ONNX inference
    const neededLen = 2 * nBins * fLen;
    const magSlice = fLen === chunkFrames ? magBuf : magBuf.subarray(0, neededLen);
    const inputTensor = new self.ort.Tensor("float32", magSlice, [1, 2, nBins, fLen]);
    let outputs;
    try {
      outputs = await session.run({ [inputName]: inputTensor });
    } finally {
      if (typeof inputTensor.dispose === "function") inputTensor.dispose();
    }

    if (_cancelRequested) {
      const ot = outputs && outputs[outputName];
      if (ot && typeof ot.dispose === "function") ot.dispose();
      self.postMessage({ type: "cancelled" });
      return;
    }

    const outTensor = outputs[outputName];
    const predMag = outTensor.data;

    // 3) Apply ratio mask & inverse STFT into chunk overlap buffer
    const curSamples = (fLen - 1) * hop + nFft;
    chunkAccL.fill(0, 0, curSamples);
    chunkAccR.fill(0, 0, curSamples);
    chunkWinAcc.fill(0, 0, curSamples);

    for (let f = 0; f < fLen; f++) {
      const off = f * hop;
      for (let i = 0; i < nFft; i++) {
        chunkWinAcc[off + i] += winSq[i];
      }
    }

    try {
      for (let ch = 0; ch < 2; ch++) {
        const reArr = ch === 0 ? specReL : specReR;
        const imArr = ch === 0 ? specImL : specImR;
        const chOff = ch * nBins * fLen;
        const acc = ch === 0 ? chunkAccL : chunkAccR;

        for (let f = 0; f < fLen; f++) {
          for (let b = 0; b < nBins; b++) {
            const idx = b * fLen + f;
            const m = magBuf[chOff + idx];
            const p = predMag[chOff + idx];
            const ratio = p > 0 ? Math.max(0, Math.min(1, p / (m + 1e-10))) : 0;
            const vre = reArr[idx] * ratio;
            const vim = imArr[idx] * ratio;
            inRe[b] = vre;
            inIm[b] = vim;
            if (b > 0 && b < nBins - 1) {
              inRe[nFft - b] = vre;
              inIm[nFft - b] = -vim;
            }
          }
          fft.transform(inRe, inIm, outRe, outIm, true);
          const off = f * hop;
          for (let i = 0; i < nFft; i++) {
            acc[off + i] += outRe[i] * win[i];
          }
        }
      }
    } finally {
      if (typeof outTensor.dispose === "function") outTensor.dispose();
    }

    // 4) Normalize chunk & overlap-add into output vocal arrays
    const padStartSample = startFrame * hop;
    const validStart = Math.max(half, padStartSample);
    const validEnd = Math.min(half + mixLen, padStartSample + curSamples);
    const fadeLen = Math.min(curSamples >> 1, overlapFrames * hop);

    for (let p = validStart; p < validEnd; p++) {
      const localIdx = p - padStartSample;
      const outIdx = p - half;
      const d = chunkWinAcc[localIdx];
      if (d <= 1e-8) continue;

      let env = 1.0;
      if (!isFirstChunk && localIdx < fadeLen) {
        env = 0.5 * (1 - Math.cos((Math.PI * localIdx) / fadeLen));
      } else if (!isLastChunk && localIdx >= curSamples - fadeLen) {
        const distFromEnd = curSamples - 1 - localIdx;
        env = 0.5 * (1 - Math.cos((Math.PI * distFromEnd) / fadeLen));
      }

      vocL[outIdx] += (chunkAccL[localIdx] / d) * env;
      vocR[outIdx] += (chunkAccR[localIdx] / d) * env;
      outWeight[outIdx] += env;
    }

    const pct = Math.min(96, Math.round((chunkIdx / totalChunks) * 90) + 5);
    const elapsedSec = (Date.now() - t0) / 1000;
    const etaSec = Math.max(0, Math.round((elapsedSec / chunkIdx) * (totalChunks - chunkIdx)));
    postProg({
      stage: "separate",
      provider: providerLabel,
      pct,
      chunk: chunkIdx,
      totalChunks,
      etaSeconds: etaSec,
      message: `⚡ Open-Unmix HQ (${providerLabel}) đang tách: ${pct}% (${chunkIdx}/${totalChunks})...`,
    });

    // Yield to browser event loop so UI, audio playback & OS never freeze
    await _yieldTick(16);
  }

  if (_cancelRequested) {
    self.postMessage({ type: "cancelled" });
    return;
  }

  // Finalize vocals & compute instrumental = mix - vocals
  const instL = new Float32Array(mixLen);
  const instR = new Float32Array(mixLen);
  for (let i = 0; i < mixLen; i++) {
    const w = outWeight[i] > 1e-8 ? outWeight[i] : 1.0;
    const vL = Math.max(-1, Math.min(1, vocL[i] / w));
    const vR = Math.max(-1, Math.min(1, vocR[i] / w));
    vocL[i] = vL;
    vocR[i] = vR;
    instL[i] = Math.max(-1, Math.min(1, origLeft[i] - vL));
    instR[i] = Math.max(-1, Math.min(1, origRight[i] - vR));
  }

  postProg({
    stage: "encode",
    provider: providerLabel,
    pct: 97,
    message: skipVocalsWav ? "📦 Đang đóng gói nhạc nền…" : "📦 Đang đóng gói nhạc nền & giọng hát…",
  });
  const instWav = encodeWavStereo16(instL, instR, sampleRate);
  if (skipVocalsWav) {
    self.postMessage(
      {
        type: "done",
        provider: providerLabel,
        elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
        instWav,
        vocWav: null,
      },
      [instWav]
    );
  } else {
    const vocWav = encodeWavMonoHalfRate16(vocL, vocR, sampleRate);
    self.postMessage(
      {
        type: "done",
        provider: providerLabel,
        elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
        instWav,
        vocWav,
      },
      [instWav, vocWav]
    );
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.type === "cancel") {
    _cancelRequested = true;
    return;
  }
  if (msg.type === "separate") {
    _cancelRequested = false;
    try {
      const arch = msg.mdxParams && msg.mdxParams.arch;
      if (arch === "umxhq" || msg.modelId === "umxhq_vocals.onnx") {
        await runUmxSeparation(msg);
      } else {
        await runMdxSeparation(msg);
      }
    } catch (err) {
      if (_cancelRequested) {
        self.postMessage({ type: "cancelled" });
      } else {
        self.postMessage({
          type: "error",
          message: err && err.message ? err.message : String(err),
        });
      }
    }
  }
};
