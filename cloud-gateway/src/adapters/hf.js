/**
 * Hugging Face Private Dataset storage adapter.
 * Proxies reads using Worker secret HF_TOKEN — token never leaves the Worker.
 */

const CONTENT_TYPES = {
  "meta.json": "application/json; charset=utf-8",
  "pitch.json": "application/json; charset=utf-8",
  "thumb.jpg": "image/jpeg",
  "instrumental.mp3": "audio/mpeg",
  "vocals.mp3": "audio/mpeg",
  "original.mp3": "audio/mpeg",
  "original.m4a": "audio/mp4",
};

function hfResolveUrl(env, repoPath) {
  const repo = String(env.HF_DATASET_REPO || "zunlogi/karaoke-studio-library").trim();
  const rev = String(env.HF_REVISION || "main").trim();
  const encodedPath = repoPath.split("/").map(encodeURIComponent).join("/");
  return `https://huggingface.co/datasets/${repo}/resolve/${rev}/${encodedPath}`;
}

function hfHeaders(env, extra = {}) {
  const hdrs = { ...extra };
  const token = String(env.HF_TOKEN || "").trim();
  if (token) hdrs.Authorization = `Bearer ${token}`;
  return hdrs;
}

export function createHfAdapter(env) {
  return {
    name: "hf",

    async fetchRawFile(repoPath, rangeHeader = "") {
      const reqHeaders = hfHeaders(env);
      if (rangeHeader) reqHeaders.Range = rangeHeader;
      const upstream = await fetch(hfResolveUrl(env, repoPath), {
        method: "GET",
        headers: reqHeaders,
        redirect: "follow",
      });
      return upstream;
    },

    async getMediaResponse(vid, fname, rangeHeader = "") {
      const upstream = await this.fetchRawFile(`songs_cache/${vid}/${fname}`, rangeHeader);
      if (!upstream.ok && upstream.status !== 206) {
        return upstream;
      }
      const headers = new Headers();
      headers.set("Content-Type", CONTENT_TYPES[fname] || upstream.headers.get("Content-Type") || "application/octet-stream");
      headers.set("Accept-Ranges", "bytes");
      for (const h of ["Content-Length", "Content-Range", "ETag"]) {
        const v = upstream.headers.get(h);
        if (v) headers.set(h, v);
      }
      return new Response(upstream.body, { status: upstream.status, headers });
    },

    async getSongMeta(vid) {
      const upstream = await this.fetchRawFile(`songs_cache/${vid}/meta.json`);
      if (!upstream.ok) return null;
      return upstream.json();
    },

    async getLibraryIndex() {
      // 1) Fast path: prebuilt library_index.json in dataset root (1 single fetch!)
      const prebuilt = await this.fetchRawFile("library_index.json");
      if (prebuilt.ok) {
        try {
          const data = await prebuilt.json();
          if (data && Array.isArray(data.songs)) {
            return { ...data, source: "hf_prebuilt_index" };
          }
        } catch (_) {
          // Fall through to tree scan below
        }
      }

      // 2) Fallback: paginate songs_cache/ tree (only used when library_index.json is missing)
      const repo = String(env.HF_DATASET_REPO || "zunlogi/karaoke-studio-library").trim();
      const rev = String(env.HF_REVISION || "main").trim();
      const songs = [];
      let nextUrl = `https://huggingface.co/api/datasets/${repo}/tree/${rev}/songs_cache`;
      let pages = 0;
      while (nextUrl && pages < 10) {
        pages += 1;
        const res = await fetch(nextUrl, { headers: hfHeaders(env) });
        if (!res.ok) {
          if (songs.length > 0) break;
          throw new Error(`HF tree fetch failed with HTTP ${res.status}`);
        }
        const entries = await res.json();
        for (const ent of Array.isArray(entries) ? entries : []) {
          if (ent?.type !== "directory") continue;
          const path = String(ent.path || "");
          const vid = path.split("/").pop() || "";
          if (!vid || vid.startsWith("_") || vid.startsWith(".")) continue;
          songs.push({
            video_id: vid,
            title: vid,
            artist: "Karaoke Library",
            duration: 0,
            has_lyrics: true,
            has_vocals: true,
            play_count: 0,
            approved: true,
            pitch: 0,
            karaoke_mode: "",
            category: "",
            updated_at: 0,
          });
        }
        const link = res.headers.get("Link") || "";
        const m = /<([^>]+)>;\s*rel="next"/.exec(link);
        nextUrl = m ? m[1] : "";
      }
      return {
        songs,
        total: songs.length,
        total_size_mb: 0,
        source: "hf_tree_fallback",
      };
    },
  };
}
