/**
 * Future Cloudflare R2 storage adapter stub.
 * To migrate later:
 *   1. Upload songs_cache/ + library_index.json with scripts/sync_to_r2.py --upload
 *   2. Uncomment [[r2_buckets]] in wrangler.toml
 *   3. Set STORAGE_BACKEND = "r2"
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

function parseRange(rangeHdr, size) {
  if (!rangeHdr || !rangeHdr.startsWith("bytes=")) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHdr.trim());
  if (!m) return null;
  let start = m[1] ? Number(m[1]) : 0;
  let end = m[2] ? Number(m[2]) : size - 1;
  if (!m[1] && m[2]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
    return null;
  }
  end = Math.min(end, size - 1);
  return { offset: start, length: end - start + 1, start, end };
}

export function createR2Adapter(env) {
  if (!env.SONGS_BUCKET) {
    throw new Error("STORAGE_BACKEND='r2' requires SONGS_BUCKET binding in wrangler.toml");
  }
  return {
    name: "r2",

    async getMediaResponse(vid, fname, rangeHeader = "") {
      const key = `songs_cache/${vid}/${fname}`;
      const head = await env.SONGS_BUCKET.head(key);
      if (!head) return new Response("Not found", { status: 404 });

      const headers = new Headers();
      headers.set("Content-Type", CONTENT_TYPES[fname] || "application/octet-stream");
      headers.set("Accept-Ranges", "bytes");

      const r = parseRange(rangeHeader, head.size);
      if (r) {
        const obj = await env.SONGS_BUCKET.get(key, { range: { offset: r.offset, length: r.length } });
        if (!obj) return new Response("Range not satisfiable", { status: 416 });
        headers.set("Content-Range", `bytes ${r.start}-${r.end}/${head.size}`);
        headers.set("Content-Length", String(r.length));
        return new Response(obj.body, { status: 206, headers });
      }
      const obj = await env.SONGS_BUCKET.get(key);
      if (!obj) return new Response("Not found", { status: 404 });
      headers.set("Content-Length", String(head.size));
      return new Response(obj.body, { status: 200, headers });
    },

    async getSongMeta(vid) {
      const obj = await env.SONGS_BUCKET.get(`songs_cache/${vid}/meta.json`);
      if (!obj) return null;
      return obj.json();
    },

    async getLibraryIndex() {
      const obj = await env.SONGS_BUCKET.get("library_index.json");
      if (!obj) throw new Error("library_index.json missing in R2 bucket");
      const data = await obj.json();
      return { ...data, source: "r2_index" };
    },
  };
}
