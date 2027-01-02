/* Zunni Music Bridge v2.0.0 — Manifest V3 Service Worker (BitChord 0.4.4 architecture)
 * - Dynamic DNR rules (initiatorDomains + host_permissions) so <audio crossorigin="anonymous">
 *   can play googlevideo.com directly without CORS blocks.
 * - Session DNR rules (tabIds: [-1]) so service-worker Innertube calls carry Origin/Referer.
 * - BitChord-style SESSION_INDEX + account_menu account detection with cookies.onChanged cache bust.
 * - Live-verified Innertube player fallback chain: IOS 20.10.4 -> ANDROID_VR 1.65.10 -> VISIONOS 0.1 -> WEB_REMIX.
 */

const EXT_VERSION = "2.0.8";
const YTM_ORIGIN = "https://music.youtube.com";
const YTM_CLIENT_VERSION = "1.20251006.03.00";
const PAGE_DOMAINS = [
  "karaoke-studio-el8.pages.dev",
  "karaoke.is-local.org",
  "localhost",
  "127.0.0.1",
];
const AUTH_COOKIE_NAMES = ["SAPISID", "__Secure-3PAPISID", "__Secure-1PAPISID"];
const TRACKED_COOKIE_SET = new Set([
  ...AUTH_COOKIE_NAMES,
  "SID",
  "__Secure-1PSID",
  "__Secure-3PSID",
  "LOGIN_INFO",
]);
const ACCOUNT_CACHE_TTL_MS = 10 * 60 * 1000;

const CORS_RESPONSE_HEADERS = [
  { header: "Access-Control-Allow-Origin", operation: "set", value: "*" },
  { header: "Access-Control-Expose-Headers", operation: "set", value: "*" },
];

function originReqHeaders(origin, includeXOrigin = true) {
  const list = [
    { header: "Origin", operation: "set", value: origin },
    { header: "Referer", operation: "set", value: origin + "/" },
  ];
  if (includeXOrigin) {
    list.push({ header: "X-Origin", operation: "set", value: origin });
  }
  return list;
}

// ---------------------------------------------------------------------------
// 1. Dynamic DNR rules for Zunni Web tabs (matches BitChord te()/ie())
// ---------------------------------------------------------------------------
const DYNAMIC_RULE_IDS = [1, 2, 6, 7, 8];

async function installDynamicRules() {
  const makeRule = (id, urlFilter, requestHeaders, resourceTypes = ["xmlhttprequest"], priority = 1) => ({
    id,
    priority,
    condition: {
      urlFilter,
      initiatorDomains: PAGE_DOMAINS,
      resourceTypes,
    },
    action: {
      type: "modifyHeaders",
      ...(requestHeaders ? { requestHeaders } : {}),
      responseHeaders: CORS_RESPONSE_HEADERS,
    },
  });

  const mediaTypes = ["xmlhttprequest", "media", "other"];
  const stripOrigin = [
    { header: "Origin", operation: "remove" },
    { header: "Referer", operation: "remove" },
  ];

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: DYNAMIC_RULE_IDS,
    addRules: [
      makeRule(1, "||music.youtube.com/youtubei/", originReqHeaders("https://music.youtube.com", true)),
      makeRule(2, "||www.youtube.com/youtubei/", originReqHeaders("https://www.youtube.com", true)),
      makeRule(6, "||googlevideo.com/", originReqHeaders("https://www.youtube.com", false), mediaTypes, 1),
      makeRule(7, "||googlevideo.com/*c=VISIONOS", stripOrigin, mediaTypes, 2),
      makeRule(8, "||googlevideo.com/*c=IOS", stripOrigin, mediaTypes, 2),
    ],
  });
}

// ---------------------------------------------------------------------------
// 2. Session DNR rules for Service Worker requests (tabIds: [-1], matches BitChord se())
// ---------------------------------------------------------------------------
const SW_RULE_IDS = [100, 101, 102, 7701, 7702, 7703, 7704];

async function installSwRules() {
  const makeSwRule = (id, host, origin) => ({
    id,
    priority: 1,
    condition: {
      urlFilter: `||${host}/`,
      tabIds: [-1],
      resourceTypes: ["xmlhttprequest"],
    },
    action: {
      type: "modifyHeaders",
      requestHeaders: originReqHeaders(origin, false),
    },
  });

  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: SW_RULE_IDS,
    addRules: [
      makeSwRule(100, "www.youtube.com", "https://www.youtube.com"),
      makeSwRule(101, "music.youtube.com", "https://music.youtube.com"),
      makeSwRule(102, "s.youtube.com", "https://music.youtube.com"),
    ],
  });
}

let dynamicRulesReady = null;
function ensureDynamicRules() {
  if (!dynamicRulesReady) {
    dynamicRulesReady = installDynamicRules().catch((err) => {
      dynamicRulesReady = null;
      console.warn("[ZunniExt] Dynamic DNR setup failed:", err);
      throw err;
    });
  }
  return dynamicRulesReady;
}

let swRulesReady = null;
function ensureSwRules() {
  if (!swRulesReady) {
    swRulesReady = installSwRules().catch((err) => {
      swRulesReady = null;
      console.warn("[ZunniExt] SW DNR setup failed:", err);
      throw err;
    });
  }
  return swRulesReady;
}

function initAllRules() {
  dynamicRulesReady = null;
  swRulesReady = null;
  ensureDynamicRules().catch(() => {});
  ensureSwRules().catch(() => {});
}

chrome.runtime.onInstalled.addListener(initAllRules);
chrome.runtime.onStartup.addListener(initAllRules);
initAllRules();

async function fetchWithTimeout(url, options, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`Hết thời gian kết nối YouTube (${Math.round(timeoutMs / 1000)}s)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 3. Auth cookies & BitChord-style SESSION_INDEX + account_menu detection
// ---------------------------------------------------------------------------
async function resolveStoreId(sender) {
  if (!sender || !sender.tab || typeof sender.tab.id !== "number") return undefined;
  try {
    const stores = await chrome.cookies.getAllCookieStores();
    const match = stores.find((s) => Array.isArray(s.tabIds) && s.tabIds.includes(sender.tab.id));
    return match ? match.id : undefined;
  } catch (_) {
    return undefined;
  }
}

async function getYtmAuthCookies(sender) {
  const storeId = await resolveStoreId(sender);
  const queryOpts = (extra) => (storeId ? Object.assign({ storeId }, extra) : extra);
  const map = new Map();

  const collect = async (filter) => {
    try {
      const list = await chrome.cookies.getAll(filter);
      if (Array.isArray(list)) {
        for (const ck of list) {
          if (ck && ck.name && ck.value && !map.has(ck.name)) {
            map.set(ck.name, ck.value);
          }
        }
      }
    } catch (_) {}
  };

  await collect(queryOpts({ url: `${YTM_ORIGIN}/` }));
  await collect(queryOpts({ domain: "youtube.com" }));
  if (map.size === 0 && storeId) {
    await collect({ url: `${YTM_ORIGIN}/` });
    await collect({ domain: "youtube.com" });
  }

  const sapisid = map.get("SAPISID") || "";
  const sapisid1p = map.get("__Secure-1PAPISID") || "";
  const sapisid3p = map.get("__Secure-3PAPISID") || "";
  const token = sapisid || sapisid3p || sapisid1p;
  const foundNames = Array.from(TRACKED_COOKIE_SET).filter((n) => map.has(n));

  return { sapisid, sapisid1p, sapisid3p, token, hasLoginCookie: Boolean(token), foundNames };
}

async function sha1Hex(str) {
  const data = new TextEncoder().encode(str);
  const hash = await crypto.subtle.digest("SHA-1", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function buildAuthHeader(token, origin = YTM_ORIGIN) {
  const ts = Math.floor(Date.now() / 1000);
  const digest = await sha1Hex(`${ts} ${token} ${origin}`);
  return `SAPISIDHASH ${ts}_${digest}`;
}

function webRemixContext() {
  return {
    client: {
      clientName: "WEB_REMIX",
      clientVersion: YTM_CLIENT_VERSION,
      hl: "vi",
      gl: "VN",
    },
    user: {},
  };
}

function runsText(node) {
  if (!node) return "";
  if (typeof node.simpleText === "string") return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r) => r.text || "").join("");
  return "";
}

function findAllByKey(node, targetKey, out = []) {
  if (Array.isArray(node)) {
    for (const el of node) findAllByKey(el, targetKey, out);
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === targetKey && v && typeof v === "object" && !Array.isArray(v)) out.push(v);
      else findAllByKey(v, targetKey, out);
    }
  }
  return out;
}

function findFirstStringByKey(node, targetKey) {
  if (Array.isArray(node)) {
    for (const el of node) {
      const hit = findFirstStringByKey(el, targetKey);
      if (hit) return hit;
    }
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === targetKey && typeof v === "string" && v) return v;
      const hit = findFirstStringByKey(v, targetKey);
      if (hit) return hit;
    }
  }
  return null;
}

let accountCache = null;
let accountInflight = null;

function clearAccountCache() {
  accountCache = null;
}

chrome.cookies.onChanged.addListener(({ cookie }) => {
  if (!cookie || !TRACKED_COOKIE_SET.has(cookie.name)) return;
  const domain = String(cookie.domain || "").replace(/^\./, "");
  if (/(^|\.)youtube\.com$/.test(domain)) {
    clearAccountCache();
  }
});

async function detectSessionIndex(token) {
  try {
    await ensureSwRules();
    const authHeader = await buildAuthHeader(token, YTM_ORIGIN);
    const resp = await fetchWithTimeout(
      `${YTM_ORIGIN}/`,
      {
        headers: {
          Accept: "text/html",
          Authorization: authHeader,
          "X-Goog-AuthUser": "0",
          "X-Origin": YTM_ORIGIN,
        },
        credentials: "include",
      },
      5000
    );
    const html = await resp.text();
    const match = /"SESSION_INDEX":"?(\d+)/.exec(html);
    return match ? match[1] : "0";
  } catch (_) {
    return "0";
  }
}

async function fetchAccountMenu(token, authUser) {
  await ensureSwRules();
  const authHeader = await buildAuthHeader(token, YTM_ORIGIN);
  const resp = await fetchWithTimeout(
    `${YTM_ORIGIN}/youtubei/v1/account/account_menu?prettyPrint=false`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: authHeader,
        "X-Goog-AuthUser": String(authUser),
        "X-Origin": YTM_ORIGIN,
        "X-YouTube-Client-Name": "67",
        "X-YouTube-Client-Version": YTM_CLIENT_VERSION,
      },
      credentials: "include",
      body: JSON.stringify({ context: webRemixContext() }),
    },
    6000
  );
  if (!resp.ok) return null;
  const data = await resp.json();
  const header = findAllByKey(data, "activeAccountHeaderRenderer")[0];
  if (!header) return null;
  const thumbs = (header.accountPhoto && header.accountPhoto.thumbnails) || [];
  const avatarUrl = thumbs.length ? thumbs[thumbs.length - 1].url || "" : "";
  return {
    authUser: String(authUser),
    pageId: findFirstStringByKey(header, "pageId") || null,
    name: runsText(header.accountName) || "YouTube Music",
    email: runsText(header.email) || "",
    avatarUrl,
  };
}

async function detectActiveAccount(sender, forceRefresh = false) {
  const auth = await getYtmAuthCookies(sender);
  if (!auth.token) {
    accountCache = null;
    return null;
  }
  if (!forceRefresh && accountCache && Date.now() - accountCache.at < ACCOUNT_CACHE_TTL_MS) {
    return accountCache.account;
  }
  if (!accountInflight || forceRefresh) {
    accountInflight = (async () => {
      const webIndex = await detectSessionIndex(auth.token);
      let account = null;
      try {
        account = await fetchAccountMenu(auth.token, webIndex);
      } catch (_) {}
      if (!account && webIndex !== "0") {
        try {
          account = await fetchAccountMenu(auth.token, "0");
        } catch (_) {}
      }
      if (!account) {
        account = {
          authUser: webIndex,
          pageId: null,
          name: "YouTube Music",
          email: "",
          avatarUrl: "",
        };
      }
      accountCache = { account, at: Date.now() };
      return account;
    })().finally(() => {
      accountInflight = null;
    });
  }
  return accountInflight;
}

async function buildYtmHeaders(sender, overrideAuthUser = null, origin = YTM_ORIGIN, clientName = "67", clientVersion = YTM_CLIENT_VERSION) {
  const headers = {
    "Content-Type": "application/json",
    "X-YouTube-Client-Name": String(clientName),
    "X-YouTube-Client-Version": String(clientVersion),
    "X-Origin": origin,
  };
  const auth = await getYtmAuthCookies(sender);
  if (!auth.token) {
    return { headers, signedIn: false, authUser: "0", foundNames: auth.foundNames };
  }
  const account = overrideAuthUser === null ? await detectActiveAccount(sender, false) : null;
  const authUser = overrideAuthUser !== null ? String(overrideAuthUser) : (account && account.authUser) || "0";
  headers["Authorization"] = await buildAuthHeader(auth.token, origin);
  headers["X-Goog-AuthUser"] = authUser;
  if (account && account.pageId) {
    headers["X-Goog-PageId"] = account.pageId;
  }
  return { headers, signedIn: true, authUser, foundNames: auth.foundNames };
}

// ---------------------------------------------------------------------------
// 4. Innertube response parsing
// ---------------------------------------------------------------------------
function parseDurationText(txt) {
  const s = String(txt || "").trim();
  const m = s.match(/^(?:(\d+):)?(\d+):(\d{2})$/);
  if (!m) return 0;
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function bestThumb(thumbObj) {
  const arr =
    (thumbObj && thumbObj.musicThumbnailRenderer && thumbObj.musicThumbnailRenderer.thumbnail && thumbObj.musicThumbnailRenderer.thumbnail.thumbnails) ||
    (thumbObj && thumbObj.thumbnails) ||
    [];
  if (!Array.isArray(arr) || !arr.length) return "";
  const sorted = arr.slice().sort((a, b) => (b.width || 0) - (a.width || 0));
  let url = String(sorted[0].url || "").trim();
  if (/googleusercontent\.com|ggpht\.com/i.test(url)) {
    if (/=w\d+-h\d+[^&]*/i.test(url)) {
      url = url.replace(/=w\d+-h\d+[^&]*/i, "=w800-h800-l90-rj");
    } else if (/=s\d+[^&]*/i.test(url)) {
      url = url.replace(/=s\d+[^&]*/i, "=s800-c-k-c0x00ffffff-no-rj");
    }
  } else if (/i\.ytimg\.com\/vi\/[^/]+\/(default|mqdefault|hqdefault)\.jpg/i.test(url)) {
    url = url.replace(/\/(default|mqdefault|hqdefault)\.jpg/i, "/sddefault.jpg");
  }
  return url;
}

function extractSongs(root, limit = 50) {
  const out = [];
  const seen = new Set();

  function parseItem(item) {
    if (!item || typeof item !== "object") return;
    const vid =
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

// ---------------------------------------------------------------------------
// 5. RPC Handlers
// ---------------------------------------------------------------------------
async function handleStatus(payload, sender) {
  await ensureDynamicRules().catch(() => {});
  const auth = await getYtmAuthCookies(sender);
  const forceRefresh = Boolean(payload && payload.refresh);
  const account = auth.hasLoginCookie ? await detectActiveAccount(sender, forceRefresh) : null;
  return {
    connected: true,
    signedIn: auth.hasLoginCookie,
    version: EXT_VERSION,
    account,
    authDebug: auth.foundNames,
  };
}

async function handleSearch(payload, sender) {
  const query = String((payload && payload.query) || "").trim();
  if (!query) return { songs: [] };
  await ensureSwRules();
  const { headers } = await buildYtmHeaders(sender);
  const body = {
    context: webRemixContext(),
    query,
    params: "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D", // Songs filter
  };
  const resp = await fetchWithTimeout(
    `${YTM_ORIGIN}/youtubei/v1/search?prettyPrint=false`,
    {
      method: "POST",
      headers,
      credentials: "include",
      body: JSON.stringify(body),
    },
    10000
  );
  if (!resp.ok) throw new Error(`YT search HTTP ${resp.status}`);
  const data = await resp.json();
  return { songs: extractSongs(data, 30) };
}

async function handleLibrary(payload, sender) {
  const browseId = String((payload && payload.browseId) || "FEmusic_liked_videos").trim();
  await ensureSwRules();
  let { headers, signedIn, authUser } = await buildYtmHeaders(sender);
  if (!signedIn && browseId !== "FEmusic_home") {
    return {
      songs: [],
      signedIn: false,
      error: "Chưa thấy cookie đăng nhập YouTube Music trên trình duyệt này. Hãy mở music.youtube.com, đăng nhập rồi bấm Làm mới.",
    };
  }
  const reqBody = JSON.stringify({ context: webRemixContext(), browseId });
  let resp = await fetchWithTimeout(
    `${YTM_ORIGIN}/youtubei/v1/browse?prettyPrint=false`,
    {
      method: "POST",
      headers,
      credentials: "include",
      body: reqBody,
    },
    10000
  );
  if (signedIn && authUser === "0" && (resp.status === 401 || resp.status === 403)) {
    ({ headers } = await buildYtmHeaders(sender, "1"));
    resp = await fetchWithTimeout(
      `${YTM_ORIGIN}/youtubei/v1/browse?prettyPrint=false`,
      {
        method: "POST",
        headers,
        credentials: "include",
        body: reqBody,
      },
      10000
    );
  }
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
  // Prefer AAC 256k Premium (141) -> AAC 128k M4A (140) -> best audio/mp4 -> best audio/*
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

let visitorDataCache = { value: "", at: 0 };

async function getVisitorData(forceRefresh = false) {
  if (!forceRefresh && visitorDataCache.value && Date.now() - visitorDataCache.at < 30 * 60 * 1000) {
    return visitorDataCache.value;
  }
  try {
    await ensureSwRules();
    const resp = await fetchWithTimeout(
      "https://www.youtube.com/sw.js_data",
      { credentials: "omit" },
      5000
    );
    const text = await resp.text();
    const m = /"(Cg[a-zA-Z0-9_%-]{10,})"/.exec(text);
    if (m && m[1]) {
      visitorDataCache = { value: m[1], at: Date.now() };
      return m[1];
    }
  } catch (_) {}
  return visitorDataCache.value || "";
}

async function handlePlayer(payload, sender) {
  const videoId = String((payload && payload.videoId) || "").trim();
  if (!videoId) throw new Error("Missing videoId");
  await ensureDynamicRules().catch(() => {});
  await ensureSwRules();

  const visitorData = await getVisitorData(false);
  const visionOsClient = {
    clientName: "VISIONOS",
    clientVersion: "0.1",
    deviceMake: "Apple",
    deviceModel: "RealityDevice14,1",
    osName: "visionOS",
    osVersion: "1.3.21O771",
    hl: "vi",
    gl: "VN",
  };
  if (visitorData) {
    visionOsClient.visitorData = visitorData;
  }

  const visionOsBody = {
    videoId,
    context: {
      client: visionOsClient,
    },
    contentCheckOk: true,
    racyCheckOk: true,
  };

  const visitorHeaders = visitorData ? { "X-Goog-Visitor-Id": visitorData } : {};

  const clients = [
    {
      name: "VISIONOS",
      url: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
      body: visionOsBody,
      headers: {
        "Content-Type": "application/json",
        "X-YouTube-Client-Name": "101",
        "X-YouTube-Client-Version": "0.1",
        ...visitorHeaders,
      },
      credentials: "omit",
    },
    {
      name: "VISIONOS_AUTH",
      url: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
      body: visionOsBody,
      headers: null,
      authOrigin: "https://www.youtube.com",
      clientId: "101",
      clientVer: "0.1",
      extraHeaders: visitorHeaders,
      requireAuth: true,
      credentials: "include",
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
      headers: null,
      authOrigin: YTM_ORIGIN,
      clientId: "67",
      clientVer: YTM_CLIENT_VERSION,
      credentials: "include",
    },
  ];

  const errs = [];
  for (const c of clients) {
    try {
      let headers = c.headers;
      if (c.authOrigin) {
        const auth = await buildYtmHeaders(sender, null, c.authOrigin, c.clientId, c.clientVer);
        if (c.requireAuth && !auth.signedIn) continue;
        headers = c.extraHeaders ? Object.assign({}, auth.headers, c.extraHeaders) : auth.headers;
      }
      const resp = await fetchWithTimeout(
        c.url,
        {
          method: "POST",
          headers,
          credentials: c.credentials,
          body: JSON.stringify(c.body),
        },
        6000
      );
      if (!resp.ok) {
        if (c.name === "VISIONOS") visitorDataCache.value = "";
        errs.push(`${c.name} HTTP ${resp.status}`);
        continue;
      }
      const data = await resp.json();
      const picked = pickBestAudioFormat(data && data.streamingData);
      if (picked) {
        return picked;
      }
      if (c.name === "VISIONOS") visitorDataCache.value = "";
      const ps = (data && data.playabilityStatus) || {};
      const status = ps.status || "no direct stream";
      const reason = ps.reason ? ` — ${ps.reason}` : "";
      errs.push(`${c.name}: ${status}${reason}`);
    } catch (err) {
      if (c.name === "VISIONOS") visitorDataCache.value = "";
      errs.push(`${c.name}: ${err && err.message ? err.message : err}`);
    }
  }
  throw new Error(errs.length ? errs.join(" | ") : "Không lấy được luồng audio từ YouTube Music.");
}

async function handleFetch(payload) {
  const url = String((payload && payload.url) || "").trim();
  if (!/^https:\/\/(music\.youtube\.com|www\.youtube\.com)\//.test(url)) {
    throw new Error("URL not allowed");
  }
  await ensureSwRules();
  const resp = await fetchWithTimeout(
    url,
    {
      method: (payload && payload.method) || "GET",
      headers: (payload && payload.headers) || {},
      body: payload && payload.body ? payload.body : undefined,
      credentials: "include",
    },
    12000
  );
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
  await ensureSwRules();
  const resp = await fetchWithTimeout(url, { credentials: "omit" }, 40000);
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

function _findTimedLyricsData(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 14) return null;
  if (Array.isArray(node.timedLyricsData) && node.timedLyricsData.length) {
    return node.timedLyricsData;
  }
  const values = Array.isArray(node) ? node : Object.values(node);
  for (const val of values) {
    if (val && typeof val === "object") {
      const found = _findTimedLyricsData(val, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

async function handleLyrics(payload, sender) {
  const videoId = String((payload && payload.videoId) || "").trim();
  if (!videoId) return { plain: "", syncedLines: [], source: "" };
  await ensureSwRules();
  const { headers } = await buildYtmHeaders(sender);

  const nextResp = await fetchWithTimeout(
    `${YTM_ORIGIN}/youtubei/v1/next?prettyPrint=false`,
    {
      method: "POST",
      headers,
      credentials: "include",
      body: JSON.stringify({ context: webRemixContext(), videoId }),
    },
    10000
  );
  if (!nextResp.ok) throw new Error(`YT next HTTP ${nextResp.status}`);
  const nextData = await nextResp.json();

  const tabs =
    (nextData &&
      nextData.contents &&
      nextData.contents.singleColumnMusicWatchNextResultsRenderer &&
      nextData.contents.singleColumnMusicWatchNextResultsRenderer.tabbedRenderer &&
      nextData.contents.singleColumnMusicWatchNextResultsRenderer.tabbedRenderer.watchNextTabbedResultsRenderer &&
      nextData.contents.singleColumnMusicWatchNextResultsRenderer.tabbedRenderer.watchNextTabbedResultsRenderer.tabs) ||
    [];
  let browseId = "";
  for (const t of tabs) {
    const bid =
      (t &&
        t.tabRenderer &&
        t.tabRenderer.endpoint &&
        t.tabRenderer.endpoint.browseEndpoint &&
        t.tabRenderer.endpoint.browseEndpoint.browseId) ||
      "";
    if (typeof bid === "string" && bid.startsWith("MPLY")) {
      browseId = bid;
      break;
    }
  }
  if (!browseId) {
    return { plain: "", syncedLines: [], source: "" };
  }

  const browseResp = await fetchWithTimeout(
    `${YTM_ORIGIN}/youtubei/v1/browse?prettyPrint=false`,
    {
      method: "POST",
      headers,
      credentials: "include",
      body: JSON.stringify({ context: webRemixContext(), browseId }),
    },
    10000
  );
  if (!browseResp.ok) throw new Error(`YT lyrics browse HTTP ${browseResp.status}`);
  const browseData = await browseResp.json();

  const syncedLines = [];
  const rawTimed = _findTimedLyricsData(browseData);
  if (Array.isArray(rawTimed)) {
    for (const item of rawTimed) {
      const text = String((item && item.lyricLine) || "").trim();
      const cue = item && item.cueRange;
      if (!text || !cue) continue;
      const startMs = Number(cue.startTimeMilliseconds);
      const endMs = Number(cue.endTimeMilliseconds);
      if (Number.isFinite(startMs)) {
        syncedLines.push({
          start: Math.max(0, startMs / 1000),
          end: Number.isFinite(endMs) && endMs > startMs ? endMs / 1000 : startMs / 1000 + 3,
          text,
        });
      }
    }
  }

  let plain = "";
  let source = "";
  const sections =
    (browseData &&
      browseData.contents &&
      browseData.contents.sectionListRenderer &&
      browseData.contents.sectionListRenderer.contents) ||
    [];
  for (const s of sections) {
    const sh = s && s.musicDescriptionShelfRenderer;
    if (!sh) continue;
    const descRuns = (sh.description && sh.description.runs) || [];
    const footRuns = (sh.footer && sh.footer.runs) || [];
    plain = descRuns.map((r) => (r && r.text) || "").join("").trim();
    source = footRuns.map((r) => (r && r.text) || "").join("").trim();
    if (plain) break;
  }

  return { plain, syncedLines, source };
}

const TRENDING_CACHE_TTL_MS = 15 * 60 * 1000;
let _trendingCache = { songs: [], fetchedAt: 0 };

async function handleTrending(payload, sender) {
  const forceRefresh = Boolean(payload && payload.refresh);
  if (!forceRefresh && _trendingCache.songs.length && Date.now() - _trendingCache.fetchedAt < TRENDING_CACHE_TTL_MS) {
    return {
      songs: _trendingCache.songs,
      source: "YouTube Music VN",
      updatedAt: _trendingCache.fetchedAt,
    };
  }
  await ensureSwRules();
  const { headers } = await buildYtmHeaders(sender);

  let songs = [];
  try {
    const chResp = await fetchWithTimeout(
      `${YTM_ORIGIN}/youtubei/v1/browse?prettyPrint=false`,
      {
        method: "POST",
        headers,
        credentials: "include",
        body: JSON.stringify({
          context: webRemixContext(),
          browseId: "FEmusic_charts",
          formData: { selectedValues: ["VN"] },
        }),
      },
      10000
    );
    if (chResp.ok) {
      const chText = await chResp.text();
      const matches = Array.from(chText.matchAll(/"browseId"\s*:\s*"(VL(?:PL|OLAK)[A-Za-z0-9_-]+)"/g)).map((m) => m[1]);
      const uniqueBids = Array.from(new Set(matches));
      const preferred =
        uniqueBids.find((b) => b === "VLPL4fGSI1pDJn4FPCRZtojwqQro5GPY6cuV") ||
        uniqueBids.find((b) => b.startsWith("VLPL")) ||
        uniqueBids[0] ||
        "";
      if (preferred) {
        const plResp = await fetchWithTimeout(
          `${YTM_ORIGIN}/youtubei/v1/browse?prettyPrint=false`,
          {
            method: "POST",
            headers,
            credentials: "include",
            body: JSON.stringify({ context: webRemixContext(), browseId: preferred }),
          },
          10000
        );
        if (plResp.ok) {
          const plData = await plResp.json();
          songs = extractSongs(plData, 20);
        }
      }
    }
  } catch (_) {}

  if (!songs.length) {
    const expResp = await fetchWithTimeout(
      `${YTM_ORIGIN}/youtubei/v1/browse?prettyPrint=false`,
      {
        method: "POST",
        headers,
        credentials: "include",
        body: JSON.stringify({ context: webRemixContext(), browseId: "FEmusic_explore" }),
      },
      10000
    );
    if (expResp.ok) {
      const expData = await expResp.json();
      songs = extractSongs(expData, 20);
    }
  }

  if (songs.length) {
    _trendingCache = { songs, fetchedAt: Date.now() };
  }
  return {
    songs,
    source: "YouTube Music VN",
    updatedAt: _trendingCache.fetchedAt || Date.now(),
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const action = msg && msg.action;
  const payload = (msg && msg.payload) || {};
  (async () => {
    try {
      let data;
      if (action === "yt.status") data = await handleStatus(payload, sender);
      else if (action === "yt.search") data = await handleSearch(payload, sender);
      else if (action === "yt.library") data = await handleLibrary(payload, sender);
      else if (action === "yt.player") data = await handlePlayer(payload, sender);
      else if (action === "yt.lyrics") data = await handleLyrics(payload, sender);
      else if (action === "yt.trending") data = await handleTrending(payload, sender);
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
