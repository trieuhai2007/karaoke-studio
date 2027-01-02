/**
 * Karaoke Studio Cloud Media Gateway (Cloudflare Worker)
 *
 * - Default backend: Hugging Face Private Dataset proxy (via Worker Secret HF_TOKEN — zero R2 needed)
 * - Adapter-ready: swap STORAGE_BACKEND="r2" in wrangler.toml later without changing routes
 * - No invite code / no login required
 * - Short-lived HMAC-SHA256 signed URLs (5-10 min TTL) for /media/{vid}/{file} to limit hotlinking & scraping
 * - Edge caching for /api/library, /api/songs/{vid}, and /api/thumb/{vid}
 * - Forwards HTTP Range headers for smooth MP3 seeking (206 Partial Content)
 */

import { createHfAdapter } from "./adapters/hf.js";
import { createR2Adapter } from "./adapters/r2.js";
export { KaraokeRoomDO } from "./room_do.js";

const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateRoomCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return out;
}

function safeRoomCode(raw) {
  const c = String(raw || "").trim().toUpperCase();
  return /^[A-Z0-9]{6}$/.test(c) ? c : "";
}

const ALLOWED_MEDIA_FILES = new Set([
  "meta.json",
  "thumb.jpg",
  "instrumental.mp3",
  "vocals.mp3",
  "original.mp3",
  "original.m4a",
  "pitch.json",
]);

const ipBuckets = new Map();
const warmingMedia = new Set();
const MAX_IP_BUCKETS = 1000;

function pruneIpBuckets(now) {
  if (ipBuckets.size <= MAX_IP_BUCKETS) return;
  for (const [k, v] of ipBuckets) {
    if (now > v.resetAt) ipBuckets.delete(k);
  }
  if (ipBuckets.size > MAX_IP_BUCKETS) {
    let drop = ipBuckets.size - MAX_IP_BUCKETS;
    for (const k of ipBuckets.keys()) {
      ipBuckets.delete(k);
      drop -= 1;
      if (drop <= 0) break;
    }
  }
}

function isTinyRangeProbe(rangeHeader) {
  if (!rangeHeader) return false;
  const m = /^bytes=(\d+)-(\d+)$/i.exec(rangeHeader.trim());
  if (!m) return false;
  const span = Number(m[2]) - Number(m[1]) + 1;
  return Number.isFinite(span) && span > 0 && span < 16384;
}

export function createAdapter(env) {
  const kind = String(env.STORAGE_BACKEND || "hf").trim().toLowerCase();
  if (kind === "r2") return createR2Adapter(env);
  return createHfAdapter(env);
}

export function hasMusicHfConfigured(env) {
  return Boolean(
    String(env.MUSIC_HF_TOKEN || "").trim() &&
      String(env.MUSIC_HF_DATASET_REPO || "").trim()
  );
}

export function createMusicAdapter(env) {
  if (!hasMusicHfConfigured(env)) return createAdapter(env);
  return createHfAdapter({
    ...env,
    HF_TOKEN: String(env.MUSIC_HF_TOKEN || "").trim(),
    HF_DATASET_REPO: String(env.MUSIC_HF_DATASET_REPO || "").trim(),
    HF_REVISION: String(env.MUSIC_HF_REVISION || "main").trim(),
  });
}

export function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const isPagesOrigin = /^https:\/\/([a-z0-9-]+\.)?karaoke-studio(-[a-z0-9]+)?\.pages\.dev$/i.test(origin);
  const allowOrigin =
    !origin || allowed.includes("*") || allowed.includes(origin) || isPagesOrigin
      ? origin || "*"
      : allowed[0] || "*";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range",
    "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, X-Seg-Count, X-Seg-Total, X-Seg-Mime",
    "Vary": "Origin",
  };
}

export function timingSafeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

export function checkRateLimit(ip, env, isRoomPoll = false) {
  const baseLimit = Math.max(20, Number(env.RATE_LIMIT_PER_MIN || 240));
  const limit = isRoomPoll ? Math.max(baseLimit * 2, 480) : baseLimit;
  const now = Date.now();
  pruneIpBuckets(now);
  const bucketKey = isRoomPoll ? `room:${ip}` : `gen:${ip}`;
  const entry = ipBuckets.get(bucketKey);
  if (!entry || now > entry.resetAt) {
    ipBuckets.set(bucketKey, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  entry.count += 1;
  return entry.count <= limit;
}

export async function signPath(path, exp, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${path}:${exp}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifySignedMedia(path, url, env) {
  const secret = String(env.SIGNING_SECRET || "").trim();
  if (!secret) return true; // Allows local dev smoke test before secret is set
  const exp = Number(url.searchParams.get("exp") || 0);
  const sig = String(url.searchParams.get("sig") || "").trim();
  if (!exp || !sig || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = await signPath(path, exp, secret);
  return timingSafeEqual(sig, expected);
}

const ENC_CHUNK_SIZE = 524288; // 512 KB per encrypted segment
const ENC_SESSION_TTL = 300;   // 5 min per-track ephemeral session

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function b64urlEncode(str) {
  return btoa(unescape(encodeURIComponent(str))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function b64urlDecode(str) {
  let s = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return decodeURIComponent(escape(atob(s)));
}

async function deriveChunkAesKey(vid, fname, exp, nonceHex, env) {
  const secret = String(env.SIGNING_SECRET || "zunni-local-dev-key").trim();
  const enc = new TextEncoder();
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(`${secret}:enc:${vid}:${fname}:${exp}:${nonceHex}`));
  const rawKey = new Uint8Array(digest).slice(0, 16);
  const cryptoKey = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["encrypt"]);
  return { rawKey, cryptoKey };
}

async function signStreamSession(payloadB64, env) {
  const secret = String(env.SIGNING_SECRET || "zunni-local-dev-key").trim();
  const sig = await signPath(`s:${payloadB64}`, 0, secret);
  return `${payloadB64}.${sig.slice(0, 32)}`;
}

async function verifyStreamSession(sid, env) {
  const dot = String(sid || "").indexOf(".");
  if (dot <= 0) return null;
  const payloadB64 = sid.slice(0, dot);
  const sig = sid.slice(dot + 1);
  const secret = String(env.SIGNING_SECRET || "zunni-local-dev-key").trim();
  const expected = (await signPath(`s:${payloadB64}`, 0, secret)).slice(0, 32);
  if (!timingSafeEqual(sig, expected)) return null;
  try {
    const obj = JSON.parse(b64urlDecode(payloadB64));
    const vid = safeId(obj && obj.v);
    const fname = String((obj && obj.f) || "");
    const exp = Number((obj && obj.e) || 0);
    const nonceHex = String((obj && obj.n) || "");
    if (!vid || !ALLOWED_MEDIA_FILES.has(fname) || !nonceHex || exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return { vid, fname, exp, nonceHex };
  } catch (_) {
    return null;
  }
}

async function buildSignedMediaUrl(origin, vid, fname, env, exp) {
  const mpath = `/media/${vid}/${fname}`;
  const secret = String(env.SIGNING_SECRET || "").trim();
  if (!secret) return `${origin}${mpath}`;
  const sig = await signPath(mpath, exp, secret);
  return `${origin}${mpath}?exp=${exp}&sig=${sig}`;
}

function normSearch(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

function jsonResponse(obj, status, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function safeId(raw) {
  const s = String(raw || "").trim();
  if (!s || !/^[a-zA-Z0-9_-]{1,80}$/.test(s)) return "";
  return s;
}

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const isRoomPoll = /^\/api\/rooms\/[^/]+\/(sync|state)$/.test(path);
    const ip = request.headers.get("CF-Connecting-IP") || "local";
    if (!checkRateLimit(ip, env, isRoomPoll)) {
      return jsonResponse({ error: "Too many requests" }, 429, cors);
    }

    const edgeCache = typeof caches !== "undefined" ? caches.default : null;

    // 0) QR Rooms & Remote Mic Sync via SQLite Durable Objects (matches server/rooms.py 100%)
    if (path === "/api/rooms/create" && request.method === "POST") {
      if (!env.ROOMS) return jsonResponse({ error: "ROOMS Durable Object binding missing" }, 500, cors);
      let body = {};
      try {
        body = await request.json();
      } catch (_) {}
      const code = generateRoomCode();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      const doResp = await stub.fetch("https://room.internal/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, host_name: body.host_name || "Màn hình chính" }),
      });
      const respHeaders = new Headers(doResp.headers);
      for (const [k, v] of Object.entries(cors)) respHeaders.set(k, v);
      return new Response(doResp.body, { status: doResp.status, headers: respHeaders });
    }

    const roomRouteMatch = /^\/api\/rooms\/([^/]+)(?:\/(sync|state|command|ws))?$/.exec(path);
    if (roomRouteMatch) {
      if (!env.ROOMS) return jsonResponse({ error: "ROOMS Durable Object binding missing" }, 500, cors);
      const code = safeRoomCode(decodeURIComponent(roomRouteMatch[1]));
      const sub = roomRouteMatch[2] || "";
      if (!code) return jsonResponse({ detail: "Mã phòng không hợp lệ." }, 400, cors);
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));

      let doResp = null;
      if (sub === "sync" && request.method === "POST") {
        doResp = await stub.fetch("https://room.internal/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: request.body,
        });
      } else if (sub === "state" && request.method === "GET") {
        doResp = await stub.fetch(`https://room.internal/state${url.search}`, { method: "GET" });
      } else if (sub === "command" && request.method === "POST") {
        doResp = await stub.fetch("https://room.internal/command", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: request.body,
        });
      } else if (sub === "" && request.method === "DELETE") {
        doResp = await stub.fetch("https://room.internal/close", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: request.body,
        });
      } else if (sub === "ws" && request.method === "GET") {
        return stub.fetch(new Request(`https://room.internal/ws${url.search}`, request));
      } else {
        return jsonResponse({ error: "Method not allowed" }, 405, cors);
      }

      const respHeaders = new Headers(doResp.headers);
      respHeaders.set("Cache-Control", "no-store");
      for (const [k, v] of Object.entries(cors)) respHeaders.set(k, v);
      return new Response(doResp.body, { status: doResp.status, headers: respHeaders });
    }

    if (request.method !== "GET" && request.method !== "HEAD" && !(path === "/api/s/init" && request.method === "POST")) {
      return jsonResponse({ error: "Method not allowed" }, 405, cors);
    }

    if (path === "/api/healthz") {
      return jsonResponse(
        {
          ok: true,
          cloud_mode: true,
          gateway: "karaoke-media-gateway",
          storage_backend: String(env.STORAGE_BACKEND || "hf"),
          signed_urls: Boolean(String(env.SIGNING_SECRET || "").trim()),
          hf_configured: Boolean(String(env.HF_TOKEN || "").trim()),
          music_hf_configured: hasMusicHfConfigured(env),
        },
        200,
        cors
      );
    }

    if (path === "/api/auth/status") {
      return jsonResponse(
        {
          cloud_mode: true,
          pin_required: false,
          authenticated: true,
        },
        200,
        cors
      );
    }

    // 1) GET /api/library — Edge-cached catalog (supports optional q, category, limit, offset)
    if (path === "/api/library") {
      const ttl = Math.max(30, Number(env.LIBRARY_CACHE_TTL_SEC || 300));
      const bypass = url.searchParams.get("refresh") === "1";
      const cacheKey = new Request(`${url.origin}/__cache/library_index_v1`, { method: "GET" });

      let indexData = null;
      if (edgeCache && !bypass) {
        const hit = await edgeCache.match(cacheKey);
        if (hit) {
          indexData = await hit.json();
        }
      }
      if (!indexData) {
        try {
          const adapter = createAdapter(env);
          indexData = await adapter.getLibraryIndex();
          const isFallback = indexData?.source === "hf_tree_fallback";
          if (edgeCache && !isFallback && Array.isArray(indexData?.songs) && indexData.songs.length > 0) {
            const toStore = jsonResponse(indexData, 200, {
              "Cache-Control": `public, max-age=${ttl}, s-maxage=${ttl}`,
            });
            if (ctx && typeof ctx.waitUntil === "function") {
              ctx.waitUntil(edgeCache.put(cacheKey, toStore));
            } else {
              await edgeCache.put(cacheKey, toStore);
            }
          }
        } catch (err) {
          return jsonResponse({ error: `Library unavailable: ${err.message}` }, 502, cors);
        }
      }

      const isLibraryFallback = indexData?.source === "hf_tree_fallback";
      const libCacheHeader = isLibraryFallback
        ? "no-store"
        : `public, max-age=${Math.min(ttl, 120)}`;

      const q = normSearch(url.searchParams.get("q") || "");
      const category = String(url.searchParams.get("category") || "").trim().toLowerCase();
      const limitParam = url.searchParams.get("limit");
      const offsetParam = Math.max(0, Number(url.searchParams.get("offset") || 0));

      let songs = Array.isArray(indexData.songs) ? indexData.songs : [];
      if (q || category || limitParam !== null) {
        if (category && category !== "all") {
          songs = songs.filter((s) => String(s.category || "").toLowerCase() === category);
        }
        if (q) {
          const toks = q.split(/\s+/).filter(Boolean);
          songs = songs.filter((s) => {
            const hay = normSearch(`${s.title || ""} ${s.artist || ""} ${s.video_id || ""}`);
            return toks.every((t) => hay.includes(t));
          });
        }
        const total = songs.length;
        const limit = limitParam !== null ? Math.max(1, Math.min(Number(limitParam) || 80, 2000)) : total;
        const sliced = songs.slice(offsetParam, offsetParam + limit);
        return jsonResponse(
          {
            songs: sliced,
            total,
            offset: offsetParam,
            limit,
            has_more: offsetParam + sliced.length < total,
            total_size_mb: Number(indexData.total_size_mb || 0),
          },
          200,
          { "Cache-Control": libCacheHeader, ...cors }
        );
      }

      return jsonResponse(
        {
          songs,
          total_size_mb: Number(indexData.total_size_mb || 0),
        },
        200,
        { "Cache-Control": libCacheHeader, ...cors }
      );
    }

    // 1b) GET /api/search — Fast Edge accent-insensitive search across the 2,541-song library
    if (path === "/api/search") {
      const qRaw = String(url.searchParams.get("q") || "").trim();
      const qNorm = normSearch(qRaw);
      const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") || 12), 30));
      if (!qNorm) return jsonResponse({ results: [], local_count: 0 }, 200, cors);

      const ttl = Math.max(30, Number(env.LIBRARY_CACHE_TTL_SEC || 300));
      const cacheKey = new Request(`${url.origin}/__cache/library_index_v1`, { method: "GET" });
      let indexData = null;
      if (edgeCache) {
        const hit = await edgeCache.match(cacheKey);
        if (hit) indexData = await hit.json();
      }
      if (!indexData) {
        try {
          const adapter = createAdapter(env);
          indexData = await adapter.getLibraryIndex();
          const isFallback = indexData?.source === "hf_tree_fallback";
          if (edgeCache && !isFallback && Array.isArray(indexData?.songs) && indexData.songs.length > 0) {
            const toStore = jsonResponse(indexData, 200, {
              "Cache-Control": `public, max-age=${ttl}, s-maxage=${ttl}`,
            });
            if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(edgeCache.put(cacheKey, toStore));
            else await edgeCache.put(cacheKey, toStore);
          }
        } catch (err) {
          return jsonResponse({ error: `Search unavailable: ${err.message}` }, 502, cors);
        }
      }

      const toks = qNorm.split(/\s+/).filter(Boolean);
      const scored = [];
      for (const s of Array.isArray(indexData.songs) ? indexData.songs : []) {
        const tNorm = normSearch(s.title || "");
        const aNorm = normSearch(s.artist || "");
        const vNorm = normSearch(s.video_id || "");
        const hay = `${tNorm} ${aNorm} ${vNorm}`;
        if (!toks.every((t) => hay.includes(t))) continue;

        let score = 0;
        if (tNorm === qNorm) score += 100;
        else if (tNorm.startsWith(qNorm)) score += 60;
        else if (tNorm.includes(qNorm)) score += 40;
        if (aNorm.includes(qNorm)) score += 25;
        if (toks.every((t) => tNorm.includes(t))) score += 20;
        score += Math.min(10, Number(s.play_count || 0));

        const durSec = Number(s.duration || 0);
        const durStr = durSec > 0 ? `${Math.floor(durSec / 60)}:${String(durSec % 60).padStart(2, "0")}` : "";
        const vid = String(s.video_id || "");
        const ver = Math.floor(Number(s.updated_at || 0));
        scored.push({
          score,
          item: {
            video_id: vid,
            title: String(s.title || vid),
            channel: String(s.artist || "Karaoke Library"),
            artist: String(s.artist || "Karaoke Library"),
            duration: durStr,
            duration_sec: durSec,
            thumbnail: `${url.origin}/api/thumb/${encodeURIComponent(vid)}${ver > 0 ? `?v=${ver}` : ""}`,
            url: `https://www.youtube.com/watch?v=${vid}`,
            is_cached: true,
            source: "library",
            badge: "Có sẵn",
          },
        });
      }
      scored.sort((a, b) => b.score - a.score);
      const results = scored.slice(0, limit).map((x) => x.item);
      return jsonResponse({ results, local_count: results.length }, 200, {
        "Cache-Control": "public, max-age=60",
        ...cors,
      });
    }

    // 1c) GET /api/explore — Curated feeds straight from Edge-cached library
    if (path === "/api/explore") {
      const category = String(url.searchParams.get("category") || "trending").trim().toLowerCase();
      const cacheKey = new Request(`${url.origin}/__cache/library_index_v1`, { method: "GET" });
      let indexData = null;
      if (edgeCache) {
        const hit = await edgeCache.match(cacheKey);
        if (hit) indexData = await hit.json();
      }
      if (!indexData) {
        try {
          const adapter = createAdapter(env);
          indexData = await adapter.getLibraryIndex();
        } catch (err) {
          return jsonResponse({ results: [], items: [] }, 200, cors);
        }
      }
      const catMap = { vpop: "vi", kpop: "kr", pop: "en", jpop: "jp", cpop: "cn" };
      let songs = Array.isArray(indexData.songs) ? [...indexData.songs] : [];
      if (catMap[category]) {
        songs = songs.filter((s) => String(s.category || "").toLowerCase() === catMap[category]);
      }
      songs.sort((a, b) => (Number(b.play_count || 0) - Number(a.play_count || 0)) || (Number(b.updated_at || 0) - Number(a.updated_at || 0)));
      const items = songs.slice(0, 24).map((s) => {
        const vid = String(s.video_id || "");
        const ver = Math.floor(Number(s.updated_at || 0));
        return {
          video_id: vid,
          title: String(s.title || vid),
          artist: String(s.artist || "Karaoke Library"),
          duration: Number(s.duration || 0),
          thumbnail: `${url.origin}/api/thumb/${encodeURIComponent(vid)}${ver > 0 ? `?v=${ver}` : ""}`,
          badge: "Có sẵn",
          is_cached: true,
          source: "library",
        };
      });
      return jsonResponse({ category, results: items, items }, 200, {
        "Cache-Control": "public, max-age=180",
        ...cors,
      });
    }

    // 1c-2) GET /api/featured-playlists — Server-driven editorial playlists backed by HF featured_playlists.json
    if (path === "/api/featured-playlists" && request.method === "GET") {
      const ttl = Math.max(30, Number(env.LIBRARY_CACHE_TTL_SEC || 300));
      const forceRefresh = url.searchParams.get("refresh") === "1";
      const cacheKey = new Request(`${url.origin}/__cache/featured_playlists_v1`, { method: "GET" });
      if (!forceRefresh && edgeCache) {
        const hit = await edgeCache.match(cacheKey);
        if (hit) {
          const data = await hit.json();
          return jsonResponse(data, 200, { "Cache-Control": `public, max-age=${Math.min(ttl, 120)}`, ...cors });
        }
      }
      const emptyPayload = {
        version: 1,
        updated_at: 0,
        section_kicker: "PLAYLIST NỔI BẬT",
        section_title: "Tuyển chọn theo mùa",
        playlists: [],
      };
      const repo = String(env.HF_DATASET_REPO || "").trim();
      const rev = String(env.HF_REVISION || "main").trim() || "main";
      const hfToken = String(env.HF_TOKEN || "").trim();
      if (!repo || !hfToken) {
        return jsonResponse(emptyPayload, 200, { "Cache-Control": "no-store", ...cors });
      }
      try {
        const resp = await fetch(`https://huggingface.co/datasets/${repo}/resolve/${rev}/featured_playlists.json`, {
          headers: { Authorization: `Bearer ${hfToken}` },
        });
        if (!resp.ok) {
          return jsonResponse(emptyPayload, 200, { "Cache-Control": "no-store", ...cors });
        }
        const parsed = await resp.json();
        if (!parsed || !Array.isArray(parsed.playlists)) {
          return jsonResponse(emptyPayload, 200, { "Cache-Control": "no-store", ...cors });
        }
        if (edgeCache) {
          const toStore = jsonResponse(parsed, 200, {
            "Cache-Control": `public, max-age=${ttl}, s-maxage=${ttl}`,
          });
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(edgeCache.put(cacheKey, toStore));
          else await edgeCache.put(cacheKey, toStore);
        }
        return jsonResponse(parsed, 200, { "Cache-Control": `public, max-age=${Math.min(ttl, 120)}`, ...cors });
      } catch (_) {
        return jsonResponse(emptyPayload, 200, { "Cache-Control": "no-store", ...cors });
      }
    }

    // 1d) Quiet empty responses for non-cloud-storage optional endpoints so console stays clean
    if (path === "/api/playlists") {
      return jsonResponse({ playlists: [], favorites: [], history: [] }, 200, cors);
    }

    // 1e) Shop Requests (/api/shop-requests & /api/shop-requests/progress) — backed by HF requests/align_requests.json + optional Discord Webhook secret
    if (path === "/api/shop-requests/progress" || path === "/api/shop-requests") {
      const repo = String(env.HF_DATASET_REPO || "").trim();
      const rev = String(env.HF_REVISION || "main").trim() || "main";
      const hfToken = String(env.HF_TOKEN || "").trim();
      const remoteReqPath = "requests/align_requests.json";

      const readShopRequests = async () => {
        if (!repo || !hfToken) return [];
        const resp = await fetch(`https://huggingface.co/datasets/${repo}/resolve/${rev}/${remoteReqPath}`, {
          headers: { Authorization: `Bearer ${hfToken}` },
        });
        if (!resp.ok) return [];
        const parsed = await resp.json().catch(() => []);
        return Array.isArray(parsed) ? parsed : [];
      };

      const writeShopRequests = async (items, summary) => {
        if (!repo || !hfToken) throw new Error("Missing HF_DATASET_REPO or HF_TOKEN on Worker");
        const bytes = new TextEncoder().encode(JSON.stringify(items, null, 2));
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        const contentB64 = btoa(bin);
        const ndjson =
          JSON.stringify({ key: "header", value: { summary } }) +
          "\n" +
          JSON.stringify({
            key: "file",
            value: { content: contentB64, path: remoteReqPath, encoding: "base64" },
          });
        const resp = await fetch(`https://huggingface.co/api/datasets/${repo}/commit/${rev}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${hfToken}`,
            "Content-Type": "application/x-ndjson",
          },
          body: ndjson,
        });
        if (!resp.ok) {
          const txt = await resp.text().catch(() => "");
          throw new Error(`HF commit HTTP ${resp.status}: ${txt.slice(0, 140)}`);
        }
      };

      const sendDiscordEmbed = async (entry) => {
        const webhookUrl = String(env.DISCORD_WEBHOOK_URL || "").trim();
        if (!webhookUrl) return { ok: false, detail: "Chưa cấu hình DISCORD_WEBHOOK_URL." };
        const isSong = entry.kind === "song";
        const fields = [
          { name: "🎵 Bài hát", value: `**${entry.title}**`, inline: true },
          { name: "👤 Ca sĩ", value: entry.artist || "YouTube", inline: true },
        ];
        if (isSong && entry.url) fields.push({ name: "🔗 Link", value: entry.url, inline: false });
        if (entry.note) fields.push({ name: "💬 Lời nhắn của khách", value: entry.note.slice(0, 300), inline: false });
        fields.push({
          name: "🤖 Xử lý",
          value: isSong
            ? "Đã xếp hàng chờ máy Mac Autopilot tải + tách beat + căn lời từng chữ!"
            : "Đã xếp hàng chờ máy Mac Autopilot tự căn lời từng chữ khi mở app!",
          inline: false,
        });
        const embed = {
          title: isSong
            ? "💿 Khách nhờ chủ shop tải & tách bài mới!"
            : "🎤 Không thấy chạy chữ rồi kìa — Khách nhắc chủ shop!",
          color: isSong ? 0x8b5cf6 : 0xfa2d48,
          fields,
          footer: { text: `Karaoke Studio Cloud • ${entry.video_id}` },
        };
        try {
          const resp = await fetch(webhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", "User-Agent": "KaraokeStudio/1.0" },
            body: JSON.stringify({ username: "Karaoke Studio", embeds: [embed] }),
          });
          if (resp.status === 200 || resp.status === 204) return { ok: true, detail: `HTTP ${resp.status}` };
          return { ok: false, detail: `Discord HTTP ${resp.status}` };
        } catch (err) {
          return { ok: false, detail: String(err.message || err) };
        }
      };

      const extractVid = (rawVid, rawUrl) => {
        const direct = safeId(String(rawVid || "").trim());
        if (direct) return direct;
        const u = String(rawUrl || "").trim();
        const m = /(?:v=|youtu\.be\/|shorts\/)([A-Za-z0-9_-]{6,20})/.exec(u);
        return m ? safeId(m[1]) : "";
      };

      if (path === "/api/shop-requests/progress") {
        const items = await readShopRequests();
        const pendingCount = items.filter((x) => x && x.status === "pending").length;
        return jsonResponse(
          {
            running: false,
            kind: "",
            video_id: "",
            title: "",
            index: 0,
            total: 0,
            message: "",
            queue: null,
            pending_count: pendingCount,
            last_finished_title: "",
            last_finished_at: 0,
          },
          200,
          cors
        );
      }

      if (request.method === "GET") {
        const items = await readShopRequests();
        const pendingCount = items.filter((x) => x && x.status === "pending").length;
        return jsonResponse(
          {
            requests: items,
            pending_count: pendingCount,
            autopilot_enabled: true,
            can_process_local: false,
            discord_configured: Boolean(String(env.DISCORD_WEBHOOK_URL || "").trim()),
            processing: {
              running: false,
              kind: "",
              video_id: "",
              title: "",
              index: 0,
              total: 0,
              message: "",
              queue: null,
              pending_count: pendingCount,
              last_finished_title: "",
              last_finished_at: 0,
            },
          },
          200,
          cors
        );
      }

      if (request.method === "POST") {
        let body = {};
        try {
          body = await request.json();
        } catch (_) {
          return jsonResponse({ detail: "JSON không hợp lệ" }, 400, cors);
        }
        const vid = extractVid(body.video_id, body.url);
        if (!vid) {
          return jsonResponse({ detail: "Thiếu hoặc sai video_id" }, 400, cors);
        }
        const normKind = String(body.kind || "align").trim().toLowerCase() === "song" ? "song" : "align";
        const cleanNote = String(body.note || "").trim().slice(0, 300);
        const cleanTitle = String(body.title || vid).trim().slice(0, 180) || vid;
        const cleanArtist = String(body.artist || "YouTube").trim().slice(0, 140) || "YouTube";
        const cleanUrl = String(body.url || "").trim() || `https://www.youtube.com/watch?v=${vid}`;
        const now = Math.round(Date.now()) / 1000;

        try {
          const items = await readShopRequests();
          const existing = items.find((x) => x && x.video_id === vid);
          let entry;
          if (existing) {
            existing.title = cleanTitle || existing.title || vid;
            existing.artist = cleanArtist || existing.artist || "YouTube";
            existing.kind = normKind;
            existing.url = cleanUrl;
            if (cleanNote) existing.note = cleanNote;
            existing.requested_at = now;
            existing.status = "pending";
            existing.error = "";
            entry = existing;
          } else {
            entry = {
              video_id: vid,
              kind: normKind,
              url: cleanUrl,
              title: cleanTitle,
              artist: cleanArtist,
              note: cleanNote,
              requested_at: now,
              status: "pending",
              completed_at: 0,
              error: "",
            };
            items.unshift(entry);
          }
          const trimmed = items.slice(0, 80);
          await writeShopRequests(trimmed, `Request ${normKind}:${vid} (cloud-gateway)`);
          const discord = await sendDiscordEmbed(entry);
          return jsonResponse(
            {
              status: "ok",
              request: { ...entry, discord_sent: discord.ok, discord_detail: discord.detail },
            },
            200,
            cors
          );
        } catch (err) {
          return jsonResponse(
            { detail: `Không lưu được yêu cầu: ${err.message || err}` },
            502,
            cors
          );
        }
      }
      return jsonResponse({ detail: "Method not allowed" }, 405, cors);
    }

    // 1d) GET /api/music/available — List video_ids with original.m4a / original.mp3 on Zunni Music HF dataset (Edge-cached 5m)
    if (path === "/api/music/available") {
      if (!hasMusicHfConfigured(env)) {
        return jsonResponse({ ids: [], formats: {}, total: 0, configured: false }, 200, cors);
      }
      const cacheKey = new Request(`${url.origin}/__cache/music_available_v2`, { method: "GET" });
      if (edgeCache && url.searchParams.get("refresh") !== "1") {
        const hit = await edgeCache.match(cacheKey);
        if (hit) {
          const hitHdrs = new Headers(hit.headers);
          for (const [k, v] of Object.entries(cors)) hitHdrs.set(k, v);
          return new Response(hit.body, { status: hit.status, headers: hitHdrs });
        }
      }
      try {
        const token = String(env.MUSIC_HF_TOKEN || "").trim();
        const repo = String(env.MUSIC_HF_DATASET_REPO || "").trim();
        const rev = String(env.HF_REVISION || "main").trim();
        const formats = {};
        let m4aCount = 0;
        let mp3Count = 0;
        let nextUrl = `https://huggingface.co/api/datasets/${repo}/tree/${encodeURIComponent(rev)}/songs_cache?recursive=true&limit=1000`;
        let pages = 0;
        while (nextUrl && pages < 30) {
          pages += 1;
          const resp = await fetch(nextUrl, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!resp.ok) break;
          const rows = await resp.json();
          if (Array.isArray(rows)) {
            for (const item of rows) {
              const p = String(item && item.path || "");
              const m = /^songs_cache\/([^/]+)\/original\.(m4a|mp3)$/.exec(p);
              if (m && m[1]) {
                const id = m[1];
                const ext = m[2];
                if (ext === "m4a") {
                  m4aCount += 1;
                  formats[id] = "m4a";
                } else {
                  mp3Count += 1;
                  if (!formats[id]) formats[id] = "mp3";
                }
              }
            }
          }
          const linkHdr = resp.headers.get("Link") || resp.headers.get("link") || "";
          const lm = /<([^>]+)>;\s*rel="next"/i.exec(linkHdr);
          nextUrl = lm ? lm[1] : "";
        }
        const unique = Object.keys(formats).sort();
        const out = jsonResponse(
          { ids: unique, formats, total: unique.length, m4a_count: m4aCount, mp3_count: mp3Count, configured: true },
          200,
          { "Cache-Control": "public, max-age=300, s-maxage=300", ...cors }
        );
        if (edgeCache) {
          const clone = out.clone();
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(edgeCache.put(cacheKey, clone));
          else await edgeCache.put(cacheKey, clone);
        }
        return out;
      } catch (err) {
        return jsonResponse({ ids: [], total: 0, error: String(err.message || err) }, 502, cors);
      }
    }

    // 1d) GET /api/songs/{vid}/pitch — Proxy pitch.json from dataset with Edge cache (for live vocal scoring)
    const pitchMatch = /^\/api\/songs\/([^/]+)\/pitch$/.exec(path);
    if (pitchMatch) {
      const vid = safeId(decodeURIComponent(pitchMatch[1]));
      if (!vid) return jsonResponse({ detail: "Invalid video_id" }, 400, cors);

      const pitchCacheKey = new Request(`${url.origin}/__cache/pitch/${vid}`, { method: "GET" });
      if (edgeCache) {
        const hit = await edgeCache.match(pitchCacheKey);
        if (hit) {
          const hitHdrs = new Headers(hit.headers);
          for (const [k, v] of Object.entries(cors)) hitHdrs.set(k, v);
          return new Response(hit.body, { status: hit.status, headers: hitHdrs });
        }
      }

      const adapter = createAdapter(env);
      const upstream = await adapter.getMediaResponse(vid, "pitch.json");
      if (!upstream.ok) {
        return jsonResponse(
          { detail: "Bài này chưa có dữ liệu cao độ." },
          404,
          cors
        );
      }
      const hdrs = new Headers({
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=3600, s-maxage=3600",
        ...cors,
      });
      const resp = new Response(upstream.body, { status: 200, headers: hdrs });
      if (edgeCache) {
        const clone = resp.clone();
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(edgeCache.put(pitchCacheKey, clone));
        else await edgeCache.put(pitchCacheKey, clone);
      }
      return resp;
    }

    // 2) GET /api/songs/{vid} & GET /api/status/{vid} — Metadata JSON with short-lived signed URLs
    const songMatch = /^\/api\/(songs|status)\/([^/]+)$/.exec(path);
    if (songMatch) {
      const routeKind = songMatch[1];
      const vid = safeId(decodeURIComponent(songMatch[2]));
      if (!vid) return jsonResponse({ error: "Invalid video_id" }, 400, cors);

      const metaTtl = Math.max(30, Number(env.META_CACHE_TTL_SEC || 300));
      const metaCacheKey = new Request(`${url.origin}/__cache/meta/${vid}`, { method: "GET" });
      let meta = null;
      if (edgeCache) {
        const hit = await edgeCache.match(metaCacheKey);
        if (hit) meta = await hit.json();
      }
      if (!meta) {
        const adapter = createAdapter(env);
        meta = await adapter.getSongMeta(vid);
        if (!meta) return jsonResponse({ error: "Song not found" }, 404, cors);
        if (edgeCache) {
          const toStore = jsonResponse(meta, 200, {
            "Cache-Control": `public, max-age=${metaTtl}, s-maxage=${metaTtl}`,
          });
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(edgeCache.put(metaCacheKey, toStore));
          else await edgeCache.put(metaCacheKey, toStore);
        }
      }

      const ttlSec = Math.max(300, Math.min(Number(env.SIGNED_URL_TTL_SEC || 480), 600));
      const exp = Math.floor(Date.now() / 1000) + ttlSec;
      const out = { ...meta };
      out.video_id = out.video_id || vid;
      out.instrumental_url = await buildSignedMediaUrl(url.origin, vid, "instrumental.mp3", env, exp);
      if (out.vocals_url) out.vocals_url = await buildSignedMediaUrl(url.origin, vid, "vocals.mp3", env, exp);
      if (out.original_url) out.original_url = await buildSignedMediaUrl(url.origin, vid, "original.mp3", env, exp);
      if (hasMusicHfConfigured(env)) {
        out.music_url = await buildSignedMediaUrl(url.origin, vid, "original.m4a", env, exp);
        out.music_mp3_url = await buildSignedMediaUrl(url.origin, vid, "original.mp3", env, exp);
      }
      const ver = Math.floor(Number(out.updated_at || 0));
      out.thumbnail = `${url.origin}/api/thumb/${encodeURIComponent(vid)}${ver > 0 ? `?v=${ver}` : ""}`;
      out.signed_expires_at = exp;

      const bodyPayload = routeKind === "status" ? { status: "done", data: out } : out;
      return jsonResponse(bodyPayload, 200, {
        "Cache-Control": "private, max-age=60",
        ...cors,
      });
    }

    // 3) GET /api/thumb/{vid} — Edge-cached album artwork proxied from storage
    const thumbMatch = /^\/api\/thumb\/([^/]+)$/.exec(path);
    if (thumbMatch) {
      const vid = safeId(decodeURIComponent(thumbMatch[1]));
      if (!vid) return jsonResponse({ error: "Invalid video_id" }, 400, cors);

      const hasVer = Boolean(url.searchParams.get("v"));
      const thumbTtl = Math.max(300, Number(env.THUMB_CACHE_TTL_SEC || 86400));
      const cacheKey = new Request(url.toString(), { method: "GET" });
      if (edgeCache) {
        const hit = await edgeCache.match(cacheKey);
        if (hit) {
          const respHeaders = new Headers(hit.headers);
          for (const [k, v] of Object.entries(cors)) respHeaders.set(k, v);
          return new Response(hit.body, { status: hit.status, headers: respHeaders });
        }
      }

      const adapter = createAdapter(env);
      const upstream = await adapter.getMediaResponse(vid, "thumb.jpg");
      if (!upstream.ok) return jsonResponse({ error: "Thumbnail not found" }, 404, cors);

      const hdrs = new Headers(upstream.headers);
      hdrs.set(
        "Cache-Control",
        hasVer ? `public, max-age=${thumbTtl}, s-maxage=${thumbTtl}, immutable` : "public, max-age=3600, s-maxage=3600"
      );
      for (const [k, v] of Object.entries(cors)) hdrs.set(k, v);
      const resp = new Response(upstream.body, { status: 200, headers: hdrs });
      if (edgeCache) {
        const clone = resp.clone();
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(edgeCache.put(cacheKey, clone));
        else await edgeCache.put(cacheKey, clone);
      }
      return resp;
    }

    // 3b) POST /api/s/init — Create ephemeral AES-128-GCM encrypted streaming session
    if (path === "/api/s/init" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) {}
      const vid = safeId(body && body.id);
      if (!vid) return jsonResponse({ error: "Invalid track id" }, 400, cors);
      const mode = String((body && body.m) || "music");
      const fname = mode === "inst" ? "instrumental.mp3" : mode === "orig" ? "original.mp3" : "original.m4a";
      const nonceBytes = new Uint8Array(16);
      crypto.getRandomValues(nonceBytes);
      const nonceHex = [...nonceBytes].map((b) => b.toString(16).padStart(2, "0")).join("");
      const exp = Math.floor(Date.now() / 1000) + ENC_SESSION_TTL;
      const payloadB64 = b64urlEncode(JSON.stringify({ v: vid, f: fname, e: exp, n: nonceHex }));
      const sid = await signStreamSession(payloadB64, env);
      const { rawKey } = await deriveChunkAesKey(vid, fname, exp, nonceHex, env);
      return jsonResponse(
        { sid, k: bytesToBase64(rawKey), cs: ENC_CHUNK_SIZE, exp },
        200,
        { ...cors, "Cache-Control": "no-store" }
      );
    }

    // 3c) GET /api/s/c/{sid}/{idx} — Serve AES-128-GCM encrypted 512 KB opaque audio chunk
    const encSegMatch = /^\/api\/s\/c\/([^/]+)\/(\d+)$/.exec(path);
    if (encSegMatch) {
      const sid = decodeURIComponent(encSegMatch[1]);
      const idx = Number(encSegMatch[2]);
      if (!Number.isInteger(idx) || idx < 0 || idx > 200) {
        return jsonResponse({ error: "Invalid segment index" }, 400, cors);
      }
      const sess = await verifyStreamSession(sid, env);
      if (!sess) {
        return jsonResponse({ error: "Stream session expired or invalid" }, 403, cors);
      }
      const { vid, fname, exp, nonceHex } = sess;
      const start = idx * ENC_CHUNK_SIZE;
      const end = start + ENC_CHUNK_SIZE - 1;
      const rangeHeader = `bytes=${start}-${end}`;
      const canonicalUrl = `${url.origin}/__cache/media/${vid}/${fname}`;
      const matchReq = new Request(canonicalUrl, { method: "GET", headers: { Range: rangeHeader } });
      const storeKey = new Request(canonicalUrl, { method: "GET" });

      let upstream = null;
      let warmFname = fname;
      if (edgeCache) {
        const hit = await edgeCache.match(matchReq);
        if (hit) upstream = hit;
      }
      if (!upstream) {
        const adapter = createAdapter(env);
        let warmAdapter = adapter;
        if (fname === "original.m4a" && hasMusicHfConfigured(env)) {
          const musicAdapter = createMusicAdapter(env);
          warmAdapter = musicAdapter;
          upstream = await musicAdapter.getMediaResponse(vid, "original.m4a", rangeHeader);
          if (upstream.status === 404) {
            warmFname = "original.mp3";
            upstream = await musicAdapter.getMediaResponse(vid, "original.mp3", rangeHeader);
            if (upstream.status === 404) {
              warmAdapter = adapter;
              upstream = await adapter.getMediaResponse(vid, "original.mp3", rangeHeader);
            }
          }
        } else if (fname === "original.mp3" && hasMusicHfConfigured(env)) {
          const musicAdapter = createMusicAdapter(env);
          warmAdapter = musicAdapter;
          upstream = await musicAdapter.getMediaResponse(vid, fname, rangeHeader);
          if (upstream.status === 404) {
            warmAdapter = adapter;
            upstream = await adapter.getMediaResponse(vid, fname, rangeHeader);
          }
        } else {
          upstream = await adapter.getMediaResponse(vid, fname, rangeHeader);
        }
        if (edgeCache && ctx && typeof ctx.waitUntil === "function" && (upstream.ok || upstream.status === 206)) {
          if (!warmingMedia.has(canonicalUrl)) {
            warmingMedia.add(canonicalUrl);
            ctx.waitUntil(
              warmAdapter
                .getMediaResponse(vid, warmFname, "")
                .then(async (fullResp) => {
                  if (fullResp && fullResp.ok && fullResp.status === 200) {
                    const wh = new Headers(fullResp.headers);
                    wh.set("Accept-Ranges", "bytes");
                    wh.set("Cache-Control", "public, max-age=86400");
                    await edgeCache.put(storeKey, new Response(fullResp.body, { status: 200, headers: wh }));
                  }
                })
                .catch(() => {})
                .finally(() => warmingMedia.delete(canonicalUrl))
            );
          }
        }
      }
      if (!upstream || (!upstream.ok && upstream.status !== 206)) {
        return jsonResponse({ error: "Segment not found" }, upstream && upstream.status === 404 ? 404 : 502, cors);
      }

      const contentRange = upstream.headers.get("Content-Range") || "";
      const crMatch = /\/(\d+)\s*$/.exec(contentRange);
      const totalBytes = crMatch ? Number(crMatch[1]) : Number(upstream.headers.get("Content-Length") || 0);
      const ct = String(upstream.headers.get("Content-Type") || "").toLowerCase();
      const isM4a = ct.includes("mp4") || ct.includes("m4a") || warmFname.endsWith(".m4a");
      let plain = new Uint8Array(await upstream.arrayBuffer());
      if (upstream.status === 200 && plain.byteLength > ENC_CHUNK_SIZE) {
        plain = plain.subarray(start, Math.min(end + 1, plain.byteLength));
      }
      if (!plain.byteLength) {
        return jsonResponse({ error: "Segment out of range" }, 416, cors);
      }

      const { cryptoKey } = await deriveChunkAesKey(vid, fname, exp, nonceHex, env);
      const iv = new Uint8Array(12);
      crypto.getRandomValues(iv);
      const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, plain);
      const cipher = new Uint8Array(cipherBuf);
      const out = new Uint8Array(12 + cipher.byteLength);
      out.set(iv, 0);
      out.set(cipher, 12);

      const segTotal = totalBytes > 0 ? totalBytes : plain.byteLength;
      const segCount = Math.max(1, Math.ceil(segTotal / ENC_CHUNK_SIZE));
      return new Response(out, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "no-store",
          "X-Seg-Total": String(segTotal),
          "X-Seg-Count": String(segCount),
          "X-Seg-Mime": isM4a ? "2" : "1",
          ...cors,
        },
      });
    }

    // 4) GET /media/{vid}/{file} — Signed URL verified proxy with Edge cache + Range slicing
    const mediaMatch = /^\/media\/([^/]+)\/([^/]+)$/.exec(path);
    if (mediaMatch) {
      const vid = safeId(decodeURIComponent(mediaMatch[1]));
      const fname = decodeURIComponent(mediaMatch[2]);
      if (!vid || !ALLOWED_MEDIA_FILES.has(fname)) {
        return jsonResponse({ error: "Invalid media path" }, 400, cors);
      }
      const validSig = await verifySignedMedia(path, url, env);
      if (!validSig) {
        return jsonResponse({ error: "Signed URL expired or invalid" }, 403, cors);
      }

      const rangeHeader = request.headers.get("Range") || "";
      const isAudio = fname.endsWith(".mp3") || fname.endsWith(".m4a");
      const canonicalUrl = `${url.origin}/__cache/media/${vid}/${fname}`;
      const matchReq = rangeHeader
        ? new Request(canonicalUrl, { method: "GET", headers: { Range: rangeHeader } })
        : new Request(canonicalUrl, { method: "GET" });
      const storeKey = new Request(canonicalUrl, { method: "GET" });

      if (edgeCache && isAudio) {
        const hit = await edgeCache.match(matchReq);
        if (hit) {
          const hitHdrs = new Headers(hit.headers);
          hitHdrs.set("X-Edge-Cache", "HIT");
          hitHdrs.set("Accept-Ranges", "bytes");
          hitHdrs.set("Cache-Control", "private, max-age=3600");
          for (const [k, v] of Object.entries(cors)) hitHdrs.set(k, v);
          return new Response(request.method === "HEAD" ? null : hit.body, {
            status: hit.status,
            headers: hitHdrs,
          });
        }
      }

      const adapter = createAdapter(env);
      let upstream = null;
      let warmAdapter = adapter;
      let warmFname = fname;
      if (fname === "original.m4a" && hasMusicHfConfigured(env)) {
        const musicAdapter = createMusicAdapter(env);
        warmAdapter = musicAdapter;
        upstream = await musicAdapter.getMediaResponse(vid, "original.m4a", rangeHeader);
        if (upstream.status === 404) {
          warmFname = "original.mp3";
          upstream = await musicAdapter.getMediaResponse(vid, "original.mp3", rangeHeader);
          if (upstream.status === 404) {
            warmAdapter = adapter;
            upstream = await adapter.getMediaResponse(vid, "original.mp3", rangeHeader);
          }
        }
      } else if (fname === "original.mp3" && hasMusicHfConfigured(env)) {
        const musicAdapter = createMusicAdapter(env);
        warmAdapter = musicAdapter;
        upstream = await musicAdapter.getMediaResponse(vid, fname, rangeHeader);
        if (!upstream.ok && upstream.status !== 206 && upstream.status === 404) {
          warmAdapter = adapter;
          upstream = await adapter.getMediaResponse(vid, fname, rangeHeader);
        }
      } else {
        upstream = await adapter.getMediaResponse(vid, fname, rangeHeader);
      }
      if (!upstream.ok && upstream.status !== 206) {
        return jsonResponse({ error: "Media not found" }, upstream.status === 404 ? 404 : 502, cors);
      }

      const hdrs = new Headers(upstream.headers);
      hdrs.set("X-Edge-Cache", "MISS");
      hdrs.set("Accept-Ranges", "bytes");
      hdrs.set("Cache-Control", fname === "meta.json" ? "private, max-age=120" : "private, max-age=3600");
      for (const [k, v] of Object.entries(cors)) hdrs.set(k, v);

      // Populate Edge cache with full 200 OK MP3 so subsequent Range seeks hit Edge in ~20ms!
      if (edgeCache && isAudio && request.method === "GET") {
        // Prewarm companion vocals.mp3 (or original.mp3 fallback) into Edge cache when instrumental.mp3 starts loading
        if (
          fname === "instrumental.mp3" &&
          !isTinyRangeProbe(rangeHeader) &&
          ctx &&
          typeof ctx.waitUntil === "function"
        ) {
          const companionPrewarmKey = `${url.origin}/__prewarm/${vid}`;
          if (!warmingMedia.has(companionPrewarmKey)) {
            warmingMedia.add(companionPrewarmKey);
            ctx.waitUntil(
              (async () => {
                try {
                  const metaCacheKey = new Request(`${url.origin}/__cache/meta/${vid}`, { method: "GET" });
                  let meta = null;
                  const metaHit = await edgeCache.match(metaCacheKey);
                  if (metaHit) meta = await metaHit.json();
                  else meta = await adapter.getSongMeta(vid);
                  if (!meta) return;
                  const targetFile = meta.vocals_url ? "vocals.mp3" : meta.original_url ? "original.mp3" : "";
                  if (!targetFile) return;
                  const compCanonical = `${url.origin}/__cache/media/${vid}/${targetFile}`;
                  if (warmingMedia.has(compCanonical)) return;
                  const compKey = new Request(compCanonical, { method: "GET" });
                  if (await edgeCache.match(compKey)) return;
                  warmingMedia.add(compCanonical);
                  try {
                    const compResp = await adapter.getMediaResponse(vid, targetFile, "");
                    if (compResp.status === 200) {
                      const compHdrs = new Headers(compResp.headers);
                      compHdrs.set("Cache-Control", "public, max-age=86400, s-maxage=86400");
                      await edgeCache.put(compKey, new Response(compResp.body, { status: 200, headers: compHdrs }));
                    }
                  } finally {
                    warmingMedia.delete(compCanonical);
                  }
                } catch (_) {
                } finally {
                  warmingMedia.delete(companionPrewarmKey);
                }
              })()
            );
          }
        }
        if (upstream.status === 200) {
          const resp = new Response(upstream.body, { status: 200, headers: hdrs });
          const cacheResp = resp.clone();
          const cacheHdrs = new Headers(cacheResp.headers);
          cacheHdrs.set("Cache-Control", "public, max-age=86400, s-maxage=86400");
          const toPut = new Response(cacheResp.body, { status: 200, headers: cacheHdrs });
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(edgeCache.put(storeKey, toPut));
          else await edgeCache.put(storeKey, toPut);
          return resp;
        }
        if (
          upstream.status === 206 &&
          !isTinyRangeProbe(rangeHeader) &&
          ctx &&
          typeof ctx.waitUntil === "function" &&
          !warmingMedia.has(canonicalUrl)
        ) {
          warmingMedia.add(canonicalUrl);
          ctx.waitUntil(
            warmAdapter
              .getMediaResponse(vid, warmFname, "")
              .then(async (fullResp) => {
                if (fullResp.status === 200) {
                  const fullHdrs = new Headers(fullResp.headers);
                  fullHdrs.set("Cache-Control", "public, max-age=86400, s-maxage=86400");
                  await edgeCache.put(storeKey, new Response(fullResp.body, { status: 200, headers: fullHdrs }));
                }
              })
              .catch(() => {})
              .finally(() => warmingMedia.delete(canonicalUrl))
          );
        }
      }

      return new Response(request.method === "HEAD" ? null : upstream.body, {
        status: upstream.status,
        headers: hdrs,
      });
    }

    // 6) POST /api/process — Resolve existing library songs instead of returning 404
    if (path === "/api/process" && request.method === "POST") {
      let body = {};
      try {
        body = await request.json();
      } catch (_) {}
      let vid = safeId(String(body.video_id || "").trim());
      if (!vid) {
        const rawUrl = String(body.url || "").trim();
        const m = rawUrl.match(/(?:v=|youtu\.be\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{6,20})/);
        if (m) vid = safeId(m[1]);
        else if (/^[A-Za-z0-9_-]{11}$/.test(rawUrl)) vid = safeId(rawUrl);
      }
      if (vid) {
        const metaTtl = Math.max(30, Number(env.META_CACHE_TTL_SEC || 300));
        const metaCacheKey = new Request(`${url.origin}/__cache/meta/${vid}`, { method: "GET" });
        let meta = null;
        if (edgeCache) {
          const hit = await edgeCache.match(metaCacheKey);
          if (hit) meta = await hit.json();
        }
        if (!meta) {
          const adapter = createAdapter(env);
          meta = await adapter.getSongMeta(vid);
          if (meta && edgeCache) {
            const toStore = jsonResponse(meta, 200, {
              "Cache-Control": `public, max-age=${metaTtl}, s-maxage=${metaTtl}`,
            });
            if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(edgeCache.put(metaCacheKey, toStore));
            else await edgeCache.put(metaCacheKey, toStore);
          }
        }
        if (meta) {
          const ttlSec = Math.max(300, Math.min(Number(env.SIGNED_URL_TTL_SEC || 480), 600));
          const exp = Math.floor(Date.now() / 1000) + ttlSec;
          const out = { ...meta };
          out.video_id = out.video_id || vid;
          out.instrumental_url = await buildSignedMediaUrl(url.origin, vid, "instrumental.mp3", env, exp);
          if (out.vocals_url) out.vocals_url = await buildSignedMediaUrl(url.origin, vid, "vocals.mp3", env, exp);
          if (out.original_url) out.original_url = await buildSignedMediaUrl(url.origin, vid, "original.mp3", env, exp);
          if (hasMusicHfConfigured(env)) {
            out.music_url = await buildSignedMediaUrl(url.origin, vid, "original.m4a", env, exp);
            out.music_mp3_url = await buildSignedMediaUrl(url.origin, vid, "original.mp3", env, exp);
          }
          const ver = Math.floor(Number(out.updated_at || 0));
          out.thumbnail = `${url.origin}/api/thumb/${encodeURIComponent(vid)}${ver > 0 ? `?v=${ver}` : ""}`;
          out.signed_expires_at = exp;
          return jsonResponse({ status: "done", data: out }, 200, {
            "Cache-Control": "private, max-age=60",
            ...cors,
          });
        }
      }
      return jsonResponse(
        { detail: "Bài này chưa có trong thư viện. Bạn có thể gửi yêu cầu thêm bài." },
        404,
        cors
      );
    }

    return jsonResponse({ error: "Not found" }, 404, cors);
  },
};
