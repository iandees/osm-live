// Web viewer for OSM live sessions. Protocol: PROTOCOL.md.
// All user-supplied text is put in the page with textContent, never innerHTML.

import { qrSvg } from "/qr.js";

const maplibregl = window.maplibregl;
const $ = (id) => document.getElementById(id);

const SESSION_ID = (location.pathname.match(/^\/s\/([0-9a-z]{16})\/?$/) || [])[1] || null;
const NAME_KEY = "osm-live:name";
const COLOR_KEY = "osm-live:color";
const keyFor = (id) => `osm-live:key:${id}`;
const passFor = (id) => `osm-live:pass:${id}`;
const hostFor = (id) => `osm-live:host:${id}`;
const CURSOR_MS = 66; // ~15 a second
const VIEW_MS = 250; // ~4 a second
const DELETED_COLOR = "#d1312b";
const LOCATION_MS = 2000; // at most one location update this often

// ------------------------------------------------------------------ state

const state = {
  self: null,
  session: null,
  peers: new Map(), // id -> Peer
  edits: new Map(), // peer id -> Map(k -> EditFeature)
  drawings: new Map(), // id -> Drawing, in the order they were added
  chat: [], // ChatMessage, oldest first
  cursors: new Map(), // peer id -> { target, cur, marker, el }
  views: new Map(), // peer id -> View
  selections: new Map(), // peer id -> [element keys]
  locations: new Map(), // peer id -> { at, acc }, others only
  photos: new Map(), // photo id -> Photo
  myLocation: null, // { at, acc } while sharing and fixed
  sharingLocation: false,
  clockOffset: 0, // server clock minus ours, from welcome.now
  following: null,
  fitted: false,
  ended: false,
  drawCounter: 0,
  tool: "none",
  unread: 0,
};

let ws = null;
let backoff = 1000;
let reconnectTimer = null;
let keepAliveTimer = null;
let everWelcomed = false;

const me = () => state.peers.get(state.self);
const serverNow = () => Date.now() + state.clockOffset;
const peerColor = (id) => state.peers.get(id)?.color || "#888888";
const peerName = (id) => state.peers.get(id)?.name || "someone";

function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Links can carry a passcode and a host token in the fragment (`#p=…&host=…`):
// keep them, then take them out of the address bar and history.
if (SESSION_ID && location.hash.length > 1) {
  const frag = new URLSearchParams(location.hash.slice(1));
  if (frag.get("p")) localStorage.setItem(passFor(SESSION_ID), frag.get("p").slice(0, 64));
  if (/^[\x21-\x7e]{1,256}$/.test(frag.get("host") || "")) localStorage.setItem(hostFor(SESSION_ID), frag.get("host"));
  history.replaceState(null, "", location.pathname + location.search);
}

function sessionKey() {
  let k = localStorage.getItem(keyFor(SESSION_ID));
  if (!k || k.length < 16 || k.length > 64) {
    k = randomKey();
    localStorage.setItem(keyFor(SESSION_ID), k);
  }
  return k;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "style") Object.assign(node.style, v);
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c) node.append(c);
  return node;
}

function svg(markup) {
  // Only ever called with fixed markup from this file, plus a validated #rrggbb colour.
  const t = document.createElement("template");
  t.innerHTML = markup.trim();
  return t.content.firstChild;
}

const safeColor = (c) => (/^#[0-9a-fA-F]{3,8}$/.test(c) ? c : "#888888");

function toast(text, ms = 3000) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

function setConn(kind, text) {
  const c = $("conn");
  c.className = `conn conn-${kind}`;
  c.textContent = text;
}

function showOverlay(title, text) {
  $("overlay-title").textContent = title;
  $("overlay-text").textContent = text;
  $("overlay").hidden = false;
}

const narrow = () => window.matchMedia("(max-width: 760px)").matches;

// ------------------------------------------------------------------ map

const map = new maplibregl.Map({
  container: "map",
  style: {
    version: 8,
    sources: {
      osm: {
        type: "raster",
        tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
        tileSize: 256,
        maxzoom: 19,
        attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
      },
    },
    layers: [{ id: "osm", type: "raster", source: "osm", paint: { "raster-saturation": -0.35, "raster-contrast": -0.05 } }],
  },
  center: [0, 20],
  zoom: 1.5,
  maxZoom: 21,
  dragRotate: false,
  pitchWithRotate: false,
  attributionControl: { compact: false },
});
map.touchZoomRotate.disableRotation();
map.keyboard.disableRotation();
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");

function applyPadding() {
  if (narrow()) map.setPadding({ top: 70, bottom: 90, left: 20, right: 20 });
  else {
    const panel = $("panel").getBoundingClientRect().width;
    map.setPadding({ top: 90, bottom: 30, left: 100, right: panel + 40 });
  }
}
window.addEventListener("resize", applyPadding);

function sdfImage(draw, size = 32) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d");
  g.fillStyle = "#fff";
  g.strokeStyle = "#fff";
  draw(g, size);
  return g.getImageData(0, 0, size, size);
}

const empty = () => ({ type: "FeatureCollection", features: [] });
const radius = (lo, hi) => ["interpolate", ["linear"], ["zoom"], 12, lo, 18, hi];

map.on("load", () => {
  // Arrowhead (points up) and an X for deleted nodes, tinted per feature.
  map.addImage(
    "arrowhead",
    sdfImage((g, s) => {
      g.beginPath();
      g.moveTo(s / 2, 2);
      g.lineTo(s - 4, s - 4);
      g.lineTo(4, s - 4);
      g.closePath();
      g.fill();
    }),
    { sdf: true },
  );
  map.addImage(
    "xmark",
    sdfImage((g, s) => {
      g.lineWidth = 5;
      g.lineCap = "round";
      g.beginPath();
      g.moveTo(8, 8);
      g.lineTo(s - 8, s - 8);
      g.moveTo(s - 8, 8);
      g.lineTo(8, s - 8);
      g.stroke();
    }),
    { sdf: true },
  );

  for (const id of ["edits", "selection", "drawings", "draft", "accuracy"]) map.addSource(id, { type: "geojson", data: empty() });

  const role = (r) => ["==", ["get", "role"], r];
  const st = (s) => ["==", ["get", "s"], s];
  const color = ["get", "color"];

  map.addLayer({ id: "sel-line", type: "line", source: "selection", filter: ["!=", ["geometry-type"], "Point"], paint: { "line-color": color, "line-width": 12, "line-opacity": 0.35, "line-blur": 2 }, layout: { "line-join": "round", "line-cap": "round" } });
  map.addLayer({ id: "sel-point", type: "circle", source: "selection", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-color": color, "circle-opacity": 0.3, "circle-radius": radius(9, 14), "circle-blur": 0.3 } });

  map.addLayer({ id: "edits-fill", type: "fill", source: "edits", filter: ["all", role("fill"), ["!", st("deleted")]], paint: { "fill-color": color, "fill-opacity": ["case", st("created"), 0.22, 0.12] } });
  map.addLayer({ id: "edits-deleted-fill", type: "fill", source: "edits", filter: ["all", role("fill"), st("deleted")], paint: { "fill-color": DELETED_COLOR, "fill-opacity": 0.07 } });
  map.addLayer({ id: "edits-halo", type: "line", source: "edits", filter: ["all", role("line"), st("modified")], paint: { "line-color": color, "line-width": 9, "line-opacity": 0.22 }, layout: { "line-join": "round", "line-cap": "round" } });
  map.addLayer({ id: "edits-casing", type: "line", source: "edits", filter: ["all", role("line"), ["!", st("deleted")]], paint: { "line-color": "#ffffff", "line-width": 5, "line-opacity": 0.85 }, layout: { "line-join": "round", "line-cap": "round" } });
  map.addLayer({ id: "edits-created", type: "line", source: "edits", filter: ["all", role("line"), st("created")], paint: { "line-color": color, "line-width": 3 }, layout: { "line-join": "round", "line-cap": "round" } });
  map.addLayer({ id: "edits-modified", type: "line", source: "edits", filter: ["all", role("line"), st("modified")], paint: { "line-color": color, "line-width": 3, "line-dasharray": [2, 1.2] }, layout: { "line-join": "round" } });
  map.addLayer({ id: "edits-deleted", type: "line", source: "edits", filter: ["all", role("line"), st("deleted")], paint: { "line-color": DELETED_COLOR, "line-width": 2.5, "line-opacity": 0.85, "line-dasharray": [1, 1.6] }, layout: { "line-join": "round" } });
  map.addLayer({
    id: "edits-points",
    type: "circle",
    source: "edits",
    filter: role("point"),
    paint: {
      "circle-radius": radius(3.5, 7),
      "circle-color": ["match", ["get", "s"], "created", color, "#ffffff"],
      "circle-stroke-color": ["match", ["get", "s"], "created", "#ffffff", "deleted", DELETED_COLOR, color],
      "circle-stroke-width": ["match", ["get", "s"], "created", 2, 2.5],
    },
  });
  map.addLayer({ id: "edits-points-x", type: "symbol", source: "edits", filter: ["all", role("point"), st("deleted")], layout: { "icon-image": "xmark", "icon-size": radius(0.3, 0.5), "icon-allow-overlap": true, "icon-ignore-placement": true }, paint: { "icon-color": DELETED_COLOR } });

  map.addLayer({ id: "drawings-casing", type: "line", source: "drawings", filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": "#ffffff", "line-width": ["+", ["get", "width"], 3], "line-opacity": 0.7 }, layout: { "line-join": "round", "line-cap": "round" } });
  map.addLayer({ id: "drawings-line", type: "line", source: "drawings", filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": color, "line-width": ["get", "width"] }, layout: { "line-join": "round", "line-cap": "round" } });
  map.addLayer({ id: "drawings-head", type: "symbol", source: "drawings", filter: ["==", ["geometry-type"], "Point"], layout: { "icon-image": "arrowhead", "icon-size": ["+", 0.45, ["*", ["get", "width"], 0.07]], "icon-rotate": ["get", "bearing"], "icon-rotation-alignment": "map", "icon-allow-overlap": true, "icon-ignore-placement": true }, paint: { "icon-color": color } });

  map.addLayer({ id: "draft-line", type: "line", source: "draft", paint: { "line-color": color, "line-width": ["get", "width"], "line-opacity": 0.7 }, layout: { "line-join": "round", "line-cap": "round" } });

  map.addLayer({ id: "accuracy-fill", type: "fill", source: "accuracy", paint: { "fill-color": color, "fill-opacity": 0.1 } });
  map.addLayer({ id: "accuracy-line", type: "line", source: "accuracy", paint: { "line-color": color, "line-width": 1, "line-opacity": 0.45 } });

  applyPadding();
  renderEdits();
  renderDrawings();
  renderSelections();
  renderLocations();
});

function setData(source, data) {
  const s = map.getSource(source);
  if (s) s.setData(data);
}

// ------------------------------------------------------------------ edits

const isClosed = (c) => c.length >= 4 && c[0][0] === c[c.length - 1][0] && c[0][1] === c[c.length - 1][1];
const LINEAR = new Set(["highway", "barrier", "railway", "waterway", "power", "route"]);
const isArea = (tags) => tags.area === "yes" || (tags.area !== "no" && !Object.keys(tags).some((k) => LINEAR.has(k)));

function featuresFor(peerId, f) {
  if (!f.g) return [];
  const color = peerColor(peerId);
  const props = { peer: peerId, k: f.k, s: f.s, color };
  const out = [];
  const g = f.g;
  if (g.type === "Point") out.push({ type: "Feature", geometry: g, properties: { ...props, role: "point" } });
  else if (g.type === "LineString") {
    if (isClosed(g.coordinates) && isArea(f.tags || {})) {
      out.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [g.coordinates] }, properties: { ...props, role: "fill" } });
    }
    out.push({ type: "Feature", geometry: g, properties: { ...props, role: "line" } });
  } else if (g.type === "Polygon" || g.type === "MultiPolygon") {
    out.push({ type: "Feature", geometry: g, properties: { ...props, role: "fill" } });
    out.push({ type: "Feature", geometry: g, properties: { ...props, role: "line" } });
  } else if (g.type === "MultiLineString") {
    out.push({ type: "Feature", geometry: g, properties: { ...props, role: "line" } });
  }
  return out;
}

let editsQueued = false;
function renderEdits() {
  if (editsQueued) return;
  editsQueued = true;
  requestAnimationFrame(() => {
    editsQueued = false;
    const features = [];
    // Deleted first so live edits draw on top.
    const order = { deleted: 0, modified: 1, created: 2 };
    for (const [peerId, set] of state.edits) {
      for (const f of set.values()) for (const x of featuresFor(peerId, f)) features.push(x);
    }
    features.sort((a, b) => order[a.properties.s] - order[b.properties.s]);
    setData("edits", { type: "FeatureCollection", features });
    renderSelections();
  });
}

function renderSelections() {
  const features = [];
  for (const [peerId, ids] of state.selections) {
    if (!ids.length || !state.peers.get(peerId)?.online) continue;
    const wanted = new Set(ids);
    for (const set of state.edits.values()) {
      for (const f of set.values()) {
        if (wanted.has(f.k) && f.g) features.push({ type: "Feature", geometry: f.g, properties: { color: peerColor(peerId) } });
      }
    }
  }
  setData("selection", { type: "FeatureCollection", features });
}

function editCount(peerId) {
  return state.edits.get(peerId)?.size || 0;
}

function coordsOf(g, out) {
  if (!g) return out;
  const walk = (c) => (typeof c[0] === "number" ? out.push(c) : c.forEach(walk));
  walk(g.coordinates);
  return out;
}

function editsBounds() {
  const pts = [];
  for (const set of state.edits.values()) for (const f of set.values()) coordsOf(f.g, pts);
  // With no edits yet, what people have reported from the field.
  if (!pts.length) for (const p of state.photos.values()) pts.push(p.at);
  if (!pts.length) for (const l of state.locations.values()) pts.push(l.at);
  if (!pts.length) return null;
  let [w, s, e, n] = [180, 90, -180, -90];
  for (const [x, y] of pts) {
    w = Math.min(w, x);
    s = Math.min(s, y);
    e = Math.max(e, x);
    n = Math.max(n, y);
  }
  return [w, s, e, n];
}

// ------------------------------------------------------------------ views & following

function fitBbox(bbox, animate = true) {
  const [w, s, e, n] = bbox;
  map.fitBounds([[w, s], [e, n]], { duration: animate ? 700 : 0, maxZoom: 19 });
}

function initialFit() {
  if (state.fitted) return;
  const editors = [...state.peers.values()].filter((p) => p.editor && p.id !== state.self);
  const withView = editors.find((p) => p.online && state.views.has(p.id)) || editors.find((p) => state.views.has(p.id));
  if (withView) {
    state.fitted = true;
    fitBbox(state.views.get(withView.id).bbox, false);
    return;
  }
  const b = editsBounds();
  if (b) {
    state.fitted = true;
    fitBbox([b[0] - 0.001, b[1] - 0.001, b[2] + 0.001, b[3] + 0.001], false);
  }
}

function follow(peerId) {
  state.following = peerId;
  const p = state.peers.get(peerId);
  if (p) {
    $("follow-banner").hidden = false;
    $("follow-name").textContent = p.name;
    $("follow-swatch").style.background = safeColor(p.color);
    const v = state.views.get(peerId);
    if (v) fitBbox(v.bbox);
    else toast(`${p.name} hasn't shared a view yet`);
  }
  if (narrow()) setPanel(false);
  renderPeople();
}

function unfollow() {
  if (!state.following) return;
  state.following = null;
  $("follow-banner").hidden = true;
  renderPeople();
}

$("unfollow").addEventListener("click", unfollow);
map.on("movestart", (e) => {
  // A move the user made (not one of ours) ends following.
  if (e.originalEvent) {
    unfollow();
    state.fitted = true;
  }
});

// ------------------------------------------------------------------ cursors

const CURSOR_SVG = (color) =>
  `<svg width="24" height="24" viewBox="0 0 24 24"><path d="M3 2 L3 19 L7.6 14.8 L10.7 21.6 L13.9 20.2 L10.9 13.5 L17.5 13.3 Z" fill="${safeColor(color)}" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>`;

function cursorFor(peerId) {
  let c = state.cursors.get(peerId);
  if (c) return c;
  const p = state.peers.get(peerId);
  const elm = el("div", { class: `cursor${p && !p.editor ? " watcher" : ""}` });
  elm.append(svg(CURSOR_SVG(peerColor(peerId))));
  const label = el("span", { class: "cursor-label", text: peerName(peerId) });
  label.style.background = safeColor(peerColor(peerId));
  elm.append(label);
  const marker = new maplibregl.Marker({ element: elm, anchor: "top-left", offset: [-3, -2] });
  c = { target: null, cur: null, marker, el: elm, label, onMap: false };
  state.cursors.set(peerId, c);
  return c;
}

function setCursor(peerId, at) {
  if (peerId === state.self) return;
  const c = cursorFor(peerId);
  c.target = at;
  if (!at) {
    if (c.onMap) c.marker.remove();
    c.onMap = false;
    c.cur = null;
    return;
  }
  if (!c.cur) c.cur = at.slice();
  if (!c.onMap) {
    c.marker.setLngLat(c.cur).addTo(map);
    c.onMap = true;
  }
  animateCursors();
}

function refreshCursor(peerId) {
  const c = state.cursors.get(peerId);
  if (!c) return;
  const p = state.peers.get(peerId);
  c.label.textContent = peerName(peerId);
  if (p && !p.online) setCursor(peerId, null);
}

let animating = false;
function animateCursors() {
  if (animating) return;
  animating = true;
  const step = () => {
    let moving = false;
    for (const c of state.cursors.values()) {
      if (!c.target || !c.cur) continue;
      const dx = c.target[0] - c.cur[0];
      const dy = c.target[1] - c.cur[1];
      if (Math.abs(dx) + Math.abs(dy) < 1e-9) continue;
      // Ease towards the target; snap when close (sub-pixel at any zoom we use).
      if (Math.abs(dx) + Math.abs(dy) < 2e-7) c.cur = c.target.slice();
      else c.cur = [c.cur[0] + dx * 0.3, c.cur[1] + dy * 0.3];
      c.marker.setLngLat(c.cur);
      moving = true;
    }
    if (moving) requestAnimationFrame(step);
    else animating = false;
  };
  requestAnimationFrame(step);
}

// ------------------------------------------------------------------ locations

const locMarkers = new Map(); // peer id -> { marker, label, color }

/** A ring of `m` metres around `at`, close enough at mapping scales. */
function accuracyRing(at, m) {
  const [lon, lat] = at;
  const dLat = m / 111320;
  const dLon = m / (111320 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
  const ring = [];
  for (let i = 0; i <= 48; i++) {
    const a = (i / 48) * 2 * Math.PI;
    ring.push([lon + dLon * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return ring;
}

/** Everyone's shared location, ours included while we share it. */
function allLocations() {
  const all = new Map(state.locations);
  if (state.sharingLocation && state.myLocation && state.self) all.set(state.self, state.myLocation);
  return all;
}

function renderLocations() {
  const all = allLocations();
  const features = [];
  for (const [peerId, loc] of all) {
    if (loc.acc && loc.acc > 3) {
      features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [accuracyRing(loc.at, loc.acc)] }, properties: { color: peerColor(peerId) } });
    }
  }
  setData("accuracy", { type: "FeatureCollection", features });
  for (const [peerId, lm] of locMarkers) {
    if (!all.has(peerId)) {
      lm.marker.remove();
      locMarkers.delete(peerId);
    }
  }
  for (const [peerId, loc] of all) {
    const color = safeColor(peerColor(peerId));
    const name = peerId === state.self ? "You" : peerName(peerId);
    let lm = locMarkers.get(peerId);
    if (!lm || lm.color !== color) {
      lm?.marker.remove();
      const dot = el("div", { class: "loc-dot" });
      dot.style.background = color;
      const pulse = el("div", { class: "loc-pulse" });
      pulse.style.background = color;
      const label = el("span", { class: "loc-label" });
      label.style.background = color;
      const elm = el("div", { class: "loc", title: `${name}'s location` }, pulse, dot, label);
      lm = { marker: new maplibregl.Marker({ element: elm, anchor: "center" }), label, color };
      locMarkers.set(peerId, lm);
      lm.marker.setLngLat(loc.at).addTo(map);
    }
    lm.label.textContent = name;
    lm.marker.setLngLat(loc.at);
  }
}

function setLocation(peerId, loc) {
  if (peerId === state.self) return;
  if (loc) state.locations.set(peerId, loc);
  else state.locations.delete(peerId);
  renderLocations();
  renderPeople();
}

function flyToLocation(peerId) {
  const loc = allLocations().get(peerId);
  if (!loc) return;
  unfollow();
  state.fitted = true;
  map.flyTo({ center: loc.at, zoom: Math.max(map.getZoom(), 17), duration: 900 });
  if (narrow()) setPanel(false);
}

// Sharing our own: only while the toggle is on, never remembered across
// visits. The server keeps it only as long as this socket is open.
let watchId = null;
let lastLocationSent = 0;
let locationTimer = null;
let wakeLock = null;
let firstFix = true;

function sendLocation() {
  clearTimeout(locationTimer);
  locationTimer = null;
  const now = performance.now();
  if (now - lastLocationSent < LOCATION_MS) {
    locationTimer = setTimeout(sendLocation, LOCATION_MS - (now - lastLocationSent));
    return;
  }
  if (!(ws?.readyState === WebSocket.OPEN && state.self)) return;
  lastLocationSent = now;
  ws.send(JSON.stringify({ t: "location", loc: state.sharingLocation ? state.myLocation : null }));
}

async function keepAwake() {
  // A phone that sleeps stops reporting; ask it not to while sharing.
  if (!state.sharingLocation || document.visibilityState !== "visible" || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock?.request("screen");
    wakeLock?.addEventListener("release", () => (wakeLock = null));
  } catch {
    wakeLock = null;
  }
}
document.addEventListener("visibilitychange", keepAwake);

function setSharingLocation(on) {
  if (on === state.sharingLocation) return;
  state.sharingLocation = on;
  const btn = $("share-location");
  btn.setAttribute("aria-pressed", String(on));
  btn.classList.toggle("sharing", on);
  btn.querySelector("span").textContent = on ? "Sharing" : "Location";
  btn.title = on ? "Stop sharing your location" : "Share your live location with everyone in the session";
  if (on) {
    firstFix = true;
    toast("Finding you… keep this page open to keep sharing", 4000);
    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const { longitude, latitude, accuracy } = pos.coords;
        state.myLocation = { at: [round(longitude), round(latitude)], acc: Number.isFinite(accuracy) ? Math.round(accuracy * 10) / 10 : null };
        if (firstFix) {
          firstFix = false;
          unfollow();
          state.fitted = true;
          map.flyTo({ center: state.myLocation.at, zoom: Math.max(map.getZoom(), 17), duration: 900 });
        }
        renderLocations();
        sendLocation();
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          toast("Location is blocked for this page. Allow it in your browser's site settings to share.", 6000);
          setSharingLocation(false);
        } else if (firstFix) {
          toast("Still looking for your location…", 4000);
        }
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 },
    );
    keepAwake();
  } else {
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    state.myLocation = null;
    lastLocationSent = 0;
    sendLocation();
    wakeLock?.release().catch(() => {});
    wakeLock = null;
  }
  renderLocations();
  renderPeople();
}

if ("geolocation" in navigator && window.isSecureContext) {
  $("share-location").hidden = false;
  $("share-location").addEventListener("click", () => setSharingLocation(!state.sharingLocation));
}

// ------------------------------------------------------------------ photos

const PHOTO_MAX_PX = 2048;
const THUMB_PX = 240;
const photoMarkers = new Map(); // photo id -> Marker
const PHOTO_ID = /^ph[0-9a-z]{14}$/;
const photoUrl = (id, thumb = false) => `/api/sessions/${SESSION_ID}/photos/${id}${thumb ? "?thumb" : ""}`;
const onPhone = () => window.matchMedia("(pointer: coarse)").matches;

function addPhoto(p) {
  if (!PHOTO_ID.test(p.id)) return;
  state.photos.set(p.id, p);
  renderPhotos();
}

function removePhoto(id) {
  state.photos.delete(id);
  if ($("photo-view").open && $("photo-view").dataset.id === id) $("photo-view").close();
  renderPhotos();
}

function renderPhotos() {
  for (const [id, mk] of photoMarkers) {
    if (!state.photos.has(id)) {
      mk.remove();
      photoMarkers.delete(id);
    }
  }
  for (const p of state.photos.values()) {
    if (photoMarkers.has(p.id)) continue;
    const img = el("img", { src: photoUrl(p.id, true), alt: p.caption || `Photo from ${peerName(p.from)}`, loading: "lazy", draggable: "false" });
    const frame = el("div", { class: "photo-pin-frame" }, img);
    frame.style.borderColor = safeColor(peerColor(p.from));
    const stem = el("div", { class: "photo-pin-stem" });
    stem.style.background = safeColor(peerColor(p.from));
    const elm = el("button", { class: "photo-pin", type: "button", title: p.caption ? `${peerName(p.from)}: ${p.caption}` : `Photo from ${peerName(p.from)}` }, frame, stem);
    elm.addEventListener("click", (e) => {
      e.stopPropagation();
      openPhoto(p.id);
    });
    photoMarkers.set(p.id, new maplibregl.Marker({ element: elm, anchor: "bottom" }).setLngLat(p.at).addTo(map));
  }
}

function openPhoto(id) {
  const p = state.photos.get(id);
  if (!p) return;
  const d = $("photo-view");
  d.dataset.id = id;
  const img = $("photo-full");
  img.src = photoUrl(id);
  img.alt = p.caption || `Photo from ${peerName(p.from)}`;
  img.width = p.w;
  img.height = p.h;
  $("photo-author").textContent = peerName(p.from);
  $("photo-swatch").style.background = safeColor(peerColor(p.from));
  $("photo-time").textContent = fmtTime(p.ts);
  $("photo-text").textContent = p.caption || "";
  $("photo-delete").hidden = !(p.from === state.self || me()?.host);
  d.showModal();
}

$("photo-close").addEventListener("click", () => $("photo-view").close());
$("photo-view").addEventListener("click", (e) => e.target === $("photo-view") && $("photo-view").close());
$("photo-delete").addEventListener("click", () => {
  const id = $("photo-view").dataset.id;
  if (id && confirm("Delete this photo for everyone?") && send({ t: "photo.remove", id })) $("photo-view").close();
});

/** `img` drawn at most `max` pixels on its long side, as a JPEG blob. */
function scaled(img, max, quality) {
  const s = Math.min(1, max / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * s));
  const h = Math.max(1, Math.round(img.height * s));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  c.getContext("2d").drawImage(img, 0, 0, w, h);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve({ blob: b, w, h }) : reject(new Error("could not encode"))), "image/jpeg", quality));
}

/** Where a new photo goes: here (a phone in the field) or the map's centre. */
function photoPlace() {
  const centre = () => {
    const c = map.getCenter().wrap();
    return { at: [round(c.lng), round(c.lat)], where: "Pinned at the centre of the map." };
  };
  if (state.sharingLocation && state.myLocation) return Promise.resolve({ at: state.myLocation.at, where: "Pinned where you are." });
  if (!onPhone() || !("geolocation" in navigator) || !window.isSecureContext) return Promise.resolve(centre());
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ at: [round(pos.coords.longitude), round(pos.coords.latitude)], where: "Pinned where you are." }),
      () => resolve({ ...centre(), where: "Couldn't find where you are, so it's pinned at the centre of the map." }),
      { enableHighAccuracy: true, maximumAge: 60000, timeout: 10000 },
    );
  });
}

let pendingPhoto = null; // { full, thumb, at }

$("photo-btn").addEventListener("click", () => {
  if (!state.self) return toast("Not connected — try again in a moment");
  $("photo-input").value = "";
  $("photo-input").click();
});

$("photo-input").addEventListener("change", async () => {
  const file = $("photo-input").files?.[0];
  if (!file) return;
  toast("Getting the photo ready…", 2000);
  try {
    // Re-encoding drops the file's metadata (camera GPS tags and all).
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const [full, thumb, place] = await Promise.all([scaled(bitmap, PHOTO_MAX_PX, 0.85), scaled(bitmap, THUMB_PX, 0.75), photoPlace()]);
    bitmap.close?.();
    pendingPhoto = { full, thumb, at: place.at };
    const preview = $("photo-preview");
    if (preview.src) URL.revokeObjectURL(preview.src);
    preview.src = URL.createObjectURL(thumb.blob);
    $("photo-where").textContent = place.where;
    $("photo-caption").value = "";
    $("photo-post").disabled = false;
    $("photo-compose").showModal();
  } catch (err) {
    console.error(err);
    toast("Couldn't read that photo", 4000);
  }
});

$("photo-cancel").addEventListener("click", () => {
  pendingPhoto = null;
  $("photo-compose").close();
});

$("photo-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!pendingPhoto) return;
  const { full, thumb, at } = pendingPhoto;
  const form = new FormData();
  form.set("photo", full.blob, "photo.jpg");
  form.set("thumb", thumb.blob, "thumb.jpg");
  form.set("at", at.join(","));
  form.set("w", String(full.w));
  form.set("h", String(full.h));
  const caption = $("photo-caption").value.trim();
  if (caption) form.set("caption", caption);
  $("photo-post").disabled = true;
  $("photo-compose").close();
  toast("Uploading photo…", 60000);
  try {
    const r = await fetch(`/api/sessions/${SESSION_ID}/photos`, { method: "POST", headers: { "X-Live-Key": sessionKey() }, body: form });
    if (!r.ok) {
      const why = await r.json().catch(() => ({}));
      throw new Error(why.error || `HTTP ${r.status}`);
    }
    const p = await r.json();
    pendingPhoto = null;
    addPhoto(p); // the socket brings it too; whichever comes first
    toast("Photo posted");
    unfollow();
    state.fitted = true;
    map.flyTo({ center: p.at, zoom: Math.max(map.getZoom(), 17), duration: 900 });
  } catch (err) {
    toast(`Couldn't post the photo: ${err.message}`, 6000);
  }
});

// ------------------------------------------------------------------ drawings

const PIN_SVG = (color) =>
  `<svg viewBox="0 0 24 24"><path d="M12 1.5a7.5 7.5 0 0 0-7.5 7.5c0 5.4 7.5 13.5 7.5 13.5S19.5 14.4 19.5 9A7.5 7.5 0 0 0 12 1.5z" fill="${safeColor(color)}" stroke="#fff" stroke-width="1.5"/><circle cx="12" cy="9" r="2.8" fill="#fff"/></svg>`;

const pinMarkers = new Map(); // drawing id -> Marker

function mercatorBearing(a, b) {
  const p = maplibregl.MercatorCoordinate.fromLngLat(a);
  const q = maplibregl.MercatorCoordinate.fromLngLat(b);
  return (Math.atan2(q.x - p.x, -(q.y - p.y)) * 180) / Math.PI;
}

function renderDrawings() {
  const features = [];
  const seenPins = new Set();
  for (const d of state.drawings.values()) {
    const color = safeColor(d.color);
    if (d.kind === "stroke" || d.kind === "arrow") {
      features.push({ type: "Feature", geometry: { type: "LineString", coordinates: d.coords }, properties: { color, width: d.width } });
      if (d.kind === "arrow") {
        const [a, b] = d.coords;
        features.push({ type: "Feature", geometry: { type: "Point", coordinates: b }, properties: { color, width: d.width, bearing: mercatorBearing(a, b) } });
      }
    } else if (d.kind === "pin") {
      seenPins.add(d.id);
      let m = pinMarkers.get(d.id);
      const key = `${color}|${d.label || ""}|${d.coords[0].join(",")}`;
      if (m && m._key === key) continue;
      if (m) m.remove();
      const elm = el("div", { class: "draw-pin" });
      if (d.label) elm.append(el("div", { class: "draw-pin-label", text: d.label }));
      elm.append(svg(PIN_SVG(color)));
      elm.title = `${d.label || "Pin"} — ${peerName(d.from)}`;
      m = new maplibregl.Marker({ element: elm, anchor: "bottom" }).setLngLat(d.coords[0]).addTo(map);
      m._key = key;
      pinMarkers.set(d.id, m);
    }
  }
  for (const [id, m] of pinMarkers) {
    if (!seenPins.has(id)) {
      m.remove();
      pinMarkers.delete(id);
    }
  }
  setData("drawings", { type: "FeatureCollection", features });
}

function addDrawing(d) {
  state.drawings.set(d.id, d);
  renderDrawings();
}

function nextDrawingId() {
  state.drawCounter += 1;
  return `d-${state.self}-${state.drawCounter}`;
}

const drawColor = () => peerColor(state.self);

// ------------------------------------------------------------------ people

function clientLabel(p) {
  if (p.client === "web") return "watching in a browser";
  return p.client.replace("/", " ");
}

function renderPeople() {
  const list = $("people");
  list.replaceChildren();
  const peers = [...state.peers.values()].sort((a, b) => (b.online - a.online) || (b.editor - a.editor) || (a.id === state.self ? -1 : 0));
  $("people-count").textContent = `${peers.filter((p) => p.online).length} online`;
  for (const p of peers) {
    const avatar = el("span", { class: "avatar", text: (p.name.trim()[0] || "?").toUpperCase() });
    avatar.style.background = safeColor(p.color);
    const name = el("div", { class: "person-name" }, el("span", { class: "nm", text: p.name }));
    if (p.host) name.append(el("span", { class: "tag tag-host", text: "Host" }));
    if (p.id === state.self) name.append(el("span", { class: "tag tag-you", text: "You" }));
    const bits = [clientLabel(p)];
    if (p.osmUser && p.osmUser.name !== p.name) bits.push(`OSM: ${p.osmUser.name}`);
    const n = editCount(p.id);
    if (p.editor) bits.push(`${n} ${n === 1 ? "edit" : "edits"}`);
    const located = allLocations().has(p.id);
    if (located) bits.push("sharing location");
    if (!p.online) bits.push("offline");
    const meta = el("div", { class: "person-meta", text: bits.join(" · ") });
    const row = el("li", { class: `person ${p.online ? "online" : "offline"}` }, avatar, el("div", { class: "person-main" }, name, meta));
    if (located) {
      const locate = el("button", { class: "btn btn-small btn-icon locate-btn", type: "button", title: `Show where ${p.id === state.self ? "you are" : p.name + " is"}`, onclick: () => flyToLocation(p.id) });
      locate.append(svg(SMALL_PIN));
      row.append(locate);
    }
    if (me()?.host && p.id !== state.self && !p.host) {
      row.append(
        el("button", {
          class: "btn btn-small",
          type: "button",
          title: `Give ${p.name} the host's controls, so the session carries on if you leave`,
          text: "Make host",
          onclick: () => confirm(`Make ${p.name} a host? They can kick and ban people, lock the session and end it.`) && send({ t: "promote", peer: p.id }),
        }),
      );
    }
    if (me()?.owner && p.host && !p.owner && p.id !== state.self) {
      row.append(
        el("button", { class: "btn btn-small", type: "button", text: "Remove host", title: `Take ${p.name}'s host controls away`, onclick: () => send({ t: "demote", peer: p.id }) }),
      );
    }
    if (me()?.host && p.id !== state.self && !p.host) {
      const act = (verb, what) =>
        el("button", {
          class: "btn btn-small",
          type: "button",
          title: what,
          text: verb,
          onclick: () => {
            const msg = verb === "Ban"
              ? `Ban ${p.name}? They are removed for good, and everything they posted is deleted.`
              : `Remove ${p.name} from the session? They can rejoin.`;
            if (confirm(msg)) send({ t: verb === "Ban" ? "ban" : "kick", peer: p.id });
          },
        });
      row.append(act("Kick", `Disconnect ${p.name}; they can come back`), act("Ban", `Remove ${p.name} for good and delete what they posted`));
    }
    if (p.id !== state.self) {
      const following = state.following === p.id;
      const btn = el("button", {
        class: "btn btn-small follow-btn",
        type: "button",
        "aria-pressed": String(following),
        title: following ? "Stop following" : `Keep the map on ${p.name}'s view`,
        text: following ? "Following" : "Follow",
        onclick: () => (following ? unfollow() : follow(p.id)),
      });
      if (!state.views.has(p.id) && !following) btn.disabled = true, (btn.title = `${p.name} hasn't shared a view yet`);
      row.append(btn);
    }
    list.append(row);
  }
  const mine = me();
  if (mine) {
    $("me-name").textContent = mine.name;
    $("me-swatch").style.background = safeColor(mine.color);
    $("clear-all").hidden = !mine.host;
    $("host-tools").hidden = !mine.host;
    const locked = !!state.session?.locked;
    $("lock-toggle").textContent = locked ? "Locked" : "Lock";
    $("lock-toggle").setAttribute("aria-pressed", String(locked));
  }
}

// ------------------------------------------------------------------ chat

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

const SMALL_PIN = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z" fill="currentColor"/></svg>`;

function messageNode(m) {
  const color = safeColor(peerColor(m.from));
  if (m.kind === "uploaded") {
    const sw = el("span", { class: "swatch" });
    sw.style.background = color;
    return el("li", { class: "msg system", "data-id": m.id }, sw, el("span", { text: `${peerName(m.from)}: ${m.text}` }), el("span", { class: "msg-time", text: fmtTime(m.ts) }));
  }
  const author = el("span", { class: "msg-author", text: peerName(m.from) });
  author.style.color = color;
  const head = el("div", { class: "msg-head" }, author, el("span", { class: "msg-time", text: fmtTime(m.ts) }));
  return el("li", { class: "msg", "data-id": m.id }, head, el("div", { class: "msg-text", text: m.text }));
}

function renderChat() {
  const list = $("messages");
  list.replaceChildren();
  if (!state.chat.length) list.append(el("li", { class: "empty", text: "No messages yet. Say hello!" }));
  for (const m of state.chat) list.append(messageNode(m));
  list.scrollTop = list.scrollHeight;
}

function appendChat(m) {
  state.chat.push(m);
  if (state.chat.length > 500) state.chat.splice(0, state.chat.length - 500);
  const list = $("messages");
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  list.querySelector(".empty")?.remove();
  list.append(messageNode(m));
  while (list.children.length > 500) list.firstChild.remove();
  if (atBottom || m.from === state.self) list.scrollTop = list.scrollHeight;
  if (narrow() && !document.body.classList.contains("panel-open") && m.from !== state.self) {
    state.unread += 1;
    $("unread").textContent = String(state.unread);
    $("unread").hidden = false;
  }
}

$("chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("chat-input");
  const text = input.value.trim();
  if (!text) return;
  if (send({ t: "chat", text })) input.value = "";
});

// ------------------------------------------------------------------ panel (mobile)

function setPanel(open) {
  document.body.classList.toggle("panel-open", open);
  $("toggle-panel").setAttribute("aria-expanded", String(open));
  if (open) {
    state.unread = 0;
    $("unread").hidden = true;
    const list = $("messages");
    list.scrollTop = list.scrollHeight;
  }
}
$("toggle-panel").addEventListener("click", () => setPanel(!document.body.classList.contains("panel-open")));

// ------------------------------------------------------------------ socket

function send(msg) {
  if (!ws || ws.readyState !== WebSocket.OPEN || !state.self) {
    toast("Not connected — try again in a moment");
    return false;
  }
  ws.send(JSON.stringify(msg));
  return true;
}

function wsUrl() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/api/sessions/${SESSION_ID}/ws`;
}

function connect() {
  clearTimeout(reconnectTimer);
  if (state.ended) return;
  setConn("connecting", everWelcomed ? "Reconnecting…" : "Connecting…");
  const sock = new WebSocket(wsUrl());
  ws = sock;
  sock.addEventListener("open", () => {
    const hello = { t: "hello", name: localStorage.getItem(NAME_KEY) || "Guest", client: "web", key: sessionKey(), editor: false };
    const passcode = localStorage.getItem(passFor(SESSION_ID));
    const hostToken = localStorage.getItem(hostFor(SESSION_ID));
    if (passcode) hello.passcode = passcode;
    if (hostToken) hello.hostToken = hostToken;
    sock.send(JSON.stringify(hello));
  });
  sock.addEventListener("message", (e) => {
    if (e.data === "pong") return;
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    try {
      handle(m);
    } catch (err) {
      console.error("failed to handle", m, err);
    }
  });
  sock.addEventListener("close", (e) => {
    if (ws !== sock) return;
    clearInterval(keepAliveTimer);
    if (e.code === 4001 || state.ended) return ended();
    if (e.code === 4002) return blocked("You were removed", "The host removed you from this session.");
    if (e.code === 4004) return blocked("This session is locked", "The host has stopped new people joining. Ask them to unlock it, then reload.");
    if (e.code === 4005) return blocked("This session is full", "Too many people are in it. Try again later.");
    if (e.code === 4003) return needPasscode(e.reason);
    if (e.code === 4000) {
      setConn("offline", "Refused");
      toast(`The server refused to join: ${e.reason || "bad hello"}`, 6000);
    }
    scheduleReconnect();
  });
}

async function scheduleReconnect() {
  setConn("offline", "Offline");
  // Find out whether the session still exists before hammering the socket.
  try {
    const r = await fetch(`/api/sessions/${SESSION_ID}`, { cache: "no-store" });
    if (r.status === 404) return notFound();
    if (r.ok && (await r.json()).ended) return ended();
  } catch {
    // network down: keep trying
  }
  const wait = Math.min(backoff, 30000) * (0.75 + Math.random() * 0.5);
  backoff = Math.min(backoff * 2, 30000);
  setConn("offline", `Offline — retrying in ${Math.round(wait / 1000)}s`);
  reconnectTimer = setTimeout(connect, wait);
}

function ended() {
  state.ended = true;
  setConn("offline", "Ended");
  showOverlay("This session has ended", "The host ended the live session. Thanks for watching!");
  try {
    ws?.close();
  } catch {}
}

/** Closed for good: no point reconnecting. */
function blocked(title, text) {
  state.ended = true;
  setConn("offline", "Closed");
  showOverlay(title, text);
}

async function needPasscode(reason) {
  const had = localStorage.getItem(passFor(SESSION_ID));
  setConn("offline", "Passcode needed");
  const d = $("passcode-dialog");
  const input = $("passcode-input");
  $("passcode-intro").textContent = !had
    ? "Ask the person who shared it for the passcode."
    : /too many/.test(reason || "")
      ? "Too many wrong tries. Wait a minute and try again."
      : "That passcode didn't work. Check it and try again.";
  input.value = "";
  d.addEventListener("cancel", (e) => e.preventDefault(), { once: true });
  await new Promise((resolve) => {
    d.addEventListener("close", resolve, { once: true });
    d.showModal();
    input.focus();
  });
  localStorage.setItem(passFor(SESSION_ID), input.value.trim().slice(0, 64));
  connect();
}

function notFound() {
  state.ended = true;
  setConn("offline", "Not found");
  showOverlay("Session not found", "This live session doesn't exist, or it has ended. Check the link with the mapper who shared it.");
}

function resetMarkers() {
  for (const c of state.cursors.values()) c.marker.remove();
  state.cursors.clear();
  for (const m of pinMarkers.values()) m.remove();
  pinMarkers.clear();
  for (const lm of locMarkers.values()) lm.marker.remove();
  locMarkers.clear();
  for (const m of photoMarkers.values()) m.remove();
  photoMarkers.clear();
}

/** Someone picked a new colour: rebuild what of theirs is drawn in it. */
function recolor(peerId) {
  const c = state.cursors.get(peerId);
  if (c) {
    c.marker.remove();
    state.cursors.delete(peerId);
    if (c.target) setCursor(peerId, c.target);
  }
  for (const [id, mk] of photoMarkers) {
    if (state.photos.get(id)?.from === peerId) {
      mk.remove();
      photoMarkers.delete(id);
    }
  }
  renderChatPins();
  renderPhotos();
  renderLocations();
  if (state.following === peerId) $("follow-swatch").style.background = safeColor(peerColor(peerId));
}

function handle(m) {
  switch (m.t) {
    case "welcome": {
      everWelcomed = true;
      backoff = 1000;
      setConn("connected", "Live");
      clearInterval(keepAliveTimer);
      keepAliveTimer = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), 25000);
      resetMarkers();
      state.self = m.self;
      state.session = m.session;
      state.peers = new Map(m.peers.map((p) => [p.id, p]));
      state.edits = new Map(Object.entries(m.edits || {}).map(([p, fs]) => [p, new Map(fs.map((f) => [f.k, f]))]));
      state.drawings = new Map((m.drawings || []).map((d) => [d.id, d]));
      state.chat = m.chat || [];
      state.views = new Map(Object.entries(m.views || {}));
      state.selections = new Map(Object.entries(m.selections || {}));
      state.locations = new Map(Object.entries(m.locations || {}));
      state.photos = new Map((m.photos || []).filter((p) => PHOTO_ID.test(p.id)).map((p) => [p.id, p]));
      state.clockOffset = typeof m.now === "number" ? m.now - Date.now() : 0;
      for (const d of state.drawings.values()) {
        const mm = d.id.match(/^d-(p\d+)-(\d+)$/);
        if (mm && mm[1] === state.self) state.drawCounter = Math.max(state.drawCounter, Number(mm[2]));
      }
      // The colour we chose, kept across sessions: the server starts us on one of its own.
      const want = savedColor();
      if (want && want !== peerColor(state.self)) {
        ws.send(JSON.stringify({ t: "rename", name: me()?.name || localStorage.getItem(NAME_KEY) || "Guest", color: want }));
      }
      const title = m.session.title || "Live mapping session";
      $("title").textContent = title;
      document.title = `${title} · live`;
      const host = [...state.peers.values()].find((p) => p.host);
      $("subtitle").textContent = host ? `${host.name} is mapping live` : "Watching edits as they happen";
      for (const [p, at] of Object.entries(m.cursors || {})) setCursor(p, at);
      renderPeople();
      renderEdits();
      renderDrawings();
      renderChat();
      renderLocations();
      renderPhotos();
      if (map.loaded()) initialFit();
      else map.once("load", initialFit);
      sendView();
      // Still sharing after a reconnect: tell the server again.
      if (state.sharingLocation && state.myLocation) {
        lastLocationSent = 0;
        sendLocation();
      }
      break;
    }
    case "peer": {
      const prev = state.peers.get(m.peer.id);
      state.peers.set(m.peer.id, m.peer);
      refreshCursor(m.peer.id);
      if (!m.peer.online && state.locations.has(m.peer.id)) setLocation(m.peer.id, null);
      else if (prev && prev.name !== m.peer.name) renderLocations();
      if (!m.peer.online && state.following === m.peer.id) toast(`${m.peer.name} went offline`);
      if (!prev && m.peer.id !== state.self) toast(`${m.peer.name} joined`);
      renderPeople();
      if (!prev || prev.color !== m.peer.color) renderEdits();
      if (prev && prev.color !== m.peer.color) recolor(m.peer.id);
      renderSelections();
      break;
    }
    case "cursor":
      setCursor(m.from, m.at);
      break;
    case "location":
      setLocation(m.from, m.loc);
      break;
    case "photo.add":
      if (!state.photos.has(m.photo.id) && m.photo.from !== state.self) toast(`${peerName(m.photo.from)} posted a photo`);
      addPhoto(m.photo);
      break;
    case "photo.remove":
      removePhoto(m.id);
      break;
    case "view":
      state.views.set(m.from, m.view);
      if (state.following === m.from) fitBbox(m.view.bbox);
      else if (!state.fitted && state.peers.get(m.from)?.editor) initialFit();
      renderPeople(); // enables their Follow button
      break;
    case "select":
      state.selections.set(m.from, m.ids);
      renderSelections();
      break;
    case "edits.reset":
      state.edits.set(m.from, new Map(m.features.map((f) => [f.k, f])));
      renderEdits();
      renderPeople();
      if (!state.fitted) initialFit();
      break;
    case "edits.patch": {
      let set = state.edits.get(m.from);
      if (!set) state.edits.set(m.from, (set = new Map()));
      for (const k of m.del || []) set.delete(k);
      for (const f of m.put || []) set.set(f.k, f);
      renderEdits();
      renderPeople();
      if (!state.fitted) initialFit();
      break;
    }
    case "uploaded":
      break; // the server follows it with a chat message
    case "chat":
      appendChat(m.msg);
      break;
    case "draw.add":
      addDrawing(m.drawing);
      break;
    case "draw.remove":
      state.drawings.delete(m.id);
      renderDrawings();
      break;
    case "draw.clear":
      for (const [id, d] of state.drawings) if (!m.mine || d.from === m.from) state.drawings.delete(id);
      renderDrawings();
      break;
    case "peer.banned": {
      // The peer and everything they posted, gone.
      const id = m.peer;
      state.peers.delete(id);
      state.edits.delete(id);
      state.views.delete(id);
      state.selections.delete(id);
      setLocation(id, null);
      for (const [did, d] of state.drawings) if (d.from === id) state.drawings.delete(did);
      for (const [pid, p] of state.photos) if (p.from === id) removePhoto(pid);
      state.chat = state.chat.filter((c) => c.from !== id);
      if (state.following === id) unfollow();
      const c = state.cursors.get(id);
      if (c) {
        c.marker.remove();
        state.cursors.delete(id);
      }
      renderPeople();
      renderEdits();
      renderDrawings();
      renderChat();
      renderSelections();
      break;
    }
    case "session.settings":
      state.session = { ...state.session, locked: m.locked, passcode: m.passcode };
      renderPeople();
      break;
    case "error":
      toast(m.message || "The server refused that");
      break;
    case "session.end":
      ended();
      break;
  }
}

// ------------------------------------------------------------------ sending presence

let lastCursor = 0;
let cursorTimer = null;
let pendingCursor;
function sendCursor(at) {
  pendingCursor = at;
  const now = performance.now();
  const flush = () => {
    lastCursor = performance.now();
    cursorTimer = null;
    if (ws?.readyState === WebSocket.OPEN && state.self) ws.send(JSON.stringify({ t: "cursor", at: pendingCursor }));
  };
  if (now - lastCursor >= CURSOR_MS) flush();
  else if (!cursorTimer) cursorTimer = setTimeout(flush, CURSOR_MS - (now - lastCursor));
}

const round = (n) => Number(n.toFixed(7));
map.on("mousemove", (e) => {
  const ll = e.lngLat.wrap();
  sendCursor([round(ll.lng), round(ll.lat)]);
});
map.getCanvasContainer().addEventListener("mouseleave", () => sendCursor(null));

let viewTimer = null;
function sendView() {
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => {
    if (!(ws?.readyState === WebSocket.OPEN && state.self)) return;
    const b = map.getBounds();
    const clampLat = (v) => Math.max(-90, Math.min(90, v));
    const bbox = [round(Math.max(-540, b.getWest())), round(clampLat(b.getSouth())), round(Math.min(540, b.getEast())), round(clampLat(b.getNorth()))];
    ws.send(JSON.stringify({ t: "view", view: { bbox, zoom: Math.round(map.getZoom() * 100) / 100 } }));
  }, VIEW_MS);
}
map.on("moveend", sendView);

// ------------------------------------------------------------------ tools

function setTool(tool) {
  state.tool = tool;
  for (const b of document.querySelectorAll(".tool[data-tool]")) b.classList.toggle("active", b.dataset.tool === tool);
  const drawing = tool !== "none";
  document.body.classList.toggle("drawing", drawing);
  // Panning is off only while a draw tool is active.
  if (drawing) {
    map.dragPan.disable();
    map.boxZoom.disable();
    map.doubleClickZoom.disable();
  } else {
    map.dragPan.enable();
    map.boxZoom.enable();
    map.doubleClickZoom.enable();
  }
  hidePinForm();
}

for (const b of document.querySelectorAll(".tool[data-tool]")) b.addEventListener("click", () => setTool(b.dataset.tool));

$("undo").addEventListener("click", undo);
function undo() {
  const mine = [...state.drawings.values()].filter((d) => d.from === state.self);
  const last = mine[mine.length - 1];
  if (!last) return toast("Nothing of yours to undo");
  send({ t: "draw.remove", id: last.id });
}

$("clear-mine").addEventListener("click", () => {
  const n = [...state.drawings.values()].filter((d) => d.from === state.self).length;
  if (!n) return toast("You haven't drawn anything");
  if (confirm(`Remove your ${n} drawing${n === 1 ? "" : "s"}?`)) send({ t: "draw.clear", mine: true });
});
$("end-session").addEventListener("click", () => {
  const others = [...state.peers.values()].filter((p) => p.online && p.id !== state.self).length;
  const extra = others ? ` ${others} ${others === 1 ? "person is" : "people are"} still here.` : "";
  if (confirm(`End this session for everyone? Everything in it is deleted.${extra} (To leave and keep it going, make someone else a host first.)`)) send({ t: "end" });
});
$("lock-toggle").addEventListener("click", () => send({ t: "session.set", locked: !state.session?.locked }));
$("clear-all").addEventListener("click", () => {
  if (confirm("Remove everyone's drawings?")) send({ t: "draw.clear", mine: false });
});

// Ramer–Douglas–Peucker in screen pixels.
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a];
    const [bx, by] = pts[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy || 1;
    let best = -1;
    let bestD = tol * tol;
    for (let i = a + 1; i < b; i++) {
      const t = Math.max(0, Math.min(1, ((pts[i][0] - ax) * dx + (pts[i][1] - ay) * dy) / len2));
      const ex = ax + t * dx - pts[i][0];
      const ey = ay + t * dy - pts[i][1];
      const d = ex * ex + ey * ey;
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best > 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

const toLngLat = ([x, y]) => {
  const ll = map.unproject([x, y]);
  return [round(ll.lng), round(Math.max(-85, Math.min(85, ll.lat)))];
};

let stroke = null; // { pts: [[x,y]], start }
const container = map.getCanvasContainer();

function localPoint(e) {
  const r = container.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

function draftUpdate(pts) {
  const coords = pts.map(toLngLat);
  setData("draft", coords.length >= 2 ? { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "LineString", coordinates: coords }, properties: { color: drawColor(), width: 4 } }] } : empty());
}

container.addEventListener("pointerdown", (e) => {
  if (state.tool === "none" || e.button !== 0 || !state.self) return;
  e.preventDefault();
  container.setPointerCapture(e.pointerId);
  const p = localPoint(e);
  stroke = { pts: [p], start: p, id: e.pointerId };
});

container.addEventListener("pointermove", (e) => {
  if (!stroke || e.pointerId !== stroke.id) return;
  const p = localPoint(e);
  if (state.tool === "pen") {
    const last = stroke.pts[stroke.pts.length - 1];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 2) stroke.pts.push(p);
    draftUpdate(stroke.pts);
  } else if (state.tool === "arrow") {
    stroke.pts = [stroke.start, p];
    draftUpdate(stroke.pts);
  }
  // Watchers see where you are pointing while you draw, too.
  const ll = toLngLat(p);
  sendCursor(ll);
});

function finishStroke(e) {
  if (!stroke || e.pointerId !== stroke.id) return;
  const s = stroke;
  stroke = null;
  setData("draft", empty());
  const end = localPoint(e);
  const color = drawColor();
  if (state.tool === "pen") {
    let pts = simplify(s.pts, 1.2);
    let tol = 1.2;
    while (pts.length > 2000) pts = simplify(s.pts, (tol *= 1.6));
    if (pts.length < 2) return;
    const d = { id: nextDrawingId(), kind: "stroke", coords: pts.map(toLngLat), color, width: 4, label: null };
    if (send({ t: "draw.add", drawing: d })) addDrawing({ ...d, from: state.self });
  } else if (state.tool === "arrow") {
    if (Math.hypot(end[0] - s.start[0], end[1] - s.start[1]) < 12) return;
    const d = { id: nextDrawingId(), kind: "arrow", coords: [toLngLat(s.start), toLngLat(end)], color, width: 4, label: null };
    if (send({ t: "draw.add", drawing: d })) addDrawing({ ...d, from: state.self });
  } else if (state.tool === "pin") {
    showPinForm(end);
  }
}
container.addEventListener("pointerup", finishStroke);
container.addEventListener("pointercancel", (e) => {
  if (stroke && e.pointerId === stroke.id) {
    stroke = null;
    setData("draft", empty());
  }
});

let pinAt = null;
function showPinForm(pt) {
  pinAt = toLngLat(pt);
  const f = $("pin-form");
  f.hidden = false;
  const w = f.offsetWidth;
  const r = container.getBoundingClientRect();
  f.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.left + pt[0] - w / 2))}px`;
  f.style.top = `${Math.max(70, r.top + pt[1] + 12)}px`;
  $("pin-label").value = "";
  $("pin-label").focus();
}
function hidePinForm() {
  $("pin-form").hidden = true;
  pinAt = null;
}
$("pin-cancel").addEventListener("click", hidePinForm);
$("pin-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!pinAt) return;
  const label = $("pin-label").value.trim().slice(0, 200) || null;
  const d = { id: nextDrawingId(), kind: "pin", coords: [pinAt], color: drawColor(), width: 3, label };
  if (send({ t: "draw.add", drawing: d })) addDrawing({ ...d, from: state.self });
  hidePinForm();
});

// Click on the map with no tool: inspect an edit.
map.on("click", (e) => {
  if (state.tool !== "none") return;
  if (narrow() && document.body.classList.contains("panel-open")) return setPanel(false);
  const layers = ["edits-points", "edits-created", "edits-modified", "edits-deleted", "edits-fill", "edits-deleted-fill"].filter((l) => map.getLayer(l));
  const hits = map.queryRenderedFeatures([[e.point.x - 4, e.point.y - 4], [e.point.x + 4, e.point.y + 4]], { layers });
  if (!hits.length) return;
  const { peer, k } = hits[0].properties;
  const f = state.edits.get(peer)?.get(k);
  if (f) featurePopup(peer, f, e.lngLat);
});

for (const l of ["edits-points", "edits-created", "edits-modified", "edits-deleted", "edits-fill"]) {
  map.on("mouseenter", l, () => state.tool === "none" && (map.getCanvas().style.cursor = "pointer"));
  map.on("mouseleave", l, () => (map.getCanvas().style.cursor = ""));
}

const TYPES = { n: "node", w: "way", r: "relation" };
function featurePopup(peer, f, lngLat) {
  const root = el("div", { class: "feat-popup" });
  const title = el("h3");
  const sw = el("span", { class: "swatch" });
  sw.style.background = safeColor(peerColor(peer));
  const id = f.k.slice(1);
  const type = TYPES[f.k[0]];
  title.append(sw, el("span", { text: `${type} ${id.startsWith("-") ? "(new)" : id}` }), el("span", { class: `state state-${f.s}`, text: f.s }));
  root.append(title, el("div", { class: "person-meta", text: `by ${peerName(peer)}` }));
  const tags = Object.entries(f.tags || {});
  if (tags.length) {
    const table = el("table");
    for (const [k, v] of tags.slice(0, 40)) table.append(el("tr", {}, el("td", { text: k }), el("td", { text: v })));
    root.append(table);
  }
  if (!id.startsWith("-")) {
    root.append(el("a", { href: `https://www.openstreetmap.org/${type}/${id}`, target: "_blank", rel: "noopener", text: "View on openstreetmap.org" }));
  }
  new maplibregl.Popup({ maxWidth: "320px" }).setLngLat(lngLat).setDOMContent(root).addTo(map);
}

// ------------------------------------------------------------------ keyboard

document.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName);
  if (e.key === "Escape") {
    if (!$("pin-form").hidden) hidePinForm();
    else setTool("none");
    return;
  }
  if (typing || e.altKey) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
    e.preventDefault();
    undo();
    return;
  }
  if (e.ctrlKey || e.metaKey) return;
  const tools = { p: "pen", a: "arrow", n: "pin", m: "none", v: "none" };
  const t = tools[e.key.toLowerCase()];
  if (t) setTool(state.tool === t ? "none" : t);
});

// ------------------------------------------------------------------ name, link, start

// Join from a desktop editor through its Remote Control port (osm-gpui, or
// JOSM with the live-session plugin): the same port "Edit in JOSM" links
// use. The editor asks its user before joining, so the request may take as
// long as they do to answer; nothing listening fails at once.
$("join-editor").addEventListener("click", async () => {
  const link = `${location.origin}/s/${SESSION_ID}`;
  const rc = `http://127.0.0.1:8111/join_live_session?url=${encodeURIComponent(link)}`;
  toast("Asking your editor to join… check it for a prompt", 5000);
  try {
    await fetch(rc, { mode: "no-cors" });
  } catch {
    toast(
      "No editor answered on port 8111. Start osm-gpui (or JOSM) with Remote Control on, or copy the link and use Join Live Session there.",
      9000,
    );
  }
});

// ------------------------------------------------------------------ sharing

async function copyText(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied`);
  } catch {
    toast(text, 6000);
  }
}

/** The link to this session, with the passcode in its fragment if asked. */
function shareLink(withPasscode) {
  const pass = localStorage.getItem(passFor(SESSION_ID));
  return `${location.origin}/s/${SESSION_ID}${withPasscode && pass ? `#p=${encodeURIComponent(pass)}` : ""}`;
}

function renderShare() {
  const pass = localStorage.getItem(passFor(SESSION_ID));
  const priv = !!state.session?.passcode;
  $("share-pass").hidden = !priv;
  if (priv) {
    $("share-pass-value").value = pass || "";
    $("share-pass-value").type = "password";
    $("share-pass-show").textContent = "Show";
    $("share-pass-show").setAttribute("aria-pressed", "false");
    for (const id of ["share-pass-show", "share-pass-copy", "share-include"]) $(id).disabled = !pass;
    $("share-pass-note").textContent = pass
      ? "With the passcode in the link, people who open it join straight away. Without it, they are asked for it."
      : "This browser doesn't have the passcode. Ask the host for it, or open the link they gave you.";
  }
  const link = shareLink(priv && pass && $("share-include").checked);
  $("share-link").value = link;
  try {
    const svg = new DOMParser().parseFromString(qrSvg(link), "image/svg+xml").documentElement;
    $("qr").replaceChildren(document.importNode(svg, true));
  } catch {
    $("qr").replaceChildren(el("p", { text: "The link is too long for a QR code." }));
  }
}

$("share").addEventListener("click", () => {
  $("share-include").checked = true;
  renderShare();
  $("share-dialog").showModal();
});
$("share-include").addEventListener("change", renderShare);
$("share-copy").addEventListener("click", () => copyText($("share-link").value, "Link"));
$("share-pass-copy").addEventListener("click", () => copyText($("share-pass-value").value, "Passcode"));
$("share-pass-show").addEventListener("click", () => {
  const input = $("share-pass-value");
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  $("share-pass-show").textContent = show ? "Hide" : "Show";
  $("share-pass-show").setAttribute("aria-pressed", String(show));
});

// Colours to pick from: the server's palette, minus the ones too light to
// see on a map.
const COLORS = ["#e6194b", "#f58231", "#9a6324", "#808000", "#3cb44b", "#469990", "#42d4f4", "#4363d8", "#000075", "#911eb4", "#f032e6", "#800000"];

/** Fill the colour picker, with `current` chosen (a custom colour gets its own swatch). */
function renderSwatches(current) {
  const box = $("swatches");
  box.replaceChildren();
  const colors = current && !COLORS.includes(current) ? [...COLORS, current] : COLORS;
  for (const c of colors) {
    const input = el("input", { type: "radio", name: "color", value: c, "aria-label": c });
    input.checked = c === current;
    const dot = el("span", { class: "swatch-dot" });
    dot.style.background = c;
    box.append(el("label", { class: "swatch-opt", title: c }, input, dot));
  }
  // Anything else: the browser's own picker.
  const custom = el("input", { type: "color", class: "swatch-custom", "aria-label": "Another colour", title: "Another colour" });
  custom.value = current || "#e6194b";
  custom.addEventListener("change", () => renderSwatches(custom.value.toLowerCase()));
  box.append(custom);
}

/** Ask for a name and colour; resolves `{ name, color }` (`color` null if none was picked). */
function askName(initial, color, first) {
  return new Promise((resolve) => {
    const d = $("name-dialog");
    const input = $("name-input");
    input.value = initial || "";
    $("name-title").textContent = first ? "Join the live session" : "You";
    $("name-intro").hidden = !first;
    $("name-ok").textContent = first ? "Join" : "Save";
    renderSwatches(color);
    const done = () => {
      const name = input.value.trim().slice(0, 40);
      if (!name) {
        d.showModal();
        return;
      }
      d.removeEventListener("close", done);
      const picked = d.querySelector('input[name="color"]:checked')?.value || null;
      resolve({ name, color: picked });
    };
    d.addEventListener("close", done);
    d.addEventListener("cancel", (e) => initial || e.preventDefault(), { once: true });
    d.showModal();
    input.focus();
  });
}

/** Our colour as we last chose it, if we ever did. */
const savedColor = () => {
  const c = localStorage.getItem(COLOR_KEY);
  return c && /^#[0-9a-f]{6}$/.test(c) ? c : null;
};

$("me").addEventListener("click", async () => {
  const { name, color } = await askName(localStorage.getItem(NAME_KEY), me()?.color || savedColor(), false);
  if (color) localStorage.setItem(COLOR_KEY, color);
  if (name !== localStorage.getItem(NAME_KEY) || (color && color !== me()?.color)) {
    localStorage.setItem(NAME_KEY, name);
    send({ t: "rename", name, ...(color ? { color } : {}) });
  }
});

async function start() {
  if (!SESSION_ID) {
    setConn("offline", "No session");
    showOverlay("No live session here", "Open the link a mapper shared with you — it looks like /s/ followed by 16 letters and numbers.");
    return;
  }
  try {
    const r = await fetch(`/api/sessions/${SESSION_ID}`, { cache: "no-store" });
    if (r.status === 404) return notFound();
    if (r.ok) {
      const info = await r.json();
      if (info.ended) return ended();
      if (info.title) $("title").textContent = info.title;
    }
  } catch {
    // try the socket anyway
  }
  if (!localStorage.getItem(NAME_KEY)) {
    const { name, color } = await askName("", savedColor(), true);
    localStorage.setItem(NAME_KEY, name);
    if (color) localStorage.setItem(COLOR_KEY, color);
  }
  connect();
}

start();
