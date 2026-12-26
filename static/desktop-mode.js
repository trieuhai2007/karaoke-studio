/* Karaoke Studio v0.0.1-alpha — Unified Experience + Grouped Settings (BitChord-PC / ytm-rs inspired)
 * - Always-visible YouTube Music account pill in the header.
 * - Clean 2-column Settings modal: Account & YT Music, Playback & Lyrics, Appearance, Separator & Cache, System.
 * - Public Tauri build hides Admin tools completely and caches Worker MP3s to local SSD.
 */
(function () {
  "use strict";

  const APP_VERSION = "0.0.1-alpha";
  const DEFAULT_SHARED_WEB_URL = "https://karaoke-studio-el8.pages.dev";
  const STORAGE_KEY_PROFILE = "karaoke_desktop_profile_v1";

  const TAB_TITLES = {
    account: "Tài khoản & YouTube Music",
    playback: "Phát nhạc",
    appearance: "Giao diện & Hiển thị lời",
    "audio-cache": "Tách beat & Bộ nhớ đệm",
    system: "Hệ thống & Quản trị",
  };

  let _activeTab = "account";
  let _cacheStats = null;
  let _ytAuthStatus = { has_cookie_file: false, cookies_browser: "", connected: false };
  let _loginWinOpen = false;
  let _statusMsg = "";

  function _isTauri() {
    return Boolean(window.__KARAOKE_TAURI__ || window.__TAURI__);
  }

  function _isPublicDesktopBuild() {
    return _isTauri() && window.__KARAOKE_ADMIN_BUILD__ !== true;
  }

  function _isLocalOrigin() {
    const h = String(window.location.hostname || "");
    return /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(h) || /\.local$/i.test(h);
  }

  function _localApiBase() {
    return _isLocalOrigin() ? "" : (_isTauri() ? "http://127.0.0.1:8000" : "");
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

  function _esc(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function _isPublicWeb() {
    return !_isTauri() && (!_isLocalOrigin() || (typeof cloudModeActive !== "undefined" && Boolean(cloudModeActive)));
  }

  function _shouldHideAdmin() {
    return _isPublicDesktopBuild() || _isPublicWeb();
  }

  function _applyAdminVisibility() {
    const hideAdmin = _shouldHideAdmin();
    const adminGroup = document.getElementById("settings-admin-group");
    if (adminGroup) adminGroup.style.display = hideAdmin ? "none" : "";
    const adminBtn = document.getElementById("btn-menu-admin-pro");
    if (adminBtn) adminBtn.style.display = hideAdmin ? "none" : "";

    const hideLocalTools = _isPublicWeb();
    const localToolsGroup = document.getElementById("settings-local-tools-group");
    if (localToolsGroup) localToolsGroup.style.display = hideLocalTools ? "none" : "";
    const cacheTabBtn = document.querySelector('.st-nav-item[data-st-tab="audio-cache"]');
    if (cacheTabBtn) cacheTabBtn.style.display = hideLocalTools ? "none" : "";
    if (hideLocalTools && _activeTab === "audio-cache") {
      _activeTab = "account";
    }
  }

  function _syncHeaderAccountPill() {
    const pill = document.getElementById("btn-yt-account");
    if (!pill) return;
    const connected = Boolean(_ytAuthStatus.connected);
    // Ẩn nút trên header khi đã đăng nhập hoặc đang ở bản Web công khai (chỉ dùng Kho chung).
    pill.style.display = (connected || _isPublicWeb()) ? "none" : "";
    pill.classList.toggle("connected", connected);
    const lbl = pill.querySelector(".acct-label");
    if (lbl) {
      lbl.textContent = "Đăng nhập YT";
    }
    pill.title = "Đăng nhập YouTube Music để hát ngay bài mới chưa có trong kho chung";
  }

  function _syncPinRowVisibility() {
    const pinBtn = document.getElementById("btn-logout-pin");
    const pinRow = document.getElementById("st-row-logout-pin");
    if (pinBtn && pinRow) {
      pinRow.style.display = pinBtn.style.display === "none" ? "none" : "";
    }
  }

  function _renderAccountMount() {
    const mount = document.getElementById("settings-yt-mount");
    if (!mount) return;
    const canTalkLocal = _isLocalOrigin() || _isTauri();
    const connected = Boolean(_ytAuthStatus.connected);

    const statusBadge = connected
      ? `<span style="color:#86efac;font-weight:700;">● Đã kết nối${_ytAuthStatus.cookies_browser ? ` (${_esc(_ytAuthStatus.cookies_browser)})` : ""}</span>`
      : `<span style="color:#fcd34d;font-weight:600;">● Chưa đăng nhập</span>`;

    const tauriRow = _isTauri()
      ? `
        <div class="st-row">
          <div class="st-row-info">
            <div class="st-row-label">Đăng nhập Google ngay trong app</div>
            <div class="st-row-desc">Khuyên dùng — mở cửa sổ YouTube Music chính chủ, sau đó bấm Lưu phiên.</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="st-pill-btn primary" id="dm-btn-yt-login">🔑 Đăng nhập Google</button>
            <button type="button" class="st-pill-btn" id="dm-btn-yt-export" style="${_loginWinOpen ? "" : "opacity:0.88;"}">✅ Lưu phiên</button>
          </div>
        </div>`
      : "";

    const browserRow = canTalkLocal
      ? `
        <div class="st-row">
          <div class="st-row-info">
            <div class="st-row-label">Tự dùng phiên từ trình duyệt trên máy</div>
            <div class="st-row-desc">Tự đọc cookie YouTube từ trình duyệt bạn đã đăng nhập sẵn.</div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            <select id="dm-cookie-browser" class="st-select">
              <option value="" ${!_ytAuthStatus.cookies_browser ? "selected" : ""}>— Tắt —</option>
              <option value="chrome" ${_ytAuthStatus.cookies_browser === "chrome" ? "selected" : ""}>Google Chrome</option>
              <option value="safari" ${_ytAuthStatus.cookies_browser === "safari" ? "selected" : ""}>Safari (macOS)</option>
              <option value="edge" ${_ytAuthStatus.cookies_browser === "edge" ? "selected" : ""}>Microsoft Edge</option>
              <option value="firefox" ${_ytAuthStatus.cookies_browser === "firefox" ? "selected" : ""}>Firefox</option>
              <option value="brave" ${_ytAuthStatus.cookies_browser === "brave" ? "selected" : ""}>Brave</option>
            </select>
            <button type="button" class="st-pill-btn" id="dm-btn-save-browser">Áp dụng</button>
          </div>
        </div>`
      : "";

    mount.innerHTML = `
      <div class="dm-hero-card">
        <div>
          <div style="font-size:14.5px;font-weight:700;margin-bottom:3px;">Tài khoản YouTube Music</div>
          <div style="font-size:12.5px;color:rgba(235,240,255,0.75);">${statusBadge}</div>
        </div>
        <div style="font-size:12px;color:rgba(235,240,255,0.7);">Kho chung <strong>3,500+ bài HQ</strong> luôn sẵn sàng ngay cả khi chưa đăng nhập</div>
      </div>

      <div class="dm-guide">
        <strong>💡 Vì sao nên đăng nhập YouTube Music?</strong>
        <ul>
          <li><strong>Hát bài mới tinh chưa có trong kho chung:</strong> vượt lỗi kiểm tra bot của YouTube khi tải nhạc mới.</li>
          <li><strong>Giữ chất lượng âm thanh cao nhất</strong> từ tài khoản YouTube Music (kể cả gói Premium) và tách beat siêu tốc bằng model nhẹ <strong>Open-Unmix HQ (~34 MB)</strong>.</li>
          <li><strong>Riêng tư tuyệt đối:</strong> phiên đăng nhập chỉ lưu cục bộ trên máy bạn (<code>0600</code>), không gửi ra ngoài.</li>
        </ul>
      </div>

      <div class="st-group">
        <div class="st-group-title">Phương thức kết nối</div>
        ${tauriRow}
        ${browserRow}
        ${!tauriRow && !browserRow ? `
        <div class="st-row">
          <div class="st-row-info">
            <div class="st-row-label">Bản Web đang chạy chế độ Kho nhạc chung</div>
            <div class="st-row-desc">Tải ứng dụng Karaoke Studio Desktop để đăng nhập YouTube Music và tách bài mới trực tiếp trên máy.</div>
          </div>
        </div>` : ""}
      </div>

      <details class="dm-guide">
        <summary>📋 Hoặc dán cookies.txt thủ công (dự phòng)</summary>
        <div style="margin-top:8px;">
          <textarea id="dm-cookies" class="dm-textarea" placeholder="Dán nội dung cookies.txt (Netscape format)..."></textarea>
          <div style="margin-top:8px;display:flex;justify-content:flex-end;">
            <button type="button" class="dm-btn" id="dm-btn-save-cookies">💾 Lưu cookies.txt</button>
          </div>
        </div>
      </details>

      <div id="dm-status" class="dm-status">${_esc(_statusMsg)}</div>
    `;

    const setSt = (msg) => {
      _statusMsg = msg;
      const el = document.getElementById("dm-status");
      if (el) el.textContent = msg;
    };

    const btnYtLogin = mount.querySelector("#dm-btn-yt-login");
    if (btnYtLogin) {
      btnYtLogin.onclick = async () => {
        setSt("⏳ Đang mở cửa sổ đăng nhập Google / YouTube Music...");
        try {
          await _tauriInvoke("open_youtube_login_window", {});
          _loginWinOpen = true;
          setSt("🔑 Hãy đăng nhập tài khoản Google trong cửa sổ vừa mở. Khi vào trang YouTube Music, bấm '✅ Lưu phiên'.");
        } catch (err) {
          setSt("⚠️ " + String(err));
        }
      };
    }

    const btnYtExport = mount.querySelector("#dm-btn-yt-export");
    if (btnYtExport) {
      btnYtExport.onclick = async () => {
        setSt("⏳ Đang đọc phiên đăng nhập YouTube và lưu cục bộ...");
        try {
          const res = await _tauriInvoke("export_youtube_cookies", {});
          if (res && res.cookies_text && (_isLocalOrigin() || _isTauri())) {
            await fetch(`${_localApiBase()}/api/system/cookies`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ cookies_text: res.cookies_text }),
            }).catch(() => {});
          }
          _loginWinOpen = false;
          _ytAuthStatus = { ..._ytAuthStatus, has_cookie_file: true, connected: true };
          _syncHeaderAccountPill();
          _statusMsg = `✅ Đã lưu ${res?.count || ""} cookies YouTube cục bộ thành công!`;
          _renderAccountMount();
          if (typeof showToast === "function") showToast("✅ Đã kết nối tài khoản YouTube Music!");
        } catch (err) {
          setSt("⚠️ " + String(err));
        }
      };
    }

    const btnSaveBrowser = mount.querySelector("#dm-btn-save-browser");
    if (btnSaveBrowser) {
      btnSaveBrowser.onclick = async () => {
        const browser = document.getElementById("dm-cookie-browser")?.value || "";
        setSt("⏳ Đang áp dụng cấu hình trình duyệt...");
        try {
          const r = await fetch(`${_localApiBase()}/api/system/cookies-browser`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ browser }),
          });
          const d = window.safeJson ? await window.safeJson(r) : await r.json();
          if (!r.ok) throw new Error(d.detail || "Không lưu được cấu hình trình duyệt.");
          _ytAuthStatus = {
            ..._ytAuthStatus,
            cookies_browser: browser,
            connected: Boolean(browser || _ytAuthStatus.has_cookie_file),
          };
          _syncHeaderAccountPill();
          _statusMsg = d.message || "✅ Đã cập nhật!";
          _renderAccountMount();
        } catch (err) {
          setSt("⚠️ Cần chạy backend Local để dùng tính năng này: " + err.message);
        }
      };
    }

    const btnSaveCookies = mount.querySelector("#dm-btn-save-cookies");
    if (btnSaveCookies) {
      btnSaveCookies.onclick = async () => {
        const txt = (document.getElementById("dm-cookies")?.value || "").trim();
        if (!txt) { setSt("⚠️ Hãy dán nội dung cookies.txt trước."); return; }
        setSt("⏳ Đang lưu cookies.txt...");
        try {
          const r = await fetch(`${_localApiBase()}/api/system/cookies`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cookies_text: txt }),
          });
          const d = window.safeJson ? await window.safeJson(r) : await r.json();
          if (!r.ok) throw new Error(d.detail || "Cookies không hợp lệ.");
          _ytAuthStatus = { ..._ytAuthStatus, has_cookie_file: true, connected: true };
          _syncHeaderAccountPill();
          _statusMsg = d.message || "✅ Đã lưu cookies.txt!";
          _renderAccountMount();
        } catch (err) {
          setSt("⚠️ " + err.message);
        }
      };
    }
  }

  function _renderCacheMount() {
    const mount = document.getElementById("settings-cache-mount");
    if (!mount) return;
    const profile = _loadLocalProfile();
    const canTalkLocal = _isLocalOrigin() || _isTauri();

    const ssdRow = (_isTauri() && _cacheStats)
      ? `
        <div class="st-row">
          <div class="st-row-info">
            <div class="st-row-label">Bộ nhớ đệm nhạc trên SSD</div>
            <div class="st-row-desc">Đang dùng <strong>${(_cacheStats.bytes / (1024 * 1024)).toFixed(1)} MB</strong> (${_cacheStats.files} file / tối đa ${_cacheStats.max_cache_gb || "∞"} GB).</div>
          </div>
          <button type="button" class="st-pill-btn" id="dm-clear-mp3-cache">🧹 Dọn cache MP3</button>
        </div>`
      : "";

    mount.innerHTML = `
      <div class="st-group">
        <div class="st-group-title">Model tách beat &amp; Lưu trữ cục bộ</div>
        ${canTalkLocal ? `
        <div class="st-row">
          <div class="st-row-info">
            <div class="st-row-label">Model tách bài mới trên máy</div>
            <div class="st-row-desc">Open-Unmix HQ (~34 MB) chạy nhanh không cần GPU rời.</div>
          </div>
          <select id="dm-local-model" class="st-select">
            <option value="umxhq_vocals.onnx" ${profile.local_model !== "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt" ? "selected" : ""}>⚡ Open-Unmix HQ (~34MB)</option>
            <option value="mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt" ${profile.local_model === "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt" ? "selected" : ""}>🏆 Mel-Roformer (~450MB)</option>
          </select>
        </div>` : ""}
        ${ssdRow}
        <div class="st-row">
          <div class="st-row-info">
            <div class="st-row-label">Giới hạn dung lượng cache SSD (GB)</div>
            <div class="st-row-desc">Nhập 0 để không giới hạn; tự dọn bài cũ nhất khi vượt ngưỡng.</div>
          </div>
          <input id="dm-max-cache" class="dm-input" style="width:96px;text-align:center;" type="number" min="0" max="500" value="${Number(profile.max_cache_gb ?? 20)}" />
        </div>
        ${_isTauri() ? `
        <div class="st-row">
          <div class="st-row-info">
            <div class="st-row-label">Thư mục repo Local (tùy chọn)</div>
            <div class="st-row-desc">Chứa <code>app.py</code> &amp; <code>venv/</code> để tự khởi chạy backend cục bộ.</div>
          </div>
          <input id="dm-repo-dir" class="dm-input" style="width:230px;" type="text" placeholder="/Users/ban/Documents/karaoke-local" value="${_esc(profile.repo_dir || "")}" />
        </div>` : ""}
        <div class="st-row" style="justify-content:flex-end;">
          <button type="button" class="st-pill-btn primary" id="dm-save-advanced">💾 Lưu cài đặt</button>
        </div>
      </div>
    `;

    const clrBtn = mount.querySelector("#dm-clear-mp3-cache");
    if (clrBtn) {
      clrBtn.onclick = async () => {
        try {
          const freed = await _tauriInvoke("clear_media_cache", {});
          _cacheStats = await _tauriInvoke("get_media_cache_stats", {});
          _renderCacheMount();
          if (typeof showToast === "function") {
            showToast(`🧹 Đã dọn ${(Number(freed || 0) / (1024 * 1024)).toFixed(1)} MB cache MP3.`);
          }
        } catch (_) {}
      };
    }

    const btnSaveAdv = mount.querySelector("#dm-save-advanced");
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
          try {
            await fetch(`${_localApiBase()}/api/separator-config`, {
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
        if (typeof showToast === "function") showToast("✅ Đã lưu cài đặt tách beat & cache!");
      };
    }
  }

  function _refreshDynamicStatus() {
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
      tasks.push(
        fetch(`${_localApiBase()}/api/system/youtube-auth-status`)
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => { if (d && typeof d === "object") _ytAuthStatus = d; })
          .catch(() => {})
      );
    }
    return Promise.allSettled(tasks).then(() => {
      _syncHeaderAccountPill();
      _renderAccountMount();
      _renderCacheMount();
    });
  }

  window.switchSettingsTab = function (tabName) {
    const tab = TAB_TITLES[tabName] ? tabName : "account";
    _activeTab = tab;
    const modal = document.getElementById("settings-modal");
    if (!modal) return;
    modal.querySelectorAll(".st-nav-item").forEach((el) => {
      el.classList.toggle("active", el.getAttribute("data-st-tab") === tab);
    });
    modal.querySelectorAll(".st-pane").forEach((el) => {
      el.classList.toggle("active", el.getAttribute("data-st-pane") === tab);
    });
    const heading = document.getElementById("st-pane-heading");
    if (heading) {
      heading.textContent = (tab === "system" && _shouldHideAdmin())
        ? "Hệ thống"
        : (TAB_TITLES[tab] || "Cài đặt");
    }
    _syncPinRowVisibility();
  };

  window.openSettingsModal = function (tabName) {
    const modal = document.getElementById("settings-modal");
    if (!modal) return;
    if (typeof closeMoreMenu === "function") closeMoreMenu();
    const verEl = document.getElementById("st-app-ver");
    if (verEl) verEl.textContent = `v${window.__KARAOKE_VERSION__ || APP_VERSION}`;
    _applyAdminVisibility();
    _renderAccountMount();
    _renderCacheMount();
    window.switchSettingsTab(tabName || _activeTab || "account");
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    _refreshDynamicStatus();
  };

  window.closeSettingsModal = function () {
    const modal = document.getElementById("settings-modal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
  };

  // Backwards compatibility aliases
  window.openDesktopModeModal = function () {
    window.openSettingsModal("account");
  };
  window.closeDesktopModeModal = function () {
    window.closeSettingsModal();
  };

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

  window.openAdminWindow = async function () {
    const inv = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke;
    if (window.__KARAOKE_TAURI__ && typeof inv === "function") {
      try {
        await inv("open_admin_window");
        return;
      } catch (err) {
        console.warn("[open_admin_window fallback]", err);
      }
    }
    if (window.__KARAOKE_TAURI__) {
      window.location.href = "/admin";
    } else {
      window.open("/admin", "_blank");
    }
  };

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const modal = document.getElementById("settings-modal");
      if (modal && modal.classList.contains("open")) {
        window.closeSettingsModal();
      }
    }
  });

  async function _init() {
    _applyAdminVisibility();
    _syncHeaderAccountPill();
    _refreshDynamicStatus();
    const m = String(window.location.hash || "").match(/^#settings=([a-z-]+)$/i);
    if (m && TAB_TITLES[m[1]]) {
      window.openSettingsModal(m[1]);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", _init);
  } else {
    _init();
  }
})();
