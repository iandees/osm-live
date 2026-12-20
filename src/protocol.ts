// Wire types and validation for the live-session protocol (PROTOCOL.md).
// Every parser takes untrusted JSON and returns either a clean value or an
// error string; nothing here throws on bad input.

export const LIMITS = {
  frameBytes: 512 * 1024,
  featuresPerPeer: 20_000,
  drawingsPerSession: 2_000,
  strokePoints: 2_000,
  chatChars: 1_000,
  chatKept: 500,
  chatInWelcome: 200,
  nameChars: 40,
  titleChars: 200,
  labelChars: 200,
  clientChars: 64,
  selectIds: 5_000,
  tagCount: 500,
  tagChars: 255,
  photosPerSession: 300,
  photosPerPeer: 50,
  photoBytesPerSession: 100 * 1024 * 1024,
  peersPerSession: 300,
  photoBytes: 8 * 1024 * 1024,
  thumbBytes: 512 * 1024,
  captionChars: 280,
} as const;

/** Photos (and their records) are deleted this long after they are posted. */
export const PHOTO_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PHOTO_TYPES = ["image/jpeg", "image/webp", "image/png"] as const;
export const PHOTO_ID_RE = /^ph[0-9a-z]{14}$/;

/** A photo pinned to the map. Its image is at `/api/sessions/<session>/photos/<id>` (`?thumb` for a small one). */
export interface Photo {
  id: string;
  from: string;
  ts: number;
  at: LonLat;
  caption: string | null;
  w: number;
  h: number;
}

/** An optional caption: `null` when empty, `undefined` when too long. */
export function parseCaption(v: unknown): string | null | undefined {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") return undefined;
  const s = v.replace(CONTROL, "").replace(/[\t\n]/g, " ").trim();
  if (!s) return null;
  return charLen(s) > LIMITS.captionChars ? undefined : s;
}

export type LonLat = [number, number];

export interface View {
  bbox: [number, number, number, number];
  zoom: number;
}

/** Where a peer's device is, shared on purpose (e.g. a phone in the field). */
export interface Location {
  at: LonLat;
  /** Horizontal accuracy in metres, if the device knows it. */
  acc: number | null;
}

export interface OsmUser {
  id: number;
  name: string;
}

export interface Peer {
  id: string;
  name: string;
  color: string;
  client: string;
  editor: boolean;
  host: boolean;
  /** Started the session (has its host token): the one host who cannot be demoted. */
  owner: boolean;
  online: boolean;
  osmUser: OsmUser | null;
}

export type Geometry =
  | { type: "Point"; coordinates: LonLat }
  | { type: "LineString"; coordinates: LonLat[] }
  | { type: "Polygon"; coordinates: LonLat[][] }
  | { type: "MultiLineString"; coordinates: LonLat[][] }
  | { type: "MultiPolygon"; coordinates: LonLat[][][] };

export interface EditFeature {
  k: string;
  s: "created" | "modified" | "deleted";
  tags: Record<string, string>;
  g: Geometry | null;
}

export interface Drawing {
  id: string;
  from: string;
  kind: "stroke" | "arrow" | "pin";
  coords: LonLat[];
  color: string;
  width: number;
  label: string | null;
}

export interface ChatMessage {
  id: string;
  from: string;
  ts: number;
  text: string;
  kind: "chat" | "uploaded";
}

export interface Hello {
  name: string;
  client: string;
  key: string;
  editor: boolean;
  hostToken: string | null;
  passcode: string | null;
  osmUser: OsmUser | null;
}

type Result<T> = { ok: true; value: T } | { ok: false, error: string };
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const err = <T>(error: string): Result<T> => ({ ok: false, error });

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Length in code points, so an emoji counts once. */
export const charLen = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

// C0/C1 controls except tab and newline; keeps chat text plain.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** A short single-line label: controls and newlines removed, trimmed. */
function cleanLine(v: unknown, max: number, min = 1): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(CONTROL, "").replace(/[\t\n]/g, " ").trim();
  const n = charLen(s);
  return n < min || n > max ? null : s;
}

export function parseLonLat(v: unknown): LonLat | null {
  if (!Array.isArray(v) || v.length < 2 || v.length > 3) return null;
  const [lon, lat] = v;
  if (typeof lon !== "number" || typeof lat !== "number") return null;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) return null;
  return [lon, lat];
}

function parseLonLats(v: unknown, min: number, max: number): LonLat[] | null {
  if (!Array.isArray(v) || v.length < min || v.length > max) return null;
  const out: LonLat[] = [];
  for (const p of v) {
    const ll = parseLonLat(p);
    if (!ll) return null;
    out.push(ll);
  }
  return out;
}

/** `null` (leaves the map), or a position. `undefined` means invalid. */
export function parseOptionalLonLat(v: unknown): LonLat | null | undefined {
  if (v === null || v === undefined) return null;
  return parseLonLat(v) ?? undefined;
}

/** `null` (stopped sharing), or a location. `undefined` means invalid. */
export function parseLocation(v: unknown): Location | null | undefined {
  if (v === null || v === undefined) return null;
  if (!isObject(v)) return undefined;
  const at = parseLonLat(v.at);
  if (!at) return undefined;
  let acc: number | null = null;
  if (v.acc !== undefined && v.acc !== null) {
    if (typeof v.acc !== "number" || !Number.isFinite(v.acc) || v.acc < 0 || v.acc > 100_000) return undefined;
    acc = Math.round(v.acc * 10) / 10;
  }
  return { at, acc };
}

export function parseView(v: unknown): View | null {
  if (!isObject(v)) return null;
  const { bbox, zoom } = v;
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  if (!bbox.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  const [w, s, e, n] = bbox as number[];
  if (s < -90 || n > 90 || s > n) return null;
  // West may exceed east across the antimeridian; keep longitudes sane.
  if (w < -540 || w > 540 || e < -540 || e > 540) return null;
  if (typeof zoom !== "number" || !Number.isFinite(zoom) || zoom < 0 || zoom > 30) return null;
  return { bbox: [w, s, e, n], zoom };
}

export function parseName(v: unknown): string | null {
  return cleanLine(v, LIMITS.nameChars);
}

const PASSCODE_RE = /^[\x20-\x7e]{4,64}$/;

/** A passcode: 4–64 printable ASCII chars. undefined if it is not one. */
export function parsePasscode(v: unknown): string | undefined {
  return typeof v === "string" && PASSCODE_RE.test(v) ? v : undefined;
}

export function parseTitle(v: unknown): string | null {
  if (v === undefined || v === null) return "";
  return cleanLine(v, LIMITS.titleChars, 0);
}

function parseOsmUser(v: unknown): Result<OsmUser | null> {
  if (v === undefined || v === null) return ok(null);
  if (!isObject(v)) return err("osmUser must be an object");
  const id = v.id;
  const name = cleanLine(v.name, 255);
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return err("osmUser.id");
  if (name === null) return err("osmUser.name");
  return ok({ id, name });
}

const KEY_RE = /^[\x21-\x7e]{16,64}$/;

export function parseHello(v: unknown): Result<Hello> {
  if (!isObject(v) || v.t !== "hello") return err("first frame must be hello");
  const name = parseName(v.name);
  if (name === null) return err(`name must be 1–${LIMITS.nameChars} chars`);
  const client = cleanLine(v.client, LIMITS.clientChars);
  if (client === null) return err("client is required");
  if (typeof v.key !== "string" || !KEY_RE.test(v.key)) return err("key must be 16–64 printable chars");
  if (typeof v.editor !== "boolean") return err("editor must be a boolean");
  let hostToken: string | null = null;
  if (v.hostToken !== undefined && v.hostToken !== null) {
    if (typeof v.hostToken !== "string" || v.hostToken.length > 256) return err("hostToken");
    hostToken = v.hostToken;
  }
  let passcode: string | null = null;
  if (v.passcode !== undefined && v.passcode !== null) {
    if (typeof v.passcode !== "string" || v.passcode.length > 64) return err("passcode");
    passcode = v.passcode;
  }
  const osmUser = parseOsmUser(v.osmUser);
  if (!osmUser.ok) return err(osmUser.error);
  return ok({ name, client, key: v.key, editor: v.editor, hostToken, passcode, osmUser: osmUser.value });
}

// ---- edits ----

const ELEMENT_KEY = /^[nwr]-?\d{1,19}$/;
export const isElementKey = (v: unknown): v is string => typeof v === "string" && ELEMENT_KEY.test(v);

const MAX_GEOM_POINTS = 100_000;

function parseGeometry(v: unknown): Result<Geometry | null> {
  if (v === null || v === undefined) return ok(null);
  if (!isObject(v)) return err("g must be a geometry or null");
  const c = v.coordinates;
  switch (v.type) {
    case "Point": {
      const p = parseLonLat(c);
      return p ? ok({ type: "Point", coordinates: p }) : err("bad Point");
    }
    case "LineString": {
      const l = parseLonLats(c, 1, MAX_GEOM_POINTS);
      return l ? ok({ type: "LineString", coordinates: l }) : err("bad LineString");
    }
    case "Polygon":
    case "MultiLineString": {
      if (!Array.isArray(c) || c.length < 1 || c.length > 10_000) return err(`bad ${v.type}`);
      const rings: LonLat[][] = [];
      for (const r of c) {
        const l = parseLonLats(r, 1, MAX_GEOM_POINTS);
        if (!l) return err(`bad ${v.type}`);
        rings.push(l);
      }
      return ok({ type: v.type, coordinates: rings } as Geometry);
    }
    case "MultiPolygon": {
      if (!Array.isArray(c) || c.length < 1 || c.length > 10_000) return err("bad MultiPolygon");
      const polys: LonLat[][][] = [];
      for (const poly of c) {
        if (!Array.isArray(poly) || poly.length < 1) return err("bad MultiPolygon");
        const rings: LonLat[][] = [];
        for (const r of poly) {
          const l = parseLonLats(r, 1, MAX_GEOM_POINTS);
          if (!l) return err("bad MultiPolygon");
          rings.push(l);
        }
        polys.push(rings);
      }
      return ok({ type: "MultiPolygon", coordinates: polys });
    }
    default:
      return err("unsupported geometry type");
  }
}

function parseTags(v: unknown): Result<Record<string, string>> {
  if (v === undefined || v === null) return ok({});
  if (!isObject(v)) return err("tags must be an object");
  const out: Record<string, string> = Object.create(null);
  let n = 0;
  for (const [k, val] of Object.entries(v)) {
    if (++n > LIMITS.tagCount) return err("too many tags");
    if (typeof val !== "string") return err("tag values must be strings");
    if (k.length === 0 || k.length > LIMITS.tagChars || val.length > LIMITS.tagChars) return err("tag too long");
    out[k] = val;
  }
  // Plain object for JSON.stringify.
  return ok({ ...out });
}

export function parseFeature(v: unknown): Result<EditFeature> {
  if (!isObject(v)) return err("feature must be an object");
  if (!isElementKey(v.k)) return err("feature.k must be an element key like w-3");
  if (v.s !== "created" && v.s !== "modified" && v.s !== "deleted") return err("feature.s");
  const tags = parseTags(v.tags);
  if (!tags.ok) return err(`${v.k}: ${tags.error}`);
  const g = parseGeometry(v.g);
  if (!g.ok) return err(`${v.k}: ${g.error}`);
  return ok({ k: v.k, s: v.s, tags: tags.value, g: g.value });
}

export function parseFeatures(v: unknown): Result<EditFeature[]> {
  if (!Array.isArray(v)) return err("features must be an array");
  const out: EditFeature[] = [];
  for (const f of v) {
    const r = parseFeature(f);
    if (!r.ok) return err(r.error);
    out.push(r.value);
  }
  return ok(out);
}

// ---- drawings ----

const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const DRAWING_ID_RE = /^d-[0-9a-z]+-[0-9A-Za-z_]{1,32}$/;

export const isDrawingId = (v: unknown): v is string => typeof v === "string" && DRAWING_ID_RE.test(v);

export function parseDrawing(v: unknown, from: string): Result<Drawing> {
  if (!isObject(v)) return err("drawing must be an object");
  if (!isDrawingId(v.id) || !v.id.startsWith(`d-${from}-`)) return err(`drawing.id must look like d-${from}-<n>`);
  const kind = v.kind;
  let coords: LonLat[] | null;
  if (kind === "stroke") coords = parseLonLats(v.coords, 2, LIMITS.strokePoints);
  else if (kind === "arrow") coords = parseLonLats(v.coords, 2, 2);
  else if (kind === "pin") coords = parseLonLats(v.coords, 1, 1);
  else return err("drawing.kind must be stroke, arrow or pin");
  if (!coords) return err(`bad coords for ${kind}`);
  if (typeof v.color !== "string" || !COLOR_RE.test(v.color)) return err("drawing.color must be #rrggbb");
  const width = v.width ?? 3;
  if (typeof width !== "number" || !Number.isFinite(width) || width < 1 || width > 20) return err("drawing.width must be 1–20");
  let label: string | null = null;
  if (kind === "pin" && v.label !== undefined && v.label !== null && v.label !== "") {
    label = cleanLine(v.label, LIMITS.labelChars);
    if (label === null) return err(`label must be at most ${LIMITS.labelChars} chars`);
  }
  return ok({ id: v.id, from, kind, coords, color: v.color, width, label });
}

// ---- chat ----

export function parseChatText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/\r\n?/g, "\n").replace(CONTROL, "").trim();
  const n = charLen(s);
  return n < 1 || n > LIMITS.chatChars ? null : s;
}
