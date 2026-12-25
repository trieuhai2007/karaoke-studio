/* Karaoke Studio v0.0.1-alpha — 2-Mode Onboarding (Shared Library vs Local Only)
 * - Public Tauri build hides /admin completely.
 * - Mode 1 ("Kết nối thư viện chung"): 1-click connect to pre-configured Worker URL, plays from Rust SSD cache when running in Tauri.
 * - Mode 2 ("Thư viện riêng của tôi"): Local-only storage, repo_dir picker for venv/app.py, mechanism overview + guides for each field.
 */
(function () {
  "use strict";

  const APP_VERSION = "0.0.1-alpha";
  // Live Cloudflare Pages web app URL (serves HTML + same-origin /api/* & /media/* proxy)
  const DEFAULT_SHARED_WEB_URL = "https://karaoke-studio-el8.pages.dev";
  // Pre-configured shared library gateway URL (Cloudflare Worker + Durable Objects)
  const DEFAULT_SHARED_GATEWAY_URL = "https://karaoke-media-gateway.karaohyeah.workers.dev";
  const STORAGE_KEY_PROFILE = "karaoke_desktop_profile_v1";
  const STORAGE_KEY_CHOSEN = "karaoke_mode_chosen_v1";

  let _modalEl = null;
  let _activeView = "pick"; // "pick" | "local"
  let _localTab = "overview"; // "overview" | "setup"

  function _isTauri() {
    return Boolean(window.__KARAOKE_TAURI__ || window.__TAURI__);
  }

  function _isPublicDesktopBuild() {
    return _isTauri() && window.__KARAOKE_ADMIN_BUILD__ !== true;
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
      mode: "unset",
      gateway_url: DEFAULT_SHARED_GATEWAY_URL,
      sep_engine: "local",
      local_model: "htdemucs",
      mvsep_api_key: "",
      local_cache_dir: "",
      repo_dir: "",
      max_cache_gb: 20,
    };
  }

  let _backendNotice = "";
  let _cacheStats = null;

  function _saveLocalProfile(profile) {
    try {
      localStorage.setItem(STORAGE_KEY_PROFILE, JSON.stringify(profile));
      localStorage.setItem(STORAGE_KEY_CHOSEN, "1");
    } catch (_) {}
  }

  function _applyAdminVisibility() {
    if (!_isPublicDesktopBuild()) return;
    const adminBtn = document.getElementById("btn-menu-admin-pro");
    if (adminBtn) adminBtn.style.display = "none";
  }

  function _ensureModal() {
    if (_modalEl) return _modalEl;
    const wrap = document.createElement("div");
    wrap.id = "desktop-mode-modal";
    wrap.className = "dm-backdrop";
    wrap.innerHTML = `<div class="dm-modal" role="dialog" aria-modal="true" aria-labelledby="dm-modal-title"></div>`;
    wrap.addEventListener("click", (e) => {
      if (e.target === wrap && localStorage.getItem(STORAGE_KEY_CHOSEN) === "1") {
        closeDesktopModeModal();
      }
    });
    document.body.appendChild(wrap);
    _modalEl = wrap;
    return wrap;
  }

  function _render() {
    const modal = _ensureModal();
    const box = modal.querySelector(".dm-modal");
    const canClose = localStorage.getItem(STORAGE_KEY_CHOSEN) === "1";
    const profile = _loadLocalProfile();

    if (_activeView === "pick") {
      const displayVer = window.__KARAOKE_VERSION__ || APP_VERSION;
      const cacheInfoHtml = (_isTauri() && _cacheStats)
        ? `<div class="dm-guide" style="margin-top:12px;display:flex;align-items:center;justify-content:space-between;gap:10px;">
            <span>💾 Cache nhạc SSD: <strong>${(_cacheStats.bytes / (1024 * 1024)).toFixed(1)} MB</strong> (${_cacheStats.files} file / tối đa ${_cacheStats.max_cache_gb || "∞"} GB)</span>
            <button type="button" class="dm-btn" id="dm-clear-mp3-cache" style="padding:4px 10px;font-size:12px;">Dọn cache</button>
          </div>`
        : "";
      box.innerHTML = `
        <div class="dm-head">
          <span class="dm-badge">Karaoke Studio v${_esc(displayVer)}</span>
          ${canClose ? `<button type="button" class="dm-btn" style="padding:5px 10px;" onclick="closeDesktopModeModal()">✕</button>` : ""}
        </div>
        <h2 id="dm-modal-title" class="dm-title">Chọn chế độ thư viện</h2>
        <p class="dm-sub">Bạn có thể đổi lại bất kỳ lúc nào trong <strong>☰ → Hệ thống → Chế độ thư viện</strong>.</p>
        <div class="dm-choice-grid">
          <button type="button" class="dm-card primary-card" id="dm-btn-connect-shared">
            <div class="dm-card-icon">🌐</div>
            <div class="dm-card-title">Kết nối thư viện chung</div>
            <div class="dm-card-desc">Nhấn 1 phát vào thẳng kho nhạc chung. Bản Desktop tự tải & phát từ cache SSD cục bộ cho mượt, không lag.</div>
            <div class="dm-card-cta">Vào hát ngay →</div>
          </button>
          <button type="button" class="dm-card" id="dm-btn-choose-local">
            <div class="dm-card-icon">💻</div>
            <div class="dm-card-title">Thư viện riêng của tôi</div>
            <div class="dm-card-desc">Toàn bộ bài hát, beat và lời được xử lý & lưu trực tiếp trên ổ cứng máy bạn (Local). Có hướng dẫn thiết lập chi tiết từng bước.</div>
            <div class="dm-card-cta">Xem cơ chế & thiết lập →</div>
          </button>
        </div>
        ${cacheInfoHtml}
        <div id="dm-status" class="dm-status"></div>
      `;
      box.querySelector("#dm-btn-connect-shared").onclick = _connectSharedLibrary;
      box.querySelector("#dm-btn-choose-local").onclick = () => {
        _activeView = "local";
        _localTab = "overview";
        _render();
      };
      const clrBtn = box.querySelector("#dm-clear-mp3-cache");
      if (clrBtn) {
        clrBtn.onclick = async () => {
          try {
            const freed = await _tauriInvoke("clear_media_cache", {});
            _cacheStats = await _tauriInvoke("get_media_cache_stats", {});
            const st = document.getElementById("dm-status");
            if (st) st.textContent = `🧹 Đã dọn ${(Number(freed || 0) / (1024 * 1024)).toFixed(1)} MB cache MP3.`;
            _render();
          } catch (_) {}
        };
      }
      return;
    }

    // Mode 2: Local-only overview + setup wizard (zero external cloud storage references)
    const overviewHtml = `
      <div class="dm-flow-grid">
        <div class="dm-flow-step">
          <strong>1. Tải nhạc từ YouTube</strong>
          Tìm bài hát hoặc dán link YouTube/YouTube Music, app tự tải luồng âm thanh chất lượng tốt nhất về máy bạn.
        </div>
        <div class="dm-flow-step">
          <strong>2. Tách beat thành Karaoke</strong>
          Chọn tách bằng <em>CPU/GPU ngay trên máy</em> (chạy offline) hoặc gửi qua <em>MVSep API</em> nếu máy yếu.
        </div>
        <div class="dm-flow-step">
          <strong>3. Tìm & đồng bộ lời từng chữ</strong>
          Tự tìm lời khớp nhất (Word-by-Word hoặc Line-by-Line) rồi lưu kèm file bài hát để mở lại tức thì.
        </div>
        <div class="dm-flow-step">
          <strong>4. Lưu gọn trong ổ cứng Local</strong>
          Mỗi bài (~2–3 MB nhạc + ảnh bìa + lời) nằm gọn trong thư mục trên máy bạn, hát offline không cần mạng.
        </div>
      </div>
      <div class="dm-guide">
        <strong>Lưu ý dung lượng & riêng tư:</strong> Toàn bộ thư viện cá nhân chỉ nằm trên máy tính của bạn. Bạn có thể tự đặt giới hạn dung lượng cache và dọn dẹp bất cứ lúc nào trong <em>☰ → Dọn bộ nhớ đệm</em>.
      </div>
      <div class="dm-footer">
        <button type="button" class="dm-btn" id="dm-back-pick">← Quay lại</button>
        <button type="button" class="dm-btn primary" id="dm-goto-setup">Tiếp theo: Thiết lập →</button>
      </div>
    `;

    const noticeHtml = _backendNotice
      ? `<div class="dm-guide" style="margin-bottom:12px;border-color:rgba(251,191,36,0.5);background:rgba(251,191,36,0.12);color:#fde68a;">⚠️ ${_esc(_backendNotice)}</div>`
      : "";

    const setupHtml = `
      ${noticeHtml}
      ${_isTauri() ? `
      <div class="dm-field">
        <label for="dm-repo-dir">Thư mục mã nguồn repo (chứa <code>app.py</code> &amp; <code>venv/</code>)</label>
        <input id="dm-repo-dir" class="dm-input" type="text" placeholder="/Users/ban/Documents/karaoke-local" value="${_esc(profile.repo_dir || "")}" />
        <details class="dm-guide">
          <summary>📖 Khi nào cần điền mục này?</summary>
          <ol>
            <li>Khi mở bản Desktop / Admin từ <code>/Applications/</code>, app cần biết đường dẫn tới thư mục repo có <code>venv/bin/python</code> (macOS) hoặc <code>venv\\Scripts\\python.exe</code> (Windows).</li>
            <li>Nếu cổng <code>8000</code> đã chạy sẵn, app sẽ tự dùng luôn mà không khởi động lại backend.</li>
          </ol>
        </details>
      </div>` : ""}
      <div class="dm-field">
        <label for="dm-sep-engine">Cách tách beat</label>
        <select id="dm-sep-engine" class="dm-select">
          <option value="local" ${profile.sep_engine !== "mvsep" ? "selected" : ""}>Tách trực tiếp trên máy (Khuyên dùng — không cần key)</option>
          <option value="mvsep" ${profile.sep_engine === "mvsep" ? "selected" : ""}>MVSep API (nhẹ máy, cần API key riêng)</option>
        </select>
      </div>

      <div id="dm-local-model-wrap" class="dm-field" style="${profile.sep_engine === "mvsep" ? "display:none;" : ""}">
        <label for="dm-local-model">Model tách beat trên máy</label>
        <select id="dm-local-model" class="dm-select">
          <option value="htdemucs" ${profile.local_model === "htdemucs" ? "selected" : ""}>Nhanh & nhẹ (khuyên dùng cho laptop thường)</option>
          <option value="model_bs_roformer_ep_317_sdr_12.9755.ckpt" ${profile.local_model === "model_bs_roformer_ep_317_sdr_12.9755.ckpt" ? "selected" : ""}>Siêu nét Roformer (cần GPU / máy khỏe)</option>
        </select>
        <details class="dm-guide">
          <summary>📖 Hướng dẫn chọn model phù hợp</summary>
          <ol>
            <li>Máy văn phòng / RAM 8GB: chọn <strong>Nhanh & nhẹ</strong> (model tự tải 1 lần duy nhất).</li>
            <li>Máy có Apple Silicon / GPU rời: chọn <strong>Siêu nét Roformer</strong> để vocal tách sạch hơn.</li>
          </ol>
        </details>
      </div>

      <div id="dm-mvsep-wrap" class="dm-field" style="${profile.sep_engine === "mvsep" ? "" : "display:none;"}">
        <label for="dm-mvsep-key">MVSep API Key</label>
        <input id="dm-mvsep-key" class="dm-input" type="password" placeholder="Dán API key từ mvsep.com (tùy chọn)" value="" autocomplete="off" />
        <details class="dm-guide">
          <summary>📖 Hướng dẫn lấy MVSep API Key</summary>
          <ol>
            <li>Mở <code>https://mvsep.com</code> và tạo tài khoản miễn phí.</li>
            <li>Vào mục <strong>Profile / API</strong> để sao chép API Token cá nhân.</li>
            <li>Dán vào ô trên — key được lưu cục bộ trên máy bạn.</li>
          </ol>
        </details>
      </div>

      <div class="dm-field">
        <label for="dm-cache-dir">Thư mục lưu kho nhạc Local</label>
        <input id="dm-cache-dir" class="dm-input" type="text" placeholder="Mặc định: songs_cache trong thư mục ứng dụng" value="${_esc(profile.local_cache_dir || "")}" />
        <details class="dm-guide">
          <summary>📖 Gợi ý chọn thư mục lưu trữ</summary>
          <ol>
            <li>Để trống nếu muốn dùng thư mục mặc định <code>songs_cache/</code>.</li>
            <li>Hoặc nhập đường dẫn ổ đĩa còn trống nhiều (ví dụ <code>D:\\KaraokeSongs</code> hoặc <code>/Users/ban/KaraokeSongs</code>).</li>
          </ol>
        </details>
      </div>

      <div class="dm-field">
        <label for="dm-max-cache">Giới hạn dung lượng cache Local (GB, 0 = không giới hạn)</label>
        <input id="dm-max-cache" class="dm-input" type="number" min="0" max="500" value="${Number(profile.max_cache_gb ?? 20)}" />
      </div>

      <div class="dm-field">
        <label for="dm-cookies">YouTube Cookies (tùy chọn — giúp tải ổn định hơn)</label>
        <textarea id="dm-cookies" class="dm-textarea" placeholder="Dán nội dung cookies.txt (Netscape format) nếu YouTube báo giới hạn..."></textarea>
        <details class="dm-guide">
          <summary>📖 Hướng dẫn lấy cookies.txt an toàn</summary>
          <ol>
            <li>Cài tiện ích xuất Netscape cookies trên trình duyệt cá nhân (như <em>Get cookies.txt LOCALLY</em>).</li>
            <li>Đăng nhập YouTube rồi bấm Export ra file <code>cookies.txt</code>.</li>
            <li>Không chia sẻ file này cho người khác. File chỉ lưu nội bộ trên máy bạn.</li>
          </ol>
        </details>
      </div>

      <div id="dm-status" class="dm-status"></div>
      <div class="dm-footer">
        <button type="button" class="dm-btn" id="dm-back-overview">← Xem cơ chế</button>
        <button type="button" class="dm-btn primary" id="dm-save-local">💾 Lưu & dùng thư viện Local</button>
      </div>
    `;

    box.innerHTML = `
      <div class="dm-head">
        <span class="dm-badge">Thư viện riêng (Local) · v${_esc(window.__KARAOKE_VERSION__ || APP_VERSION)}</span>
        ${canClose ? `<button type="button" class="dm-btn" style="padding:5px 10px;" onclick="closeDesktopModeModal()">✕</button>` : ""}
      </div>
      <h2 id="dm-modal-title" class="dm-title">Thiết lập thư viện Local trên máy</h2>
      <div class="dm-tabs">
        <button type="button" class="dm-tab ${_localTab === "overview" ? "active" : ""}" id="dm-tab-overview">ℹ️ Cơ chế hoạt động</button>
        <button type="button" class="dm-tab ${_localTab === "setup" ? "active" : ""}" id="dm-tab-setup">⚙️ Thiết lập & Hướng dẫn</button>
      </div>
      ${_localTab === "overview" ? overviewHtml : setupHtml}
    `;

    box.querySelector("#dm-tab-overview").onclick = () => {
      _localTab = "overview";
      _render();
    };
    box.querySelector("#dm-tab-setup").onclick = () => {
      _localTab = "setup";
      _render();
    };

    if (_localTab === "overview") {
      box.querySelector("#dm-back-pick").onclick = () => {
        _activeView = "pick";
        _render();
      };
      box.querySelector("#dm-goto-setup").onclick = () => {
        _localTab = "setup";
        _render();
      };
    } else {
      const engSel = box.querySelector("#dm-sep-engine");
      const localWrap = box.querySelector("#dm-local-model-wrap");
      const mvsepWrap = box.querySelector("#dm-mvsep-wrap");
      engSel.onchange = () => {
        const isMv = engSel.value === "mvsep";
        localWrap.style.display = isMv ? "none" : "";
        mvsepWrap.style.display = isMv ? "" : "none";
      };
      box.querySelector("#dm-back-overview").onclick = () => {
        _localTab = "overview";
        _render();
      };
      box.querySelector("#dm-save-local").onclick = _saveLocalSetup;
    }
  }

  function _esc(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  async function _connectSharedLibrary() {
    const st = document.getElementById("dm-status");
    if (st) st.textContent = "⏳ Đang kết nối tới thư viện chung...";
    const profile = {
      ..._loadLocalProfile(),
      mode: "shared_cloud",
      gateway_url: DEFAULT_SHARED_WEB_URL,
      worker_url: DEFAULT_SHARED_GATEWAY_URL,
    };
    _saveLocalProfile(profile);
    if (_isTauri()) {
      try {
        await _tauriInvoke("save_app_profile", {
          profile: {
            mode: "shared_cloud",
            gateway_url: DEFAULT_SHARED_WEB_URL,
            local_cache_dir: profile.local_cache_dir || "",
            repo_dir: profile.repo_dir || "",
            max_cache_gb: Number(profile.max_cache_gb ?? 20),
          },
        });
      } catch (_) {}
      const target = DEFAULT_SHARED_WEB_URL.replace(/\/+$/, "") + "/";
      if (window.location.origin !== DEFAULT_SHARED_WEB_URL.replace(/\/+$/, "")) {
        window.location.href = target;
        return;
      }
    }
    closeDesktopModeModal();
    if (typeof invalidateLibraryCache === "function") invalidateLibraryCache();
    if (typeof showToast === "function") showToast("🌐 Đã kết nối thư viện chung!");
  }

  async function _saveLocalSetup() {
    const st = document.getElementById("dm-status");
    const sepEngine = document.getElementById("dm-sep-engine")?.value || "local";
    const localModel = document.getElementById("dm-local-model")?.value || "htdemucs";
    const mvsepKey = (document.getElementById("dm-mvsep-key")?.value || "").trim();
    const cacheDir = (document.getElementById("dm-cache-dir")?.value || "").trim();
    const repoDirEl = document.getElementById("dm-repo-dir");
    const repoDir = repoDirEl ? repoDirEl.value.trim() : (_loadLocalProfile().repo_dir || "");
    const maxCacheGb = Math.max(0, Number(document.getElementById("dm-max-cache")?.value || 20));
    const cookiesTxt = (document.getElementById("dm-cookies")?.value || "").trim();

    if (st) st.textContent = "⏳ Đang lưu cấu hình Local...";

    const profile = {
      mode: "personal_local",
      gateway_url: DEFAULT_SHARED_WEB_URL,
      worker_url: DEFAULT_SHARED_GATEWAY_URL,
      sep_engine: sepEngine,
      local_model: localModel,
      local_cache_dir: cacheDir,
      repo_dir: repoDir,
      max_cache_gb: maxCacheGb,
    };
    _saveLocalProfile(profile);

    if (_isTauri()) {
      try {
        await _tauriInvoke("save_app_profile", {
          profile: {
            mode: "personal_local",
            gateway_url: DEFAULT_SHARED_WEB_URL,
            local_cache_dir: cacheDir,
            repo_dir: repoDir,
            max_cache_gb: maxCacheGb,
          },
        });
        await _tauriInvoke("start_local_backend", {});
        _backendNotice = "";
      } catch (err) {
        _backendNotice = String(err || "Không tìm thấy venv trong thư mục repo.");
        if (st) st.textContent = `⚠️ ${_backendNotice}`;
        return;
      }
    }

    // Only sync settings to a real Local backend (never POST to Cloudflare Pages!)
    const isLocalOrigin = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname || "");
    const localBase = isLocalOrigin ? "" : (_isTauri() ? "http://127.0.0.1:8000" : "");
    if (isLocalOrigin || _isTauri()) {
      try {
        await fetch(`${localBase}/api/separator-config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            engine: sepEngine,
            colab_url: "",
            local_model: localModel,
            karaoke_mode: "backing",
            auto_align_lyrics: true,
            prefer_official_inst: true,
          }),
        });
      } catch (_) {}

      if (cookiesTxt) {
        try {
          await fetch(`${localBase}/api/system/cookies`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cookies_text: cookiesTxt }),
          });
        } catch (_) {}
      }

      if (mvsepKey) {
        try {
          await fetch(`${localBase}/api/system/mvsep-key`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: mvsepKey }),
          });
        } catch (_) {}
      }

      if (!isLocalOrigin && _isTauri()) {
        window.location.href = "http://127.0.0.1:8000/";
        return;
      }
    }

    closeDesktopModeModal();
    if (typeof showToast === "function") showToast("💻 Đã lưu cấu hình thư viện Local!");
  }

  // Option A (Tauri desktop): download & cache Worker MP3s to local SSD and return 127.0.0.1 Range URLs.
  // Falls back cleanly to original HTTPS Worker URLs on normal web or any download error.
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

  window.openDesktopModeModal = function (startView, startTab) {
    _activeView = startView === "local" ? "local" : "pick";
    _localTab = startTab === "setup" ? "setup" : "overview";
    _render();
    _ensureModal().classList.add("open");
    if (_isTauri()) {
      Promise.all([
        _tauriInvoke("get_app_profile", {}),
        _tauriInvoke("get_media_cache_stats", {}),
      ])
        .then(([rustProfile, stats]) => {
          if (rustProfile && typeof rustProfile === "object") {
            const merged = { ..._loadLocalProfile(), ...rustProfile };
            try { localStorage.setItem(STORAGE_KEY_PROFILE, JSON.stringify(merged)); } catch (_) {}
          }
          if (stats && typeof stats === "object") _cacheStats = stats;
          _render();
        })
        .catch(() => {});
    }
  };

  window.closeDesktopModeModal = function () {
    if (_modalEl) _modalEl.classList.remove("open");
  };

  async function _init() {
    _applyAdminVisibility();
    if (!_isTauri()) return;
    const isAdminBuild = window.__KARAOKE_ADMIN_BUILD__ === true;
    const isLocalOrigin = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname || "");
    try {
      const rustProfile = await _tauriInvoke("get_app_profile", {});
      if (rustProfile && typeof rustProfile === "object") {
        try {
          localStorage.setItem(STORAGE_KEY_PROFILE, JSON.stringify({ ..._loadLocalProfile(), ...rustProfile }));
        } catch (_) {}
      }
      const needLocal = isAdminBuild || rustProfile?.mode === "personal_local";
      if (needLocal) {
        const status = await _tauriInvoke("get_backend_status", {});
        if (status && !status.running && (!status.venv_found || status.last_error)) {
          _backendNotice =
            status.last_error ||
            "Chưa tìm thấy venv Python trong thư mục repo. Hãy nhập repo_dir để khởi động backend Local/Admin.";
          setTimeout(() => window.openDesktopModeModal("local", "setup"), 180);
          return;
        }
        // Admin build (or already configured Local mode) running on 127.0.0.1 should never pop up the server picker!
        if (isLocalOrigin) {
          try { localStorage.setItem(STORAGE_KEY_CHOSEN, "1"); } catch (_) {}
          return;
        }
      }
    } catch (_) {}
    if (isAdminBuild && isLocalOrigin) {
      try { localStorage.setItem(STORAGE_KEY_CHOSEN, "1"); } catch (_) {}
      return;
    }
    // Auto-open on first launch inside Public Tauri desktop app only
    if (localStorage.getItem(STORAGE_KEY_CHOSEN) !== "1") {
      setTimeout(() => window.openDesktopModeModal("pick"), 250);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", _init);
  } else {
    _init();
  }
})();
