(function () {
  "use strict";

  const dot = document.getElementById("dot");
  const statusText = document.getElementById("status-text");
  const statusSub = document.getElementById("status-sub");

  chrome.runtime.sendMessage(
    { action: "yt.status", payload: { refresh: true } },
    (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok || !resp.data) {
        statusText.textContent = "Không kiểm tra được trạng thái";
        statusSub.textContent = (chrome.runtime.lastError && chrome.runtime.lastError.message) || "";
        return;
      }
      const d = resp.data;
      if (d.signedIn) {
        dot.classList.add("ok");
        const acc = d.account;
        statusText.textContent = (acc && acc.name) ? `Đã đăng nhập: ${acc.name}` : "Đã đăng nhập YouTube Music";
        statusSub.textContent = (acc && acc.email) || `authUser #${(acc && acc.authUser) || "0"}`;
      } else {
        statusText.textContent = "Chưa đăng nhập YouTube Music";
        statusSub.textContent = "Mở YT Music để đăng nhập và đồng bộ Liked / Lịch sử.";
      }
    }
  );

  document.getElementById("open-zunni").addEventListener("click", () => {
    chrome.tabs.create({ url: "https://karaoke-studio-el8.pages.dev/zunni" });
  });

  document.getElementById("open-ytm").addEventListener("click", () => {
    chrome.tabs.create({ url: "https://music.youtube.com" });
  });
})();
