/* Zunni Music Bridge — Content Script Relay */
(function () {
  "use strict";

  const EXT_VERSION = "2.0.3";
  try {
    document.documentElement.dataset.zunniExt = EXT_VERSION;
  } catch (_) {}

  function announce() {
    window.postMessage(
      { source: "zunni-ext", type: "READY", version: EXT_VERSION },
      "*"
    );
  }

  announce();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", announce, { once: true });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== "zunni-page" || !msg.action || !msg.id) return;

    chrome.runtime.sendMessage(
      { action: msg.action, payload: msg.payload || {} },
      (response) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr) {
          window.postMessage(
            {
              source: "zunni-ext",
              id: msg.id,
              ok: false,
              error: lastErr.message || "Extension runtime error",
            },
            "*"
          );
          return;
        }
        window.postMessage(
          Object.assign({ source: "zunni-ext", id: msg.id }, response || { ok: false, error: "Empty response" }),
          "*"
        );
      }
    );
  });
})();
