/* Karaoke Music — iOS 12.5.8 / Safari 12 (iPhone 6) Ultra-Light Player
 * Strictly ES5 syntax (var / function / XMLHttpRequest) — NO ?., NO ??, NO let/const/arrow,
 * NO replaceAll, NO Object.fromEntries, NO AbortController, NO AMLL WebGL bundle.
 */
(function () {
  "use strict";

  var audio = document.getElementById("ios-audio");
  var seekBar = document.getElementById("seek-bar");

  var library = [];
  var filtered = [];
  var renderLimit = 60;
  var currentTab = "player";
  var currentCat = "all";
  var currentMood = "auto";
  var searchQuery = "";
  var searchTimer = null;

  var currentSong = null;
  var currentOriginalUrl = "";
  var loadToken = 0;
  var syncOffsetMs = 0;
  var lyrics = []; // [{ startMs, endMs, text, words: [{startMs, endMs, text}] }]
  var activeLineIdx = -1;
  var lyricTimer = null;

  var shuffleOn = false;
  var repeatMode = "all"; // "off" | "all" | "one"
  var autoplayOn = true;
  var titleLyricOn = false;
  var userSeeking = false;

  var historyIds = [];
  var favMap = {};
  var availableMap = null;
  var availableCount = 0;
  var toastTimer = null;

  try {
    var savedFav = localStorage.getItem("ios_music_favs");
    if (savedFav) favMap = JSON.parse(savedFav) || {};
  } catch (e) {}

  try {
    var savedMood = localStorage.getItem("ios_music_mood");
    if (savedMood) currentMood = savedMood;
  } catch (e) {}

  try {
    var savedTitleLyr = localStorage.getItem("ios_music_title_lyric");
    if (savedTitleLyr === "1") titleLyricOn = true;
  } catch (e) {}

  var MOOD_KEYWORDS = {
    chill: ["buon", "co don", "khoc", "chia tay", "nguoi cu", "mua", "nho", "dau", "lac", "xa", "sad", "cry", "miss", "alone", "blue", "ballad", "acoustic", "lofi", "slow", "rain", "gone", "hurt"],
    hype: ["remix", "edm", "dance", "party", "dj", "nonstop", "rap", "trap", "rock", "pop", "upbeat", "summer", "fire", "beat", "vinahouse", "bass", "night out", "club", "run", "jump"],
    love: ["yeu", "thuong", "anh", "em", "tim", "cuoi", "hanh phuc", "mai mai", "hon", "tinh", "love", "heart", "baby", "kiss", "forever", "sweet", "wedding", "marry", "darling"],
    night: ["dem", "khuya", "muon", "ngoi", "trang", "sao", "giac mo", "mo", "sleep", "night", "midnight", "moon", "dream", "star", "quiet", "chill", "city"]
  };

  function showToast(msg) {
    var el = document.getElementById("toast");
    if (!el) return;
    el.textContent = String(msg || "");
    el.className = "toast show";
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.className = "toast";
    }, 2400);
  }

  function setStatus(msg) {
    var el = document.getElementById("player-status");
    if (el) el.textContent = String(msg || "");
  }

  function fmtTime(sec) {
    var s = Math.floor(Number(sec) || 0);
    if (s < 0) s = 0;
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ":" + (r < 10 ? "0" + r : r);
  }

  function normText(str) {
    var s = String(str || "").toLowerCase();
    s = s.replace(/đ/g, "d").replace(/Đ/g, "d");
    if (typeof s.normalize === "function") {
      try {
        s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      } catch (e) {}
    }
    return s.replace(/[^a-z0-9\s]+/g, " ").replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function httpGetJson(url, cb) {
    var xhr = new XMLHttpRequest();
    xhr.open("GET", url, true);
    xhr.timeout = 15000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          cb(null, JSON.parse(xhr.responseText));
        } catch (err) {
          cb(err, null);
        }
      } else {
        cb(new Error("HTTP " + xhr.status), null);
      }
    };
    xhr.ontimeout = function () { cb(new Error("Timeout"), null); };
    xhr.onerror = function () { cb(new Error("Network error"), null); };
    xhr.send(null);
  }

  function httpPostJson(url, timeoutMs, cb) {
    var xhr = new XMLHttpRequest();
    xhr.open("POST", url, true);
    xhr.timeout = timeoutMs || 120000;
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          cb(null, JSON.parse(xhr.responseText));
        } catch (err) {
          cb(err, null);
        }
      } else {
        var msg = "HTTP " + xhr.status;
        try {
          var body = JSON.parse(xhr.responseText);
          if (body && body.detail) msg = String(body.detail);
        } catch (e) {}
        cb(new Error(msg), null);
      }
    };
    xhr.ontimeout = function () { cb(new Error("Quá thời gian tải từ YouTube"), null); };
    xhr.onerror = function () { cb(new Error("Lỗi kết nối mạng"), null); };
    xhr.send("{}");
  }

  function saveFavs() {
    try {
      localStorage.setItem("ios_music_favs", JSON.stringify(favMap));
    } catch (e) {}
  }

  function isFav(vid) {
    return Boolean(vid && favMap[vid]);
  }

  function syncFavUI() {
    var btn = document.getElementById("btn-fav");
    if (!btn) return;
    var active = currentSong && isFav(currentSong.video_id);
    btn.className = "icon-btn" + (active ? " active" : "");
    btn.textContent = active ? "♥" : "♡";
  }

  function syncTopPills() {
    var tBtn = document.getElementById("btn-title-lyric");
    if (tBtn) {
      tBtn.className = "tb-pill" + (titleLyricOn ? " active" : "");
    }
    var rBtn = document.getElementById("btn-repeat");
    if (rBtn) {
      rBtn.className = "ctrl-sm" + (repeatMode !== "off" ? " active" : "");
      rBtn.textContent = repeatMode === "one" ? "↻1" : "↻";
    }
    var sBtn = document.getElementById("btn-shuffle");
    if (sBtn) sBtn.className = "ctrl-sm" + (shuffleOn ? " active" : "");
    var aBtn = document.getElementById("btn-autoplay");
    if (aBtn) {
      aBtn.className = "mini-toggle" + (autoplayOn ? " active" : "");
      aBtn.textContent = autoplayOn ? "BẬT" : "TẮT";
    }
    var chips = document.querySelectorAll("#mood-chips .chip");
    for (var i = 0; i < chips.length; i++) {
      var m = chips[i].getAttribute("data-mood");
      chips[i].className = "chip" + (m === currentMood ? " active" : "");
    }
  }

  function updateDocumentTitle(lyricLine) {
    if (!currentSong) {
      document.title = "Karaoke Music";
      return;
    }
    var base = (currentSong.title || "Bài hát") + " — " + (currentSong.artist || "Karaoke Music");
    if (titleLyricOn && lyricLine && !audio.paused) {
      document.title = lyricLine + " · " + (currentSong.artist || "");
    } else {
      document.title = base;
    }
  }

  function updateMediaSession(song) {
    if (typeof navigator === "undefined" || !navigator.mediaSession) return;
    try {
      if (typeof window.MediaMetadata === "function" && song) {
        var artUrl = song.thumbnail || ("/api/thumb/" + encodeURIComponent(song.video_id));
        if (artUrl.charAt(0) === "/") {
          artUrl = window.location.origin + artUrl;
        }
        navigator.mediaSession.metadata = new window.MediaMetadata({
          title: song.title || "Karaoke Music",
          artist: song.artist || "",
          album: "Karaoke Music",
          artwork: [{ src: artUrl, sizes: "512x512", type: "image/jpeg" }]
        });
      }
      navigator.mediaSession.setActionHandler("play", function () { audio.play(); });
      navigator.mediaSession.setActionHandler("pause", function () { audio.pause(); });
      navigator.mediaSession.setActionHandler("previoustrack", function () { iosPrev(); });
      navigator.mediaSession.setActionHandler("nexttrack", function () { iosNext(); });
    } catch (e) {}
  }

  /* ---- Lyrics Parser (TTML + LRC, Safari 12 safe) ---- */
  function parseTsMs(str) {
    if (!str) return 0;
    var s = String(str).replace(/^\s+|\s+$/g, "");
    var parts = s.split(":");
    if (parts.length === 3) {
      return Math.round((parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2])) * 1000);
    }
    if (parts.length === 2) {
      return Math.round((parseFloat(parts[0]) * 60 + parseFloat(parts[1])) * 1000);
    }
    if (s.indexOf("ms") !== -1) return Math.round(parseFloat(s));
    return Math.round((parseFloat(s) || 0) * 1000);
  }

  function stripTags(html) {
    return String(html || "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
  }

  function parseTtml(raw) {
    var out = [];
    if (!raw || raw.indexOf("<p") === -1) return out;
    var xmlText = String(raw);
    if (xmlText.indexOf("xmlns:itunes") === -1 && xmlText.indexOf("itunes:") !== -1) {
      xmlText = xmlText.replace("<tt", "<tt xmlns:itunes=\"http://music.apple.com/lyric-ttml-internal\"");
    }
    if (xmlText.indexOf("xmlns:ttm") === -1 && xmlText.indexOf("ttm:") !== -1) {
      xmlText = xmlText.replace("<tt", "<tt xmlns:ttm=\"http://www.w3.org/ns/ttml#metadata\"");
    }
    try {
      var parser = new DOMParser();
      var doc = parser.parseFromString(xmlText, "text/xml");
      if (!doc.getElementsByTagName("parsererror").length) {
        var ps = doc.getElementsByTagName("p");
        for (var i = 0; i < ps.length; i++) {
          var p = ps[i];
          var b = p.getAttribute("begin");
          if (!b) continue;
          var e = p.getAttribute("end");
          var startMs = parseTsMs(b);
          var endMs = e ? parseTsMs(e) : startMs + 4000;
          var spans = p.getElementsByTagName("span");
          var words = [];
          var textBuf = "";
          if (spans && spans.length) {
            for (var j = 0; j < spans.length; j++) {
              var sp = spans[j];
              var role = sp.getAttribute("ttm:role") || "";
              if (role === "x-translation" || role === "x-roman") continue;
              var wt = String(sp.textContent || "");
              var sb = sp.getAttribute("begin");
              var se = sp.getAttribute("end");
              if (sb && wt.replace(/\s+/g, "")) {
                words.push({
                  startMs: parseTsMs(sb),
                  endMs: se ? parseTsMs(se) : parseTsMs(sb) + 300,
                  text: wt
                });
              }
            }
            textBuf = String(p.textContent || "").replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
          } else {
            textBuf = String(p.textContent || "").replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
          }
          if (textBuf) {
            out.push({ startMs: startMs, endMs: endMs, text: textBuf, words: words });
          }
        }
      }
    } catch (err) {}

    if (!out.length) {
      var re = /<p\b[^>]*begin=["']([^"']+)["'][^>]*>([\s\S]*?)<\/p>/gi;
      var m;
      while ((m = re.exec(xmlText)) !== null) {
        var st = parseTsMs(m[1]);
        var txt = stripTags(m[2]);
        if (txt) out.push({ startMs: st, endMs: st + 4000, text: txt, words: [] });
      }
    }
    return out;
  }

  function parseLrc(raw) {
    var out = [];
    if (!raw) return out;
    var lines = String(raw).split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var m = /^\[(\d{1,2}):(\d{2}(?:\.\d{1,3})?)\](.*)$/.exec(line);
      if (!m) continue;
      var st = Math.round((parseInt(m[1], 10) * 60 + parseFloat(m[2])) * 1000);
      var txt = String(m[3] || "").replace(/<\d{1,2}:\d{2}(?:\.\d{1,3})?>/g, "").replace(/^\s+|\s+$/g, "");
      if (txt) out.push({ startMs: st, endMs: st + 4000, text: txt, words: [] });
    }
    for (var k = 0; k < out.length - 1; k++) {
      out[k].endMs = Math.max(out[k].startMs + 500, out[k + 1].startMs);
    }
    return out;
  }

  function parseLyricsAny(song) {
    var lines = [];
    if (song.ttml) lines = parseTtml(song.ttml);
    if (!lines.length && song.lrc) {
      if (String(song.lrc).indexOf("<tt") !== -1 || String(song.lrc).indexOf("<p ") !== -1) {
        lines = parseTtml(song.lrc);
      } else {
        lines = parseLrc(song.lrc);
      }
    }
    lines.sort(function (a, b) { return a.startMs - b.startMs; });
    return lines;
  }

  function renderLyrics() {
    var box = document.getElementById("lyrics-box");
    var titleEl = document.getElementById("lyr-title");
    var subEl = document.getElementById("lyr-sub");
    if (titleEl) titleEl.textContent = currentSong ? (currentSong.title || "Lời bài hát") : "Lời bài hát";
    if (subEl) subEl.textContent = currentSong ? (currentSong.artist || "") : "Chưa chọn bài";
    if (!box) return;
    activeLineIdx = -1;
    if (!lyrics.length) {
      box.innerHTML = "<div class=\"lyrics-empty\">Bài này chưa có lời đồng bộ.</div>";
      document.getElementById("il-cur").textContent = "Chưa có lời đồng bộ";
      document.getElementById("il-next").textContent = "";
      return;
    }
    var html = [];
    for (var i = 0; i < lyrics.length; i++) {
      html.push(
        "<div class=\"lyr-line\" data-idx=\"" + i + "\" onclick=\"iosSeekToMs(" + lyrics[i].startMs + ")\">" +
        escapeHtml(lyrics[i].text) +
        "</div>"
      );
    }
    box.innerHTML = html.join("");
    document.getElementById("il-cur").textContent = lyrics[0].text;
    document.getElementById("il-next").textContent = lyrics[1] ? lyrics[1].text : "";
  }

  function updateLyricTick() {
    if (!lyrics.length || !currentSong) return;
    var curMs = Math.round((audio.currentTime || 0) * 1000) + syncOffsetMs;
    var idx = -1;
    for (var i = 0; i < lyrics.length; i++) {
      if (lyrics[i].startMs <= curMs + 150) idx = i;
      else break;
    }
    if (idx !== activeLineIdx) {
      var prevIdx = activeLineIdx;
      activeLineIdx = idx;
      var box = document.getElementById("lyrics-box");
      if (box) {
        var nodes = box.querySelectorAll(".lyr-line");
        if (prevIdx >= 0 && nodes[prevIdx]) {
          nodes[prevIdx].className = "lyr-line past";
        }
        if (idx >= 0 && nodes[idx]) {
          nodes[idx].className = "lyr-line active";
          // Center active line gently
          if (currentTab === "lyrics") {
            var targetTop = nodes[idx].offsetTop - Math.floor(box.parentNode.clientHeight * 0.36);
            if (targetTop < 0) targetTop = 0;
            box.parentNode.scrollTop = targetTop;
          }
        }
      }
      var curEl = document.getElementById("il-cur");
      var nextEl = document.getElementById("il-next");
      if (curEl) curEl.textContent = idx >= 0 ? lyrics[idx].text : (lyrics[0] ? lyrics[0].text : "");
      if (nextEl) nextEl.textContent = lyrics[idx + 1] ? lyrics[idx + 1].text : "";
      if (titleLyricOn && idx >= 0) {
        updateDocumentTitle(lyrics[idx].text);
      }
    }
  }

  function startLyricTimer() {
    stopLyricTimer();
    lyricTimer = setInterval(updateLyricTick, 220);
  }

  function stopLyricTimer() {
    if (lyricTimer) {
      clearInterval(lyricTimer);
      lyricTimer = null;
    }
  }

  /* ---- Library & Mood Filtering ---- */
  function detectLang(song) {
    var cat = String(song.category || song.lang || "").toLowerCase();
    if (cat === "vi" || cat === "en" || cat === "kr" || cat === "jp" || cat === "cn") return cat;
    var txt = String(song.title || "") + " " + String(song.artist || "");
    if (/[\uac00-\ud7af]/.test(txt)) return "kr";
    if (/[\u3040-\u30ff]/.test(txt)) return "jp";
    if (/[\u4e00-\u9fff]/.test(txt)) return "cn";
    if (/[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i.test(txt)) return "vi";
    return "en";
  }

  function isPlayable(vid) {
    if (!availableMap) return true;
    return Boolean(vid && availableMap[vid]);
  }

  function applyFilter() {
    var qNorm = normText(searchQuery);
    var out = [];
    for (var i = 0; i < library.length; i++) {
      var s = library[i];
      if (currentCat === "playable" && !isPlayable(s.video_id)) continue;
      if (currentCat === "fav" && !isFav(s.video_id)) continue;
      if (currentCat !== "all" && currentCat !== "fav" && currentCat !== "playable") {
        if (s._lang !== currentCat) continue;
      }
      if (qNorm && s._search.indexOf(qNorm) === -1) continue;
      out.push(s);
    }
    filtered = out;
    renderLimit = 60;
    renderLibrary();
  }

  function renderLibrary() {
    var sumEl = document.getElementById("lib-summary");
    var listEl = document.getElementById("lib-list");
    var moreBtn = document.getElementById("btn-load-more");
    if (!listEl) return;
    if (sumEl) {
      sumEl.textContent = filtered.length + " bài hát" + (searchQuery ? " phù hợp" : "");
    }
    if (!filtered.length) {
      listEl.innerHTML = "<div class=\"lyrics-empty\">Không tìm thấy bài nào.</div>";
      if (moreBtn) moreBtn.style.display = "none";
      return;
    }
    var count = Math.min(filtered.length, renderLimit);
    var html = [];
    for (var i = 0; i < count; i++) {
      var s = filtered[i];
      var vid = s.video_id;
      var thumb = s.thumbnail || ("/api/thumb/" + encodeURIComponent(vid));
      var playing = currentSong && currentSong.video_id === vid;
      var fav = isFav(vid);
      var ready = isPlayable(vid);
      html.push(
        "<div class=\"song-row" + (playing ? " playing" : "") + (ready ? "" : " pending") + "\" onclick=\"iosPlayById('" + escapeHtml(vid) + "')\">" +
          "<img class=\"sr-thumb\" src=\"" + escapeHtml(thumb) + "\" alt=\"\" />" +
          "<div class=\"sr-text\">" +
            "<div class=\"sr-title\">" + escapeHtml(s.title || vid) + "</div>" +
            "<div class=\"sr-artist\">" + escapeHtml(s.artist || "Unknown") + "</div>" +
          "</div>" +
          "<button type=\"button\" class=\"sr-fav" + (fav ? " active" : "") + "\" onclick=\"event.stopPropagation(); iosToggleFav('" + escapeHtml(vid) + "')\">" + (fav ? "♥" : "♡") + "</button>" +
        "</div>"
      );
    }
    listEl.innerHTML = html.join("");
    if (moreBtn) {
      if (filtered.length > count) {
        moreBtn.style.display = "block";
        moreBtn.textContent = "Xem thêm (" + (filtered.length - count) + " bài)";
      } else {
        moreBtn.style.display = "none";
      }
    }
  }

  function scoreMood(song) {
    var score = Math.random() * 2.5;
    if (currentSong && currentSong.artist && song.artist && normText(song.artist) === normText(currentSong.artist)) {
      score += 1.5;
    }
    if (currentMood === "auto") {
      if (currentSong && song._lang === currentSong._lang) score += 2.2;
      if (isFav(song.video_id)) score += 1.0;
      return score;
    }
    if (currentMood === "vi") {
      return score + (song._lang === "vi" ? 8 : -2);
    }
    if (currentMood === "intl") {
      return score + (song._lang !== "vi" ? 8 : -2);
    }
    var kw = MOOD_KEYWORDS[currentMood] || [];
    for (var i = 0; i < kw.length; i++) {
      if (song._search.indexOf(kw[i]) !== -1) score += 4;
    }
    if (currentSong && song._lang === currentSong._lang) score += 1.2;
    return score;
  }

  function pickNextSong() {
    if (!library.length) return null;
    if (!shuffleOn && currentMood === "auto" && !autoplayOn && currentSong) {
      var list = filtered.length ? filtered : library;
      for (var i = 0; i < list.length; i++) {
        if (list[i].video_id === currentSong.video_id) {
          return list[i + 1] || (repeatMode === "all" ? list[0] : null);
        }
      }
    }
    var pool = [];
    for (var j = 0; j < library.length; j++) {
      var s = library[j];
      if (availableMap && !availableMap[s.video_id]) continue;
      if (currentSong && s.video_id === currentSong.video_id) continue;
      if (historyIds.length > 0 && historyIds.indexOf(s.video_id) !== -1 && library.length > 25) continue;
      pool.push(s);
    }
    if (!pool.length) {
      for (var pIdx = 0; pIdx < library.length; pIdx++) {
        if (availableMap && !availableMap[library[pIdx].video_id]) continue;
        pool.push(library[pIdx]);
      }
    }
    if (!pool.length) pool = library;
    // Sample up to 160 songs for speed on iPhone 6 A8 CPU
    var sample = pool;
    if (pool.length > 160) {
      sample = [];
      for (var k = 0; k < 160; k++) {
        sample.push(pool[Math.floor(Math.random() * pool.length)]);
      }
    }
    var best = sample[0];
    var bestScore = -999;
    for (var n = 0; n < sample.length; n++) {
      var sc = scoreMood(sample[n]);
      if (sc > bestScore) {
        bestScore = sc;
        best = sample[n];
      }
    }
    return best;
  }

  function updateNowPlayingUI(song) {
    var art = song.thumbnail || ("/api/thumb/" + encodeURIComponent(song.video_id));
    var npArt = document.getElementById("np-art");
    var npEmpty = document.getElementById("np-art-empty");
    if (npArt) {
      npArt.src = art;
      npArt.style.display = "block";
      npArt.onerror = function () {
        npArt.style.display = "none";
        if (npEmpty) npEmpty.style.display = "block";
      };
    }
    if (npEmpty) npEmpty.style.display = "none";
    document.getElementById("np-title").textContent = song.title || song.video_id;
    document.getElementById("np-artist").textContent = song.artist || "Unknown";
    var mpArt = document.getElementById("mp-art");
    if (mpArt) {
      mpArt.src = art;
      mpArt.style.display = "block";
    }
    document.getElementById("mp-title").textContent = song.title || song.video_id;
    document.getElementById("mp-artist").textContent = song.artist || "Unknown";
    syncFavUI();
    updateDocumentTitle("");
    updateMediaSession(song);
    syncMiniPlayer();
  }

  function syncMiniPlayer() {
    var mp = document.getElementById("mini-player");
    if (!mp) return;
    mp.style.display = (currentSong && currentTab !== "player") ? "flex" : "none";
  }

  function playStreamUrl(url, startSec) {
    if (!url) {
      setStatus("Bài này chưa có file nhạc.");
      return;
    }
    audio.src = url;
    audio.load();
    var doSeek = function () {
      if (startSec && startSec > 0.2) {
        try { audio.currentTime = startSec; } catch (e) {}
      }
      audio.removeEventListener("loadedmetadata", doSeek);
    };
    if (startSec && startSec > 0.2) {
      audio.addEventListener("loadedmetadata", doSeek);
    }
    var p = audio.play();
    if (p && typeof p.catch === "function") {
      p.catch(function () {
        setStatus("Nhấn ▶ để bắt đầu phát.");
      });
    }
  }

  function loadSong(vid, pushHist) {
    if (!vid) return;
    var token = ++loadToken;
    setStatus("Đang tải thông tin bài hát...");
    httpGetJson("/api/status/" + encodeURIComponent(vid), function (err, res) {
      if (token !== loadToken) return;
      if (err || !res) {
        setStatus("Lỗi tải bài: " + (err ? err.message : "empty"));
        showToast("Không tải được thông tin bài hát.");
        return;
      }
      var data = res.data || res;
      if (!data.video_id) data.video_id = vid;
      if (pushHist !== false) {
        if (!currentSong || currentSong.video_id !== vid) {
          historyIds.push(vid);
          if (historyIds.length > 40) historyIds.shift();
        }
      }
      currentSong = data;
      currentSong._lang = detectLang(data);
      currentOriginalUrl = data.music_url || data.original_url || "";
      syncOffsetMs = Number(data.offset_ms || 0);
      lyrics = parseLyricsAny(data);

      updateNowPlayingUI(data);
      renderLyrics();
      renderLibrary();

      if (currentOriginalUrl) {
        setStatus("");
        playStreamUrl(currentOriginalUrl, 0);
        return;
      }

      // Chưa có original.mp3 -> tải bản gốc chuẩn từ YouTube (TUYỆT ĐỐI KHÔNG fallback về instrumental.mp3!)
      try { audio.pause(); audio.removeAttribute("src"); audio.load(); } catch (e) {}
      setStatus("Đang tải bản gốc từ YouTube...");
      showToast("Đang tải bản gốc từ YouTube...");
      httpPostJson("/api/music/" + encodeURIComponent(vid) + "/ensure-original", 120000, function (dlErr, dlRes) {
        if (token !== loadToken) return;
        if (dlErr || !dlRes || !dlRes.original_url) {
          var reason = dlErr ? dlErr.message : "Chưa có bản gốc";
          setStatus("Không có bản gốc: " + reason);
          showToast("Không tải được bản gốc (không phát Beat).");
          return;
        }
        currentOriginalUrl = dlRes.original_url;
        if (currentSong && currentSong.video_id === vid) {
          currentSong.original_url = dlRes.original_url;
        }
        setStatus("");
        playStreamUrl(dlRes.original_url, 0);
      });
    });
  }

  /* ---- Audio Events ---- */
  audio.addEventListener("play", function () {
    document.getElementById("btn-play").textContent = "❚❚";
    document.getElementById("mp-play").textContent = "❚❚";
    startLyricTimer();
  });

  audio.addEventListener("pause", function () {
    document.getElementById("btn-play").textContent = "▶";
    document.getElementById("mp-play").textContent = "▶";
    stopLyricTimer();
    updateDocumentTitle("");
  });

  audio.addEventListener("timeupdate", function () {
    if (userSeeking) return;
    var dur = audio.duration;
    var cur = audio.currentTime || 0;
    if (dur && !isNaN(dur) && isFinite(dur)) {
      seekBar.max = dur;
      seekBar.value = cur;
      document.getElementById("time-dur").textContent = fmtTime(dur);
    }
    document.getElementById("time-cur").textContent = fmtTime(cur);
  });

  audio.addEventListener("ended", function () {
    if (repeatMode === "one" && currentSong) {
      try { audio.currentTime = 0; } catch (e) {}
      audio.play();
      return;
    }
    if (autoplayOn || repeatMode === "all" || shuffleOn) {
      iosNext();
    }
  });

  audio.addEventListener("error", function () {
    if (!audio.getAttribute("src")) return;
    setStatus("Lỗi phát bản gốc (không fallback về Beat).");
  });

  seekBar.addEventListener("touchstart", function () { userSeeking = true; });
  seekBar.addEventListener("mousedown", function () { userSeeking = true; });
  seekBar.addEventListener("input", function () {
    document.getElementById("time-cur").textContent = fmtTime(seekBar.value);
  });
  seekBar.addEventListener("change", function () {
    userSeeking = false;
    try { audio.currentTime = parseFloat(seekBar.value) || 0; } catch (e) {}
    updateLyricTick();
  });

  var searchInput = document.getElementById("search-input");
  searchInput.addEventListener("input", function () {
    searchQuery = searchInput.value || "";
    document.getElementById("btn-search-clear").style.display = searchQuery ? "block" : "none";
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(applyFilter, 160);
  });

  /* ---- Global handlers ---- */
  window.iosSwitchTab = function (tab) {
    currentTab = tab;
    var views = document.querySelectorAll(".tab-view");
    for (var i = 0; i < views.length; i++) {
      views[i].className = "tab-view" + (views[i].id === "view-" + tab ? " active" : "");
    }
    var btns = document.querySelectorAll(".tab-btn");
    for (var j = 0; j < btns.length; j++) {
      btns[j].className = "tab-btn" + (btns[j].getAttribute("data-tab") === tab ? " active" : "");
    }
    syncMiniPlayer();
    if (tab === "lyrics") updateLyricTick();
  };

  window.iosPlayById = function (vid) {
    loadSong(vid, true);
    window.iosSwitchTab("player");
  };

  window.iosTogglePlay = function () {
    if (!currentSong) {
      var pick = pickNextSong();
      if (pick) loadSong(pick.video_id, true);
      return;
    }
    if (audio.paused) {
      var p = audio.play();
      if (p && typeof p.catch === "function") p.catch(function () {});
    } else {
      audio.pause();
    }
  };

  window.iosNext = function () {
    var nxt = pickNextSong();
    if (nxt) loadSong(nxt.video_id, true);
    else showToast("Hết danh sách phát.");
  };

  window.iosPrev = function () {
    if (audio.currentTime && audio.currentTime > 3) {
      try { audio.currentTime = 0; } catch (e) {}
      return;
    }
    if (historyIds.length >= 2) {
      historyIds.pop();
      var prevId = historyIds[historyIds.length - 1];
      loadSong(prevId, false);
    } else {
      try { audio.currentTime = 0; } catch (e) {}
    }
  };

  window.iosToggleShuffle = function () {
    shuffleOn = !shuffleOn;
    syncTopPills();
    showToast(shuffleOn ? "Trộn bài: Bật" : "Trộn bài: Tắt");
  };

  window.iosCycleRepeat = function () {
    if (repeatMode === "off") repeatMode = "all";
    else if (repeatMode === "all") repeatMode = "one";
    else repeatMode = "off";
    syncTopPills();
    showToast("Lặp lại: " + (repeatMode === "one" ? "1 bài" : repeatMode === "all" ? "Danh sách" : "Tắt"));
  };

  window.iosToggleAutoplay = function () {
    autoplayOn = !autoplayOn;
    syncTopPills();
  };

  window.iosSetMood = function (mood) {
    currentMood = mood;
    try { localStorage.setItem("ios_music_mood", mood); } catch (e) {}
    syncTopPills();
    showToast("Tâm trạng: " + mood.toUpperCase());
  };

  window.iosToggleTitleLyric = function () {
    titleLyricOn = !titleLyricOn;
    try { localStorage.setItem("ios_music_title_lyric", titleLyricOn ? "1" : "0"); } catch (e) {}
    syncTopPills();
    updateDocumentTitle(lyrics[activeLineIdx] ? lyrics[activeLineIdx].text : "");
    showToast(titleLyricOn ? "Bật nhảy lời trên tiêu đề / màn khóa" : "Đã tắt nhảy lời trên tiêu đề");
  };

  window.iosToggleFav = function (vid) {
    if (!vid) return;
    if (favMap[vid]) delete favMap[vid];
    else favMap[vid] = 1;
    saveFavs();
    syncFavUI();
    if (currentCat === "fav") applyFilter();
    else renderLibrary();
  };

  window.iosToggleFavCurrent = function () {
    if (currentSong) window.iosToggleFav(currentSong.video_id);
  };

  window.iosSetCat = function (cat) {
    currentCat = cat;
    var chips = document.querySelectorAll("#cat-chips .chip");
    for (var i = 0; i < chips.length; i++) {
      chips[i].className = "chip" + (chips[i].getAttribute("data-cat") === cat ? " active" : "");
    }
    applyFilter();
  };

  window.iosClearSearch = function () {
    searchQuery = "";
    searchInput.value = "";
    document.getElementById("btn-search-clear").style.display = "none";
    applyFilter();
  };

  window.iosLoadMore = function () {
    renderLimit += 60;
    renderLibrary();
  };

  window.iosSeekToMs = function (ms) {
    if (!currentSong) return;
    var sec = Math.max(0, (Number(ms) - syncOffsetMs) / 1000);
    try { audio.currentTime = sec; } catch (e) {}
    if (audio.paused) {
      var p = audio.play();
      if (p && typeof p.catch === "function") p.catch(function () {});
    }
    updateLyricTick();
  };

  /* ---- Init ---- */
  syncTopPills();
  httpGetJson("/api/music/available", function (avErr, avRes) {
    if (!avErr && avRes && avRes.ids && avRes.ids.length) {
      var map = {};
      for (var i = 0; i < avRes.ids.length; i++) {
        map[avRes.ids[i]] = 1;
      }
      availableMap = map;
      availableCount = avRes.ids.length;
      var pChip = document.getElementById("chip-playable");
      if (pChip) {
        pChip.style.display = "inline-block";
        pChip.textContent = "✅ Sẵn sàng (" + availableCount + ")";
      }
      if (currentCat === "all") {
        window.iosSetCat("playable");
        return;
      }
      if (library.length) applyFilter();
    }
  });
  httpGetJson("/api/library", function (err, res) {
    var sumEl = document.getElementById("lib-summary");
    if (err || !res) {
      if (sumEl) sumEl.textContent = "Lỗi tải thư viện: " + (err ? err.message : "");
      return;
    }
    var songs = res.songs || res || [];
    for (var i = 0; i < songs.length; i++) {
      var s = songs[i];
      s._lang = detectLang(s);
      s._search = normText((s.title || "") + " " + (s.artist || ""));
    }
    library = songs;
    applyFilter();
  });
})();
