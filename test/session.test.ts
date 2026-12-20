import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://live.example";
const fetchApi = (path: string, init?: RequestInit) => exports.default.fetch(`${ORIGIN}${path}`, init);

interface Created {
  id: string;
  hostToken: string;
  viewUrl: string;
  wsUrl: string;
}

interface Created2 extends Created {
  hostUrl: string;
  passcode: string | null;
}

/** An open session (no passcode) unless `extra` says otherwise. */
async function createSession(title?: string, extra: Msg = { private: false }): Promise<Created2> {
  const res = await fetchApi("/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(title === undefined ? extra : { title, ...extra }),
  });
  expect(res.status).toBe(201);
  return res.json();
}

type Msg = Record<string, any>;

/** A test socket that buffers incoming frames and lets tests await a given type. */
class Client {
  private buf: Msg[] = [];
  private waiters: { pred: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];
  closed: Promise<{ code: number; reason: string }>;

  constructor(public ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      const m = e.data === "pong" ? { t: "__pong" } : JSON.parse(e.data as string);
      const i = this.waiters.findIndex((w) => w.pred(m));
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(m);
      else this.buf.push(m);
    });
    this.closed = new Promise((resolve) =>
      ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })),
    );
  }

  send(m: Msg | string) {
    this.ws.send(typeof m === "string" ? m : JSON.stringify(m));
  }

  next(t: string, pred: (m: Msg) => boolean = () => true, ms = 2000): Promise<Msg> {
    const p = (m: Msg) => m.t === t && pred(m);
    const i = this.buf.findIndex(p);
    if (i >= 0) return Promise.resolve(this.buf.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred: p, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const j = this.waiters.indexOf(w);
        if (j >= 0) {
          this.waiters.splice(j, 1);
          reject(new Error(`timed out waiting for ${t}`));
        }
      }, ms);
    });
  }

  /** True if nothing of type t arrives within ms. */
  async none(t: string, ms = 150): Promise<boolean> {
    try {
      await this.next(t, () => true, ms);
      return false;
    } catch {
      return true;
    }
  }

  close() {
    this.ws.close(1000, "done");
  }
}

async function connect(id: string): Promise<Client> {
  const res = await fetchApi(`/api/sessions/${id}/ws`, { headers: { Upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return new Client(ws);
}

const key = (s: string) => `key-${s}-0123456789abcdef`;

async function join(id: string, name: string, opts: Msg = {}): Promise<{ c: Client; welcome: Msg }> {
  const c = await connect(id);
  c.send({ t: "hello", name, client: "test/1", key: key(name), editor: true, ...opts });
  const welcome = await c.next("welcome");
  return { c, welcome };
}

// Not real images, but with the right first bytes.
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
const THUMB = new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 9, 9]);

async function postPhoto(id: string, k: string, over: { photo?: File; at?: string; caption?: string } = {}) {
  const form = new FormData();
  form.set("photo", over.photo ?? new File([JPEG], "p.jpg", { type: "image/jpeg" }));
  form.set("thumb", new File([THUMB], "t.jpg", { type: "image/jpeg" }));
  form.set("at", over.at ?? "-93.27,44.98");
  form.set("w", "4");
  form.set("h", "3");
  if (over.caption !== undefined) form.set("caption", over.caption);
  return fetchApi(`/api/sessions/${id}/photos`, { method: "POST", headers: { "X-Live-Key": k }, body: form });
}

const building = (k: string, s = "created") => ({
  k,
  s,
  tags: { building: "yes" },
  g: {
    type: "LineString",
    coordinates: [
      [-93.27, 44.98],
      [-93.269, 44.98],
      [-93.269, 44.981],
      [-93.27, 44.981],
      [-93.27, 44.98],
    ],
  },
});

describe("HTTP API", () => {
  it("creates a session with urls from the request origin", async () => {
    const s = await createSession("Mapathon");
    expect(s.id).toMatch(/^[0-9a-z]{16}$/);
    expect(s.hostToken.length).toBeGreaterThanOrEqual(32);
    expect(s.viewUrl).toBe(`${ORIGIN}/s/${s.id}`); // private: false, so no passcode
    expect(s.passcode).toBeNull();
    expect(s.wsUrl).toBe(`wss://live.example/api/sessions/${s.id}/ws`);

    const info = await (await fetchApi(`/api/sessions/${s.id}`)).json<Msg>();
    expect(info).toMatchObject({ id: s.id, title: "Mapathon", ended: false, peers: [] });
    expect(typeof info.createdAt).toBe("number");
  });

  it("stores only a hash of the host token", async () => {
    const s = await createSession();
    const stub = env.SESSIONS.getByName(s.id);
    await runInDurableObject(stub, async (_obj, state) => {
      const rows = state.storage.sql.exec<{ v: string }>("SELECT v FROM meta").toArray();
      expect(rows.some((r) => r.v.includes(s.hostToken))).toBe(false);
    });
  });

  it("404s unknown sessions, and refuses a socket to them", async () => {
    expect((await fetchApi("/api/sessions/0000000000000000")).status).toBe(404);
    expect((await fetchApi("/api/sessions/not-an-id")).status).toBe(404);
    const ws = await fetchApi("/api/sessions/0000000000000000/ws", { headers: { Upgrade: "websocket" } });
    expect(ws.status).toBe(404);
  });

  it("sends CORS headers on /api", async () => {
    const res = await fetchApi("/api/sessions", {
      method: "OPTIONS",
      headers: { Origin: "https://elsewhere.example", "Access-Control-Request-Method": "DELETE" },
    });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("DELETE");
  });

  it("rejects a bad title", async () => {
    const res = await fetchApi("/api/sessions", { method: "POST", body: JSON.stringify({ title: 5 }) });
    expect(res.status).toBe(400);
  });
});

describe("WebSocket protocol", () => {
  it("closes with 4000 when the first frame is not hello", async () => {
    const s = await createSession();
    const c = await connect(s.id);
    c.send({ t: "cursor", at: [0, 0] });
    expect((await c.closed).code).toBe(4000);

    const c2 = await connect(s.id);
    c2.send("not json");
    expect((await c2.closed).code).toBe(4000);

    const c3 = await connect(s.id);
    c3.send({ t: "hello", name: "", client: "x", key: "short", editor: true });
    expect((await c3.closed).code).toBe(4000);
  });

  it("answers ping with pong", async () => {
    const s = await createSession();
    const c = await connect(s.id);
    c.send("ping");
    await c.next("__pong");
    c.close();
  });

  it("welcomes, relays cursors and views, and marks the host", async () => {
    const s = await createSession("t");
    const { c: a, welcome: wa } = await join(s.id, "ann", { hostToken: s.hostToken, osmUser: { id: 1, name: "ann_osm" } });
    expect(wa.self).toBe("p1");
    expect(wa.session).toMatchObject({ id: s.id, title: "t" });
    expect(wa.peers).toEqual([
      { id: "p1", name: "ann", color: "#e6194b", client: "test/1", editor: true, host: true, owner: true, online: true, osmUser: { id: 1, name: "ann_osm" } },
    ]);

    const { c: b, welcome: wb } = await join(s.id, "bob", { editor: false, client: "web" });
    expect(wb.self).toBe("p2");
    expect(wb.peers.map((p: Msg) => [p.id, p.host, p.online, p.color])).toEqual([
      ["p1", true, true, "#e6194b"],
      ["p2", false, true, "#3cb44b"],
    ]);
    const joined = await a.next("peer");
    expect(joined.peer).toMatchObject({ id: "p2", name: "bob", online: true, editor: false });

    a.send({ t: "cursor", at: [-93.27, 44.98] });
    expect(await b.next("cursor")).toEqual({ t: "cursor", from: "p1", at: [-93.27, 44.98] });
    expect(await a.none("cursor")).toBe(true); // not echoed

    a.send({ t: "cursor", at: null });
    expect((await b.next("cursor")).at).toBeNull();

    const view = { bbox: [-93.28, 44.97, -93.26, 44.99], zoom: 17.2 };
    a.send({ t: "view", view });
    expect(await b.next("view")).toEqual({ t: "view", from: "p1", view });

    a.send({ t: "select", ids: ["w12", "n-3"] });
    expect(await b.next("select")).toEqual({ t: "select", from: "p1", ids: ["w12", "n-3"] });

    a.send({ t: "cursor", at: [-93.271, 44.981] });
    await b.next("cursor");
    const { c: late, welcome: wl } = await join(s.id, "cat");
    expect(wl.cursors).toEqual({ p1: [-93.271, 44.981] });
    expect(wl.views).toEqual({ p1: view });

    // Rename
    b.send({ t: "rename", name: "bobby" });
    expect((await a.next("peer", (m) => m.peer.id === "p2")).peer.name).toBe("bobby");
    // ... and recolour, keeping the colour when a later rename leaves it out.
    b.send({ t: "rename", name: "bobby", color: "#F58231" });
    expect((await a.next("peer", (m) => m.peer.id === "p2")).peer.color).toBe("#f58231");
    b.send({ t: "rename", name: "bob" });
    expect((await a.next("peer", (m) => m.peer.id === "p2")).peer).toMatchObject({ name: "bob", color: "#f58231" });
    b.send({ t: "rename", name: "bob", color: "red" });
    expect((await b.next("error")).code).toBe("bad_message");

    // Leaving
    b.close();
    const left = await a.next("peer", (m) => m.peer.id === "p2");
    expect(left.peer.online).toBe(false);
    a.close();
    late.close();
  });

  it("relays shared locations, and forgets them when the sharer leaves", async () => {
    const s = await createSession();
    const { c: a } = await join(s.id, "ann", { editor: false, client: "web" });
    const { c: b, welcome: wb } = await join(s.id, "bob");
    expect(wb.locations).toEqual({});
    expect(typeof wb.now).toBe("number");

    a.send({ t: "location", loc: { at: [-93.27, 44.98], acc: 12.34 } });
    expect(await b.next("location")).toEqual({ t: "location", from: "p1", loc: { at: [-93.27, 44.98], acc: 12.3 } });
    expect(await a.none("location")).toBe(true); // not echoed

    a.send({ t: "location", loc: { at: [-93.271, 44.981] } });
    expect((await b.next("location")).loc).toEqual({ at: [-93.271, 44.981], acc: null });
    const { c: late, welcome: wl } = await join(s.id, "cat");
    expect(wl.locations).toEqual({ p1: { at: [-93.271, 44.981], acc: null } });

    a.send({ t: "location", loc: { at: [200, 0] } });
    expect((await a.next("error")).code).toBe("bad_message");
    a.send({ t: "location", loc: { at: [0, 0], acc: -1 } });
    expect((await a.next("error")).code).toBe("bad_message");

    a.send({ t: "location", loc: null });
    expect((await b.next("location")).loc).toBeNull();
    a.send({ t: "location", loc: { at: [-93.27, 44.98], acc: 5 } });
    await b.next("location");
    a.close();
    await b.next("peer", (m) => m.peer.id === "p1" && !m.peer.online);
    const { c: later, welcome: w2 } = await join(s.id, "dan");
    expect(w2.locations).toEqual({});
    for (const c of [b, late, later]) c.close();
  });

  it("stores edits and shows them to a late joiner", async () => {
    const s = await createSession();
    const { c: a } = await join(s.id, "ann");
    const { c: b } = await join(s.id, "bob");
    await a.next("peer");

    a.send({ t: "edits.reset", features: [building("w-1"), building("w-2"), { k: "n-5", s: "created", tags: { amenity: "cafe" }, g: { type: "Point", coordinates: [-93.27, 44.98] } }] });
    const reset = await b.next("edits.reset");
    expect(reset.from).toBe("p1");
    expect(reset.features).toHaveLength(3);

    a.send({ t: "edits.patch", put: [building("w-2", "modified"), { k: "r7", s: "deleted", tags: {}, g: null }], del: ["w-1"] });
    const patch = await b.next("edits.patch");
    expect(patch).toMatchObject({ from: "p1", del: ["w-1"] });
    expect(patch.put.map((f: Msg) => f.k)).toEqual(["w-2", "r7"]);

    const { c: late, welcome } = await join(s.id, "cat");
    const keys = welcome.edits.p1.map((f: Msg) => `${f.k}:${f.s}`).sort();
    expect(keys).toEqual(["n-5:created", "r7:deleted", "w-2:modified"]);

    // Bad features are refused and not applied.
    a.send({ t: "edits.patch", put: [{ k: "x1", s: "created" }], del: [] });
    expect((await a.next("error")).code).toBe("bad_message");
    a.send({ t: "edits.reset", features: "nope" });
    expect((await a.next("error")).code).toBe("bad_message");

    // Watchers cannot publish edits.
    const { c: w } = await join(s.id, "wat", { editor: false });
    w.send({ t: "edits.reset", features: [] });
    expect((await w.next("error")).code).toBe("forbidden");

    // An upload announcement becomes a chat message for everyone.
    a.send({ t: "uploaded", changeset: 123456, count: 3 });
    expect(await b.next("uploaded")).toEqual({ t: "uploaded", from: "p1", changeset: 123456, count: 3 });
    const sys = await a.next("chat");
    expect(sys.msg).toMatchObject({ from: "p1", kind: "uploaded" });
    expect(sys.msg.text).toContain("123456");

    for (const c of [a, b, late, w]) c.close();
  });

  it("refuses frames over the limit without applying them", async () => {
    const s = await createSession();
    const { c: a } = await join(s.id, "ann");
    const big = { t: "edits.reset", features: [{ ...building("w-1"), tags: { note: "x".repeat(200) } }], pad: "y".repeat(600 * 1024) };
    a.send(big);
    expect((await a.next("error")).code).toBe("too_big");
    // Still connected.
    a.send({ t: "chat", text: "still here" });
    expect((await a.next("chat")).msg.text).toBe("still here");
    a.close();
  });

  it("gives a reconnecting key its peer id back", async () => {
    const s = await createSession();
    const { c: a, welcome: w1 } = await join(s.id, "ann");
    a.send({ t: "edits.reset", features: [building("w-1")] });
    await join(s.id, "bob");
    a.close();
    await new Promise((r) => setTimeout(r, 50));

    const { c: again, welcome: w2 } = await join(s.id, "ann");
    expect(w2.self).toBe(w1.self);
    expect(w2.peers.find((p: Msg) => p.id === "p1").color).toBe("#e6194b");
    expect(w2.edits.p1.map((f: Msg) => f.k)).toEqual(["w-1"]);
    again.close();
  });

  it("broadcasts chat to everyone including the sender", async () => {
    const s = await createSession();
    const { c: a } = await join(s.id, "ann");
    const { c: b } = await join(s.id, "bob");
    a.send({ t: "chat", text: "  <b>hi</b> there ", at: [-93.27, 44.98] }); // `at` is ignored
    const [ma, mb] = await Promise.all([a.next("chat"), b.next("chat")]);
    expect(ma).toEqual(mb);
    expect(ma.msg).toMatchObject({ from: "p1", text: "<b>hi</b> there", kind: "chat" });
    expect(ma.msg).not.toHaveProperty("at");
    expect(ma.msg.id).toMatch(/^m\d+$/);

    a.send({ t: "chat", text: "" });
    expect((await a.next("error")).code).toBe("bad_message");
    a.send({ t: "chat", text: "x".repeat(1001) });
    expect((await a.next("error")).code).toBe("bad_message");

    const { c: late, welcome } = await join(s.id, "cat");
    expect(welcome.chat.map((m: Msg) => m.text)).toEqual(["<b>hi</b> there"]);
    for (const c of [a, b, late]) c.close();
  });

  it("enforces drawing permissions", async () => {
    const s = await createSession();
    const { c: host } = await join(s.id, "host", { hostToken: s.hostToken });
    const { c: b } = await join(s.id, "bob", { editor: false });
    const { c: c3 } = await join(s.id, "cat", { editor: false });

    const stroke = { id: "d-p2-1", kind: "stroke", coords: [[-93.27, 44.98], [-93.26, 44.99]], color: "#3cb44b", width: 3, label: null };
    b.send({ t: "draw.add", drawing: stroke });
    const added = await c3.next("draw.add");
    expect(added.drawing).toEqual({ ...stroke, from: "p2" });
    await b.next("draw.add"); // sender gets it too

    // Ids must carry the sender's own peer id.
    c3.send({ t: "draw.add", drawing: { ...stroke, id: "d-p2-9" } });
    expect((await c3.next("error")).code).toBe("bad_message");

    // A non-host cannot remove someone else's drawing or clear everything.
    c3.send({ t: "draw.remove", id: "d-p2-1" });
    expect((await c3.next("error")).code).toBe("forbidden");
    c3.send({ t: "draw.clear", mine: false });
    expect((await c3.next("error")).code).toBe("forbidden");

    // The owner can, and so can the host.
    b.send({ t: "draw.add", drawing: { ...stroke, id: "d-p2-2", kind: "pin", coords: [[-93.27, 44.98]], label: "here" } });
    await c3.next("draw.add");
    b.send({ t: "draw.remove", id: "d-p2-1" });
    expect(await c3.next("draw.remove")).toEqual({ t: "draw.remove", id: "d-p2-1", from: "p2" });
    host.send({ t: "draw.remove", id: "d-p2-2" });
    expect(await c3.next("draw.remove")).toEqual({ t: "draw.remove", id: "d-p2-2", from: "p1" });

    c3.send({ t: "draw.add", drawing: { ...stroke, id: "d-p3-1", color: "#000000" } });
    await b.next("draw.add");
    c3.send({ t: "draw.clear", mine: true });
    expect(await b.next("draw.clear")).toEqual({ t: "draw.clear", from: "p3", mine: true });

    b.send({ t: "draw.add", drawing: { ...stroke, id: "d-p2-3" } });
    await c3.next("draw.add");
    host.send({ t: "draw.clear", mine: false });
    await c3.next("draw.clear");
    const { welcome } = await join(s.id, "dan");
    expect(welcome.drawings).toEqual([]);

    // Bad shapes.
    b.send({ t: "draw.add", drawing: { ...stroke, id: "d-p2-4", width: 50 } });
    expect((await b.next("error")).code).toBe("bad_message");
    b.send({ t: "draw.add", drawing: { ...stroke, id: "d-p2-4", kind: "arrow", coords: [[0, 0]] } });
    expect((await b.next("error")).code).toBe("bad_message");
    for (const c of [host, b, c3]) c.close();
  });

  it("answers malformed frames with an error and keeps the socket", async () => {
    const s = await createSession();
    const { c: a } = await join(s.id, "ann");
    for (const bad of ["{", "[]", "5", '{"t": 4}', '{"t":"nope"}', '{"t":"cursor","at":[500,0]}', '{"t":"view","view":{"bbox":[1,2],"zoom":3}}', '{"t":"select","ids":"w1"}']) {
      a.send(bad);
      expect((await a.next("error")).code, bad).toBe("bad_message");
    }
    a.send({ t: "chat", text: "ok" });
    await a.next("chat");
    a.close();
  });

  it("takes photos from people in the session, shows them to everyone, and deletes them", async () => {
    const s = await createSession();
    const { c: host } = await join(s.id, "ann", { hostToken: s.hostToken });
    const { c: phone } = await join(s.id, "pat", { editor: false, client: "web" });
    const { c: other } = await join(s.id, "bob", { editor: false, client: "web" });

    // Not in the session: refused.
    const stranger = await postPhoto(s.id, key("nobody"));
    expect(stranger.status).toBe(403);
    // Not an image.
    const fake = await postPhoto(s.id, key("pat"), { photo: new File(["<html>"], "x.jpg", { type: "image/jpeg" }) });
    expect(fake.status).toBe(415);
    expect((await postPhoto(s.id, key("pat"), { at: "200,0" })).status).toBe(400);
    expect((await postPhoto(s.id, key("pat"), { caption: "x".repeat(281) })).status).toBe(400);

    const res = await postPhoto(s.id, key("pat"), { caption: " Collapsed  bridge " });
    expect(res.status).toBe(201);
    const photo = await res.json<Msg>();
    expect(photo).toMatchObject({ from: "p2", at: [-93.27, 44.98], caption: "Collapsed  bridge", w: 4, h: 3 });
    expect(photo.id).toMatch(/^ph[0-9a-z]{14}$/);
    expect((await host.next("photo.add")).photo).toEqual(photo);
    expect((await phone.next("photo.add")).photo).toEqual(photo);

    const full = await fetchApi(`/api/sessions/${s.id}/photos/${photo.id}`);
    expect(full.status).toBe(200);
    expect(full.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(JPEG);
    const small = await fetchApi(`/api/sessions/${s.id}/photos/${photo.id}?thumb`);
    expect(new Uint8Array(await small.arrayBuffer())).toEqual(THUMB);

    const { c: late, welcome } = await join(s.id, "cat");
    expect(welcome.photos).toEqual([photo]);

    // Only its poster or the host may remove it.
    other.send({ t: "photo.remove", id: photo.id });
    expect((await other.next("error")).code).toBe("forbidden");
    phone.send({ t: "photo.remove", id: photo.id });
    expect(await host.next("photo.remove")).toEqual({ t: "photo.remove", id: photo.id, from: "p2" });
    await new Promise((r) => setTimeout(r, 50));
    expect((await fetchApi(`/api/sessions/${s.id}/photos/${photo.id}`)).status).toBe(404);

    // Ending the session deletes the rest.
    const second = await (await postPhoto(s.id, key("pat"))).json<Msg>();
    const ended = await fetchApi(`/api/sessions/${s.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${s.hostToken}` } });
    expect(ended.status).toBe(204);
    expect((await env.PHOTOS.list({ prefix: `${s.id}/` })).objects).toEqual([]);
    expect((await fetchApi(`/api/sessions/${s.id}/photos/${second.id}`)).status).toBe(404);
    for (const c of [host, phone, other, late]) c.close();
  });

  it("drops photos past their time", async () => {
    const s = await createSession();
    const { c: a } = await join(s.id, "ann");
    const photo = await (await postPhoto(s.id, key("ann"))).json<Msg>();
    await a.next("photo.add");
    await runInDurableObject(env.SESSIONS.getByName(s.id), async (_obj, state) => {
      state.storage.sql.exec("UPDATE photos SET ts = ?", Date.now() - 8 * 24 * 3600 * 1000);
    });
    const { c: b, welcome } = await join(s.id, "bob");
    expect(welcome.photos).toEqual([]);
    // The next upload clears it out for good.
    await postPhoto(s.id, key("ann"));
    expect(await a.next("photo.remove")).toEqual({ t: "photo.remove", id: photo.id, from: null });
    expect((await fetchApi(`/api/sessions/${s.id}/photos/${photo.id}`)).status).toBe(404);
    a.close();
    b.close();
  });

  it("lets the host end the session", async () => {
    const s = await createSession();
    const { c: a } = await join(s.id, "ann", { hostToken: s.hostToken });
    const { c: b } = await join(s.id, "bob");

    const wrong = await fetchApi(`/api/sessions/${s.id}`, { method: "DELETE", headers: { Authorization: "Bearer nope" } });
    expect(wrong.status).toBe(403);
    expect((await fetchApi(`/api/sessions/${s.id}`, { method: "DELETE" })).status).toBe(401);

    const res = await fetchApi(`/api/sessions/${s.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${s.hostToken}` } });
    expect(res.status).toBe(204);
    await a.next("session.end");
    await b.next("session.end");
    expect((await a.closed).code).toBe(4001);
    expect((await b.closed).code).toBe(4001);

    const info = await (await fetchApi(`/api/sessions/${s.id}`)).json<Msg>();
    expect(info.ended).toBe(true);
    const ws = await fetchApi(`/api/sessions/${s.id}/ws`, { headers: { Upgrade: "websocket" } });
    expect(ws.status).toBe(404);

    await runInDurableObject(env.SESSIONS.getByName(s.id), async (_obj, state) => {
      const n = (t: string) => state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`).one().n;
      expect(n("peers") + n("edits") + n("chat") + n("drawings")).toBe(0);
    });
  });

  it("keeps working across hibernation", async () => {
    const s = await createSession();
    const { c: a } = await join(s.id, "ann");
    const { c: b } = await join(s.id, "bob");
    await a.next("peer");
    const view = { bbox: [-93.28, 44.97, -93.26, 44.99], zoom: 16 };
    a.send({ t: "view", view });
    await b.next("view");
    await evictDurableObject(env.SESSIONS.getByName(s.id));

    a.send({ t: "cursor", at: [-93.27, 44.98] });
    expect(await b.next("cursor")).toEqual({ t: "cursor", from: "p1", at: [-93.27, 44.98] });
    const { c: late, welcome } = await join(s.id, "cat");
    expect(welcome.views).toEqual({ p1: view });
    expect(welcome.peers.filter((p: Msg) => p.online).map((p: Msg) => p.id)).toEqual(["p1", "p2", "p3"]);
    for (const c of [a, b, late]) c.close();
  });

  it("deletes an idle session when its alarm fires", async () => {
    const s = await createSession();
    const stub = env.SESSIONS.getByName(s.id);
    const { c: a } = await join(s.id, "ann");
    // Someone is connected: the alarm only reschedules.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await fetchApi(`/api/sessions/${s.id}`)).status).toBe(200);
    a.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await fetchApi(`/api/sessions/${s.id}`)).status).toBe(404);
  });
});

describe("private sessions and host controls", () => {
  const hostJoin = (id: string, host: Created2, name = "host") => join(id, name, { hostToken: host.hostToken });

  it("is private by default: a passcode comes back, in the link's fragment", async () => {
    const s = await createSession("x", {});
    expect(s.passcode).toMatch(/^[0-9a-z]{8}$/);
    expect(s.viewUrl).toBe(`${ORIGIN}/s/${s.id}#p=${s.passcode}`);
    expect(s.hostUrl).toContain(`#host=${s.hostToken}&p=${s.passcode}`);
    const info = await (await fetchApi(`/api/sessions/${s.id}`)).json<Msg>();
    expect(info).toMatchObject({ locked: false, passcode: true });
    expect(JSON.stringify(info)).not.toContain(s.passcode!);
  });

  it("takes a chosen passcode, and refuses a bad one", async () => {
    const s = await createSession("x", { passcode: "open sesame" });
    expect(s.passcode).toBe("open sesame");
    const res = await fetchApi("/api/sessions", { method: "POST", body: JSON.stringify({ passcode: "abc" }) });
    expect(res.status).toBe(400);
  });

  it("keeps out newcomers without the passcode, but not the host or returning peers", async () => {
    const s = await createSession("x", { passcode: "hunter22" });
    const none = await connect(s.id);
    none.send({ t: "hello", name: "eve", client: "t/1", key: key("eve"), editor: false });
    expect((await none.next("error")).code).toBe("passcode");
    expect((await none.closed).code).toBe(4003);

    const wrong = await connect(s.id);
    wrong.send({ t: "hello", name: "eve", client: "t/1", key: key("eve"), editor: false, passcode: "nope1234" });
    expect((await wrong.closed).code).toBe(4003);

    const { c: ann } = await join(s.id, "ann", { passcode: "hunter22" });
    const { c: host } = await hostJoin(s.id, s);
    ann.close();
    await new Promise((r) => setTimeout(r, 50));
    // Back with just her key.
    const { welcome } = await join(s.id, "ann");
    expect(welcome.self).toBe("p1");
    host.close();
  });

  it("slows passcode guessing", async () => {
    const s = await createSession("x", { passcode: "hunter22" });
    for (let i = 0; i < 10; i++) {
      const c = await connect(s.id);
      c.send({ t: "hello", name: "eve", client: "t/1", key: key(`eve${i}`), editor: false, passcode: `guess${i}xx` });
      await c.closed;
    }
    // Even the right one is refused for a while.
    const c = await connect(s.id);
    c.send({ t: "hello", name: "eve", client: "t/1", key: key("eve"), editor: false, passcode: "hunter22" });
    expect((await c.next("error")).message).toMatch(/too many/);
    expect((await c.closed).code).toBe(4003);
  });

  it("lets the host lock the session, but not change the passcode", async () => {
    const s = await createSession("x", { passcode: "hunter22" });
    const { c: host } = await hostJoin(s.id, s);
    const { c: ann } = await join(s.id, "ann", { passcode: "hunter22" });
    await host.next("peer");

    ann.send({ t: "session.set", locked: true });
    expect((await ann.next("error")).code).toBe("forbidden");

    host.send({ t: "session.set", passcode: "new-secret" });
    expect((await host.next("error")).message).toMatch(/cannot be changed/);
    host.send({ t: "session.set", passcode: null });
    expect((await host.next("error")).message).toMatch(/cannot be changed/);
    host.send({ t: "session.set" });
    expect((await host.next("error")).code).toBe("bad_message");

    host.send({ t: "session.set", locked: true });
    expect(await ann.next("session.settings", (m) => m.locked === true)).toMatchObject({ passcode: true });
    const late = await connect(s.id);
    late.send({ t: "hello", name: "cat", client: "t/1", key: key("cat"), editor: false, passcode: "hunter22" });
    expect((await late.closed).code).toBe(4004);

    host.send({ t: "session.set", locked: false });
    expect(await ann.next("session.settings", (m) => m.locked === false)).toBeTruthy();
    const { c: dan } = await join(s.id, "dan", { passcode: "hunter22" });
    for (const c of [host, ann, dan]) c.close();
  });

  it("kicks a peer, who can come back, and bans one, who cannot", async () => {
    const s = await createSession();
    const { c: host } = await hostJoin(s.id, s);
    const { c: ann } = await join(s.id, "ann");
    const { c: bob } = await join(s.id, "bob");
    await host.next("peer");
    await host.next("peer");

    ann.send({ t: "kick", peer: "p3" });
    expect((await ann.next("error")).code).toBe("forbidden");

    host.send({ t: "kick", peer: "p2" });
    expect((await ann.closed).code).toBe(4002);
    await join(s.id, "ann"); // allowed back

    // Bob has things on the map; a ban takes them off.
    bob.send({ t: "edits.reset", features: [building("w-1")] });
    bob.send({ t: "chat", text: "buy my stuff" });
    bob.send({ t: "draw.add", drawing: { id: "d-p3-1", kind: "pin", coords: [[-93.27, 44.98]], color: "#e6194b", width: 3, label: "spam" } });
    await host.next("draw.add");
    host.send({ t: "ban", peer: "p3" });
    expect(await host.next("peer.banned")).toMatchObject({ peer: "p3", from: "p1" });
    expect((await bob.closed).code).toBe(4002);

    const again = await connect(s.id);
    again.send({ t: "hello", name: "bob", client: "t/1", key: key("bob"), editor: true });
    expect((await again.closed).code).toBe(4002);

    const { welcome } = await join(s.id, "cat");
    expect(welcome.peers.map((p: Msg) => p.id)).not.toContain("p3");
    expect(welcome.drawings).toEqual([]);
    expect(welcome.edits.p3).toBeUndefined();
    expect(welcome.chat.some((m: Msg) => m.from === "p3")).toBe(false);

    host.send({ t: "kick", peer: "p1" });
    expect((await host.next("error")).message).toMatch(/host cannot/);
    host.close();
  });

  it("lets the host hand over control, so the session outlives them", async () => {
    const s = await createSession();
    const { c: owner } = await hostJoin(s.id, s);
    const { c: ann } = await join(s.id, "ann");
    const { c: bob } = await join(s.id, "bob");
    await owner.next("peer");
    await owner.next("peer");

    ann.send({ t: "promote", peer: "p3" });
    expect((await ann.next("error")).code).toBe("forbidden");
    ann.send({ t: "end" });
    expect((await ann.next("error")).code).toBe("forbidden");

    owner.send({ t: "promote", peer: "p2" });
    const made = await ann.next("peer", (m) => m.peer.id === "p2");
    expect(made.peer).toMatchObject({ host: true, owner: false });

    // Ann can now act as host, but cannot demote, kick or end the owner.
    ann.send({ t: "kick", peer: "p1" });
    expect((await ann.next("error")).code).toBe("forbidden");
    ann.send({ t: "demote", peer: "p1" });
    expect((await ann.next("error")).message).toMatch(/owner/);
    ann.send({ t: "session.set", locked: true });
    expect(await bob.next("session.settings", (m) => m.locked === true)).toBeTruthy();

    // The owner leaves; the session stays, and Ann can still run it.
    owner.close();
    await new Promise((r) => setTimeout(r, 50));
    expect((await (await fetchApi(`/api/sessions/${s.id}`)).json<Msg>()).ended).toBe(false);
    ann.send({ t: "kick", peer: "p3" });
    expect((await bob.closed).code).toBe(4002);

    // She stays a host across a reconnect, and the owner can take it back.
    const back = await join(s.id, "ann");
    expect(back.welcome.peers.find((p: Msg) => p.id === "p2")).toMatchObject({ host: true });
    const { c: owner2 } = await hostJoin(s.id, s);
    owner2.send({ t: "demote", peer: "p2" });
    expect((await back.c.next("peer", (m) => m.peer.id === "p2" && !m.peer.host)).peer.host).toBe(false);

    // A host who is not the owner can end it from the socket.
    owner2.send({ t: "promote", peer: "p2" });
    await back.c.next("peer", (m) => m.peer.id === "p2" && m.peer.host);
    back.c.send({ t: "end" });
    expect((await owner2.closed).code).toBe(4001);
    expect((await (await fetchApi(`/api/sessions/${s.id}`)).json<Msg>()).ended).toBe(true);
    ann.close();
  });

  it("drops messages over the rate limit and closes sockets that keep going", async () => {
    const s = await createSession();
    const { c: ann } = await join(s.id, "ann");
    const { c: bob } = await join(s.id, "bob");
    await ann.next("peer");
    for (let i = 0; i < 20; i++) ann.send({ t: "chat", text: `m${i}` });
    expect((await ann.next("error")).code).toBe("rate_limited");
    let got = 0;
    while (!(await bob.none("chat", 200))) got++;
    expect(got).toBeLessThan(10);
    expect(got).toBeGreaterThan(0);

    for (let i = 0; i < 400; i++) ann.send({ t: "chat", text: "spam" });
    expect((await ann.closed).code).toBe(4008);
    bob.close();
  });

  it("closes a socket that never says hello", async () => {
    const s = await createSession();
    const silent = await connect(s.id);
    const { c: ann } = await join(s.id, "ann");
    const closed = await silent.closed;
    expect(closed.code).toBe(4000);
    expect(closed.reason).toMatch(/hello/);
    // Someone who did say hello is left alone.
    expect(ann.ws.readyState).toBe(WebSocket.OPEN);
    ann.close();
  }, 20_000);

  it("caps photos per person", async () => {
    const s = await createSession();
    await join(s.id, "ann");
    for (let i = 0; i < 50; i++) expect((await postPhoto(s.id, key("ann"))).status).toBe(201);
    const res = await postPhoto(s.id, key("ann"));
    expect(res.status).toBe(409);
  });
});
