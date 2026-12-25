/**
 * SQLite-backed Durable Object for Karaoke QR Rooms & Remote Mic Sync.
 * Matches server/rooms.py API 100% for drop-in HTTP polling compatibility,
 * and exposes optional /ws WebSocket upgrade for instant low-latency updates.
 * Free-tier compatible (uses Durable Object SQLite storage via new_sqlite_classes).
 */

const ROOM_TTL_MS = 6 * 3600 * 1000;
const GUEST_ACTIVE_MS = 45 * 1000;
const MAX_COMMANDS = 80;
const ALLOWED_ACTIONS = new Set([
  "add_song",
  "play_pause",
  "next",
  "skip_intro",
  "toggle_vocal",
  "pitch_up",
  "pitch_down",
  "replay",
  "seek",
  "rap_assist",
  "react",
  "score_update",
]);
const ALLOWED_GRADES = new Set(["PERFECT", "GOOD", "OK", "MISS", ""]);

function clampInt(val, lo, hi, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

function timingSafeEq(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

export class KaraokeRoomDO {
  constructor(state, env) {
    this.ctx = state;
    this.env = env;
    this.sql = state.storage.sql;
    this._lastAlarmSetMs = 0;
    this._ensureSchema();
  }

  _ensureSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        code TEXT NOT NULL,
        host_token TEXT NOT NULL,
        host_name TEXT NOT NULL,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        now_playing_json TEXT,
        queue_json TEXT NOT NULL,
        cmd_seq INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS guests (
        guest_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        last_seen REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commands (
        id INTEGER PRIMARY KEY,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        sender TEXT NOT NULL,
        ts REAL NOT NULL
      );
    `);
  }

  _getRoom() {
    const rows = [...this.sql.exec("SELECT * FROM room WHERE id = 1")];
    if (!rows.length) return null;
    const r = rows[0];
    if (Date.now() - Number(r.updated_at) > ROOM_TTL_MS) {
      this._clearAll();
      return null;
    }
    return r;
  }

  _clearAll() {
    this.sql.exec("DELETE FROM room; DELETE FROM guests; DELETE FROM commands;");
  }

  _activeGuests(nowMs) {
    const cutoff = nowMs - GUEST_ACTIVE_MS;
    const rows = [...this.sql.exec("SELECT name FROM guests WHERE last_seen >= ?", cutoff)];
    return rows.map((r) => String(r.name || "Khách")).slice(0, 20);
  }

  _broadcastWs(msg) {
    if (typeof this.ctx.getWebSockets !== "function") return;
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch (_) {}
    }
  }

  async _scheduleCleanupAlarm(force = false) {
    const now = Date.now();
    // Avoid rewriting DO alarm on every 1.2s host sync (throttle to once per 5 min)
    if (!force && now - this._lastAlarmSetMs < 300_000) return;
    if (this.ctx.storage && typeof this.ctx.storage.setAlarm === "function") {
      await this.ctx.storage.setAlarm(now + ROOM_TTL_MS + 60_000);
      this._lastAlarmSetMs = now;
    }
  }

  async alarm() {
    this._getRoom(); // Clears tables if expired
  }

  async fetch(request) {
    const url = new URL(request.url);
    const op = url.pathname;
    const nowMs = Date.now();
    const nowSec = Math.round(nowMs) / 1000;

    // Optional WebSocket upgrade for real-time updates
    if (op === "/ws" && request.headers.get("Upgrade") === "websocket") {
      const room = this._getRoom();
      if (!room) return jsonResp({ detail: "Phòng hát không tồn tại hoặc đã đóng." }, 404);
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (op === "/create" && request.method === "POST") {
      let body = {};
      try {
        body = await request.json();
      } catch (_) {}
      const code = String(body.code || "").trim().toUpperCase();
      const hostName = (String(body.host_name || "Màn hình chính").trim() || "Màn hình chính").slice(0, 40);
      const hostToken = randomHex(16);
      this._clearAll();
      this.sql.exec(
        "INSERT INTO room (id, code, host_token, host_name, created_at, updated_at, now_playing_json, queue_json, cmd_seq) VALUES (1, ?, ?, ?, ?, ?, NULL, '[]', 0)",
        code,
        hostToken,
        hostName,
        nowMs,
        nowMs
      );
      await this._scheduleCleanupAlarm(true);
      return jsonResp({ status: "ok", code, host_token: hostToken, lan_ip: "" });
    }

    if (op === "/sync" && request.method === "POST") {
      const room = this._getRoom();
      if (!room) return jsonResp({ detail: "Phòng hát đã đóng hoặc token không hợp lệ." }, 404);
      let body = {};
      try {
        body = await request.json();
      } catch (_) {
        return jsonResp({ detail: "Invalid JSON" }, 400);
      }
      if (!timingSafeEq(body.host_token, room.host_token)) {
        return jsonResp({ detail: "Phòng hát đã đóng hoặc token không hợp lệ." }, 404);
      }
      const nowPlaying = body.now_playing ?? null;
      const queuePreview = Array.isArray(body.queue_preview) ? body.queue_preview.slice(0, 40) : [];
      const sinceCmd = Number(body.since_cmd || 0);

      this.sql.exec(
        "UPDATE room SET updated_at = ?, now_playing_json = ?, queue_json = ? WHERE id = 1",
        nowMs,
        nowPlaying ? JSON.stringify(nowPlaying) : null,
        JSON.stringify(queuePreview)
      );
      const guests = this._activeGuests(nowMs);
      const cmdRows = [...this.sql.exec("SELECT * FROM commands WHERE id > ? ORDER BY id ASC", sinceCmd)];
      const commands = cmdRows.map((c) => ({
        id: Number(c.id),
        action: String(c.action),
        payload: JSON.parse(String(c.payload_json || "{}")),
        sender: String(c.sender || "Khách"),
        ts: Number(c.ts),
      }));
      this._broadcastWs({
        type: "state",
        code: String(room.code),
        now_playing: nowPlaying,
        queue_preview: queuePreview,
        guest_count: guests.length,
        cmd_seq: Number(room.cmd_seq),
      });
      await this._scheduleCleanupAlarm(false);
      return jsonResp({
        status: "ok",
        code: String(room.code),
        guest_count: guests.length,
        guests,
        cmd_seq: Number(room.cmd_seq),
        commands,
      });
    }

    if (op === "/state" && request.method === "GET") {
      const room = this._getRoom();
      if (!room) {
        return jsonResp({ detail: "Không tìm thấy phòng hát này (có thể chủ phòng đã đóng)." }, 404);
      }
      const guestId = String(url.searchParams.get("guest_id") || "").trim().slice(0, 32);
      const guestName = (String(url.searchParams.get("guest_name") || "Khách").trim() || "Khách").slice(0, 24);
      if (guestId) {
        this.sql.exec(
          "INSERT INTO guests (guest_id, name, last_seen) VALUES (?, ?, ?) ON CONFLICT(guest_id) DO UPDATE SET name = excluded.name, last_seen = excluded.last_seen",
          guestId,
          guestName,
          nowMs
        );
        // Prune guests idle > 10 minutes
        this.sql.exec("DELETE FROM guests WHERE last_seen < ?", nowMs - 600_000);
      }
      const guests = this._activeGuests(nowMs);
      return jsonResp({
        status: "ok",
        code: String(room.code),
        host_name: String(room.host_name),
        now_playing: room.now_playing_json ? JSON.parse(String(room.now_playing_json)) : null,
        queue_preview: JSON.parse(String(room.queue_json || "[]")),
        guest_count: guests.length,
        cmd_seq: Number(room.cmd_seq),
      });
    }

    if (op === "/command" && request.method === "POST") {
      const room = this._getRoom();
      if (!room) return jsonResp({ detail: "Phòng hát không tồn tại hoặc đã đóng." }, 404);
      let body = {};
      try {
        body = await request.json();
      } catch (_) {
        return jsonResp({ detail: "Invalid JSON" }, 400);
      }
      const action = String(body.action || "").trim().toLowerCase();
      if (!ALLOWED_ACTIONS.has(action)) {
        return jsonResp({ detail: `Hành động không hợp lệ: ${action}` }, 400);
      }
      let payload = body.payload && typeof body.payload === "object" ? body.payload : {};
      if (action === "react") {
        payload = {
          emoji: (String(payload.emoji || "❤️").trim() || "❤️").slice(0, 8),
          text: String(payload.text || "").trim().slice(0, 48),
        };
      } else if (action === "score_update") {
        const rawGrade = String(payload.last_grade || "").trim().toUpperCase();
        payload = {
          guest_id: String(payload.guest_id || "").trim().slice(0, 32),
          video_id: String(payload.video_id || "").trim().slice(0, 24),
          score: clampInt(payload.score, 0, 100),
          combo: clampInt(payload.combo, 0, 999),
          max_combo: clampInt(payload.max_combo, 0, 999),
          perfect_pct: clampInt(payload.perfect_pct, 0, 100),
          good_pct: clampInt(payload.good_pct, 0, 100),
          last_grade: ALLOWED_GRADES.has(rawGrade) ? rawGrade : "",
          active: payload.active !== false,
          finished: Boolean(payload.finished),
        };
      }
      const sender = (String(body.sender || "Khách").trim() || "Khách").slice(0, 24);
      const nextSeq = Number(room.cmd_seq) + 1;
      const cmd = { id: nextSeq, action, payload, sender, ts: nowSec };

      this.sql.exec("UPDATE room SET updated_at = ?, cmd_seq = ? WHERE id = 1", nowMs, nextSeq);
      this.sql.exec(
        "INSERT INTO commands (id, action, payload_json, sender, ts) VALUES (?, ?, ?, ?, ?)",
        nextSeq,
        action,
        JSON.stringify(payload),
        sender,
        nowSec
      );
      this.sql.exec("DELETE FROM commands WHERE id <= ?", nextSeq - MAX_COMMANDS);
      this._broadcastWs({ type: "command", command: cmd });
      await this._scheduleCleanupAlarm(false);
      return jsonResp({ status: "ok", command: cmd });
    }

    if (op === "/close" && request.method === "DELETE") {
      const room = this._getRoom();
      if (!room) return jsonResp({ status: "ok", closed: false });
      let body = {};
      try {
        body = await request.json();
      } catch (_) {}
      const closed = timingSafeEq(body.host_token, room.host_token);
      if (closed) {
        this._clearAll();
      }
      return jsonResp({ status: "ok", closed });
    }

    return jsonResp({ detail: "Not found" }, 404);
  }
}
