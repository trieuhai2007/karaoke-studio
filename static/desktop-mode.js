/* Karaoke Studio v1.0.0 — 2-Mode Onboarding (Shared Library vs Local Only)
 * - Public Tauri build hides /admin completely.
 * - Mode 1 ("Kết nối thư viện chung"): 1-click connect to pre-configured Worker URL, zero extra input.
 * - Mode 2 ("Thư viện riêng của tôi"): Local-only storage, mechanism overview + guides for each field.
 */
(function () {
  "use strict";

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
      max_cache_gb: 20,
    };
  }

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
      box.innerHTML = `
        <div class="dm-head">
          <span class="dm-badge">Karaoke Studio v1.0.0</span>
          ${canClose ? `<button type="button" class="dm-btn" style="padding:5px 10px;" onclick="closeDesktopModeModal()">✕</button>` : ""}
        </div>
        <h2 id="dm-modal-title" class="dm-title">Chọn chế độ thư viện</h2>
        <p class="dm-sub">Bạn có thể đổi lại bất kỳ lúc nào trong <strong>☰ → Hệ thống → Chế độ thư viện</strong>.</p>
        <div class="dm-choice-grid">
          <button type="button" class="dm-card primary-card" id="dm-btn-connect-shared">
            <div class="dm-card-icon">🌐</div>
            <div class="dm-card-title">Kết nối thư viện chung</div>
            <div class="dm-card-desc">Nhấn 1 phát để vào thẳng kho nhạc chung đã tách sẵn beat & lời chạy từng chữ. Không cần cấu hình, không cần đăng nhập.</div>
            <div class="dm-card-cta">Vào hát ngay →</div>
          </button>
          <button type="button" class="dm-card" id="dm-btn-choose-local">
            <div class="dm-card-icon">💻</div>
            <div class="dm-card-title">Thư viện riêng của tôi</div>
            <div class="dm-card-desc">Toàn bộ bài hát, beat và lời được xử lý & lưu trực tiếp trên ổ cứng máy bạn (Local). Có hướng dẫn thiết lập chi tiết từng bước.</div>
            <div class="dm-card-cta">Xem cơ chế & thiết lập →</div>
          </button>
        </div>
        <div id="dm-status" class="dm-status"></div>
      `;
      box.querySelector("#dm-btn-connect-shared").onclick = _connectSharedLibrary;
      box.querySelector("#dm-btn-choose-local").onclick = () => {
        _activeView = "local";
        _localTab = "overview";
        _render();
      };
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

    const setupHtml = `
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
        <span class="dm-badge">Thư viện riêng (Local)</span>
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
            max_cache_gb: maxCacheGb,
          },
        });
        await _tauriInvoke("start_local_backend", {});
      } catch (_) {}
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

  window.openDesktopModeModal = function (startView) {
    _activeView = startView === "local" ? "local" : "pick";
    _localTab = "overview";
    _render();
    _ensureModal().classList.add("open");
  };

  window.closeDesktopModeModal = function () {
    if (_modalEl) _modalEl.classList.remove("open");
  };

  function _init() {
    _applyAdminVisibility();
    // Auto-open on first launch inside Tauri desktop app
    if (_isTauri() && localStorage.getItem(STORAGE_KEY_CHOSEN) !== "1") {
      setTimeout(() => window.openDesktopModeModal("pick"), 250);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", _init);
  } else {
    _init();
  }
})();
