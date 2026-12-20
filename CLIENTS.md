# Client feature checklist

What a live-session client (an editor like osm-gpui or JOSM, or the web
viewer) should and may support. [PROTOCOL.md](PROTOCOL.md) says how each
thing works on the wire; this file says which things a client is expected to
have, so editors can be kept at parity.

- **MUST**: the client is not a fair citizen of a session without it.
- **SHOULD**: expected; skip it only with a reason.
- **MAY**: nice to have, or only makes sense on some platforms.

The last four columns are for tracking: **Web** is the viewer in this repo
(`public/`). Fill in **gpui** and **JOSM** as they land: `✓` done, `~`
partial (say how in Notes), blank not yet, `n/a` doesn't apply.
Update this file in the same change that adds a feature to the protocol or
the web viewer.

## Connecting

| | Feature | Level | Web | gpui | JOSM | Notes |
|---|---|---|---|---|---|---|
| ☐ | `hello` first, with a per-session `key` generated once and kept for reconnects | MUST | ✓ | ✓ | ✓ | Same key = same identity, colour and stored edits |
| ☐ | Reconnect with backoff after a dropped socket; send `ping` about every 25 s | MUST | ✓ | ~ | ✓ | Re-send state (edits, view, shared location) after `welcome`; osm-gpui: `view` and `select` are not re-sent after a reconnect |
| ☐ | Keep the `key`, and the `hostToken` and passcode you were given, across restarts: the starter comes back as host, and nobody returns as a stranger beside an offline copy of themselves | SHOULD | ✓ | ~ |  | osm-gpui keeps the key 3 days; confirm hostToken and passcode |
| ☐ | Build the whole view from `welcome` (peers, edits, drawings, chat, cursors, views, selections, locations, photos) | MUST | ✓ | ✓ | ✓ |  |
| ☐ | Treat close codes correctly: 4001 ended; **4002 removed, 4004 locked, 4005 full, 4008 too fast: stop, do not reconnect**; 4003 ask for the passcode; 4000 and others reconnect | MUST | ✓ | ✓ | ✓ | Tell the user why |
| ☐ | Show connection state (connecting / live / offline) | SHOULD | ✓ | ✓ | ✓ |  |
| ☐ | Stop retrying once the session is gone: a 404 on the WebSocket upgrade (or `GET /api/sessions/:id` 404 / `ended`) | SHOULD | ✓ | ✓ | ✓ |  |
| ☐ | Show `error` frames to the user (`rate_limited`, `forbidden`, `limit`, …) without disconnecting | SHOULD | ✓ | ✓ | ~ | JOSM: shown as text under the session link in the panel; no toast |

## Starting and joining

| | Feature | Level | Web | gpui | JOSM | Notes |
|---|---|---|---|---|---|---|
| ☐ | Start a session (`POST /api/sessions`), keep `hostToken`, show the `viewUrl` | MUST | n/a | ✓ | ✓ | The web viewer only joins |
| ☐ | Join from a pasted `/s/<id>` link | MUST | ✓ | ✓ | ✓ |  |
| ☐ | Read the passcode from the link's `#p=` fragment and send it in `hello`; never log it | MUST | ✓ | ✓ | ✓ | Sessions are private by default |
| ☐ | Prompt for the passcode on close 4003, say when it was wrong, then reconnect | MUST | ✓ | ✓ | ✓ |  |
| ☐ | Handle sessions with no passcode (`private: false`) | MUST | ✓ | ✓ | ✓ |  |
| ☐ | Join through Remote Control (`join_live_session`), asking the user first | SHOULD | n/a | ✓ | ✓ | Ask first (a permission prompt or confirmation); see PROTOCOL.md |
| ☐ | Read `#host=<hostToken>` from a `hostUrl` to join as the host | MAY | ✓ | ✓ |  | JOSM starts its own sessions and never reads a host token from a pasted link |
| ☐ | Name and colour: pick, change (`rename`), remember across sessions | SHOULD | ✓ | ~ | ~ | osm-gpui: no colour pick before joining; no default name or colour carried to new sessions; JOSM: name from a pref, the OSM user or the OS user, sent only in hello; no rename after hello, no colour picker |
| ☐ | Leave a session without ending it | MUST | ✓ | ✓ | ✓ |  |

## Sharing the session

| | Feature | Level | Web | gpui | JOSM | Notes |
|---|---|---|---|---|---|---|
| ☐ | Copy the link, with the passcode in `#p=` | MUST | ✓ | ✓ | ✓ |  |
| ☐ | Show the passcode (masked, reveal, copy) | SHOULD | ✓ | ✓ | ~ | The server never sends it; keep what you were given; no mask, no copy button; JOSM built, unit-tested, not yet run in JOSM: Share has a masked field with Show and Copy; the panel still shows it in plain text |
| ☐ | Choose whether the link includes the passcode | MAY | ✓ |  | ~ | JOSM built, unit-tested, not yet run in JOSM: checkbox in Share |
| ☐ | Show a QR code of the link, so phones can join quickly | SHOULD | ✓ |  | ~ | Web: `public/qr.js`, no dependencies; JOSM built, unit-tested, not yet run in JOSM: Tools > Live Session > Share; checked with OpenCV and zxing-cpp |
| ☐ | Pick a title and a private (default) or open session when starting | MAY | n/a |  |  | `title`, `private: false`; osm-gpui always starts private with no title; JOSM: title fixed to "<name>'s JOSM session", always private |

## Presence

| | Feature | Level | Web | gpui | JOSM | Notes |
|---|---|---|---|---|---|---|
| ☐ | Send `cursor` (at most ~15/s; `null` when it leaves the map) | MUST | ✓ | ✓ | ✓ |  |
| ☐ | Send `view` when the map settles (at most ~4/s) | MUST | ✓ | ✓ | ✓ |  |
| ☐ | Draw others' cursors, labelled with name and colour | MUST | ✓ | ✓ | ✓ | Watchers differ from editors |
| ☐ | People list: online / offline, "You", Host tag | MUST | ✓ | ✓ | ✓ | Offline peers keep their edits |
| ☐ | People list detail: client, edit count | SHOULD | ✓ |  |  | osm-gpui: client and edit count are not shown |
| ☐ | Follow someone's view, and stop | SHOULD | ✓ | ✓ | ✓ |  |
| ☐ | Fit the map to the session on joining (watchers); editors offer it instead | MAY | ✓ |  | ~ | Editors should offer (a button) rather than jump the mapper's map away from their own work; JOSM built, unit-tested, not yet run in JOSM: zooms to others' views, else their edits, else their pointers |
| ☐ | Send and show `select` (what an editor has selected) | MAY | ✓ | ~ | ~ | osm-gpui sends it; others' selections are not drawn; JOSM built, unit-tested, not yet run in JOSM: others' selections outlined in their colour; only positive (real) ids resolve |
| ☐ | Show a toast when someone joins or goes offline | MAY | ✓ |  |  |  |

## Edits (editors)

| | Feature | Level | Web | gpui | JOSM | Notes |
|---|---|---|---|---|---|---|
| ☐ | Publish unuploaded changes as edit features: `edits.reset` on connect and after upload, `edits.patch` for differences, throttled to a few a second | MUST | n/a | ~ | ✓ | Never send more than 20,000 features; osm-gpui: the 20,000-feature cap is not enforced on the client |
| ☐ | Announce an upload with `uploaded` (then `edits.reset`) | MUST | n/a | ✓ | ~ | its upload hook could send `uploaded`; JOSM built, unit-tested, not yet run in JOSM: upload hook sends `uploaded` once the shared edit set shrinks |
| ☐ | Draw others' edits (created / modified / deleted) in the peer's colour, **never in the OSM data layer** | MUST | ✓ | ✓ | ✓ | A layer of its own |
| ☐ | Inspect an edit (tags, status) on click | SHOULD | ✓ |  |  |  |
| ☐ | Set `editor: true` only for a real mapping editor | MUST | ✓ | ✓ | ✓ | Watchers are `false` |

## Chat

| | Feature | Level | Web | gpui | JOSM | Notes |
|---|---|---|---|---|---|---|
| ☐ | Send and show chat, as plain text, never HTML | MUST | ✓ | ✓ | ✓ | 1–1000 chars; no `at` (chat is not pinned to the map) |
| ☐ | Show `uploaded` messages as system lines | SHOULD | ✓ | ✓ | ✓ |  |
| ☐ | Unread badge when the chat is hidden | MAY | ✓ | ✓ |  |  |
| ☐ | Stay under the chat rate limit (burst 5, then one every 2 s) and say so when over | SHOULD |  | ✓ | ✓ |  |

## Drawing

| | Feature | Level | Web | gpui | JOSM | Notes |
|---|---|---|---|---|---|---|
| ☐ | Show others' strokes, arrows and pins | MUST | ✓ | ✓ | ✓ | Pins (with labels) are how to point at a place |
| ☐ | Draw strokes, arrows and pins; undo; clear your own | SHOULD | ✓ | ~ | ~ | osm-gpui: no undo; Erase removes a single sketch or pin; JOSM built, unit-tested, not yet run in JOSM: drag = line, Shift+drag = arrow, click = pin; Undo and Clear in the panel |
| ☐ | Remove your own drawings; hosts remove any, or clear all | SHOULD | ✓ | ✓ | ~ | JOSM built, unit-tested, not yet run in JOSM: right-click a sketch; hosts get "Clear everyone's sketches" |

## Location and photos (phones in the field)

| | Feature | Level | Web | gpui | JOSM | Notes |
|---|---|---|---|---|---|---|
| ☐ | Show others' shared device locations, and clear them when the peer goes offline | SHOULD | ✓ | ✓ | ✓ |  |
| ☐ | Share your own location, only on an explicit tap, at most one update every ~2 s | MAY | ✓ | n/a | n/a | Needs a device with GPS and a secure context; desktop editor, no GPS; desktop editor, no GPS |
| ☐ | Show photo pins and open the photo on click | SHOULD | ✓ | ✓ | ✓ | `welcome.photos`, `photo.add`, `photo.remove` |
| ☐ | Post photos (camera first on phones, re-encode to drop EXIF/GPS, send a thumbnail) | MAY | ✓ |  | n/a | Web only in practice; osm-gpui could upload a file but there is little reason on a desktop; web only in practice |
| ☐ | Remove your own photos; hosts remove any | SHOULD | ✓ | ✓ | ~ | Photos expire after 7 days; JOSM built, unit-tested, not yet run in JOSM: right-click a camera marker |

## Host and safety controls

| | Feature | Level | Web | gpui | JOSM | Notes |
|---|---|---|---|---|---|---|
| ☐ | Know whether you are a host or the owner (`Peer.host`, `Peer.owner`) and show host-only controls only then | MUST | ✓ | ✓ | ✓ |  |
| ☐ | Kick someone (`kick`); ban someone (`ban`, with confirmation) | SHOULD | ✓ | ✓ | ✓ |  |
| ☐ | On `peer.banned`, drop that peer and everything of theirs (edits, drawings, photos, chat, cursor, location) | MUST | ✓ | ✓ | ✓ | Even clients without host UI receive it |
| ☐ | Lock and unlock the session (`session.set`), and react to `session.settings` | SHOULD | ✓ | ✓ | ✓ |  |
| ☐ | Make another person a host (`promote`); the owner can remove one (`demote`) | SHOULD | ✓ | ✓ | ✓ |  |
| ☐ | **When the starter leaves the session (the Leave action), offer to hand it over (`promote` someone, then leave) instead of ending it for everyone** | MUST | ✓ | ✓ | ✓ | A host with no one else online may just end it |
| ☐ | When the starter quits the editor, offer the same hand-over | SHOULD | n/a |  |  | JOSM: plugins have no exit hook, so quitting leaves the session open (24 h) |
| ☐ | End the session: owner with `DELETE`, any host with `{"t":"end"}`, after a confirmation | MUST | ✓ | ~ | ✓ | osm-gpui: a host alone leaving ends the session with no confirmation |

## Everywhere

| | Feature | Level | Web | gpui | JOSM | Notes |
|---|---|---|---|---|---|---|
| ☐ | Throttle outgoing messages to the documented rates, so the server never has to drop them (presence 40/s, chat 0.5/s, others 20/s) | MUST | ~ | ✓ | ✓ | Web throttles cursor and view; chat relies on the server's `rate_limited` error. Dropping a flood ends in close 4008 |
| ☐ | Treat everything from other people (names, chat, captions, tags, labels) as text; escape or never interpret it | MUST | ✓ | ✓ | ✓ | JOSM: Swing labels read a string starting with `<html>` as HTML; names, client strings and captions must be escaped |
| ☐ | Never log or show the `hostToken`, as with the passcode fragment | MUST | ✓ |  |  |  |
| ☐ | Typing in the session UI (chat, passcode, labels, name) must not trigger the editor's keyboard shortcuts | SHOULD | ✓ |  |  | osm-gpui had this bug; confirm fixed. JOSM will hit it too |
| ☐ | Nothing from a session is ever written to the user's OSM data or uploaded to OSM | MUST | ✓ | ✓ | ✓ |  |
| ☐ | Ask before joining a session someone else asked you to join | MUST | n/a | ✓ | ✓ | Joining shares pointer, view and unsaved edits |
| ☐ | Tell the user what is shared while they are in a session | SHOULD |  |  | ~ | osm-gpui: only in the user guide, not in the app; JOSM: said in the Join dialog and the Remote Control confirmation, not in the panel while joined |
