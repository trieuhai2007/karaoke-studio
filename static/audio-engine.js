/* Karaoke Studio — Sample-Accurate Dual-Stem AudioBufferSourceNode Engine
 * Uses ONE shared AudioContext + decodeAudioData() so instrumental & guide/vocal
 * ALWAYS start at the exact same hardware timestamp (0.000ms drift forever on
 * WKWebView, Safari, WebView2, Chrome, and Edge — zero AVFoundation seek stalls,
 * zero MediaElementAudioSourceNode ring-buffer speed-up!).
 * Automatically falls back to native <audio> if fetch/decode fails.
 */
(function () {
  "use strict";

  const START_LOOKAHEAD_SEC = 0.018;

  let _ctx = null;
  let _instGain = null;
  let _guideGain = null;
  let _analyser = null;
  let _freqData = null;
  let _pitchNode = null;
  let _pitchLoading = null;
  let _pitchRouted = false;
  let _pitchRatio = 1.0;

  let _instBuf = null;
  let _guideBuf = null;
  let _instSrc = null;
  let _guideSrc = null;

  let _active = false;
  let _playing = false;
  let _ended = false;
  let _loadToken = 0;
  let _playGen = 0;
  let _abortCtrl = null;

  let _startCtxTime = 0;
  let _offsetSec = 0;
  let _durationSec = 0;
  let _rate = 1.0;
  let _mainVol = 1.0;
  let _guideVol = 0.0;
  let _hasGuide = false;

  let _timeUpdateTimer = null;
  let _callbacks = {
    onPlay: null,
    onPause: null,
    onSeeked: null,
    onTimeUpdate: null,
    onEnded: null,
  };

  function _ensureContext() {
    if (_ctx) return _ctx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    _ctx = new Ctx();
    _instGain = _ctx.createGain();
    _guideGain = _ctx.createGain();
    _analyser = _ctx.createAnalyser();
    _analyser.fftSize = 128;
    _freqData = new Uint8Array(_analyser.frequencyBinCount);
    _instGain.connect(_analyser);
    _guideGain.connect(_analyser);
    _analyser.connect(_ctx.destination);
    _pitchRouted = false;
    return _ctx;
  }

  function _updateRouting(force = false) {
    if (!_ctx || !_instGain || !_guideGain || !_analyser) return;
    const needPitch = Boolean(_pitchNode && Math.abs(_pitchRatio - 1.0) > 0.0005);
    if (!force && needPitch === _pitchRouted) return;
    try { _instGain.disconnect(); } catch (_) {}
    try { _guideGain.disconnect(); } catch (_) {}
    const dest = needPitch ? _pitchNode : _analyser;
    _instGain.connect(dest);
    _guideGain.connect(dest);
    _pitchRouted = needPitch;
  }

  function _ensurePitchWorklet() {
    if (_pitchNode || _pitchLoading || !_ctx || !_ctx.audioWorklet) return;
    _pitchLoading = _ctx.audioWorklet
      .addModule("/static/pitch-worklet.js")
      .then(() => {
        if (!_ctx) return;
        _pitchNode = new AudioWorkletNode(_ctx, "pitch-shift-processor", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        _pitchNode.connect(_analyser);
        const param = _pitchNode.parameters.get("pitchRatio");
        if (param) param.setValueAtTime(_pitchRatio, _ctx.currentTime);
        _updateRouting(true);
      })
      .catch((err) => {
        console.warn("[AudioEngine PitchWorklet fallback]", err);
      })
      .finally(() => {
        _pitchLoading = null;
      });
  }

  function _stopNodes() {
    _playGen += 1;
    if (_instSrc) {
      try { _instSrc.onended = null; _instSrc.stop(0); _instSrc.disconnect(); } catch (_) {}
      _instSrc = null;
    }
    if (_guideSrc) {
      try { _guideSrc.onended = null; _guideSrc.stop(0); _guideSrc.disconnect(); } catch (_) {}
      _guideSrc = null;
    }
  }

  function _stopTimer() {
    if (_timeUpdateTimer) {
      clearInterval(_timeUpdateTimer);
      _timeUpdateTimer = null;
    }
  }

  function _startTimer() {
    _stopTimer();
    _timeUpdateTimer = setInterval(() => {
      if (_active && _playing && typeof _callbacks.onTimeUpdate === "function") {
        _callbacks.onTimeUpdate();
      }
    }, 200);
  }

  function _computeCurrentTime() {
    if (!_active || !_ctx) return _offsetSec;
    if (!_playing) return Math.max(0, Math.min(_durationSec || 0, _offsetSec));
    const elapsed = Math.max(0, _ctx.currentTime - _startCtxTime) * _rate;
    const raw = _offsetSec + elapsed;
    return _durationSec > 0 ? Math.min(_durationSec, raw) : raw;
  }

  function _startNodesAt(offsetSec) {
    if (!_ctx || !_instBuf) return;
    _stopNodes();
    const clamped = Math.max(0, Math.min(Math.max(0, _durationSec - 0.01), Number(offsetSec) || 0));
    const when = _ctx.currentTime + START_LOOKAHEAD_SEC;
    const gen = _playGen;

    const iSrc = _ctx.createBufferSource();
    iSrc.buffer = _instBuf;
    iSrc.playbackRate.value = _rate;
    iSrc.connect(_instGain);

    let gSrc = null;
    if (_guideBuf && clamped < _guideBuf.duration - 0.01) {
      gSrc = _ctx.createBufferSource();
      gSrc.buffer = _guideBuf;
      gSrc.playbackRate.value = _rate;
      gSrc.connect(_guideGain);
    }

    _instSrc = iSrc;
    _guideSrc = gSrc;
    _offsetSec = clamped;
    _startCtxTime = when;
    _ended = false;
    _playing = true;

    _instGain.gain.setValueAtTime(_mainVol, _ctx.currentTime);
    _guideGain.gain.setValueAtTime(_guideBuf ? _guideVol : 0, _ctx.currentTime);

    iSrc.onended = () => {
      if (gen !== _playGen || !_active || !_playing) return;
      _stopNodes();
      _playing = false;
      _ended = true;
      _offsetSec = _durationSec;
      _stopTimer();
      if (typeof _callbacks.onEnded === "function") _callbacks.onEnded();
    };

    // Sample-accurate simultaneous start for both stems!
    iSrc.start(when, clamped);
    if (gSrc) gSrc.start(when, clamped);
    if (_ctx.state === "suspended") {
      _ctx.resume().catch(() => {});
    }
    _startTimer();
  }

  async function _decodeUrl(ctx, url, signal) {
    const resp = await fetch(url, { signal, credentials: "same-origin" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const ab = await resp.arrayBuffer();
    if (signal.aborted) throw new Error("aborted");
    return await ctx.decodeAudioData(ab);
  }

  const engine = {
    configure(cbs) {
      _callbacks = { ..._callbacks, ...(cbs || {}) };
    },

    isSupported() {
      return Boolean(window.AudioContext || window.webkitAudioContext);
    },

    isActive() {
      return _active;
    },

    hasGuide() {
      return Boolean(_active && _hasGuide && _guideBuf);
    },

    getContext() {
      return _ctx;
    },

    getAnalyser() {
      return _analyser;
    },

    getFreqData() {
      return _freqData;
    },

    getCurrentTime() {
      return _computeCurrentTime();
    },

    getDuration() {
      return _durationSec;
    },

    isPaused() {
      return !_playing;
    },

    isEnded() {
      return _ended;
    },

    getPlaybackRate() {
      return _rate;
    },

    async loadAndPlay({ instUrl, guideUrl, rate = 1.0, mainVol = 1.0, guideVol = 0.0, pitchRatio = 1.0 }) {
      const token = ++_loadToken;
      this.unload();

      const ctx = _ensureContext();
      if (!ctx) return { ok: false, reason: "no_context" };
      if (!instUrl) return { ok: false, reason: "no_inst_url" };

      _rate = Math.max(0.5, Math.min(2.0, Number(rate) || 1.0));
      _mainVol = Math.max(0, Math.min(1, Number(mainVol) || 0));
      _guideVol = Math.max(0, Math.min(1, Number(guideVol) || 0));
      _pitchRatio = Math.max(0.5, Math.min(2.0, Number(pitchRatio) || 1.0));
      if (Math.abs(_pitchRatio - 1.0) > 0.0005) {
        _ensurePitchWorklet();
      }
      _updateRouting(false);

      const ctrl = new AbortController();
      _abortCtrl = ctrl;

      try {
        const instPromise = _decodeUrl(ctx, instUrl, ctrl.signal);
        const guidePromise = guideUrl
          ? _decodeUrl(ctx, guideUrl, ctrl.signal).catch(() => null)
          : Promise.resolve(null);
        const [instBuf, guideBuf] = await Promise.all([instPromise, guidePromise]);
        if (token !== _loadToken || ctrl.signal.aborted) {
          return { ok: false, reason: "cancelled" };
        }
        if (!instBuf || !instBuf.duration) {
          return { ok: false, reason: "empty_buffer" };
        }
        _instBuf = instBuf;
        _guideBuf = guideBuf;
        _hasGuide = Boolean(guideBuf);
        _durationSec = instBuf.duration;
        _offsetSec = 0;
        _active = true;
        _ended = false;
        _startNodesAt(0);
        if (typeof _callbacks.onPlay === "function") _callbacks.onPlay();
        if (typeof _callbacks.onTimeUpdate === "function") _callbacks.onTimeUpdate();
        return { ok: true, duration: _durationSec, hasGuide: _hasGuide };
      } catch (err) {
        if (token !== _loadToken || ctrl.signal.aborted) {
          return { ok: false, reason: "cancelled" };
        }
        console.warn("[KaraokeAudioEngine fallback to <audio>]", err);
        this.unload();
        return { ok: false, reason: String(err?.message || err) };
      }
    },

    play() {
      if (!_active || !_ctx || !_instBuf) return false;
      if (_playing) return true;
      const resumeAt = _ended ? 0 : _offsetSec;
      _startNodesAt(resumeAt);
      if (typeof _callbacks.onPlay === "function") _callbacks.onPlay();
      return true;
    },

    pause() {
      if (!_active) return false;
      if (!_playing) return true;
      _offsetSec = _computeCurrentTime();
      _stopNodes();
      _playing = false;
      _stopTimer();
      if (typeof _callbacks.onPause === "function") _callbacks.onPause();
      return true;
    },

    seek(targetSec) {
      if (!_active || !_instBuf) return false;
      const next = Math.max(0, Math.min(Math.max(0, _durationSec - 0.01), Number(targetSec) || 0));
      _offsetSec = next;
      _ended = false;
      if (_playing) {
        _startNodesAt(next);
      }
      if (typeof _callbacks.onSeeked === "function") _callbacks.onSeeked();
      if (typeof _callbacks.onTimeUpdate === "function") _callbacks.onTimeUpdate();
      return true;
    },

    setMix(mainVol, guideVol) {
      _mainVol = Math.max(0, Math.min(1, Number(mainVol) || 0));
      _guideVol = Math.max(0, Math.min(1, Number(guideVol) || 0));
      if (_ctx && _instGain && _guideGain && _active) {
        const now = _ctx.currentTime;
        _instGain.gain.setTargetAtTime(_mainVol, now, 0.015);
        _guideGain.gain.setTargetAtTime(_guideBuf ? _guideVol : 0, now, 0.015);
      }
    },

    setRate(rate) {
      const nextRate = Math.max(0.5, Math.min(2.0, Number(rate) || 1.0));
      if (Math.abs(nextRate - _rate) < 0.0005) return;
      if (_active && _playing && _ctx) {
        // Rebase clock BEFORE changing playbackRate so currentTime stays continuous!
        _offsetSec = _computeCurrentTime();
        _startCtxTime = _ctx.currentTime;
        if (_instSrc) _instSrc.playbackRate.setValueAtTime(nextRate, _ctx.currentTime);
        if (_guideSrc) _guideSrc.playbackRate.setValueAtTime(nextRate, _ctx.currentTime);
      }
      _rate = nextRate;
    },

    setPitchRatio(ratio) {
      _pitchRatio = Math.max(0.5, Math.min(2.0, Number(ratio) || 1.0));
      if (!_ctx) return;
      if (Math.abs(_pitchRatio - 1.0) > 0.0005 && !_pitchNode) {
        _ensurePitchWorklet();
      }
      if (_pitchNode) {
        const param = _pitchNode.parameters.get("pitchRatio");
        if (param) param.setValueAtTime(_pitchRatio, _ctx.currentTime);
      }
      _updateRouting(false);
    },

    unload() {
      if (_abortCtrl) {
        try { _abortCtrl.abort(); } catch (_) {}
        _abortCtrl = null;
      }
      _stopNodes();
      _stopTimer();
      _active = false;
      _playing = false;
      _ended = false;
      _hasGuide = false;
      _instBuf = null;
      _guideBuf = null;
      _offsetSec = 0;
      _durationSec = 0;
    },
  };

  window.KaraokeAudioEngine = engine;
})();
