/* ============================================================================
 * Karaoke Studio — QR Remote Mic Scoring (Solo & Multi-Singer Leaderboard)
 * Classic script (loaded after party-visuals.js, before i18n.js)
 * ============================================================================ */

// ================= 1. HOST TV / PC LIVE SCOREBOARD & SUMMARY/PODIUM =================
const HostScoreboard = (() => {
  const _scores = new Map(); // key = guest_id || sender
  let _currentVid = "";
  let _summaryOpen = false;
  let _lastRankOrder = "";
  let _countUpRaf = 0;
  let _autoSkipTimer = 0;
  let _autoSkipInterval = 0;
  let _autoSkipRemaining = 0;

  function _clearAutoSkip() {
    if (_autoSkipTimer) {
      clearTimeout(_autoSkipTimer);
      _autoSkipTimer = 0;
    }
    if (_autoSkipInterval) {
      clearInterval(_autoSkipInterval);
      _autoSkipInterval = 0;
    }
    _autoSkipRemaining = 0;
  }

  function _updateAutoSkipBtnLabel() {
    const btn = document.getElementById("ssum-next-btn");
    if (!btn) return;
    btn.textContent = _autoSkipRemaining > 0
      ? `Bài tiếp theo (${_autoSkipRemaining}s)`
      : "Bài tiếp theo";
  }

  function _startAutoSkipCountdown(seconds = 5) {
    _clearAutoSkip();
    if (!_summaryOpen) return;
    _autoSkipRemaining = seconds;
    _updateAutoSkipBtnLabel();
    _autoSkipInterval = setInterval(() => {
      if (!_summaryOpen) {
        _clearAutoSkip();
        return;
      }
      _autoSkipRemaining -= 1;
      if (_autoSkipRemaining <= 0) {
        _clearAutoSkip();
        continueNext();
        return;
      }
      _updateAutoSkipBtnLabel();
    }, 1000);
  }

  function _rankInfo(score) {
    if (score >= 90) return { grade: "S", cls: "rank-s", msg: "Xuất sắc!" };
    if (score >= 80) return { grade: "A", cls: "rank-a", msg: "Rất hay!" };
    if (score >= 68) return { grade: "B", cls: "rank-b", msg: "Khá tốt, cố thêm chút nữa nhé." };
    return { grade: "C", cls: "rank-c", msg: "Cố gắng hơn ở bài sau nhé." };
  }

  function _getSortedEntries() {
    const arr = Array.from(_scores.values()).filter(e => e && (e.active || e.finished || e.score > 0));
    arr.sort((a, b) => (b.score - a.score) || (b.max_combo - a.max_combo) || (a.name.localeCompare(b.name)));
    return arr;
  }

  function onSongStarted(song) {
    _scores.clear();
    _lastRankOrder = "";
    _currentVid = song?.video_id || "";
    hideSummary();
    _renderHud();
  }

  function onSongEnded() {
    const entries = _getSortedEntries();
    if (!entries.length) return false;
    showSummary(entries);
    return true;
  }

  function onScoreUpdate(cmd) {
    if (!cmd) return;
    const p = cmd.payload || {};
    const sender = String(cmd.sender || "Khách").trim().slice(0, 24) || "Khách";
    const key = String(p.guest_id || sender).trim().slice(0, 32) || sender;
    if (!_currentVid || (p.video_id && p.video_id !== _currentVid)) return;

    const prev = _scores.get(key) || { score: 0, combo: 0, max_combo: 0 };
    const isActive = Boolean(p.active) && !Boolean(p.finished);
    const entry = {
      key,
      name: sender,
      score: Math.max(0, Math.min(100, Number(p.score) || 0)),
      combo: Math.max(0, Math.min(999, Number(p.combo) || 0)),
      max_combo: Math.max(prev.max_combo || 0, Number(p.max_combo) || 0),
      perfect_pct: Math.max(0, Math.min(100, Number(p.perfect_pct) || 0)),
      good_pct: Math.max(0, Math.min(100, Number(p.good_pct) || 0)),
      last_grade: String(p.last_grade || "").toUpperCase(),
      active: isActive,
      finished: Boolean(p.finished),
      updatedAt: Date.now(),
      _justChanged: prev.last_grade !== String(p.last_grade || "").toUpperCase(),
    };
    _scores.set(key, entry);
    _renderHud();
    if (_summaryOpen) {
      // If a guest finishes slightly after song end, smoothly refresh summary
      _renderSummaryContent(_getSortedEntries(), false);
    }
  }

  function _gradeClass(g) {
    if (g === "PERFECT") return "g-perfect";
    if (g === "GOOD") return "g-good";
    if (g === "OK") return "g-ok";
    return "";
  }

  function _renderHud() {
    const hud = document.getElementById("host-score-hud");
    if (!hud) return;
    if (_summaryOpen || typeof currentSong === "undefined" || !currentSong) {
      hud.classList.remove("visible");
      return;
    }
    // Only show actively singing mics — hides immediately when a guest turns off their mic
    const entries = _getSortedEntries().filter(e => e.active);
    if (!entries.length) {
      hud.classList.remove("visible");
      return;
    }

    const esc = typeof escapeHtml === "function" ? escapeHtml : (s) => s;
    const rankSig = entries.map(e => e.key).join("|");
    const rankChanged = _lastRankOrder && _lastRankOrder !== rankSig;
    _lastRankOrder = rankSig;

    // During singing, hide numeric scores to build anticipation — show live PERFECT / GOOD / OK + Combo only!
    if (entries.length === 1) {
      const e = entries[0];
      const gradeLabel = e.last_grade && e.last_grade !== "MISS" ? e.last_grade : "ĐANG HÁT";
      const gradeCls = e.last_grade && e.last_grade !== "MISS" ? _gradeClass(e.last_grade) : "";
      const comboHtml = e.combo >= 2 ? `<span class="sh-combo">x${e.combo}</span>` : "";
      hud.className = `host-score-hud visible solo${rankChanged ? " rank-pop" : ""}`;
      hud.innerHTML = `
        <div class="sh-solo-row">
          <span class="sh-mic-dot"></span>
          <span class="sh-name">${esc(e.name)}</span>
          <span class="sh-grade ${gradeCls}">${esc(gradeLabel)}</span>
          ${comboHtml}
        </div>
      `;
    } else {
      const top = entries.slice(0, 5);
      hud.className = `host-score-hud visible group${rankChanged ? " rank-pop" : ""}`;
      hud.innerHTML = `
        <div class="sh-group-head">ĐANG HÁT • ${entries.length} NGƯỜI</div>
        <div class="sh-group-list">
          ${top.map((e) => {
            const gradeLabel = e.last_grade && e.last_grade !== "MISS" ? e.last_grade : "SINGING";
            const gradeCls = e.last_grade && e.last_grade !== "MISS" ? _gradeClass(e.last_grade) : "";
            const comboHtml = e.combo >= 2 ? `<span class="sh-combo">x${e.combo}</span>` : "";
            return `
            <div class="sh-group-item">
              <div class="sh-gi-top">
                <span class="sh-mic-dot"></span>
                <span class="sh-name">${esc(e.name)}</span>
                <span class="sh-grade mini ${gradeCls}">${esc(gradeLabel)}</span>
                ${comboHtml}
              </div>
            </div>`;
          }).join("")}
        </div>
      `;
    }
  }

  let _buildupTimer = null;
  let _rankTimer = null;

  function _animateCountUp(el, targetScore, startFrom = 0, dur = 1050, onDone = null) {
    if (!el) {
      if (onDone) onDone();
      return;
    }
    if (_countUpRaf) cancelAnimationFrame(_countUpRaf);
    const startMs = performance.now();
    const span = targetScore - startFrom;
    const step = (now) => {
      const p = Math.min(1, (now - startMs) / dur);
      // Smooth exponential deceleration like Apple Fitness ring reveal
      const eased = 1 - Math.pow(1 - p, 4);
      el.textContent = String(Math.round(startFrom + span * eased));
      if (p < 1) {
        _countUpRaf = requestAnimationFrame(step);
      } else {
        el.textContent = String(targetScore);
        if (onDone) onDone();
      }
    };
    _countUpRaf = requestAnimationFrame(step);
  }

  function _animateMiniCount(el, target, delayMs = 0, dur = 750) {
    if (!el) return;
    const run = () => {
      const startFrom = Math.max(0, Math.min(50, target - 28));
      const t0 = performance.now();
      const tick = (now) => {
        const p = Math.min(1, (now - t0) / dur);
        const eased = 1 - Math.pow(1 - p, 3);
        el.textContent = String(Math.round(startFrom + (target - startFrom) * eased));
        if (p < 1) requestAnimationFrame(tick);
        else el.textContent = String(target);
      };
      requestAnimationFrame(tick);
    };
    if (delayMs > 0) setTimeout(run, delayMs);
    else run();
  }

  function _renderBuildup() {
    const card = document.getElementById("score-summary-card");
    if (!card) return;
    card.className = "ssum-card buildup";
    card.innerHTML = `
      <div class="ssum-buildup">
        <div class="ssum-spinner-ring"></div>
        <div class="ssum-buildup-txt">Đang tổng kết điểm...</div>
        <div class="ssum-sweep-track"><div class="ssum-sweep-bar"></div></div>
      </div>
    `;
  }

  function _renderSummaryContent(entries, animate = true) {
    const card = document.getElementById("score-summary-card");
    if (!card || !entries.length) return;
    const esc = typeof escapeHtml === "function" ? escapeHtml : (s) => s;
    const songLine = (typeof currentSong !== "undefined" && currentSong)
      ? `${currentSong.title || ""}${currentSong.artist ? ` • ${currentSong.artist}` : ""}`
      : "";

    if (entries.length === 1) {
      const e = entries[0];
      const rk = _rankInfo(e.score);
      const startNum = animate ? Math.max(0, Math.min(50, e.score - 32)) : e.score;
      card.className = "ssum-card solo";
      card.innerHTML = `
        <div class="ssum-badge ssum-reveal-item" style="animation-delay:0.04s">KẾT QUẢ — ${esc(e.name.toUpperCase())}</div>
        <div class="ssum-hero">
          <div class="ssum-score-wrap">
            <span id="ssum-solo-num" class="ssum-score-num">${startNum}</span>
            <span class="ssum-score-denom">/ 100</span>
          </div>
          <div class="ssum-rank-wrap">
            <div id="ssum-rank-burst" class="ssum-rank-burst"></div>
            <div id="ssum-rank-badge" class="ssum-rank-badge ${rk.cls} ${animate ? "is-waiting" : ""}">${rk.grade}</div>
          </div>
        </div>
        <div class="ssum-song ssum-reveal-item" style="animation-delay:0.16s">${esc(songLine)}</div>
        <div class="ssum-stats-row">
          <div class="ssum-stat good ssum-reveal-item" style="animation-delay:0.28s"><small>PERFECT</small><strong>${e.perfect_pct}%</strong></div>
          <div class="ssum-stat mid ssum-reveal-item" style="animation-delay:0.38s"><small>GOOD</small><strong>${e.good_pct}%</strong></div>
          <div class="ssum-stat combo ssum-reveal-item" style="animation-delay:0.48s"><small>MAX COMBO</small><strong>x${e.max_combo}</strong></div>
        </div>
        <div class="ssum-tagline ssum-reveal-item" style="animation-delay:0.62s">${esc(rk.msg)}</div>
        <div class="ssum-actions ssum-reveal-item" style="animation-delay:0.74s">
          <button type="button" id="ssum-next-btn" class="primary" onclick="HostScoreboard.continueNext()">Bài tiếp theo</button>
          <button type="button" onclick="HostScoreboard.replaySong()">Hát lại</button>
        </div>
      `;
      if (_autoSkipInterval) {
        _updateAutoSkipBtnLabel();
      } else if (!animate) {
        _startAutoSkipCountdown(5);
      }
      if (animate) {
        _animateCountUp(document.getElementById("ssum-solo-num"), e.score, startNum, 1020, () => {
          document.getElementById("ssum-rank-badge")?.classList.remove("is-waiting");
          document.getElementById("ssum-rank-badge")?.classList.add("slam-in");
          document.getElementById("ssum-rank-burst")?.classList.add("burst-go");
          if (!_autoSkipInterval) _startAutoSkipCountdown(5);
          if (e.score >= 90 && window.PartyMode) {
            for (let i = 0; i < 6; i++) {
              setTimeout(() => window.PartyMode.spawnReaction({ emoji: i % 2 === 0 ? "🎉" : "🏆" }), i * 160);
            }
          }
        });
      }
    } else {
      const p1 = entries[0];
      const p2 = entries[1];
      const p3 = entries[2];
      const rest = entries.slice(3, 8);
      const bestCombo = entries.reduce((best, x) => (x.max_combo > best.max_combo ? x : best), entries[0]);
      const avg = Math.round(entries.reduce((s, x) => s + x.score, 0) / entries.length);

      const podSlot = (item, place, label) => {
        if (!item) return `<div class="pod-slot empty"></div>`;
        const rk = _rankInfo(item.score);
        const init = (item.name || "K").charAt(0).toUpperCase();
        return `
          <div class="pod-slot p-${place}">
            ${place === 1 ? `<div class="pod-crown">👑</div>` : ""}
            <div class="pod-avatar">${esc(init)}</div>
            <div class="pod-name">${esc(item.name)}</div>
            <div id="pod-score-${place}" class="pod-score">${animate ? Math.max(0, item.score - 28) : item.score}</div>
            <div class="pod-rank ${rk.cls}">${rk.grade}</div>
            <div class="pod-base">${label}</div>
          </div>
        `;
      };

      card.className = "ssum-card group";
      card.innerHTML = `
        <div class="ssum-badge ssum-reveal-item" style="animation-delay:0.05s">BẢNG XẾP HẠNG PHÒNG HÁT</div>
        <div class="ssum-song ssum-reveal-item" style="animation-delay:0.12s">${esc(songLine)} • ${entries.length} người tham gia</div>
        <div class="pod-grid">
          ${podSlot(p2, 2, "#2")}
          ${podSlot(p1, 1, "#1")}
          ${podSlot(p3, 3, "#3")}
        </div>
        ${rest.length ? `
          <div class="pod-rest ssum-reveal-item" style="animation-delay:1.25s">
            ${rest.map((r, i) => `
              <div class="pod-rest-row">
                <span>#${i + 4}</span>
                <strong>${esc(r.name)}</strong>
                <span>${r.score} (${_rankInfo(r.score).grade})</span>
              </div>
            `).join("")}
          </div>
        ` : ""}
        <div class="ssum-highlight ssum-reveal-item" style="animation-delay:1.4s">
          Chuỗi đúng cao nhất: <strong>${esc(bestCombo.name)} (x${bestCombo.max_combo})</strong>
          &nbsp;•&nbsp;
          Điểm trung bình: <strong>${avg}%</strong>
        </div>
        <div class="ssum-actions ssum-reveal-item" style="animation-delay:1.55s">
          <button type="button" id="ssum-next-btn" class="primary" onclick="HostScoreboard.continueNext()">Bài tiếp theo</button>
          <button type="button" onclick="HostScoreboard.replaySong()">Hát lại</button>
        </div>
      `;
      if (_autoSkipInterval) {
        _updateAutoSkipBtnLabel();
      } else if (!animate) {
        _startAutoSkipCountdown(5);
      } else {
        if (_autoSkipTimer) clearTimeout(_autoSkipTimer);
        _autoSkipTimer = setTimeout(() => {
          if (_summaryOpen && !_autoSkipInterval) _startAutoSkipCountdown(5);
        }, 1900);
      }
      if (animate) {
        if (p3) _animateMiniCount(document.getElementById("pod-score-3"), p3.score, 220, 680);
        if (p2) _animateMiniCount(document.getElementById("pod-score-2"), p2.score, 560, 720);
        if (p1) _animateMiniCount(document.getElementById("pod-score-1"), p1.score, 1020, 880);
        if (p1 && p1.score >= 88 && window.PartyMode) {
          setTimeout(() => {
            for (let i = 0; i < 6; i++) {
              setTimeout(() => window.PartyMode.spawnReaction({ emoji: i % 2 === 0 ? "👑" : "🎉" }), i * 160);
            }
          }, 1400);
        }
      }
    }
  }

  function showSummary(entries) {
    const overlay = document.getElementById("score-summary-overlay");
    if (!overlay) return;
    _summaryOpen = true;
    clearTimeout(_buildupTimer);
    clearTimeout(_rankTimer);
    document.getElementById("host-score-hud")?.classList.remove("visible");

    const skipBuildup = typeof liteMode !== "undefined" && liteMode;
    if (skipBuildup) {
      _renderSummaryContent(entries, false);
      overlay.classList.add("active");
      return;
    }

    // Phase 1: dramatic suspense build-up (~0.85s), then unveil results!
    _renderBuildup();
    overlay.classList.add("active");
    _buildupTimer = setTimeout(() => {
      if (_summaryOpen) _renderSummaryContent(_getSortedEntries().length ? _getSortedEntries() : entries, true);
    }, 860);
  }

  function hideSummary() {
    _summaryOpen = false;
    _clearAutoSkip();
    clearTimeout(_buildupTimer);
    clearTimeout(_rankTimer);
    if (_countUpRaf) {
      cancelAnimationFrame(_countUpRaf);
      _countUpRaf = 0;
    }
    document.getElementById("score-summary-overlay")?.classList.remove("active");
  }

  function continueNext() {
    hideSummary();
    _scores.clear();
    if (typeof _advanceAfterSongEnded === "function") {
      _advanceAfterSongEnded();
    }
  }

  function replaySong() {
    hideSummary();
    _scores.clear();
    _renderHud();
    if (typeof replayCurrentSong === "function") replayCurrentSong();
  }

  return { onSongStarted, onSongEnded, onScoreUpdate, hideSummary, continueNext, replaySong };
})();
window.HostScoreboard = HostScoreboard;

// ================= 2. GUEST QR REMOTE MIC SCORER =================
const RemoteMicScorer = (() => {
  let _active = false;
  let _stream = null;
  let _ctx = null;
  let _analyser = null;
  let _buf = null;
  let _loopId = 0;
  let _lastAnalyzeMs = 0;
  let _lastSendMs = 0;

  let _pitchVid = "";
  let _pitchMap = new Map(); // decisec -> hz
  let _pitchReady = false;
  let _pitchError = "";
  let _latencyOffsetSec = 0;

  let _totalFrames = 0;
  let _weightedSum = 0;
  let _perfectCount = 0;
  let _goodCount = 0;
  let _combo = 0;
  let _maxCombo = 0;
  let _lastGrade = "";
  let _lastScore = 0;
  let _recentHz = [];

  function _resetStats() {
    _totalFrames = 0;
    _weightedSum = 0;
    _perfectCount = 0;
    _goodCount = 0;
    _combo = 0;
    _maxCombo = 0;
    _lastGrade = "";
    _lastScore = 0;
    _recentHz = [];
  }

  function _hzToMidi(hz) {
    return 69 + 12 * Math.log2(hz / 440);
  }

  function _octaveModDiff(userHz, refHz) {
    let diff = Math.abs(_hzToMidi(userHz) - _hzToMidi(refHz)) % 12;
    if (diff > 6) diff = 12 - diff;
    return diff;
  }

  function _medianPitch(hz) {
    _recentHz.push(hz);
    if (_recentHz.length > 3) _recentHz.shift();
    if (_recentHz.length < 3) return hz;
    const sorted = _recentHz.slice().sort((a, b) => a - b);
    return sorted[1];
  }

  // Normalized autocorrelation pitch detection with parabolic interpolation (80-1050 Hz)
  function _detectPitchHz(timeBuf, sampleRate) {
    let mean = 0;
    for (let i = 0; i < timeBuf.length; i++) mean += timeBuf[i];
    mean /= timeBuf.length;

    let energy = 0;
    for (let i = 0; i < timeBuf.length; i++) {
      const v = timeBuf[i] - mean;
      energy += v * v;
    }
    const rms = Math.sqrt(energy / timeBuf.length);
    if (rms < 0.020) return 0; // Gate out silence & distant speaker bleed

    const minLag = Math.max(4, Math.floor(sampleRate / 1050));
    const maxLag = Math.min(timeBuf.length - 8, Math.floor(sampleRate / 80));
    let bestLag = -1;
    let bestCorr = 0;

    // Coarse search (step 2) then fine check around peak
    for (let lag = minLag; lag <= maxLag; lag += 2) {
      let sum = 0;
      let normA = 0;
      let normB = 0;
      const limit = timeBuf.length - lag;
      for (let i = 0; i < limit; i += 2) {
        const a = timeBuf[i] - mean;
        const b = timeBuf[i + lag] - mean;
        sum += a * b;
        normA += a * a;
        normB += b * b;
      }
      const denom = Math.sqrt(normA * normB);
      const corr = denom > 1e-6 ? sum / denom : 0;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }
    if (bestLag <= 0 || bestCorr < 0.42) return 0;

    // Fine check at bestLag - 1 and bestLag + 1 + parabolic interpolation
    const evalLag = (lag) => {
      if (lag < minLag || lag > maxLag) return 0;
      let sum = 0, normA = 0, normB = 0;
      const limit = timeBuf.length - lag;
      for (let i = 0; i < limit; i += 2) {
        const a = timeBuf[i] - mean;
        const b = timeBuf[i + lag] - mean;
        sum += a * b; normA += a * a; normB += b * b;
      }
      const d = Math.sqrt(normA * normB);
      return d > 1e-6 ? sum / d : 0;
    };
    const cL = evalLag(bestLag - 1);
    const cC = bestCorr;
    const cR = evalLag(bestLag + 1);
    let peakLag = bestLag;
    let y0 = cL, y1 = cC, y2 = cR;
    if (cL > cC && cL >= cR) {
      peakLag = bestLag - 1;
      y0 = evalLag(peakLag - 1); y1 = cL; y2 = cC;
    } else if (cR > cC) {
      peakLag = bestLag + 1;
      y0 = cC; y1 = cR; y2 = evalLag(peakLag + 1);
    }
    const denom = 2 * (y0 - 2 * y1 + y2);
    const shift = Math.abs(denom) > 1e-6 ? Math.max(-0.5, Math.min(0.5, (y0 - y2) / denom)) : 0;
    return sampleRate / (peakLag + shift);
  }

  async function _ensurePitchTrack(vid) {
    if (!vid) return false;
    if (_pitchVid === vid && (_pitchReady || _pitchError)) return _pitchReady;
    _pitchVid = vid;
    _pitchMap = new Map();
    _pitchReady = false;
    _pitchError = "";
    _setStatus("Đang tải dữ liệu cao độ...");
    try {
      const res = await fetch(`/api/songs/${encodeURIComponent(vid)}/pitch`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || "Bài này chưa có dữ liệu cao độ.");
      }
      const data = await res.json();
      for (const pt of data.points || []) {
        if (Array.isArray(pt) && pt.length >= 2) {
          _pitchMap.set(Number(pt[0]), Number(pt[1]));
        }
      }
      _pitchReady = _pitchMap.size > 0;
      if (!_pitchReady) _pitchError = "Bài này chưa có giọng hát mẫu.";
      else if (data.source === "original_approx") _setStatus("Đang chấm điểm (tham khảo từ bản gốc)");
      else _setStatus("Đang nghe giọng hát...");
      return _pitchReady;
    } catch (e) {
      _pitchError = e.message || "Không tải được dữ liệu cao độ.";
      _setStatus(_pitchError);
      return false;
    }
  }

  function _setStatus(msg) {
    const el = document.getElementById("guest-mic-status");
    if (el) el.textContent = msg;
  }

  function _renderMeter(ratio) {
    const needle = document.getElementById("guest-pitch-needle");
    if (!needle) return;
    // ratio in [-1, 1], 0 = dead center (perfect pitch)
    const clamped = Math.max(-1, Math.min(1, ratio));
    needle.style.transform = `translate3d(${(clamped * 46).toFixed(1)}%, -50%, 0)`;
  }

  function _renderUI() {
    const scoreEl = document.getElementById("guest-mic-score");
    const comboEl = document.getElementById("guest-mic-combo");
    const gradeEl = document.getElementById("guest-mic-grade");
    const ringEl = document.getElementById("guest-mic-ring");
    const latEl = document.getElementById("guest-mic-latency");

    if (scoreEl) {
      const prevS = Number(scoreEl.textContent) || 0;
      if (window.fxRollNumber && prevS !== _lastScore) {
        window.fxRollNumber(scoreEl, String(_lastScore), _lastScore > prevS ? "up" : "down");
      } else {
        scoreEl.textContent = String(_lastScore);
      }
    }
    if (comboEl) {
      const nextComboTxt = `x${_combo}`;
      if (window.fxRollNumber && comboEl.textContent !== nextComboTxt) {
        window.fxRollNumber(comboEl, nextComboTxt, _combo > 0 ? "up" : "down");
      } else {
        comboEl.textContent = nextComboTxt;
      }
    }
    if (latEl) latEl.textContent = `${_latencyOffsetSec >= 0 ? "+" : ""}${_latencyOffsetSec.toFixed(1)}s`;
    if (ringEl) ringEl.style.setProperty("--score-pct", `${_lastScore}%`);
    if (gradeEl) {
      gradeEl.textContent = _lastGrade && _lastGrade !== "MISS" ? _lastGrade : "—";
      gradeEl.className = `gm-grade ${_lastGrade === "PERFECT" ? "g-perfect" : _lastGrade === "GOOD" ? "g-good" : _lastGrade === "OK" ? "g-ok" : ""}`;
    }
  }

  function _pushScore(finished = false) {
    if (typeof activeGuestRoom === "undefined" || !activeGuestRoom || typeof sendGuestCmd !== "function") return;
    const perfPct = _totalFrames ? Math.round((_perfectCount / _totalFrames) * 100) : 0;
    const goodPct = _totalFrames ? Math.round((_goodCount / _totalFrames) * 100) : 0;
    sendGuestCmd("score_update", {
      guest_id: activeGuestRoom.guest_id || "",
      video_id: activeGuestRoom.track?.video_id || _pitchVid || "",
      score: _lastScore,
      combo: _combo,
      max_combo: _maxCombo,
      perfect_pct: perfPct,
      good_pct: goodPct,
      last_grade: _lastGrade,
      active: _active && !finished,
      finished: Boolean(finished),
    });
  }

  function _tick(now) {
    if (!_active) return;
    _loopId = requestAnimationFrame(_tick);
    if (now - _lastAnalyzeMs < 95) return;
    _lastAnalyzeMs = now;

    const tr = (typeof activeGuestRoom !== "undefined" && activeGuestRoom?.track) ? activeGuestRoom.track : null;
    if (!tr || !tr.video_id || !tr.isPlaying) {
      _renderMeter(0);
      return;
    }
    if (tr.video_id !== _pitchVid) {
      if (_pitchVid && _totalFrames > 0) _pushScore(true);
      _resetStats();
      _ensurePitchTrack(tr.video_id);
      return;
    }
    if (!_pitchReady || !_analyser || !_buf) return;

    const elapsed = ((Date.now() - tr.syncedAtMs) / 1000) * (tr.rate || 1);
    const songSec = Math.max(0, tr.baseTime + elapsed + _latencyOffsetSec);
    const dsec = Math.round(songSec * 10);

    // Gather reference pitches within ±0.35s window to forgive TV->air->mic->WiFi sync jitter
    const refCandidates = [];
    for (let off = -3; off <= 3; off++) {
      const h = _pitchMap.get(dsec + off);
      if (h) refCandidates.push(h);
    }
    if (!refCandidates.length) return; // Silence / instrumental gap

    _analyser.getFloatTimeDomainData(_buf);
    const rawUserHz = _detectPitchHz(_buf, _ctx.sampleRate);
    if (!rawUserHz) return;
    const userHz = _medianPitch(rawUserHz);

    const hostPitchOffset = Number(tr.pitch || 0);
    const pitchMul = Math.pow(2, hostPitchOffset / 12);

    // Pick the closest reference note in the ±0.35s window (octave-invariant)
    let bestDiff = 99;
    let bestRefHz = refCandidates[0] * pitchMul;
    for (const rRaw of refCandidates) {
      const rHz = rRaw * pitchMul;
      const d = _octaveModDiff(userHz, rHz);
      if (d < bestDiff) {
        bestDiff = d;
        bestRefHz = rHz;
      }
    }
    const diff = bestDiff;

    // Visual needle offset relative to nearest octave
    const signedRaw = (_hzToMidi(userHz) - _hzToMidi(bestRefHz)) % 12;
    const signed = signedRaw > 6 ? signedRaw - 12 : signedRaw < -6 ? signedRaw + 12 : signedRaw;
    _renderMeter(signed / 3.0);

    // Friendly karaoke scoring curve (similar to JOYSOUND / Arirang / Smule):
    // singing on key comfortably lands 85-98 (A/S), casual singing 74-86 (B/A)
    _totalFrames += 1;
    let pts = 0;
    if (diff <= 1.2) {
      pts = 1.0;
      _perfectCount += 1;
      _combo += 1;
      _lastGrade = "PERFECT";
    } else if (diff <= 2.2) {
      pts = 0.84;
      _goodCount += 1;
      _combo += 1;
      _lastGrade = "GOOD";
    } else if (diff <= 3.3) {
      pts = 0.62;
      _lastGrade = "OK";
    } else {
      pts = 0.30; // Forgive brief consonant/breath/echo spikes
      _combo = 0;
      _lastGrade = "MISS";
    }
    if (_combo > _maxCombo) _maxCombo = _combo;
    _weightedSum += pts;
    const rawPct = (_weightedSum / _totalFrames) * 100;
    // Party karaoke curve: keeps relative ranking fair for battles,
    // while mapping finished scores into a fun 80-99 (A/S) range!
    const comboBonus = Math.min(3, _maxCombo * 0.12);
    const boosted = 80 + (rawPct * 0.165) + comboBonus;
    _lastScore = rawPct >= 96 ? 100 : Math.max(80, Math.min(99, Math.round(boosted)));
    _renderUI();

    if (now - _lastSendMs >= 1350) {
      _lastSendMs = now;
      _pushScore(false);
    }
  }

  async function toggle() {
    if (_active) {
      stop(true);
      return;
    }
    if (!window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
      if (typeof showToast === "function") {
        showToast("Mic điện thoại cần mở bằng HTTPS.");
      }
      _setStatus("Trình duyệt chặn mic trên địa chỉ không bảo mật. Vui lòng mở bằng HTTPS.");
      document.getElementById("guest-mic-panel")?.classList.add("open");
      return;
    }
    try {
      _stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      });
      const Ctx = window.AudioContext || window.webkitAudioContext;
      _ctx = new Ctx();
      const src = _ctx.createMediaStreamSource(_stream);
      const hp = _ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 80;
      const lp = _ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 1100;
      _analyser = _ctx.createAnalyser();
      _analyser.fftSize = 2048;
      _buf = new Float32Array(_analyser.fftSize);
      src.connect(hp);
      hp.connect(lp);
      lp.connect(_analyser);

      _active = true;
      _resetStats();
      _renderUI();
      document.getElementById("guest-mic-panel")?.classList.add("open");
      const btn = document.getElementById("btn-guest-mic-toggle");
      if (btn) {
        btn.classList.add("active");
        btn.textContent = "Tắt mic";
      }
      const vid = (typeof activeGuestRoom !== "undefined" && activeGuestRoom?.track?.video_id) || "";
      if (vid) await _ensurePitchTrack(vid);
      _lastSendMs = 0;
      _loopId = requestAnimationFrame(_tick);
    } catch (err) {
      if (typeof showToast === "function") {
        showToast(`Không mở được mic: ${err.message || err}`);
      }
    }
  }

  function stop(notifyHost = false) {
    // Always tell Host active=false so TV HUD hides immediately even if 0 frames were scored
    if (notifyHost) _pushScore(true);
    _active = false;
    if (_loopId) {
      cancelAnimationFrame(_loopId);
      _loopId = 0;
    }
    try { _stream?.getTracks().forEach(t => t.stop()); } catch (_) {}
    _stream = null;
    try { _ctx?.close(); } catch (_) {}
    _ctx = null;
    _analyser = null;
    _buf = null;
    document.getElementById("guest-mic-panel")?.classList.remove("open");
    const btn = document.getElementById("btn-guest-mic-toggle");
    if (btn) {
      btn.classList.remove("active");
      btn.textContent = "Chấm điểm";
    }
  }

  function nudgeLatency(deltaSec) {
    _latencyOffsetSec = Math.max(-0.8, Math.min(0.8, Number((_latencyOffsetSec + deltaSec).toFixed(1))));
    _renderUI();
  }

  function isActive() { return _active; }
  return { toggle, stop, nudgeLatency, isActive };
})();
window.RemoteMicScorer = RemoteMicScorer;
