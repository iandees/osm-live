import { DurableObject } from "cloudflare:workers";
import {
  LIMITS,
  isDrawingId,
  isElementKey,
  isObject,
  parseChatText,
  parseDrawing,
  parseFeatures,
  parseHello,
  parseLocation,
  parseName,
  parseOptionalLonLat,
  parsePasscode,
  parseView,
  type ChatMessage,
  type Drawing,
  type EditFeature,
  type Location,
  type LonLat,
  type OsmUser,
  type Peer,
  type Photo,
  type View,
  PHOTO_ID_RE,
  PHOTO_TTL_MS,
} from "./protocol";
import { TokenBucket, colorFor, hashPasscode, randomId, sameHex, sha256Hex } from "./util";

export interface Env {
  SESSIONS: DurableObjectNamespace<LiveSession>;
  /** Photo bytes, at `<session id>/<photo id>` and `<session id>/<photo id>.t` (thumbnail). */
  PHOTOS: R2Bucket;
  ASSETS?: Fetcher;
  /** Rate limits per client IP; absent in tests and local dev. */
  CREATE_LIMIT?: RateLimit;
  PHOTO_LIMIT?: RateLimit;
  CONNECT_LIMIT?: RateLimit;
}

export interface PhotoUpload {
  keyHash: string;
  at: LonLat;
  caption: string | null;
  w: number;
  h: number;
  type: string;
  photo: ArrayBuffer;
  thumb: ArrayBuffer;
}

export type PhotoResult =
  | { ok: true; photo: Photo }
  | { ok: false; status: 403 | 404 | 409; error: string };

export interface CreateOptions {
  /** Passcode to require of newcomers, or null for none. */
  passcode: string | null;
}

/** Deleted this long after the last socket goes away. */
export const IDLE_MS = 24 * 60 * 60 * 1000;
const MAX_SOCKETS = 500;
/** A socket that has not said hello by now is closed. */
export const HELLO_MS = 10_000;

/** WebSocket close codes, besides 4000 (bad first frame) and 4001 (ended). */
export const CLOSE = {
  removed: 4002, // kicked or banned by the host
  passcode: 4003, // passcode missing, wrong, or too many wrong guesses
  locked: 4004, // the host locked the session to newcomers
  full: 4005,
  tooFast: 4008, // kept sending faster than the limits
} as const;

/** Wrong passcodes tolerated per minute before every guess is refused. */
const PASSCODE_FAILS_PER_MIN = 10;
/** Messages a socket may send: [burst, per second]. Over it, they are dropped. */
const RATES = {
  move: [60, 40], // cursor, view, location
  chat: [5, 0.5], // chat, uploaded
  action: [60, 20], // everything else
} as const;
/** Dropped messages (with no pause of 10 s) before the socket is closed. */
const STRIKES_TO_CLOSE = 100;

type RateClass = keyof typeof RATES;
interface Limiter {
  buckets: Record<RateClass, TokenBucket>;
  strikes: number;
  lastStrike: number;
  lastWarned: number;
}

const rateClass = (t: string): RateClass =>
  t === "cursor" || t === "view" || t === "location" ? "move" : t === "chat" || t === "uploaded" ? "chat" : "action";

/** Kept on each socket so it survives hibernation (2 KiB max). */
interface Attachment {
  peer?: string;
  /** When it connected, to close it if it never says hello. */
  at?: number;
  cursor?: LonLat | null;
  view?: View | null;
  /** Only ever kept here, never stored: it goes when the socket does. */
  location?: Location | null;
}

interface PeerRow {
  id: string;
  name: string;
  color: string;
  client: string;
  editor: number;
  host: number;
  owner: number;
  osm_user: string | null;
  [k: string]: SqlStorageValue;
}

type ErrorCode = "too_big" | "bad_message" | "forbidden" | "limit" | "rate_limited" | "passcode";

export type EndResult = "ok" | "forbidden" | "not_found";

export interface SessionInfo {
  id: string;
  title: string;
  createdAt: number;
  ended: boolean;
  /** The host stopped newcomers joining. */
  locked: boolean;
  /** Newcomers need a passcode. */
  passcode: boolean;
  peers: Peer[];
}

export class LiveSession extends DurableObject<Env> {
  private sql: SqlStorage;
  /** Selections are not in the attachment (they can be big); lost on hibernation. */
  private selections = new Map<string, string[]>();
  /** Per-socket message limits; in memory, so a hibernated socket starts with a full allowance. */
  private limiters = new WeakMap<WebSocket, Limiter>();
  /** When wrong passcodes were guessed, to slow guessing. */
  private passcodeFails: number[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  private migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS peers (
        num INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        key_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        client TEXT NOT NULL,
        editor INTEGER NOT NULL,
        host INTEGER NOT NULL,
        owner INTEGER NOT NULL DEFAULT 0,
        osm_user TEXT,
        banned INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS edits (
        peer TEXT NOT NULL,
        k TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (peer, k)
      );
      CREATE TABLE IF NOT EXISTS drawings (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        peer TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS photos (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        peer TEXT NOT NULL,
        ts INTEGER NOT NULL,
        json TEXT NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0
      );
    `);
    // Sessions made before these columns existed.
    this.addColumn("peers", "banned", "INTEGER NOT NULL DEFAULT 0");
    if (this.addColumn("peers", "owner", "INTEGER NOT NULL DEFAULT 0")) this.sql.exec("UPDATE peers SET owner = host");
    this.addColumn("photos", "bytes", "INTEGER NOT NULL DEFAULT 0");
  }

  /** Whether it had to add the column. */
  private addColumn(table: string, column: string, def: string): boolean {
    const has = this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((c) => c.name === column);
    if (!has) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
    return !has;
  }

  // ---------------------------------------------------------------- meta

  private meta(k: string): string | null {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
    return row ? row.v : null;
  }

  private setMeta(k: string, v: string) {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }

  private exists(): boolean {
    return this.meta("id") !== null;
  }

  private ended(): boolean {
    return this.meta("ended") === "1";
  }

  private sessionInfo() {
    return {
      id: this.meta("id")!,
      title: this.meta("title") ?? "",
      createdAt: Number(this.meta("createdAt") ?? 0),
      ...this.settings(),
    };
  }

  private settings() {
    return { locked: this.meta("locked") === "1", passcode: this.meta("passcodeHash") !== null };
  }

  // ---------------------------------------------------------------- RPC

  async create(id: string, title: string, hostHash: string, opts: CreateOptions = { passcode: null }): Promise<boolean> {
    if (this.exists()) return false;
    this.setMeta("id", id);
    this.setMeta("title", title);
    this.setMeta("createdAt", String(Date.now()));
    this.setMeta("hostHash", hostHash);
    if (opts.passcode !== null) this.setMeta("passcodeHash", await hashPasscode(id, opts.passcode));
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    return true;
  }

  async info(): Promise<SessionInfo | null> {
    if (!this.exists()) return null;
    const ended = this.ended();
    return { ...this.sessionInfo(), ended, peers: ended ? [] : this.peers() };
  }

  async end(hostHash: string): Promise<EndResult> {
    if (!this.exists() || this.ended()) return "not_found";
    if (!sameHex(hostHash, this.meta("hostHash") ?? "")) return "forbidden";
    await this.endSession();
    return "ok";
  }

  private async endSession() {
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) this.send(ws, { t: "session.end" });
    for (const ws of sockets) {
      try {
        ws.close(4001, "session ended");
      } catch {
        // already closing
      }
    }
    const info = this.sessionInfo();
    await this.deleteAllPhotos(info.id);
    await this.ctx.storage.deleteAll();
    // Keep a tombstone so the id reads as ended (not unknown) until it expires.
    this.migrate();
    this.setMeta("id", info.id);
    this.setMeta("title", info.title);
    this.setMeta("createdAt", String(info.createdAt));
    this.setMeta("ended", "1");
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    this.selections.clear();
  }

  // ---------------------------------------------------------------- photos

  /** Store a photo someone in the session posted, and show it to everyone. */
  async addPhoto(up: PhotoUpload): Promise<PhotoResult> {
    if (!this.exists() || this.ended()) return { ok: false, status: 404, error: "no such session" };
    const row = this.sql
      .exec<{ id: string }>("SELECT id FROM peers WHERE key_hash = ? AND banned = 0", up.keyHash)
      .toArray()[0];
    if (!row) return { ok: false, status: 403, error: "join the session before posting photos" };
    await this.prunePhotos();
    const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM photos").one().n;
    if (n >= LIMITS.photosPerSession) {
      return { ok: false, status: 409, error: `at most ${LIMITS.photosPerSession} photos per session` };
    }
    const mine = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM photos WHERE peer = ?", row.id).one().n;
    if (mine >= LIMITS.photosPerPeer) {
      return { ok: false, status: 409, error: `at most ${LIMITS.photosPerPeer} photos per person` };
    }
    const bytes = up.photo.byteLength + up.thumb.byteLength;
    const used = this.sql.exec<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM photos").one().n;
    if (used + bytes > LIMITS.photoBytesPerSession) {
      return { ok: false, status: 409, error: `at most ${LIMITS.photoBytesPerSession >> 20} MB of photos per session` };
    }
    const sid = this.meta("id")!;
    const id = `ph${randomId(14)}`;
    const meta = { httpMetadata: { contentType: up.type }, customMetadata: { session: sid, peer: row.id } };
    await Promise.all([
      this.env.PHOTOS.put(`${sid}/${id}`, up.photo, meta),
      this.env.PHOTOS.put(`${sid}/${id}.t`, up.thumb, { ...meta, httpMetadata: { contentType: "image/jpeg" } }),
    ]);
    // The session may have ended while the bytes were uploading.
    if (!this.exists() || this.ended()) {
      await this.env.PHOTOS.delete([`${sid}/${id}`, `${sid}/${id}.t`]);
      return { ok: false, status: 404, error: "no such session" };
    }
    const photo: Photo = { id, from: row.id, ts: Date.now(), at: up.at, caption: up.caption, w: up.w, h: up.h };
    this.sql.exec(
      "INSERT INTO photos (id, peer, ts, json, bytes) VALUES (?, ?, ?, ?, ?)",
      id,
      row.id,
      photo.ts,
      JSON.stringify(photo),
      bytes,
    );
    this.broadcast({ t: "photo.add", photo });
    return { ok: true, photo };
  }

  private photos(): Photo[] {
    return this.sql
      .exec<{ json: string }>("SELECT json FROM photos WHERE ts > ? ORDER BY seq", Date.now() - PHOTO_TTL_MS)
      .toArray()
      .map((r) => JSON.parse(r.json) as Photo);
  }

  /** Delete photos past their time, and tell whoever is here. */
  private async prunePhotos() {
    const old = this.sql
      .exec<{ id: string }>("SELECT id FROM photos WHERE ts <= ?", Date.now() - PHOTO_TTL_MS)
      .toArray()
      .map((r) => r.id);
    if (!old.length) return;
    const sid = this.meta("id")!;
    await this.env.PHOTOS.delete(old.flatMap((id) => [`${sid}/${id}`, `${sid}/${id}.t`]));
    for (const id of old) {
      this.sql.exec("DELETE FROM photos WHERE id = ?", id);
      this.broadcast({ t: "photo.remove", id, from: null });
    }
  }

  private async deleteAllPhotos(sid: string) {
    let cursor: string | undefined;
    do {
      const page = await this.env.PHOTOS.list({ prefix: `${sid}/`, cursor, limit: 1000 });
      if (page.objects.length) await this.env.PHOTOS.delete(page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }

  private async onPhotoRemove(ws: WebSocket, from: string, m: Record<string, unknown>) {
    if (typeof m.id !== "string" || !PHOTO_ID_RE.test(m.id)) {
      return this.error(ws, "bad_message", "photo.remove needs a photo id");
    }
    const id = m.id;
    const row = this.sql.exec<{ peer: string }>("SELECT peer FROM photos WHERE id = ?", id).toArray()[0];
    if (!row) return;
    if (row.peer !== from && !this.peer(from)?.host) {
      return this.error(ws, "forbidden", "only the host can remove other people's photos");
    }
    this.sql.exec("DELETE FROM photos WHERE id = ?", id);
    this.broadcast({ t: "photo.remove", id, from });
    const sid = this.meta("id")!;
    await this.env.PHOTOS.delete([`${sid}/${id}`, `${sid}/${id}.t`]);
  }

  /** When the soonest socket that has yet to say hello runs out of time, if there is one. */
  private nextHelloDeadline(): number | null {
    let soonest: number | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.attachment(ws);
      if (a.peer || ws.readyState !== WebSocket.OPEN) continue;
      const due = (a.at ?? 0) + HELLO_MS;
      if (soonest === null || due < soonest) soonest = due;
    }
    return soonest;
  }

  /** The alarm is both the idle timeout and the hello timeout: set it for whichever is first. */
  private async armAlarm() {
    const hello = this.nextHelloDeadline();
    await this.ctx.storage.setAlarm(hello === null ? Date.now() + IDLE_MS : Math.min(hello, Date.now() + IDLE_MS));
  }

  async alarm(): Promise<void> {
    // Close sockets that never said hello. If any were waiting, this wake-up
    // was for them, not for idleness.
    if (this.nextHelloDeadline() !== null) {
      const now = Date.now();
      for (const ws of this.ctx.getWebSockets()) {
        const a = this.attachment(ws);
        if (a.peer || ws.readyState !== WebSocket.OPEN || (a.at ?? 0) + HELLO_MS > now) continue;
        this.refuse(ws, 4000, "no hello within 10 seconds", "bad_message");
      }
      return this.armAlarm();
    }
    if (!this.ended() && this.liveSockets().length > 0) {
      await this.prunePhotos();
      await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
      return;
    }
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4001, "session expired");
      } catch {
        // ignore
      }
    }
    const id = this.meta("id");
    if (id) await this.deleteAllPhotos(id);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.selections.clear();
    // This instance may live on; give it empty tables to read from.
    this.migrate();
  }

  // ---------------------------------------------------------------- sockets

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected a WebSocket upgrade", { status: 426 });
    }
    if (!this.exists() || this.ended()) return new Response("no such session", { status: 404 });
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS) {
      return new Response("session is full", { status: 503 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ at: Date.now() } satisfies Attachment);
    // Somebody connected: the session is not idle (and the alarm will check
    // that they say hello, which a timer could not do across hibernation).
    await this.armAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      return this.error(ws, "bad_message", "only text frames are accepted");
    }
    const att = this.attachment(ws);
    if (new TextEncoder().encode(message).length > LIMITS.frameBytes) {
      if (!att.peer) return this.closeBad(ws, "frame too big");
      return this.error(ws, "too_big", `frames are limited to ${LIMITS.frameBytes} bytes`);
    }
    let msg: unknown;
    try {
      msg = JSON.parse(message);
    } catch {
      if (!att.peer) return this.closeBad(ws, "first frame must be hello");
      return this.error(ws, "bad_message", "not JSON");
    }
    if (!att.peer) return this.onHello(ws, msg);
    if (!isObject(msg) || typeof msg.t !== "string") {
      return this.error(ws, "bad_message", "a message needs a string t");
    }
    if (!this.allow(ws, msg.t)) return;
    try {
      this.dispatch(ws, att.peer, att, msg);
    } catch (e) {
      console.error("message handler failed", msg.t, e);
      this.error(ws, "bad_message", "could not handle that message");
    }
  }

  async webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
    } catch {
      // already closed
    }
    await this.onGone(ws);
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.onGone(ws);
  }

  private async onGone(ws: WebSocket) {
    const peer = this.attachment(ws).peer;
    ws.serializeAttachment({} satisfies Attachment);
    if (!this.exists() || this.ended()) return;
    if (peer && !this.isOnline(peer, ws)) {
      this.selections.delete(peer);
      const p = this.peer(peer);
      if (p) this.broadcast({ t: "peer", peer: { ...p, online: false } }, ws);
    }
    if (this.liveSockets(ws).length === 0) {
      await this.armAlarm();
    }
  }

  // ---------------------------------------------------------------- hello

  private async onHello(ws: WebSocket, msg: unknown) {
    const hello = parseHello(msg);
    if (!hello.ok) return this.closeBad(ws, hello.error);
    const h = hello.value;
    const keyHash = await sha256Hex(h.key);
    const hostHash = h.hostToken ? await sha256Hex(h.hostToken) : null;
    if (!this.exists() || this.ended()) {
      try {
        ws.close(4001, "session ended");
      } catch {
        // ignore
      }
      return;
    }
    const isHost = hostHash !== null && sameHex(hostHash, this.meta("hostHash") ?? "");
    const osmUser = h.osmUser ? JSON.stringify(h.osmUser) : null;

    // Newcomers (not the host, not someone who was here before) have to get
    // past the lock and the passcode. A returning key is its own proof.
    const known = this.sql
      .exec<{ id: string; banned: number }>("SELECT id, banned FROM peers WHERE key_hash = ?", keyHash)
      .toArray()[0];
    if (known?.banned) return this.refuse(ws, CLOSE.removed, "removed by the host");
    if (!known && !isHost) {
      if (this.meta("locked") === "1") return this.refuse(ws, CLOSE.locked, "the host has locked this session");
      const want = this.meta("passcodeHash");
      if (want !== null) {
        const now = Date.now();
        this.passcodeFails = this.passcodeFails.filter((t) => now - t < 60_000);
        if (this.passcodeFails.length >= PASSCODE_FAILS_PER_MIN) {
          return this.refuse(ws, CLOSE.passcode, "too many wrong passcodes, wait a minute", "passcode");
        }
        const got = h.passcode === null ? "" : await hashPasscode(this.meta("id") ?? "", h.passcode);
        if (!sameHex(got, want)) {
          if (h.passcode !== null) this.passcodeFails.push(Date.now());
          const why = h.passcode === null ? "this session needs a passcode" : "wrong passcode";
          return this.refuse(ws, CLOSE.passcode, why, "passcode");
        }
      }
    }

    // No awaits from here on: lookup-then-insert must not interleave.
    if (!this.exists() || this.ended()) return this.refuse(ws, 4001, "session ended");
    const existing = this.sql
      .exec<{ id: string; banned: number }>("SELECT id, banned FROM peers WHERE key_hash = ?", keyHash)
      .toArray()[0];
    if (existing?.banned) return this.refuse(ws, CLOSE.removed, "removed by the host");
    if (!existing) {
      const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM peers").one().n;
      if (n >= LIMITS.peersPerSession) return this.refuse(ws, CLOSE.full, "this session is full");
    }
    let id: string;
    if (existing) {
      id = existing.id;
      this.sql.exec(
        "UPDATE peers SET name = ?, client = ?, editor = ?, host = MAX(host, ?), owner = MAX(owner, ?), osm_user = ? WHERE id = ?",
        h.name,
        h.client,
        h.editor ? 1 : 0,
        isHost ? 1 : 0,
        isHost ? 1 : 0,
        osmUser,
        id,
      );
    } else {
      const num =
        this.sql.exec<{ n: number }>("SELECT COALESCE(MAX(num), 0) + 1 AS n FROM peers").one().n;
      id = `p${num}`;
      this.sql.exec(
        "INSERT INTO peers (num, id, key_hash, name, color, client, editor, host, owner, osm_user) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        num,
        id,
        keyHash,
        h.name,
        colorFor(num),
        h.client,
        h.editor ? 1 : 0,
        isHost ? 1 : 0,
        isHost ? 1 : 0,
        osmUser,
      );
    }
    ws.serializeAttachment({ peer: id, cursor: null, view: null } satisfies Attachment);

    this.send(ws, this.welcome(id));
    this.broadcast({ t: "peer", peer: this.peer(id) }, ws);
  }

  private welcome(self: string) {
    const edits: Record<string, EditFeature[]> = {};
    for (const row of this.sql.exec<{ peer: string; json: string }>("SELECT peer, json FROM edits ORDER BY peer, k")) {
      (edits[row.peer] ??= []).push(JSON.parse(row.json));
    }
    const drawings = this.sql
      .exec<{ json: string }>("SELECT json FROM drawings ORDER BY seq")
      .toArray()
      .map((r) => JSON.parse(r.json) as Drawing);
    const chat = this.sql
      .exec<{ json: string }>("SELECT json FROM chat ORDER BY seq DESC LIMIT ?", LIMITS.chatInWelcome)
      .toArray()
      .reverse()
      .map((r) => JSON.parse(r.json) as ChatMessage);
    const cursors: Record<string, LonLat> = {};
    const views: Record<string, View> = {};
    const locations: Record<string, Location> = {};
    for (const ws of this.liveSockets()) {
      const a = this.attachment(ws);
      if (!a.peer || a.peer === self) continue;
      if (a.cursor) cursors[a.peer] = a.cursor;
      if (a.view) views[a.peer] = a.view;
      if (a.location) locations[a.peer] = a.location;
    }
    const selections: Record<string, string[]> = {};
    for (const [p, ids] of this.selections) if (p !== self && ids.length) selections[p] = ids;
    return {
      t: "welcome",
      self,
      // The server's clock, so clients can age chat by its `ts`.
      now: Date.now(),
      session: this.sessionInfo(),
      peers: this.peers(),
      edits,
      drawings,
      chat,
      cursors,
      views,
      selections,
      locations,
      photos: this.photos(),
    };
  }

  // ---------------------------------------------------------------- dispatch

  private dispatch(ws: WebSocket, from: string, att: Attachment, m: Record<string, unknown>) {
    switch (m.t) {
      case "cursor": {
        const at = parseOptionalLonLat(m.at);
        if (at === undefined) return this.error(ws, "bad_message", "cursor.at must be [lon, lat] or null");
        this.setAttachment(ws, { ...att, cursor: at });
        return this.broadcast({ t: "cursor", from, at }, ws);
      }
      case "view": {
        const view = parseView(m.view);
        if (!view) return this.error(ws, "bad_message", "view must be {bbox: [w,s,e,n], zoom}");
        this.setAttachment(ws, { ...att, view });
        return this.broadcast({ t: "view", from, view }, ws);
      }
      case "location": {
        const loc = parseLocation(m.loc);
        if (loc === undefined) return this.error(ws, "bad_message", "location.loc must be {at: [lon, lat], acc} or null");
        this.setAttachment(ws, { ...att, location: loc });
        return this.broadcast({ t: "location", from, loc }, ws);
      }
      case "select": {
        const ids = m.ids;
        if (!Array.isArray(ids) || ids.length > LIMITS.selectIds || !ids.every(isElementKey)) {
          return this.error(ws, "bad_message", "select.ids must be element keys");
        }
        this.selections.set(from, ids as string[]);
        return this.broadcast({ t: "select", from, ids }, ws);
      }
      case "rename": {
        const name = parseName(m.name);
        if (name === null) return this.error(ws, "bad_message", `name must be 1–${LIMITS.nameChars} chars`);
        let color: string | null = null;
        if (m.color !== undefined && m.color !== null) {
          if (typeof m.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(m.color)) {
            return this.error(ws, "bad_message", "color must be #rrggbb");
          }
          color = m.color.toLowerCase();
        }
        this.sql.exec("UPDATE peers SET name = ?, color = COALESCE(?, color) WHERE id = ?", name, color, from);
        // Sender included, so it sees the name as the server stored it.
        return this.broadcast({ t: "peer", peer: this.peer(from) });
      }
      case "edits.reset":
        return this.onEditsReset(ws, from, m);
      case "edits.patch":
        return this.onEditsPatch(ws, from, m);
      case "uploaded":
        return this.onUploaded(ws, from, m);
      case "chat": {
        const text = parseChatText(m.text);
        if (text === null) return this.error(ws, "bad_message", `chat text must be 1–${LIMITS.chatChars} chars`);
        // Older clients send `at`; it is ignored.
        return this.addChat(from, text, "chat");
      }
      case "draw.add":
        return this.onDrawAdd(ws, from, m);
      case "draw.remove":
        return this.onDrawRemove(ws, from, m);
      case "draw.clear":
        return this.onDrawClear(ws, from, m);
      case "photo.remove":
        this.onPhotoRemove(ws, from, m).catch((e) => {
          console.error("photo.remove failed", e);
          this.error(ws, "bad_message", "could not remove that photo");
        });
        return;
      case "kick":
        return this.onRemovePeer(ws, from, m, false);
      case "ban":
        return this.onRemovePeer(ws, from, m, true);
      case "promote":
        return this.onSetHost(ws, from, m, true);
      case "demote":
        return this.onSetHost(ws, from, m, false);
      case "end":
        if (!this.requireHost(ws, from)) return;
        this.endSession().catch((e) => {
          console.error("end failed", e);
          this.error(ws, "bad_message", "could not end the session");
        });
        return;
      case "session.set":
        this.onSessionSet(ws, from, m).catch((e) => {
          console.error("session.set failed", e);
          this.error(ws, "bad_message", "could not change the session");
        });
        return;
      case "hello":
        return this.error(ws, "bad_message", "already joined");
      default:
        return this.error(ws, "bad_message", `unknown message type ${JSON.stringify(m.t).slice(0, 40)}`);
    }
  }

  private requireEditor(ws: WebSocket, from: string): boolean {
    const p = this.peer(from);
    if (p?.editor) return true;
    this.error(ws, "forbidden", "only editors (hello with editor: true) can publish edits");
    return false;
  }

  private onEditsReset(ws: WebSocket, from: string, m: Record<string, unknown>) {
    if (!this.requireEditor(ws, from)) return;
    const parsed = parseFeatures(m.features);
    if (!parsed.ok) return this.error(ws, "bad_message", parsed.error);
    const byKey = new Map<string, EditFeature>();
    for (const f of parsed.value) byKey.set(f.k, f);
    if (byKey.size > LIMITS.featuresPerPeer) {
      return this.error(ws, "limit", `at most ${LIMITS.featuresPerPeer} edit features per peer`);
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM edits WHERE peer = ?", from);
      for (const f of byKey.values()) {
        this.sql.exec("INSERT INTO edits (peer, k, json) VALUES (?, ?, ?)", from, f.k, JSON.stringify(f));
      }
    });
    this.broadcast({ t: "edits.reset", from, features: [...byKey.values()] }, ws);
  }

  private onEditsPatch(ws: WebSocket, from: string, m: Record<string, unknown>) {
    if (!this.requireEditor(ws, from)) return;
    const put = parseFeatures(m.put ?? []);
    if (!put.ok) return this.error(ws, "bad_message", put.error);
    const del = m.del ?? [];
    if (!Array.isArray(del) || !del.every(isElementKey)) {
      return this.error(ws, "bad_message", "del must be element keys");
    }
    const byKey = new Map<string, EditFeature>();
    for (const f of put.value) byKey.set(f.k, f);
    // `put` wins over `del` for the same key.
    const dels = (del as string[]).filter((k) => !byKey.has(k));

    // Count what the set would be after applying the patch.
    const current = new Set(
      this.sql.exec<{ k: string }>("SELECT k FROM edits WHERE peer = ?", from).toArray().map((r) => r.k),
    );
    for (const k of dels) current.delete(k);
    for (const k of byKey.keys()) current.add(k);
    if (current.size > LIMITS.featuresPerPeer) {
      return this.error(ws, "limit", `at most ${LIMITS.featuresPerPeer} edit features per peer`);
    }
    this.ctx.storage.transactionSync(() => {
      for (const k of dels) this.sql.exec("DELETE FROM edits WHERE peer = ? AND k = ?", from, k);
      for (const f of byKey.values()) {
        this.sql.exec(
          "INSERT INTO edits (peer, k, json) VALUES (?, ?, ?) ON CONFLICT (peer, k) DO UPDATE SET json = excluded.json",
          from,
          f.k,
          JSON.stringify(f),
        );
      }
    });
    this.broadcast({ t: "edits.patch", from, put: [...byKey.values()], del: dels }, ws);
  }

  private onUploaded(ws: WebSocket, from: string, m: Record<string, unknown>) {
    if (!this.requireEditor(ws, from)) return;
    const { changeset, count } = m;
    if (typeof changeset !== "number" || !Number.isSafeInteger(changeset) || changeset <= 0) {
      return this.error(ws, "bad_message", "uploaded.changeset must be a positive integer");
    }
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      return this.error(ws, "bad_message", "uploaded.count must be a non-negative integer");
    }
    this.broadcast({ t: "uploaded", from, changeset, count }, ws);
    const noun = count === 1 ? "change" : "changes";
    this.addChat(from, `Uploaded ${count} ${noun} in changeset ${changeset}`, "uploaded");
  }

  private addChat(from: string, text: string, kind: ChatMessage["kind"]) {
    const seq = this.sql
      .exec<{ seq: number }>("INSERT INTO chat (json) VALUES ('') RETURNING seq")
      .one().seq;
    const msg: ChatMessage = { id: `m${seq}`, from, ts: Date.now(), text, kind };
    this.sql.exec("UPDATE chat SET json = ? WHERE seq = ?", JSON.stringify(msg), seq);
    this.sql.exec("DELETE FROM chat WHERE seq <= ?", seq - LIMITS.chatKept);
    this.broadcast({ t: "chat", msg });
  }

  private onDrawAdd(ws: WebSocket, from: string, m: Record<string, unknown>) {
    const d = parseDrawing(m.drawing, from);
    if (!d.ok) return this.error(ws, "bad_message", d.error);
    const drawing = d.value;
    const exists = this.sql.exec("SELECT 1 FROM drawings WHERE id = ?", drawing.id).toArray().length > 0;
    if (!exists) {
      const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM drawings").one().n;
      if (n >= LIMITS.drawingsPerSession) {
        return this.error(ws, "limit", `at most ${LIMITS.drawingsPerSession} drawings per session`);
      }
    }
    // Re-adding an id you own replaces it (e.g. editing a pin's label).
    this.sql.exec(
      "INSERT INTO drawings (id, peer, json) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json",
      drawing.id,
      from,
      JSON.stringify(drawing),
    );
    this.broadcast({ t: "draw.add", drawing });
  }

  private onDrawRemove(ws: WebSocket, from: string, m: Record<string, unknown>) {
    if (!isDrawingId(m.id)) return this.error(ws, "bad_message", "draw.remove needs a drawing id");
    const row = this.sql.exec<{ peer: string }>("SELECT peer FROM drawings WHERE id = ?", m.id).toArray()[0];
    if (!row) return; // already gone: nothing to do
    if (row.peer !== from && !this.peer(from)?.host) {
      return this.error(ws, "forbidden", "only the host can remove other people's drawings");
    }
    this.sql.exec("DELETE FROM drawings WHERE id = ?", m.id);
    this.broadcast({ t: "draw.remove", id: m.id, from });
  }

  private onDrawClear(ws: WebSocket, from: string, m: Record<string, unknown>) {
    if (typeof m.mine !== "boolean") return this.error(ws, "bad_message", "draw.clear needs mine: true|false");
    if (m.mine) {
      this.sql.exec("DELETE FROM drawings WHERE peer = ?", from);
    } else {
      if (!this.peer(from)?.host) return this.error(ws, "forbidden", "only the host can clear everyone's drawings");
      this.sql.exec("DELETE FROM drawings");
    }
    this.broadcast({ t: "draw.clear", from, mine: m.mine });
  }

  // ---------------------------------------------------------------- host controls

  private requireHost(ws: WebSocket, from: string): boolean {
    if (this.peer(from)?.host) return true;
    this.error(ws, "forbidden", "only the host can do that");
    return false;
  }

  /** kick: disconnect them (they may come back). ban: also keep them out, and delete what they posted. */
  private onRemovePeer(ws: WebSocket, from: string, m: Record<string, unknown>, ban: boolean) {
    if (!this.requireHost(ws, from)) return;
    const target = typeof m.peer === "string" && /^p\d{1,9}$/.test(m.peer) ? m.peer : null;
    if (!target) return this.error(ws, "bad_message", `${ban ? "ban" : "kick"} needs a peer id`);
    const p = this.peer(target);
    if (!p) return this.error(ws, "bad_message", "no such peer");
    if (p.host) return this.error(ws, "forbidden", "the host cannot be removed");

    if (ban) {
      const photos = this.sql.exec<{ id: string }>("SELECT id FROM photos WHERE peer = ?", target).toArray().map((r) => r.id);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE peers SET banned = 1 WHERE id = ?", target);
        this.sql.exec("DELETE FROM edits WHERE peer = ?", target);
        this.sql.exec("DELETE FROM drawings WHERE peer = ?", target);
        this.sql.exec("DELETE FROM photos WHERE peer = ?", target);
        this.sql.exec("DELETE FROM chat WHERE json_extract(json, '$.from') = ?", target);
      });
      this.selections.delete(target);
      // Everyone drops the peer and all they posted.
      this.broadcast({ t: "peer.banned", peer: target, from });
      const sid = this.meta("id")!;
      if (photos.length) {
        this.env.PHOTOS.delete(photos.flatMap((id) => [`${sid}/${id}`, `${sid}/${id}.t`])).catch((e) =>
          console.error("deleting a banned peer's photos failed", e),
        );
      }
    }
    for (const sock of this.ctx.getWebSockets()) {
      if (this.attachment(sock).peer !== target) continue;
      try {
        sock.close(CLOSE.removed, "removed by the host");
      } catch {
        // already closing
      }
    }
  }

  /** Hand host powers to another peer, or take them back (owner only: the owner cannot lose them). */
  private onSetHost(ws: WebSocket, from: string, m: Record<string, unknown>, make: boolean) {
    const me = this.peer(from);
    if (!me?.host || (!make && !me.owner)) {
      return this.error(ws, "forbidden", make ? "only a host can make someone a host" : "only the session's owner can remove a host");
    }
    const target = typeof m.peer === "string" && /^p\d{1,9}$/.test(m.peer) ? m.peer : null;
    if (!target) return this.error(ws, "bad_message", `${make ? "promote" : "demote"} needs a peer id`);
    const p = this.peer(target);
    if (!p) return this.error(ws, "bad_message", "no such peer");
    if (p.owner && !make) return this.error(ws, "forbidden", "the owner cannot be demoted");
    if (p.host === make) return;
    this.sql.exec("UPDATE peers SET host = ? WHERE id = ?", make ? 1 : 0, target);
    this.broadcast({ t: "peer", peer: this.peer(target) });
  }

  private async onSessionSet(ws: WebSocket, from: string, m: Record<string, unknown>) {
    if (!this.requireHost(ws, from)) return;
    if (m.locked === undefined && m.passcode === undefined) {
      return this.error(ws, "bad_message", "session.set needs locked and/or passcode");
    }
    if (m.locked !== undefined && typeof m.locked !== "boolean") {
      return this.error(ws, "bad_message", "locked must be a boolean");
    }
    let passcode: string | null | undefined;
    if (m.passcode !== undefined) {
      passcode = m.passcode === null ? null : parsePasscode(m.passcode);
      if (passcode === undefined) return this.error(ws, "bad_message", "passcode must be 4–64 printable characters, or null");
    }
    const hash = typeof passcode === "string" ? await hashPasscode(this.meta("id") ?? "", passcode) : null;
    if (!this.exists() || this.ended()) return;
    if (m.locked !== undefined) this.setMeta("locked", m.locked ? "1" : "0");
    if (passcode === null) this.sql.exec("DELETE FROM meta WHERE k = 'passcodeHash'");
    else if (hash !== null) {
      this.setMeta("passcodeHash", hash);
      this.passcodeFails = [];
    }
    this.broadcast({ t: "session.settings", ...this.settings() });
  }

  // ---------------------------------------------------------------- limits

  /** Whether this socket may send a `t` message now. A socket that will not slow down is closed. */
  private allow(ws: WebSocket, t: string): boolean {
    const now = Date.now();
    let lim = this.limiters.get(ws);
    if (!lim) {
      const mk = (c: RateClass) => new TokenBucket(RATES[c][0], RATES[c][1], now);
      lim = { buckets: { move: mk("move"), chat: mk("chat"), action: mk("action") }, strikes: 0, lastStrike: 0, lastWarned: 0 };
      this.limiters.set(ws, lim);
    }
    if (lim.buckets[rateClass(t)].take(now)) return true;
    if (now - lim.lastStrike > 10_000) lim.strikes = 0;
    lim.lastStrike = now;
    if (++lim.strikes >= STRIKES_TO_CLOSE) {
      this.refuse(ws, CLOSE.tooFast, "sending too fast", "rate_limited");
      return false;
    }
    if (now - lim.lastWarned > 1000) {
      lim.lastWarned = now;
      this.error(ws, "rate_limited", "slow down: messages are being dropped");
    }
    return false;
  }

  /** Tell the client why, then close. */
  private refuse(ws: WebSocket, code: number, reason: string, errorCode: ErrorCode = "forbidden") {
    this.error(ws, errorCode, reason);
    try {
      ws.close(code, reason.slice(0, 100));
    } catch {
      // ignore
    }
  }

  // ---------------------------------------------------------------- helpers

  private attachment(ws: WebSocket): Attachment {
    try {
      return (ws.deserializeAttachment() as Attachment | null) ?? {};
    } catch {
      return {};
    }
  }

  private setAttachment(ws: WebSocket, a: Attachment) {
    ws.serializeAttachment(a);
  }

  /** Sockets that have said hello and are still open, minus `except`. */
  private liveSockets(except?: WebSocket): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN && this.attachment(ws).peer);
  }

  private onlinePeers(except?: WebSocket): Set<string> {
    return new Set(this.liveSockets(except).map((ws) => this.attachment(ws).peer!));
  }

  private isOnline(peer: string, except?: WebSocket): boolean {
    return this.onlinePeers(except).has(peer);
  }

  private toPeer(row: PeerRow, online: Set<string>): Peer {
    let osmUser: OsmUser | null = null;
    if (row.osm_user) {
      try {
        osmUser = JSON.parse(row.osm_user);
      } catch {
        osmUser = null;
      }
    }
    return {
      id: row.id,
      name: row.name,
      color: row.color,
      client: row.client,
      editor: row.editor === 1,
      host: row.host === 1,
      owner: row.owner === 1,
      online: online.has(row.id),
      osmUser,
    };
  }

  private peers(): Peer[] {
    const online = this.onlinePeers();
    return this.sql
      .exec<PeerRow>("SELECT id, name, color, client, editor, host, owner, osm_user FROM peers WHERE banned = 0 ORDER BY num")
      .toArray()
      .map((r) => this.toPeer(r, online));
  }

  private peer(id: string): Peer | null {
    const row = this.sql
      .exec<PeerRow>("SELECT id, name, color, client, editor, host, owner, osm_user FROM peers WHERE id = ? AND banned = 0", id)
      .toArray()[0];
    return row ? this.toPeer(row, this.onlinePeers()) : null;
  }

  private send(ws: WebSocket, msg: unknown) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // socket is closing; its close handler will tidy up
    }
  }

  /** To every joined socket except `except`. */
  private broadcast(msg: unknown, except?: WebSocket) {
    const text = JSON.stringify(msg);
    for (const ws of this.liveSockets(except)) {
      try {
        ws.send(text);
      } catch {
        // closing
      }
    }
  }

  private error(ws: WebSocket, code: ErrorCode, message: string) {
    this.send(ws, { t: "error", code, message: message.slice(0, 300) });
  }

  private closeBad(ws: WebSocket, reason: string) {
    this.error(ws, "bad_message", reason);
    try {
      // Close reasons are capped at 123 bytes.
      ws.close(4000, reason.slice(0, 100));
    } catch {
      // ignore
    }
  }
}

