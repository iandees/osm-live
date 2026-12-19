import { Hono } from "hono";
import { cors } from "hono/cors";
import { parseTitle } from "./protocol";
import { LiveSession, type Env } from "./session";
import { SESSION_ID_RE, randomId, sha256Hex } from "./util";

export { LiveSession };

const app = new Hono<{ Bindings: Env }>();

app.use(
  "/api/*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    maxAge: 86400,
  }),
);

app.post("/api/sessions", async (c) => {
  let title = "";
  const text = await c.req.text();
  if (text.trim()) {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const t = parseTitle((body as { title?: unknown } | null)?.title);
    if (t === null) return c.json({ error: "title must be a string of at most 200 chars" }, 400);
    title = t;
  }
  const id = randomId(16);
  const hostToken = randomId(40);
  const created = await c.env.SESSIONS.getByName(id).create(id, title, await sha256Hex(hostToken));
  if (!created) return c.json({ error: "id collision, try again" }, 503);

  const url = new URL(c.req.url);
  const wsProto = url.protocol === "https:" ? "wss:" : "ws:";
  return c.json(
    {
      id,
      hostToken,
      viewUrl: `${url.origin}/s/${id}`,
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
  return c.env.SESSIONS.getByName(id).fetch(c.req.raw);
});

app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

// Only reached when assets did not answer (e.g. in tests without assets).
app.get("*", async (c) => (c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.notFound()));

export default app satisfies ExportedHandler<Env>;
