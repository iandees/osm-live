import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { LIMITS, PHOTO_ID_RE, PHOTO_TYPES, parseCaption, parseLonLat, parsePasscode, parseTitle } from "./protocol";
import { LiveSession, type Env } from "./session";
import { SESSION_ID_RE, randomId, sha256Hex } from "./util";

export { LiveSession };

const app = new Hono<{ Bindings: Env }>();

app.use(
  "/api/*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-Live-Key"],
    maxAge: 86400,
  }),
);

/** Too many from one address in a minute? (Not applied without an address: local dev and tests.) */
async function limited(c: Context<{ Bindings: Env }>, limiter: RateLimit | undefined): Promise<boolean> {
  const ip = c.req.header("CF-Connecting-IP");
  if (!limiter || !ip) return false;
  return !(await limiter.limit({ key: ip })).success;
}

const tooMany = (c: Context<{ Bindings: Env }>) => {
  c.header("Retry-After", "60");
  return c.json({ error: "too many requests, try again in a minute" }, 429);
};

// Body (all optional): `title`; `passcode` (4–64 chars) to require of anyone
// joining; `private: false` for a session anyone with the link can join.
// Without either, the server makes a passcode and returns it.
app.post("/api/sessions", async (c) => {
  if (await limited(c, c.env.CREATE_LIMIT)) return tooMany(c);
  let title = "";
  let passcode: string | null = randomId(8);
  const text = await c.req.text();
  if (text.trim()) {
    let body: { title?: unknown; passcode?: unknown; private?: unknown } | null;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const t = parseTitle(body?.title);
    if (t === null) return c.json({ error: "title must be a string of at most 200 chars" }, 400);
    title = t;
    if (body?.private !== undefined && typeof body.private !== "boolean") {
      return c.json({ error: "private must be true or false" }, 400);
    }
    if (body?.passcode !== undefined && body.passcode !== null) {
      const p = parsePasscode(body.passcode);
      if (p === undefined) return c.json({ error: "passcode must be 4–64 printable characters" }, 400);
      passcode = p;
    } else if (body?.private === false || body?.passcode === null) {
      passcode = null;
    }
  }
  const id = randomId(16);
  const hostToken = randomId(40);
  const created = await c.env.SESSIONS.getByName(id).create(id, title, await sha256Hex(hostToken), { passcode });
  if (!created) return c.json({ error: "id collision, try again" }, 503);

  const url = new URL(c.req.url);
  const wsProto = url.protocol === "https:" ? "wss:" : "ws:";
  return c.json(
    {
      id,
      hostToken,
      // The passcode rides in the fragment, which browsers never send to a server.
      viewUrl: `${url.origin}/s/${id}${passcode ? `#p=${encodeURIComponent(passcode)}` : ""}`,
      // Opens the viewer as the host (kick, ban, lock). Keep it to yourself.
      hostUrl: `${url.origin}/s/${id}#host=${hostToken}${passcode ? `&p=${encodeURIComponent(passcode)}` : ""}`,
      passcode,
      wsUrl: `${wsProto}//${url.host}/api/sessions/${id}/ws`,
    },
    201,
  );
});

app.get("/api/sessions/:id", async (c) => {
  const id = c.req.param("id");
  if (!SESSION_ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  const info = await c.env.SESSIONS.getByName(id).info();
  if (!info) return c.json({ error: "not found" }, 404);
  return c.json(info);
});

app.delete("/api/sessions/:id", async (c) => {
  const id = c.req.param("id");
  if (!SESSION_ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  const auth = c.req.header("Authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!m) return c.json({ error: "needs Authorization: Bearer <hostToken>" }, 401);
  const result = await c.env.SESSIONS.getByName(id).end(await sha256Hex(m[1]));
  if (result === "not_found") return c.json({ error: "not found" }, 404);
  if (result === "forbidden") return c.json({ error: "wrong host token" }, 403);
  return c.body(null, 204);
});

app.get("/api/sessions/:id/ws", async (c) => {
  const id = c.req.param("id");
  if (!SESSION_ID_RE.test(id)) return c.text("not found", 404);
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.text("expected a WebSocket upgrade", 426);
  }
  if (await limited(c, c.env.CONNECT_LIMIT)) return c.text("too many connections, try again in a minute", 429);
  return c.env.SESSIONS.getByName(id).fetch(c.req.raw);
});

/** What an image's first bytes say it is. */
function imageType(buf: ArrayBuffer): string | null {
  const b = new Uint8Array(buf.slice(0, 12));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  const ascii = (from: number, to: number) => String.fromCharCode(...b.slice(from, to));
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

// Post a photo: multipart form with `photo` and `thumb` (a JPEG ≤ 512 KiB)
// files, `at` ("lon,lat"), `w` and `h` (the photo's pixel size) and an
// optional `caption`. `X-Live-Key` is the client's session key (the one in
// its `hello`), so only people in the session can post.
app.post("/api/sessions/:id/photos", async (c) => {
  const id = c.req.param("id");
  if (!SESSION_ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  const key = c.req.header("X-Live-Key") ?? "";
  if (!/^[\x21-\x7e]{16,64}$/.test(key)) return c.json({ error: "needs X-Live-Key" }, 401);
  if (await limited(c, c.env.PHOTO_LIMIT)) return tooMany(c);
  const length = Number(c.req.header("Content-Length") ?? 0);
  if (length > LIMITS.photoBytes + LIMITS.thumbBytes + 64 * 1024) return c.json({ error: "photo too big" }, 413);
  let form: Record<string, unknown>;
  try {
    form = await c.req.parseBody();
  } catch {
    return c.json({ error: "body must be multipart/form-data" }, 400);
  }
  const { photo, thumb } = form;
  if (!(photo instanceof File) || !(thumb instanceof File)) return c.json({ error: "needs photo and thumb files" }, 400);
  if (!(PHOTO_TYPES as readonly string[]).includes(photo.type)) return c.json({ error: "photo must be JPEG, WebP or PNG" }, 415);
  if (thumb.type !== "image/jpeg") return c.json({ error: "thumb must be a JPEG" }, 415);
  if (photo.size > LIMITS.photoBytes || thumb.size > LIMITS.thumbBytes || !photo.size || !thumb.size) {
    return c.json({ error: "photo too big (or empty)" }, 413);
  }
  const at = typeof form.at === "string" ? parseLonLat(form.at.split(",").map(Number)) : null;
  if (!at) return c.json({ error: "at must be lon,lat" }, 400);
  const w = Number(form.w);
  const h = Number(form.h);
  const okSize = (n: number) => Number.isInteger(n) && n > 0 && n <= 20_000;
  if (!okSize(w) || !okSize(h)) return c.json({ error: "w and h must be the photo's size in pixels" }, 400);
  const caption = parseCaption(form.caption);
  if (caption === undefined) return c.json({ error: `caption must be at most ${LIMITS.captionChars} chars` }, 400);

  const photoBytes = await photo.arrayBuffer();
  const thumbBytes = await thumb.arrayBuffer();
  if (imageType(photoBytes) !== photo.type || imageType(thumbBytes) !== "image/jpeg") {
    return c.json({ error: "that file is not the image it says it is" }, 415);
  }

  const result = await c.env.SESSIONS.getByName(id).addPhoto({
    keyHash: await sha256Hex(key),
    at,
    caption,
    w,
    h,
    type: photo.type,
    photo: photoBytes,
    thumb: thumbBytes,
  });
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json(result.photo, 201);
});

app.get("/api/sessions/:id/photos/:photo", async (c) => {
  const id = c.req.param("id");
  const photo = c.req.param("photo");
  if (!SESSION_ID_RE.test(id) || !PHOTO_ID_RE.test(photo)) return c.json({ error: "not found" }, 404);
  const key = c.req.query("thumb") !== undefined ? `${id}/${photo}.t` : `${id}/${photo}`;
  const obj = await c.env.PHOTOS.get(key);
  if (!obj) return c.json({ error: "not found" }, 404);
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("ETag", obj.httpEtag);
  // Private: a removed photo should not live on in shared caches.
  headers.set("Cache-Control", "private, max-age=86400");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(obj.body, { headers });
});

app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

// The viewer is one static page for every session id.
app.get("/s/:id", async (c) => {
  if (!c.env.ASSETS) return c.notFound();
  return c.env.ASSETS.fetch(new Request(new URL("/viewer", c.req.url), { headers: c.req.raw.headers }));
});

// Only reached when assets did not answer (e.g. in tests without assets).
app.get("*", async (c) => (c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.notFound()));

export default app satisfies ExportedHandler<Env>;
