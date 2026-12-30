/* Zunni Music Bridge — Manifest V3 Service Worker (BitChord-style)
 * Runs YouTube Music Innertube requests directly from the user's browser session.
 * Zero proxy servers needed.
 */

const EXT_VERSION = "1.0.1";
const YTM_ORIGIN = "https://music.youtube.com";
const DNR_RULE_ID = 7701;

// Attach Origin & Referer on music.youtube.com/youtubei/* so SAPISIDHASH cookie auth passes
async function installHeaderRules() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [DNR_RULE_ID],
      addRules: [
        {
          id: DNR_RULE_ID,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "Origin", operation: "set", value: YTM_ORIGIN },
              { header: "Referer", operation: "set", value: YTM_ORIGIN + "/" },
            ],
          },
          condition: {
            urlFilter: "||music.youtube.com/youtubei/",
            resourceTypes: ["xmlhttprequest"],
          },
        },
      ],
    });
  } catch (err) {
    console.warn("[ZunniExt] DNR setup failed:", err);
  }
}

chrome.runtime.onInstalled.addListener(installHeaderRules);
chrome.runtime.onStartup.addListener(installHeaderRules);
installHeaderRules();

// Compute SAPISIDHASH header from browser YouTube cookies
async function getSapisidValue() {
  const candidates = [
    { url: YTM_ORIGIN, name: "SAPISID" },
    { url: YTM_ORIGIN, name: "__Secure-3PAPISID" },
    { url: "https://www.youtube.com", name: "SAPISID" },
    { url: "https://www.youtube.com", name: "__Secure-3PAPISID" },
  ];
  for (const c of candidates) {
    try {
      const ck = await chrome.cookies.get(c);
      if (ck && ck.value) return ck.value;
    } catch (_) {}
  }
  return "";
}

async function sha1Hex(str) {
  const data = new TextEncoder().encode(str);
  const hash = await crypto.subtle.digest("SHA-1", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function buildYtmHeaders() {
  const headers = {
    "Content-Type": "application/json",
    "X-YouTube-Client-Name": "67",
    "X-YouTube-Client-Version": "1.20250115.01.00",
    "X-Origin": YTM_ORIGIN,
  };
  const sapisid = await getSapisidValue();
  if (sapisid) {
    const ts = Math.floor(Date.now() / 1000);
    const digest = await sha1Hex(`${ts} ${sapisid} ${YTM_ORIGIN}`);
    headers["Authorization"] = `SAPISIDHASH ${ts}_${digest}`;
  }
  return { headers, signedIn: Boolean(sapisid) };
}

function webRemixContext() {
  return {
    client: {
      clientName: "WEB_REMIX",
      clientVersion: "1.20250115.01.00",
      hl: "vi",
      gl: "VN",
    },
  };
}

function parseDurationText(txt) {
  const s = String(txt || "").trim();
  const m = s.match(/^(?:(\d+):)?(\d+):(\d{2})$/);
  if (!m) return 0;
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function runsText(node) {
  if (!node) return "";
  if (typeof node.simpleText === "string") return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r) => r.text || "").join("");
  return "";
}

function bestThumb(thumbObj) {
  const arr =
    (thumbObj && thumbObj.musicThumbnailRenderer && thumbObj.musicThumbnailRenderer.thumbnail && thumbObj.musicThumbnailRenderer.thumbnail.thumbnails) ||
    (thumbObj && thumbObj.thumbnails) ||
    [];
  if (!Array.isArray(arr) || !arr.length) return "";
  const sorted = arr.slice().sort((a, b) => (b.width || 0) - (a.width || 0));
  return sorted[0].url || "";
}

// Recursively extract musicResponsiveListItemRenderer songs from Innertube JSON
function extractSongs(root, limit = 50) {
  const out = [];
  const seen = new Set();

  function parseItem(item) {
    if (!item || typeof item !== "object") return;
    let vid =
      (item.playlistItemData && item.playlistItemData.videoId) ||
      (item.overlay &&
        item.overlay.musicItemThumbnailOverlayRenderer &&
        item.overlay.musicItemThumbnailOverlayRenderer.content &&
        item.overlay.musicItemThumbnailOverlayRenderer.content.musicPlayButtonRenderer &&
        item.overlay.musicItemThumbnailOverlayRenderer.content.musicPlayButtonRenderer.playNavigationEndpoint &&
        item.overlay.musicItemThumbnailOverlayRenderer.content.musicPlayButtonRenderer.playNavigationEndpoint.watchEndpoint &&
        item.overlay.musicItemThumbnailOverlayRenderer.content.musicPlayButtonRenderer.playNavigationEndpoint.watchEndpoint.videoId) ||
      "";
    if (!vid || seen.has(vid) || vid.length !== 11) return;

    const cols = item.flexColumns || [];
    const title = cols[0] ? runsText(cols[0].musicResponsiveListItemFlexColumnRenderer && cols[0].musicResponsiveListItemFlexColumnRenderer.text).trim() : "";
    if (!title) return;

    const subText = cols[1] ? runsText(cols[1].musicResponsiveListItemFlexColumnRenderer && cols[1].musicResponsiveListItemFlexColumnRenderer.text) : "";
    const parts = subText.split(/\s*•\s*/).map((p) => p.trim()).filter(Boolean);
    let artist = "";
    let album = "";
    let duration = 0;

    for (const pt of parts) {
      const d = parseDurationText(pt);
      if (d > 0) {
        duration = d;
        continue;
      }
      if (/^(Song|Bài hát|Video|Single|Đĩa đơn)$/i.test(pt)) continue;
      if (!artist) artist = pt;
      else if (!album && !/(lượt|views|plays)/i.test(pt)) album = pt;
    }

    if (!duration && Array.isArray(item.fixedColumns) && item.fixedColumns[0]) {
      const ft = runsText(item.fixedColumns[0].musicResponsiveListItemFixedColumnRenderer && item.fixedColumns[0].musicResponsiveListItemFixedColumnRenderer.text);
      duration = parseDurationText(ft);
    }

    seen.add(vid);
    out.push({
      video_id: vid,
      title,
      artist: artist || "YouTube Music",
      album,
      duration,
      thumbnail: bestThumb(item.thumbnail),
      source: "ytmusic",
    });
  }

  function walk(node) {
    if (out.length >= limit || !node || typeof node !== "object") return;
    if (node.musicResponsiveListItemRenderer) {
      parseItem(node.musicResponsiveListItemRenderer);
      return;
    }
    if (Array.isArray(node)) {
      for (const el of node) walk(el);
    } else {
      for (const key of Object.keys(node)) walk(node[key]);
    }
  }

  walk(root);
  return out;
}

// RPC Handlers
async function handleStatus() {
  const sapisid = await getSapisidValue();
  return { connected: true, signedIn: Boolean(sapisid), version: EXT_VERSION };
}

async function handleSearch(payload) {
  const query = String((payload && payload.query) || "").trim();
  if (!query) return { songs: [] };
  const { headers } = await buildYtmHeaders();
  const body = {
    context: webRemixContext(),
    query,
    params: "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D", // Songs filter
  };
  const resp = await fetch(`${YTM_ORIGIN}/youtubei/v1/search?prettyPrint=false`, {
    method: "POST",
    headers,
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`YT search HTTP ${resp.status}`);
  const data = await resp.json();
  return { songs: extractSongs(data, 30) };
}

async function handleLibrary(payload) {
  const browseId = String((payload && payload.browseId) || "FEmusic_liked_videos").trim();
  const { headers, signedIn } = await buildYtmHeaders();
  if (!signedIn && browseId !== "FEmusic_home") {
    return { songs: [], signedIn: false, error: "Chưa đăng nhập YouTube Music trên trình duyệt này." };
  }
  const resp = await fetch(`${YTM_ORIGIN}/youtubei/v1/browse?prettyPrint=false`, {
    method: "POST",
    headers,
    credentials: "include",
    body: JSON.stringify({ context: webRemixContext(), browseId }),
  });
  if (!resp.ok) throw new Error(`YT browse HTTP ${resp.status}`);
  const data = await resp.json();
  return { songs: extractSongs(data, 60), signedIn };
}

function pickBestAudioFormat(streamingData) {
  const formats = [
    ...((streamingData && streamingData.adaptiveFormats) || []),
    ...((streamingData && streamingData.formats) || []),
  ];
  const audio = formats.filter((f) => f && f.url && /^audio\//i.test(f.mimeType || ""));
  if (!audio.length) return null;

  const byItag = (tag) => audio.find((f) => Number(f.itag) === tag);
  // Prefer AAC 256k Premium (141) -> AAC 128k M4A (140) -> best audio/mp4 -> best audio/webm
  const chosen =
    byItag(141) ||
    byItag(140) ||
    audio.filter((f) => /audio\/mp4/i.test(f.mimeType)).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
    audio.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];

  if (!chosen) return null;
  const itag = Number(chosen.itag || 0);
  const label =
    itag === 141
      ? "YT M4A 256k"
      : itag === 140
        ? "YT M4A 128k"
        : /mp4/i.test(chosen.mimeType)
          ? `YT M4A ${Math.round((chosen.bitrate || 0) / 1000)}k`
          : `YT Opus ${Math.round((chosen.bitrate || 0) / 1000)}k`;

  return {
    url: chosen.url,
    mimeType: chosen.mimeType || "",
    bitrate: Number(chosen.bitrate || 0),
    label,
    duration: Math.round(Number(chosen.approxDurationMs || 0) / 1000),
  };
}

async function handlePlayer(payload) {
  const videoId = String((payload && payload.videoId) || "").trim();
  if (!videoId) throw new Error("Missing videoId");

  const clients = [
    {
      name: "IOS",
      url: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
      body: {
        videoId,
        context: {
          client: {
            clientName: "IOS",
            clientVersion: "19.45.4",
            deviceMake: "Apple",
            deviceModel: "iPhone16,2",
            osName: "iPhone",
            osVersion: "18.1.0.22B83",
            hl: "vi",
            gl: "VN",
          },
        },
        contentCheckOk: true,
        racyCheckOk: true,
      },
      headers: { "Content-Type": "application/json", "X-YouTube-Client-Name": "5", "X-YouTube-Client-Version": "19.45.4" },
      credentials: "omit",
    },
    {
      name: "ANDROID_VR",
      url: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
      body: {
        videoId,
        context: {
          client: {
            clientName: "ANDROID_VR",
            clientVersion: "1.60.19",
            androidSdkVersion: 32,
            hl: "vi",
            gl: "VN",
          },
        },
        contentCheckOk: true,
        racyCheckOk: true,
      },
      headers: { "Content-Type": "application/json", "X-YouTube-Client-Name": "28", "X-YouTube-Client-Version": "1.60.19" },
      credentials: "omit",
    },
    {
      name: "WEB_REMIX",
      url: `${YTM_ORIGIN}/youtubei/v1/player?prettyPrint=false`,
      body: {
        videoId,
        context: webRemixContext(),
        contentCheckOk: true,
        racyCheckOk: true,
      },
      headers: null, // populated with SAPISIDHASH below
      credentials: "include",
    },
  ];

  let lastErr = "Không lấy được luồng audio từ YouTube Music.";
  for (const c of clients) {
    try {
      let headers = c.headers;
      if (!headers) {
        const auth = await buildYtmHeaders();
        headers = auth.headers;
      }
      const resp = await fetch(c.url, {
        method: "POST",
        headers,
        credentials: c.credentials,
        body: JSON.stringify(c.body),
      });
      if (!resp.ok) {
        lastErr = `${c.name} HTTP ${resp.status}`;
        continue;
      }
      const data = await resp.json();
      const picked = pickBestAudioFormat(data && data.streamingData);
      if (picked) {
        return picked;
      }
      const status = data && data.playabilityStatus && data.playabilityStatus.status;
      lastErr = `${c.name}: ${status || "no direct stream"}`;
    } catch (err) {
      lastErr = `${c.name}: ${err && err.message ? err.message : err}`;
    }
  }
  throw new Error(lastErr);
}

async function handleFetch(payload) {
  const url = String((payload && payload.url) || "").trim();
  if (!/^https:\/\/(music\.youtube\.com|www\.youtube\.com)\//.test(url)) {
    throw new Error("URL not allowed");
  }
  const resp = await fetch(url, {
    method: (payload && payload.method) || "GET",
    headers: (payload && payload.headers) || {},
    body: payload && payload.body ? payload.body : undefined,
    credentials: "include",
  });
  const body = await resp.text();
  return { status: resp.status, ok: resp.ok, body };
}

function uint8ToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function handleFetchAudio(payload) {
  const url = String((payload && payload.url) || "").trim();
  if (!/^https:\/\/([a-z0-9-]+\.)?(googlevideo\.com|youtube\.com)\//i.test(url)) {
    throw new Error("Audio URL not allowed");
  }
  const resp = await fetch(url, { credentials: "omit" });
  if (!resp.ok) throw new Error(`Audio fetch HTTP ${resp.status}`);
  const buf = await resp.arrayBuffer();
  if (buf.byteLength > 30 * 1024 * 1024) {
    throw new Error("File âm thanh vượt quá giới hạn 30 MB.");
  }
  return {
    base64: uint8ToBase64(new Uint8Array(buf)),
    mimeType: resp.headers.get("content-type") || "audio/mp4",
    byteLength: buf.byteLength,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const action = msg && msg.action;
  const payload = (msg && msg.payload) || {};
  (async () => {
    try {
      let data;
      if (action === "yt.status") data = await handleStatus();
      else if (action === "yt.search") data = await handleSearch(payload);
      else if (action === "yt.library") data = await handleLibrary(payload);
      else if (action === "yt.player") data = await handlePlayer(payload);
      else if (action === "yt.fetch") data = await handleFetch(payload);
      else if (action === "yt.fetchAudio") data = await handleFetchAudio(payload);
      else throw new Error(`Unknown action: ${action}`);
      sendResponse({ ok: true, data });
    } catch (err) {
      sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
    }
  })();
  return true; // keep channel open for async response
});
