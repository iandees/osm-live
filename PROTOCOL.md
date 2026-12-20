# Live session protocol

A live session lets other people watch a mapper work, in real time: their
pointer, the edits they have not uploaded yet, chat, and sketches drawn on
the map. Anyone with the link can watch in a browser; other mappers can join
from [osm-gpui](https://github.com/iandees/osm-gpui) or JOSM (the [josm-live-session](https://github.com/iandees/josm-live-session)
plugin) and are seen the same way.

Everything shared is **visual only**. A mapper's edits stay in their own
data layer; what others see is a drawing of them. Nothing from a session is
ever written into anyone's OSM data, and nothing is uploaded to OSM by it.

The server is this repository (Hono on Cloudflare Workers, one Durable
Object per session). It also serves the web viewer at `/s/<session id>`.

## HTTP

| Method | Path | |
|---|---|---|
| `POST` | `/api/sessions` | Create a session. Body (optional): `{"title": "...", "passcode": "...", "private": false}`. Returns `201 {"id", "hostToken", "viewUrl", "hostUrl", "passcode", "wsUrl"}`. See "Private sessions". `429` if one address makes too many. |
| `GET` | `/api/sessions/:id` | `200 {"id", "title", "createdAt", "ended", "locked", "passcode", "peers": [Peer]}` (`passcode` says whether newcomers need one; it is never sent), or `404`. |
| `DELETE` | `/api/sessions/:id` | End the session. Needs `Authorization: Bearer <hostToken>`. Everyone connected gets `session.end`; stored state is deleted. |
| `GET` | `/api/sessions/:id/ws` | WebSocket upgrade. `404` for a session that was never created or has ended. |
| `GET` | `/s/:id` | The web viewer. |

Session ids are 16 characters of `[0-9a-z]` (about 80 bits), so the link is
a capability: whoever has it can reach the session. The `hostToken` is
needed to end the session and to act as host (below).

### Private sessions

A new session is **private by default**: the server makes an 8-character
passcode and returns it as `passcode`. Anyone joining for the first time has to send it
in `hello`. Send your own `"passcode"` (4–64 printable characters) to choose
it, or `"private": false` (or `"passcode": null`) for a session anyone with the link
can join, in which case `passcode` comes back `null`.

The passcode is fixed when the session is made: it cannot be changed or
removed afterwards (`session.set` with a `passcode` is refused). To shut out
newcomers, lock the session.

`viewUrl` has the passcode in its fragment (`/s/<id>#p=<passcode>`), so one
link does it all in the web viewer; browsers never send a fragment to a
server. A client given such a link must take the passcode from the fragment
and send it in `hello`. `hostUrl` is the same link opened as the host
(`#host=<hostToken>&p=…`): keep it to yourself.

The host (a `hello` with the `hostToken`) and anyone who has been in the
session before (their `key` is already known) do not need the passcode.
Wrong guesses are slowed: after 10 in a minute, every guess is refused for
the rest of the minute.

### Limits on abuse

Per client address, per minute: 10 sessions created, 12 photos posted, 60
sockets opened (`429` beyond that). Per socket, messages over a rate are
dropped with `error` code `rate_limited`: cursor, view and location
(burst of 60, 40 a second), chat and `uploaded` (burst of 5, one every two seconds)
and everything else (burst of 60, 20 a second). A socket that keeps going
(100 dropped messages with no 10-second pause) is closed with 4008. A session holds at most
300 people (peers), and 50 photos each, 100 MB of photos in all.

A session that nobody has connected to for 24 hours is deleted. An ended
session leaves a tombstone for 24 hours, so `GET` can answer `"ended": true`.

## WebSocket

Text frames, one JSON object each, with a `t` (type) field. Coordinates are
always `[lon, lat]` in WGS84, as in GeoJSON. The literal text frame `ping` is
answered with `pong` (without waking the session), for keep-alives.

### Joining

The first frame a client sends must be `hello`, within 10 seconds of
connecting; anything else first, or nothing, closes the socket with code 4000.

```json
{"t": "hello",
 "name": "ian",                 // display name, 1–40 chars
 "client": "osm-gpui/0.23.0",   // software: "osm-gpui/..", "josm/..", "web"
 "key": "b3c1…",                // the client's secret, 16–64 chars, see below
 "editor": true,                // true for a mapping editor, false for a watcher
 "hostToken": "…",              // optional: proves this is the host
 "passcode": "…",               // the session's passcode, if it has one and you are new here
 "osmUser": {"id": 1234, "name": "iandees"}}  // optional, self-reported
```

`key` is a random secret the client makes once per session and keeps for
reconnects. The server maps it to a public peer id, so a client that
reconnects (after sleep, a network change…) gets its own identity, colour
and stored edits back. The key is never sent to anyone else.

The server answers with `welcome`, which is the whole current state:

```json
{"t": "welcome",
 "self": "p3",                   // your peer id
 "session": {"id": "…", "title": "…", "createdAt": 1734600000000,
             "locked": false, "passcode": true},
 "peers": [Peer],                // everyone, online or not, you included
 "edits": {"p1": [EditFeature], "p3": [...]},
 "drawings": [Drawing],
 "chat": [ChatMessage],          // the latest 200, oldest first
 "cursors": {"p1": [-93.26, 44.98]},
 "views": {"p1": View},
 "selections": {"p1": ["w12"]},
 "locations": {"p4": Location},  // others sharing their device's location
 "photos": [Photo],              // photos pinned to the map, oldest first
 "now": 1734600000000}           // the server's clock, ms, for aging chat
```

```json
Peer = {"id": "p1", "name": "ian", "color": "#e6194b",
        "client": "osm-gpui/0.23.0", "editor": true, "host": true,
        "owner": true, "online": true, "osmUser": {"id": 1234, "name": "iandees"} | null}

View = {"bbox": [west, south, east, north], "zoom": 17.2}
```

### Presence

| Client sends | Everyone else gets | |
|---|---|---|
| `{"t":"cursor","at":[lon,lat]}` | `{"t":"cursor","from":"p1","at":[lon,lat]}` | Pointer over the map. `"at": null` when it leaves the map. Send at most ~15 a second. |
| `{"t":"view","view":View}` | `{"t":"view","from":"p1","view":View}` | The visible area, so others can follow. Send when it settles, at most ~4 a second. |
| `{"t":"select","ids":["w12","n-3"]}` | `{"t":"select","from":"p1","ids":[...]}` | What the mapper has selected (element keys, below). |
| `{"t":"rename","name":"…","color":"#rrggbb"}` | `{"t":"peer","peer":Peer}` (sender included) | Change your name and, optionally, your colour (cursor, edits, sketches, photos; it starts as one the server picks). Leaving `color` out keeps it. |
| `{"t":"location","loc":Location}` | `{"t":"location","from":"p1","loc":Location}` | The device's own position, for someone out in the field with a phone. Only ever sent while the person has turned sharing on; `"loc": null` when they turn it off. Send at most one every ~2 seconds. |

```json
Location = {"at": [lon, lat], "acc": 12.5 | null}   // acc: accuracy in metres, 0–100000
```

Others joining or leaving: `{"t":"peer","peer":Peer}` (a new peer, or one
whose `online`/`name` changed). A peer who disconnects stays in the list with
`online: false`, and their unuploaded edits stay visible, until the session
ends. Their cursor and shared location go with them: the server never
stores a location, and clients drop it when the peer goes offline.

### Edits

Each editor publishes the set of its unuploaded changes as **edit
features**: one per changed element, with enough geometry to draw it.

```json
EditFeature = {
  "k": "w-3",                     // element key: n/w/r + OSM id (negative = new)
  "s": "created" | "modified" | "deleted",
  "tags": {"building": "yes"},
  "g": Geometry | null            // GeoJSON geometry: Point for a node,
                                  // LineString for a way (closed if the way is);
                                  // null for relations
}
```

What counts as an edit feature:

- every created, modified and deleted node and way, deleted ones with the
  geometry they had before deletion;
- a way whose own record is unchanged but one of whose nodes moved is sent
  as `modified`, with its new geometry, so the move shows;
- an untagged node is only sent if it was created or moved on its own
  (not as part of a way that is already sent), so vertices are not doubled;
- created, modified and deleted relations, with `g: null` (watchers list
  them; drawing them is left to the member ways).

| Client sends | Everyone else gets | |
|---|---|---|
| `{"t":"edits.reset","features":[EditFeature]}` | same, plus `"from"` | Replace the whole set. Send after connecting, after an upload (usually `[]`), or whenever a patch would be bigger. |
| `{"t":"edits.patch","put":[EditFeature],"del":["w-3"]}` | same, plus `"from"` | Change part of the set. `put` replaces by `k`. |
| `{"t":"uploaded","changeset":123456,"count":42}` | same, plus `"from"` | Announce an upload (shown in chat). Follow it with an `edits.reset`. |

Only peers that joined with `editor: true` may send `edits.*` and `uploaded`
(others get `forbidden`). A `put` and a `del` of the same key in one patch: the
`put` wins. Limits: 20,000 features per peer, 512 KiB per frame. A frame over a limit
is refused with `error` and not applied.

### Chat

| Client sends | Everyone (sender included) gets |
|---|---|
| `{"t":"chat","text":"…"}` | `{"t":"chat","msg":ChatMessage}` |

```json
ChatMessage = {"id": "m17", "from": "p1", "ts": 1734600000000,
               "text": "…",
               "kind": "chat" | "uploaded"}
```

`text` is 1–1000 chars of plain text, shown as text, never as HTML. Chat is
not tied to a place: to point at something on the map, drop a pin
(see Drawing). Older clients may still send an `at`; it is ignored, and
messages never have one. The server adds an `"uploaded"` message when a peer
announces an upload.

### Drawing

Sketches on the map for everyone to see: freehand strokes, arrows, and
pins. They are never OSM data.

```json
Drawing = {"id": "d-p1-7",          // made by the client: "d-" + own peer id + "-" + counter
           "from": "p1",            // set by the server
           "kind": "stroke" | "arrow" | "pin",
           "coords": [[lon,lat], ...],  // stroke: 2–2000 points; arrow: 2; pin: 1
           "color": "#e6194b",
           "width": 3,              // pixels, 1–20
           "label": "…" | null}     // pins only, ≤ 200 chars
```

| Client sends | Everyone (sender included) gets |
|---|---|
| `{"t":"draw.add","drawing":Drawing}` | `{"t":"draw.add","drawing":Drawing}` |
| `{"t":"draw.remove","id":"d-p1-7"}` | `{"t":"draw.remove","id":"d-p1-7","from":"p1"}` |
| `{"t":"draw.clear","mine":true}` | `{"t":"draw.clear","from":"p1","mine":true}` |

A peer may only remove their own drawings, except the host, who may remove
any and may send `{"t":"draw.clear","mine":false}` to clear everything. A
`draw.add` whose id is not `d-<own peer id>-<number>` is refused; one that reuses
an id of your own replaces that drawing. At
most 2,000 drawings per session.

### Photos

Photos from the field (the web viewer's **Photo** button opens a phone's
camera), pinned to the map for everyone. They are posted over HTTP, not the
socket:

```
POST /api/sessions/:id/photos
X-Live-Key: <the key this client sent in hello>
Content-Type: multipart/form-data

photo    the image: JPEG, WebP or PNG, ≤ 8 MiB
thumb    a small JPEG of it, ≤ 512 KiB (the viewer sends 240 px on the long side)
at       "lon,lat" where it goes on the map
w, h     the photo's size in pixels
caption  optional, ≤ 280 chars
```

`X-Live-Key` proves the poster is in the session (`403` if its key never
said hello there). Answers `201 Photo`, and everyone in the session gets
`{"t":"photo.add","photo":Photo}`. Files whose first bytes are not the
image they claim to be are refused (`415`). At most 300 photos per session.

```json
Photo = {"id": "ph0a1b2c3d4e5f6g", "from": "p3", "ts": 1734600000000,
         "at": [lon, lat], "caption": "…" | null, "w": 2048, "h": 1536}
```

The image is at `GET /api/sessions/:id/photos/:photo`, and its thumbnail at
the same URL with `?thumb`. `welcome` has `"photos": [Photo]`, oldest first.

| Client sends | Everyone (sender included) gets |
|---|---|
| `{"t":"photo.remove","id":"ph…"}` | `{"t":"photo.remove","id":"ph…","from":"p3"}` |

Only the poster or the host may remove a photo. Photos are deleted 7 days
after they are posted (then `"from": null`), and with the rest of the
session when it ends or expires. The viewer re-encodes photos before
posting, so their metadata (the camera's GPS tags included) is never
uploaded.

### Host controls

Only the host (`Peer.host`) may send these; others get `forbidden`.

| Client sends | Everyone gets | |
|---|---|---|
| `{"t":"kick","peer":"p3"}` | (their socket closes with 4002) | Disconnect someone. They may rejoin. |
| `{"t":"ban","peer":"p3"}` | `{"t":"peer.banned","peer":"p3","from":"p1"}` | Remove someone for good: their key is refused from now on (4002), and their edits, drawings, photos and chat are deleted. Clients drop the peer and all of it. |
| `{"t":"promote","peer":"p3"}` | `{"t":"peer","peer":Peer}` | Make someone else a host, so the session carries on if you leave. They keep it across reconnects. |
| `{"t":"demote","peer":"p3"}` | `{"t":"peer","peer":Peer}` | Take a host's controls away. Only the owner (the host who started it, with the `hostToken`; `Peer.owner`) may, and the owner cannot be demoted. |
| `{"t":"end"}` | `{"t":"session.end"}`, then every socket closes with 4001 | End the session for everyone, as `DELETE` does. Any host may. |
| `{"t":"session.set","locked":true}` | `{"t":"session.settings","locked":true,"passcode":true}` | Lock the session: newcomers are refused (4004), but anyone who has been in before can still come back. `false` unlocks. |

A host cannot be kicked or banned (demote them first). Hosts and the
`hostToken` need not be the same person: a session lasts until someone ends
it, or 24 hours after the last person leaves, so the starter can promote
another mapper and go. Clients that end the session when their user leaves
should offer to hand it over instead. A banned person who comes back with a
new `key` is a newcomer: lock the session to stop that.

### Server messages

- `{"t":"error","code":"too_big"|"bad_message"|"forbidden"|"limit"|"rate_limited"|"passcode","message":"…"}`
  for a refused frame; the connection stays open, except `passcode` (the
  socket is closing).
- `{"t":"session.end"}` when the host ends the session; the server then
  closes every socket with code 4001.

Close codes: 4000 bad first frame, or no hello in time; 4001 ended or expired; 4002 removed by
the host (do not reconnect); 4003 passcode missing or wrong (ask for it and
reconnect); 4004 session locked; 4005 session full; 4008 sending too fast.

## Joining through Remote Control

Editors join from a web page the same way "Edit in JOSM" links work: a
request to the JOSM Remote Control port on the mapper's own machine.

```
GET http://127.0.0.1:8111/join_live_session?url=<session link, URL-encoded>
```

- `url` is the `https://…/s/<id>` link. As with `import`, it runs to the end
  of the query, so it may also be sent unencoded as the last parameter.
- Any web page can send this, and joining shares the mapper's pointer, view
  and unsaved edits with a server, so the editor must ask first (in
  osm-gpui it is the `join_live_session` permission, off by default).
- An editor already in a session leaves it and joins the new one.
- `/version` lists `join_live_session` among the commands, so a page can
  tell whether the running editor supports it.

The web viewer's "Join in my editor" button sends this request. It is
shown only on desktops: phones and tablets have no editor listening there.

## Writing a client

[CLIENTS.md](CLIENTS.md) is the checklist of what a client should and may
support, with a column per client for tracking parity. What follows is a
walk-through of the basics.

The osm-gpui client is
[`src/live_session.rs`](https://github.com/iandees/osm-gpui/blob/main/src/live_session.rs) (protocol and edit features)
and [`src/live_session_ui.rs`](https://github.com/iandees/osm-gpui/blob/main/src/live_session_ui.rs) (the app side); the JOSM one is
[josm-live-session](https://github.com/iandees/josm-live-session). A client needs to (in JOSM terms):

1. `POST /api/sessions` to start one (or take a pasted `/s/<id>` link to
   join), open the socket, and send `hello` with a `key` it keeps for the
   session.
2. Register a Remote Control handler for `join_live_session` (see "Joining
   through Remote Control" above) with `RemoteControl.addRequestHandler`,
   with its own permission that asks the user, so the viewer's "Join in my
   editor" button works with JOSM too.
3. Listen for `DataSet` changes and, throttled to a few a second, turn the
   layer's modified/new/deleted primitives into `EditFeature`s, then send
   the difference from what it last sent as `edits.patch`.
4. Send `cursor` from the map's mouse-motion listener and `view` when the
   map view settles.
5. Draw the other peers' cursors, edit features, drawings, shared
   locations and photo pins (open the photo on click) in a `Layer` of
   its own, never in the
   `OsmDataLayer`.
