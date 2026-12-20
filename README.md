# osm-live

The relay server and web viewer for OpenStreetMap **live sessions**: other
people can watch a mapper's pointer, unuploaded edits, chat and sketches in
real time, like a shared whiteboard for mapathons. It runs as a Cloudflare
Worker at [live.mapki.com](https://live.mapki.com).

Editors that speak it:
[osm-gpui](https://github.com/iandees/osm-gpui) (built in) and JOSM (the
[josm-live-session](https://github.com/iandees/josm-live-session) plugin).
New sessions are private (a passcode is made for them), and the host can kick,
ban and lock; see "Private sessions" and "Host controls" in the protocol.
Anyone else watches, chats, sketches and shares their phone's location from
the web viewer at `/s/<session id>`.

The wire protocol is in [PROTOCOL.md](PROTOCOL.md), and what a client should
support is in [CLIENTS.md](CLIENTS.md).

- `src/index.ts`: Hono app, the HTTP API under `/api/*`.
- `src/session.ts`: `LiveSession`, one Durable Object per session
  (`getByName(sessionId)`), WebSocket Hibernation API, SQLite storage.
- `src/protocol.ts`: wire types, limits, and validation of every frame.
- `public/`: static assets. `index.html` is the landing page at `/`;
  `viewer.html` (with `app.js`, `app.css`, MapLibre GL from unpkg) is the web
  viewer, which the Worker serves for `/s/<id>` (`run_worker_first` covers
  `/api/*` and `/s/*`).

## Storage

Per session, in the Durable Object's SQLite: `meta` (id, title, createdAt,
SHA-256 of the host token), `peers` (SHA-256 of each client's key → public id
`p1`, `p2`…, name, colour, client, editor, host, osmUser), `edits` (one row
per peer and element key), `drawings`, `chat` (latest 500; the latest 200
go in `welcome`) and `photos` (records; the images and thumbnails are in R2
at `<session id>/<photo id>` and `<session id>/<photo id>.t`). Cursors, views and shared device locations live only in
each socket's attachment, so they survive hibernation and go when the socket
does; selections are in memory only.

A DO alarm deletes everything 24 hours after the last socket goes away. Ending
a session (`DELETE`) deletes everything at once but keeps a tombstone (id,
title, `ended`) so `GET` answers `ended: true` instead of 404 until the alarm
removes it a day later.

## Develop

    npm install
    npm test            # vitest in workerd (@cloudflare/vitest-plugin)
    npm run typecheck
    npm run dev         # http://localhost:8787

`npm run dev` passes `--infer-origin-from-routes=false`: without it, the
`live.mapki.com` route makes local sessions hand out `live.mapki.com` links.
Point osm-gpui at the local server with
`OSM_GPUI_LIVE_SERVER=http://127.0.0.1:8787`.

Deploy with `npx wrangler deploy` (served at `live.mapki.com`).

Then start a session and open the viewer:

    curl -s -X POST localhost:8787/api/sessions -d '{"title":"test"}'
    open http://localhost:8787/s/<id>

`npm run typecheck` regenerates `worker-configuration.d.ts` (git-ignored)
with `wrangler types` first.

## Deploy

    npx wrangler deploy

Photos go in the R2 bucket `osm-live-photos` (binding `PHOTOS`), which has
to exist before the first deploy. The app deletes photos after 7 days and
with their session; a lifecycle rule on the bucket catches anything it
misses:

    npx wrangler r2 bucket create osm-live-photos
    npx wrangler r2 bucket lifecycle add osm-live-photos expire-photos --expire-days 8 --force

No secrets are needed. The Worker is served at its
`workers.dev` URL until a custom domain is added to `wrangler.jsonc`
(`"routes": [{ "pattern": "live.example.org", "custom_domain": true }]`).
`viewUrl` and `wsUrl` are built from the request's origin, so they follow
whatever host the client used.
