/* Lightweight custom HTML confirm/prompt dialogs.
 * Works identically in Tauri WKWebView (macOS), WebView2 (Windows), and browsers
 * where native window.confirm() / window.prompt() may return false/null silently.
 */
(function () {
  "use strict";

  let _styleInjected = false;

  function _injectStyle() {
    if (_styleInjected || document.getElementById("ui-dlg-style")) {
      _styleInjected = true;
      return;
    }
    const style = document.createElement("style");
    style.id = "ui-dlg-style";
    style.textContent = `
      .ui-dlg-backdrop {
        position: fixed;
        inset: 0;
        z-index: 99999;
        background: rgba(6, 8, 16, 0.72);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
      }
      .ui-dlg-box {
        width: min(440px, 100%);
        border-radius: 18px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        background: rgba(20, 23, 36, 0.98);
        box-shadow: 0 28px 72px rgba(0, 0, 0, 0.6);
        padding: 20px 22px;
        color: #f5f7ff;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif;
      }
      .ui-dlg-title {
        font-size: 16px;
        font-weight: 700;
        margin: 0 0 8px;
        color: #fff;
      }
      .ui-dlg-msg {
        font-size: 13.5px;
        line-height: 1.5;
        color: rgba(235, 240, 255, 0.85);
        white-space: pre-wrap;
        word-break: break-word;
        margin: 0 0 14px;
      }
      .ui-dlg-input {
        width: 100%;
        box-sizing: border-box;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.2);
        background: rgba(8, 10, 18, 0.85);
        color: #fff;
        padding: 10px 12px;
        font-size: 13.5px;
        font-family: inherit;
        margin-bottom: 16px;
        outline: none;
      }
      .ui-dlg-input:focus {
        border-color: rgba(251, 113, 133, 0.75);
        box-shadow: 0 0 0 3px rgba(251, 113, 133, 0.16);
      }
      .ui-dlg-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
      }
      .ui-dlg-btn {
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        background: rgba(255, 255, 255, 0.08);
        color: #fff;
        padding: 8px 16px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      .ui-dlg-btn.primary {
        background: linear-gradient(135deg, #fb7185, #e11d48);
        border-color: transparent;
      }
      .ui-dlg-btn.danger {
        background: linear-gradient(135deg, #ef4444, #b91c1c);
        border-color: transparent;
      }
    `;
    document.head.appendChild(style);
    _styleInjected = true;
  }

  window.uiConfirm = function (message, opts = {}) {
    return new Promise((resolve) => {
      _injectStyle();
      const backdrop = document.createElement("div");
      backdrop.className = "ui-dlg-backdrop";
      const box = document.createElement("div");
      box.className = "ui-dlg-box";
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-modal", "true");

      if (opts.title) {
        const h = document.createElement("div");
        h.className = "ui-dlg-title";
        h.textContent = String(opts.title);
        box.appendChild(h);
      }
      const p = document.createElement("div");
      p.className = "ui-dlg-msg";
      p.textContent = String(message || "");
      box.appendChild(p);

      const actions = document.createElement("div");
      actions.className = "ui-dlg-actions";
      const btnCancel = document.createElement("button");
      btnCancel.type = "button";
      btnCancel.className = "ui-dlg-btn";
      btnCancel.textContent = opts.cancelText || "Hủy";

      const btnOk = document.createElement("button");
      btnOk.type = "button";
      btnOk.className = "ui-dlg-btn " + (opts.danger ? "danger" : "primary");
      btnOk.textContent = opts.okText || "Xác nhận";

      actions.appendChild(btnCancel);
      actions.appendChild(btnOk);
      box.appendChild(actions);
      backdrop.appendChild(box);
      document.body.appendChild(backdrop);

      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKey);
        backdrop.remove();
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === "Escape") { e.preventDefault(); done(false); }
        else if (e.key === "Enter") { e.preventDefault(); done(true); }
      };
      document.addEventListener("keydown", onKey);
      backdrop.addEventListener("click", (e) => { if (e.target === backdrop) done(false); });
      btnCancel.onclick = () => done(false);
      btnOk.onclick = () => done(true);
      btnOk.focus();
    });
  };

  window.uiPrompt = function (message, defaultValue = "", opts = {}) {
    return new Promise((resolve) => {
      _injectStyle();
      const backdrop = document.createElement("div");
      backdrop.className = "ui-dlg-backdrop";
      const box = document.createElement("div");
      box.className = "ui-dlg-box";
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-modal", "true");

      if (opts.title) {
        const h = document.createElement("div");
        h.className = "ui-dlg-title";
        h.textContent = String(opts.title);
        box.appendChild(h);
      }
      const p = document.createElement("div");
      p.className = "ui-dlg-msg";
      p.textContent = String(message || "");
      box.appendChild(p);

      const input = document.createElement("input");
      input.type = "text";
      input.className = "ui-dlg-input";
      input.value = String(defaultValue ?? "");
      if (opts.placeholder) input.placeholder = String(opts.placeholder);
      box.appendChild(input);

      const actions = document.createElement("div");
      actions.className = "ui-dlg-actions";
      const btnCancel = document.createElement("button");
      btnCancel.type = "button";
      btnCancel.className = "ui-dlg-btn";
      btnCancel.textContent = opts.cancelText || "Hủy";

      const btnOk = document.createElement("button");
      btnOk.type = "button";
      btnOk.className = "ui-dlg-btn primary";
      btnOk.textContent = opts.okText || "Lưu";

      actions.appendChild(btnCancel);
      actions.appendChild(btnOk);
      box.appendChild(actions);
      backdrop.appendChild(box);
      document.body.appendChild(backdrop);

      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKey);
        backdrop.remove();
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === "Escape") { e.preventDefault(); done(null); }
        else if (e.key === "Enter") { e.preventDefault(); done(input.value); }
      };
      document.addEventListener("keydown", onKey);
      backdrop.addEventListener("click", (e) => { if (e.target === backdrop) done(null); });
      btnCancel.onclick = () => done(null);
      btnOk.onclick = () => done(input.value);
      input.focus();
      input.select();
    });
  };

  window.safeJson = async function (res, fallbackMsg) {
    const text = await res.text();
    try {
      return text ? JSON.parse(text) : {};
    } catch (_) {
      const code = res && res.status ? `HTTP ${res.status}` : "phản hồi không hợp lệ";
      throw new Error(fallbackMsg || `Server đang khởi động lại hoặc tạm lỗi (${code}) — thử lại sau vài giây!`);
    }
  };
})();
