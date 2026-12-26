/* Karaoke Studio v0.0.1-alpha — Unified Experience (Shared Library + Personal YouTube Music)
 * - No 2-mode picker popup on launch: everyone uses the Shared Library immediately!
 * - Public Tauri build hides /admin completely and caches Worker MP3s to local SSD.
 * - Optional YouTube Music sign-in (in-app Tauri WebView login, browser cookies, or manual cookies.txt)
 *   lets users sing any brand-new YouTube Music song locally with lightweight Open-Unmix HQ ONNX.
 */
(function () {
  "use strict";

  const APP_VERSION = "0.0.1-alpha";
  const DEFAULT_SHARED_WEB_URL = "https://karaoke-studio-el8.pages.dev";
  const DEFAULT_SHARED_GATEWAY_URL = "https://karaoke-media-gateway.karaohyeah.workers.dev";
  const STORAGE_KEY_PROFILE = "karaoke_desktop_profile_v1";

  let _modalEl = null;
  let _backendNotice = "";
  let _cacheStats = null;
  let _ytAuthStatus = { has_cookies_file: false, cookies_browser: "", connected: false };
  let _loginWinOpen = false;

  function _isTauri() {
    return Boolean(window.__KARAOKE_TAURI__ || window.__TAURI__);
  }

  function _isPublicDesktopBuild() {
    return _isTauri() && window.__KARAOKE_ADMIN_BUILD__ !== true;
  }

  function _isLocalOrigin() {
    return /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname || "");
  }

  function _tauriInvoke(cmd, args) {
    const fn = window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke;
    if (typeof fn === "function") return fn(cmd, args || {});
    return Promise.resolve(null);
  }

  function _loadLocalProfile() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_PROFILE);
      if (raw) {
        const p = JSON.parse(raw);
        if (p && typeof p === "object") return p;
      }
    } catch (_) {}
    return {
      mode: "unified",
      gateway_url: DEFAULT_SHARED_WEB_URL,
      sep_engine: "local",
      local_model: "umxhq_vocals.onnx",
      local_cache_dir: "",
      repo_dir: "",
      max_cache_gb: 20,
    };
  }

  function _saveLocalProfile(profile) {
    try {
      localStorage.setItem(STORAGE_KEY_PROFILE, JSON.stringify(profile));
    } catch (_) {}
  }

  function _applyAdminVisibility() {
    if (!_isPublicDesktopBuild()) return;
    const adminBtn = document.getElementById("btn-menu-admin-pro");
    if (adminBtn) adminBtn.style.display = "none";
  }

  function _esc(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function _ensureModal() {
    if (_modalEl) return _modalEl;
    const wrap = document.createElement("div");
    wrap.id = "desktop-mode-modal";
    wrap.className = "dm-backdrop";
    wrap.innerHTML = `<div class="dm-modal" role="dialog" aria-modal="true" aria-labelledby="dm-modal-title"></div>`;
    wrap.addEventListener("click", (e) => {
      if (e.target === wrap) closeDesktopModeModal();
    });
    document.body.appendChild(wrap);
    _modalEl = wrap;
    return wrap;
  }

  function _render() {
    const modal = _ensureModal();
    const box = modal.querySelector(".dm-modal");
    const profile = _loadLocalProfile();
    const displayVer = window.__KARAOKE_VERSION__ || APP_VERSION;
    const canTalkLocal = _isLocalOrigin() || _isTauri();

    const ytBadge = _ytAuthStatus.connected
      ? `<span style="color:#86efac;font-weight:700;">✅ Đã kết nối YouTube${_ytAuthStatus.cookies_browser ? ` (${_esc(_ytAuthStatus.cookies_browser)})` : ""}</span>`
      : `<span style="color:#fcd34d;font-weight:600;">⚪ Chưa đăng nhập (vẫn hát kho chung 3,500+ bài bình thường)</span>`;

    const noticeHtml = _backendNotice
      ? `<div class="dm-guide" style="margin-bottom:12px;border-color:rgba(251,191,36,0.5);background:rgba(251,191,36,0.12);color:#fde68a;">⚠️ ${_esc(_backendNotice)}</div>`
      : "";

    const cacheInfoHtml = (_isTauri() && _cacheStats)
      ? `<div class="dm-guide" style="margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <span>💾 Cache nhạc SSD: <strong>${(_cacheStats.bytes / (1024 * 1024)).toFixed(1)} MB</strong> (${_cacheStats.files} file / tối đa ${_cacheStats.max_cache_gb || "∞"} GB)</span>
          <button type="button" class="dm-btn" id="dm-clear-mp3-cache" style="padding:5px 10px;font-size:12px;">Dọn cache</button>
        </div>`
      : "";

    const tauriLoginHtml = _isTauri()
      ? `
        <div class="dm-field">
          <label>Cách 1: Đăng nhập Google / YouTube ngay trong app (Khuyên dùng)</label>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="dm-btn primary" id="dm-btn-yt-login">🔑 Mở cửa sổ đăng nhập Google</button>
            <button type="button" class="dm-btn" id="dm-btn-yt-export" style="${_loginWinOpen ? "" : "opacity:0.85;"}">✅ Đã đăng nhập xong → Lưu phiên</button>
          </div>
        </div>`
      : "";

    const browserCookieHtml = canTalkLocal
      ? `
        <div class="dm-field">
          <label for="dm-cookie-browser">${_isTauri() ? "Cách 2: " : ""}Tự dùng phiên đăng nhập sẵn có từ trình duyệt</label>
          <div style="display:flex;gap:8px;">
            <select id="dm-cookie-browser" class="dm-select" style="flex:1;">
              <option value="" ${!_ytAuthStatus.cookies_browser ? "selected" : ""}>— Không dùng tự động từ trình duyệt —</option>
              <option value="chrome" ${_ytAuthStatus.cookies_browser === "chrome" ? "selected" : ""}>Google Chrome</option>
              <option value="safari" ${_ytAuthStatus.cookies_browser === "safari" ? "selected" : ""}>Safari (macOS)</option>
              <option value="edge" ${_ytAuthStatus.cookies_browser === "edge" ? "selected" : ""}>Microsoft Edge</option>
              <option value="firefox" ${_ytAuthStatus.cookies_browser === "firefox" ? "selected" : ""}>Firefox</option>
              <option value="brave" ${_ytAuthStatus.cookies_browser === "brave" ? "selected" : ""}>Brave</option>
            </select>
            <button type="button" class="dm-btn" id="dm-btn-save-browser">Áp dụng</button>
          </div>
        </div>`
      : "";

    box.innerHTML = `
      <div class="dm-head">
        <span class="dm-badge">Karaoke Studio v${_esc(displayVer)}</span>
        <button type="button" class="dm-btn" style="padding:5px 10px;" onclick="closeDesktopModeModal()">✕</button>
      </div>
      <h2 id="dm-modal-title" class="dm-title">🎵 YouTube Music &amp; Bộ nhớ đệm</h2>
      <p class="dm-sub" style="margin-bottom:12px;">Trạng thái YouTube: ${ytBadge}</p>
      ${noticeHtml}

      <div class="dm-guide" style="margin-bottom:14px;">
        <strong>💡 Vì sao nên đăng nhập YouTube Music?</strong>
        <ol>
          <li><strong>Kho chung 3,500+ bài chuẩn Roformer HQ</strong> luôn hát được ngay <strong>không cần đăng nhập</strong>.</li>
          <li>Chỉ khi bạn tìm <strong>bài mới tinh chưa có trong kho</strong> từ YouTube Music, phiên đăng nhập giúp vượt lỗi kiểm tra bot của YouTube (<em>"Sign in to confirm you're not a bot"</em>) và giữ chất lượng âm thanh chuẩn (kể cả gói YouTube Music Premium của bạn).</li>
          <li><strong>An toàn tuyệt đối:</strong> Cookies chỉ lưu cục bộ trên máy bạn (<code>0600</code>), không bao giờ gửi về máy chủ bên ngoài, và nhạc mới được tách siêu tốc bằng model nhẹ <strong>Open-Unmix HQ (~34 MB)</strong> ngay trên máy bạn.</li>
        </ol>
      </div>

      ${tauriLoginHtml}
      ${browserCookieHtml}

      <details class="dm-guide" style="margin-bottom:14px;">
        <summary>📋 Hoặc dán cookies.txt thủ công (dự phòng)</summary>
        <div style="margin-top:8px;">
          <textarea id="dm-cookies" class="dm-textarea" placeholder="Dán nội dung cookies.txt (Netscape format)..."></textarea>
          <div style="margin-top:8px;display:flex;justify-content:flex-end;">
            <button type="button" class="dm-btn" id="dm-btn-save-cookies">💾 Lưu cookies.txt</button>
          </div>
        </div>
      </details>

      ${cacheInfoHtml}

      <details class="dm-guide" style="margin-bottom:8px;">
        <summary>⚙️ Cài đặt nâng cao (Model tách beat, giới hạn cache SSD${_isTauri() ? ", thư mục repo" : ""})</summary>
        <div style="margin-top:10px;">
          ${canTalkLocal ? `
          <div class="dm-field">
            <label for="dm-local-model">Model tách bài mới trên máy</label>
            <select id="dm-local-model" class="dm-select">
              <option value="umxhq_vocals.onnx" ${profile.local_model !== "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt" ? "selected" : ""}>⚡ Siêu nhẹ Open-Unmix HQ (~34MB — mặc định, chạy mọi máy)</option>
              <option value="mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt" ${profile.local_model === "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt" ? "selected" : ""}>🏆 Siêu nét Mel-Roformer (~450MB — cần Apple Silicon / GPU rời)</option>
            </select>
          </div>` : ""}
          <div class="dm-field">
            <label for="dm-max-cache">Giới hạn dung lượng cache SSD (GB, 0 = không giới hạn)</label>
            <input id="dm-max-cache" class="dm-input" type="number" min="0" max="500" value="${Number(profile.max_cache_gb ?? 20)}" />
          </div>
          ${_isTauri() ? `
          <div class="dm-field">
            <label for="dm-repo-dir">Thư mục repo Local (tùy chọn — chứa <code>app.py</code> &amp; <code>venv/</code>)</label>
            <input id="dm-repo-dir" class="dm-input" type="text" placeholder="/Users/ban/Documents/karaoke-local" value="${_esc(profile.repo_dir || "")}" />
          </div>` : ""}
          <div style="display:flex;justify-content:flex-end;">
            <button type="button" class="dm-btn primary" id="dm-save-advanced">💾 Lưu cài đặt</button>
          </div>
        </div>
      </details>

      <div id="dm-status" class="dm-status"></div>
    `;

    const setSt = (msg) => {
      const el = document.getElementById("dm-status");
      if (el) el.textContent = msg;
    };

    const btnYtLogin = box.querySelector("#dm-btn-yt-login");
    if (btnYtLogin) {
      btnYtLogin.onclick = async () => {
        setSt("⏳ Đang mở cửa sổ đăng nhập Google / YouTube Music...");
        try {
          await _tauriInvoke("open_youtube_login_window", {});
          _loginWinOpen = true;
          setSt("🔑 Hãy đăng nhập tài khoản Google trong cửa sổ vừa mở. Khi thấy trang YouTube Music, bấm 'Đã đăng nhập xong → Lưu phiên'.");
        } catch (err) {
          setSt("⚠️ " + String(err));
        }
      };
    }

    const btnYtExport = box.querySelector("#dm-btn-yt-export");
    if (btnYtExport) {
      btnYtExport.onclick = async () => {
        setSt("⏳ Đang đọc phiên đăng nhập YouTube và lưu cục bộ...");
        try {
          const res = await _tauriInvoke("export_youtube_cookies", {});
          if (res && res.cookies_text && (_isLocalOrigin() || _isTauri())) {
            const localBase = _isLocalOrigin() ? "" : "http://127.0.0.1:8000";
            await fetch(`${localBase}/api/system/cookies`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ cookies_text: res.cookies_text }),
            }).catch(() => {});
          }
          _loginWinOpen = false;
          _ytAuthStatus = { ..._ytAuthStatus, has_cookies_file: true, connected: true };
          _render();
          setSt(`✅ Đã lưu ${res?.count || ""} cookies YouTube cục bộ thành công! Giờ bạn có thể hát ngay bài mới từ YouTube Music.`);
          if (typeof showToast === "function") showToast("✅ Đã kết nối tài khoản YouTube Music!");
        } catch (err) {
          setSt("⚠️ " + String(err));
        }
      };
    }

    const btnSaveBrowser = box.querySelector("#dm-btn-save-browser");
    if (btnSaveBrowser) {
      btnSaveBrowser.onclick = async () => {
        const browser = document.getElementById("dm-cookie-browser")?.value || "";
        const localBase = _isLocalOrigin() ? "" : "http://127.0.0.1:8000";
        setSt("⏳ Đang áp dụng cấu hình trình duyệt...");
        try {
          const r = await fetch(`${localBase}/api/system/cookies-browser`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ browser }),
          });
          const d = window.safeJson ? await window.safeJson(r) : await r.json();
          if (!r.ok) throw new Error(d.detail || "Không lưu được cấu hình trình duyệt.");
          _ytAuthStatus = { ..._ytAuthStatus, cookies_browser: browser, connected: Boolean(browser || _ytAuthStatus.has_cookies_file) };
          _render();
          setSt(d.message || "✅ Đã cập nhật!");
        } catch (err) {
          setSt("⚠️ Cần chạy backend Local để dùng tính năng tự đọc từ trình duyệt: " + err.message);
        }
      };
    }

    const btnSaveCookies = box.querySelector("#dm-btn-save-cookies");
    if (btnSaveCookies) {
      btnSaveCookies.onclick = async () => {
        const txt = (document.getElementById("dm-cookies")?.value || "").trim();
        if (!txt) { setSt("⚠️ Hãy dán nội dung cookies.txt trước."); return; }
        const localBase = _isLocalOrigin() ? "" : (_isTauri() ? "http://127.0.0.1:8000" : "");
        setSt("⏳ Đang lưu cookies.txt...");
        try {
          const r = await fetch(`${localBase}/api/system/cookies`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cookies_text: txt }),
          });
          const d = window.safeJson ? await window.safeJson(r) : await r.json();
          if (!r.ok) throw new Error(d.detail || "Cookies không hợp lệ.");
          _ytAuthStatus = { ..._ytAuthStatus, has_cookies_file: true, connected: true };
          _render();
          setSt(d.message || "✅ Đã lưu cookies.txt!");
        } catch (err) {
          setSt("⚠️ " + err.message);
        }
      };
    }

    const clrBtn = box.querySelector("#dm-clear-mp3-cache");
    if (clrBtn) {
      clrBtn.onclick = async () => {
        try {
          const freed = await _tauriInvoke("clear_media_cache", {});
          _cacheStats = await _tauriInvoke("get_media_cache_stats", {});
          _render();
          setSt(`🧹 Đã dọn ${(Number(freed || 0) / (1024 * 1024)).toFixed(1)} MB cache MP3.`);
        } catch (_) {}
      };
    }

    const btnSaveAdv = box.querySelector("#dm-save-advanced");
    if (btnSaveAdv) {
      btnSaveAdv.onclick = async () => {
        const maxCacheGb = Math.max(0, Number(document.getElementById("dm-max-cache")?.value ?? 20));
        const localModel = document.getElementById("dm-local-model")?.value || profile.local_model || "umxhq_vocals.onnx";
        const repoDir = (document.getElementById("dm-repo-dir")?.value ?? profile.repo_dir ?? "").trim();
        const nextProfile = {
          ...profile,
          mode: "unified",
          gateway_url: DEFAULT_SHARED_WEB_URL,
          local_model: localModel,
          repo_dir: repoDir,
          max_cache_gb: maxCacheGb,
        };
        _saveLocalProfile(nextProfile);
        setSt("⏳ Đang lưu cài đặt...");
        if (_isTauri()) {
          try {
            await _tauriInvoke("save_app_profile", {
              profile: {
                mode: "unified",
                gateway_url: DEFAULT_SHARED_WEB_URL,
                local_cache_dir: nextProfile.local_cache_dir || "",
                repo_dir: repoDir,
                max_cache_gb: maxCacheGb,
              },
            });
          } catch (_) {}
        }
        if (canTalkLocal) {
          const localBase = _isLocalOrigin() ? "" : "http://127.0.0.1:8000";
          try {
            await fetch(`${localBase}/api/separator-config`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                engine: "local",
                colab_url: "",
                local_model: localModel,
                karaoke_mode: "backing",
                auto_align_lyrics: true,
                prefer_official_inst: true,
              }),
            });
          } catch (_) {}
        }
        setSt("✅ Đã lưu cài đặt!");
        if (typeof showToast === "function") showToast("✅ Đã lưu cài đặt YouTube & Cache!");
      };
    }
  }

  // Option A (Tauri desktop): download & cache Worker MP3s to local SSD and return 127.0.0.1 Range URLs.
  window.karaokeResolveCachedSongUrls = async function (song) {
    const fallback = {
      instrumental_url: song?.instrumental_url || "",
      vocals_url: song?.vocals_url || "",
      original_url: song?.original_url || "",
      cached: false,
    };
    if (!_isTauri() || !window.__KARAOKE_CACHE_BASE__ || !song || !song.video_id) {
      return fallback;
    }
    const vid = String(song.video_id);
    const tasks = [];
    const out = { ...fallback };
    const queueFile = (field, fname) => {
      const rawUrl = String(song[field] || "");
      if (!rawUrl || !rawUrl.startsWith("https://")) return;
      tasks.push(
        _tauriInvoke("cache_song_media", {
          videoId: vid,
          filename: fname,
          url: rawUrl,
        })
          .then((localUrl) => {
            if (typeof localUrl === "string" && localUrl.startsWith("http://127.0.0.1:")) {
              out[field] = localUrl;
              out.cached = true;
            }
          })
          .catch(() => {})
      );
    };
    queueFile("instrumental_url", "instrumental.mp3");
    if (song.vocals_url) queueFile("vocals_url", "vocals.mp3");
    else if (song.original_url) queueFile("original_url", "original.mp3");
    if (tasks.length) await Promise.allSettled(tasks);
    return out;
  };

  window.openDesktopModeModal = function () {
    _render();
    _ensureModal().classList.add("open");
    const tasks = [];
    if (_isTauri()) {
      tasks.push(
        _tauriInvoke("get_app_profile", {}).then((rp) => {
          if (rp && typeof rp === "object") _saveLocalProfile({ ..._loadLocalProfile(), ...rp });
        }).catch(() => {}),
        _tauriInvoke("get_media_cache_stats", {}).then((st) => {
          if (st && typeof st === "object") _cacheStats = st;
        }).catch(() => {})
      );
    }
    if (_isLocalOrigin() || _isTauri()) {
      const localBase = _isLocalOrigin() ? "" : "http://127.0.0.1:8000";
      tasks.push(
        fetch(`${localBase}/api/system/youtube-auth-status`)
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => { if (d && typeof d === "object") _ytAuthStatus = d; })
          .catch(() => {})
      );
    }
    if (tasks.length) Promise.allSettled(tasks).then(() => _render());
  };

  window.closeDesktopModeModal = function () {
    if (_modalEl) _modalEl.classList.remove("open");
  };

  async function _init() {
    _applyAdminVisibility();
    // Unified experience: never block first launch with a 2-mode selection popup!
    if (!_isTauri()) return;
    try {
      const rustProfile = await _tauriInvoke("get_app_profile", {});
      if (rustProfile && typeof rustProfile === "object") {
        _saveLocalProfile({ ..._loadLocalProfile(), ...rustProfile });
      }
    } catch (_) {}
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", _init);
  } else {
    _init();
  }
})();
