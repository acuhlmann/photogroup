# AGENTS.md -- AI Navigation Guide for PhotoGroup

This file helps AI coding agents quickly understand and navigate the PhotoGroup codebase.

## What This Project Is

P2P photo sharing web app. Users create rooms, drop photos, and share them directly browser-to-browser via WebTorrent/WebRTC. Server coordinates room state and magnet links but photos transfer peer-to-peer when possible.

## Key Decisions

- **ES Modules throughout** -- both server and UI use `import/export`, no CommonJS
- **No database** -- rooms live in memory; `server/RoomStore.js` writes the room
  list (ids, photo metadata, magnets, settings) to `server/data/rooms.json` so a
  restart does not empty a room. Peers, connections, photo *owners* and server
  copies are live and are not saved. Photos themselves stay on the peers.
- **WebTorrent for P2P** -- not a custom WebRTC solution; uses BitTorrent protocol over WebRTC
- **SSE not WebSocket for updates** -- real-time room updates use Server-Sent Events, not socket.io
- **Vite, not CRA** -- migrated from create-react-app to Vite
- **Wake proxy + auto-stop** -- public DNS hits Cloud Run (`wake-proxy/`); GCE VM starts on demand and idle-stops; ephemeral IP (no static IP) for ~$0 idle cost. The VM `main` is in `us-central1-a`.

## Entry Points

| What | File | Notes |
|------|------|-------|
| Server start | `server/app.js` | Creates Express app, initializes all services, listens on :8081 |
| UI start | `ui/src/index.js` | React 19 createRoot, renders `<App />` |
| Build config | `ui/vite.config.mjs` | Dev server :3000, proxies /api to :8081, Node.js polyfills |
| Wake proxy | `wake-proxy/src/index.js` | Cloud Run ingress: start VM, cold-start page, HTTP/WS proxy |
| Tests (all) | `package.json` → `test` script | Runs `test-all.js` which parallelizes server + UI tests |
| CI/CD | `.github/workflows/test.yml` + `deploy.yml` | Test on push, deploy on success |

## Server Architecture

All server modules are classes instantiated in `app.js`. They receive the Express `app` and register their own routes/middleware.

```
app.js
 ├── ServerSetup(app)     -- middleware: compression, CORS, security headers, static files
 ├── IceServers(app)      -- GET /api/__rtcConfig__ (Twilio STUN/TURN)
 ├── Tracker(server)      -- WebSocket BitTorrent tracker on :9000
 └── Rooms(app, iceServers, tracker)
      ├── Peers           -- peer tracking, IP geolocation via IpTranslator
      ├── ServerPeer      -- server-side WebTorrent client (one per room)
      └── Topology        -- analyzes connection types (direct/relay/NAT)
```

### Production ingress (wake proxy)

```
Cloud Run photogroup-wake (wake-proxy/)
  → GCE start/stop + HTTPS proxy
  → VM nginx (:443) → Docker photogroup-app (:8081/:9000)
                     → Docker hackersbot (:18080)
VM timer photogroup-idle-stop → stop instance after nginx idle
```

Deploy: `./deploy-wake-proxy.sh` then point DNS at Cloud Run; release static IP with `./release-static-ip.sh`. See `DEPLOYMENT.md`.

### API Pattern

All routes are registered in `Rooms.js`. Pattern: `POST /api/rooms/` (create), `GET/POST /api/rooms/:id` (get/join), sub-resources for photos, connections, updates (SSE).

Shared photo details (title, description, rating, keywords and location anyone in the room can edit) go through `PUT /api/rooms/:id/photos/details`, validated in `server/PhotoDetails.js` and gated on the caller's session token; the generic `PUT /api/rooms/:id/photos/` ignores `details`. In the UI they live on `tile.details` and override the file's embedded XMP (`groupPhotoMetadata.js`). Saving a photo writes them into the file's own metadata (`gallery/metadata/embed/`: XMP for JPEG/PNG/WebP/HEIC/AVIF, iTunes tags for MP4/MOV/M4A, ID3 for MP3, Vorbis comments for FLAC and Ogg Vorbis/Opus (repaged with fresh CRCs), XMP application extension for GIF, LIST/INFO plus an `id3 ` chunk for WAV, Matroska `Tags` for MKV/WebM: rewritten in place before the first Cluster when Void padding allows, else appended with the SeekHead and Segment size patched); other formats download unchanged. "Download room" in the gallery toolbar (`gallery/saveRoom.js`, `client-zip`) saves every photo that is here in full the same way, one zip for the room, leaving out the ones this person already has (`gallery/alreadyHave.js`): photos shared or saved from this browser, or found in a folder they pick (`gallery/findOnDevice.js`; only files whose size matches a room photo are read). These are matched by a fingerprint each upload carries (`gallery/fingerprint.js`: size plus SHA-256 of the start, middle and end; none for encrypted shares). The fingerprints a browser has are kept in `localStorage`, and tiles say "You shared this", "You saved this" or "On this device". The toolbar menu can still download all. Missing fields are prompted for in the detail panel, and gallery tiles edit the title, description, rating and keywords in place (`metadata/InlineText.js`, `StarPicker`, `KeywordEditor`).

Location comes from EXIF/XMP GPS, HEIC Exif items and video `udta`/`meta` boxes (`metadata/geo.js`, `embed/heif.js`, `embed/mp4.js`) and shows as a map card (`metadata/LocationCard.js`) using OpenStreetMap tiles and Nominatim reverse geocoding (cached, one lookup per second), with Google Maps, Amap and OSM links. GPS fields present but blank (Android zeroes them when a browser picks a photo without location access) become `x-Location status: 'blank'` and show a "Location removed before upload" note instead of NaN rows. Android blanks it on every browser pick, its own Files app included (tested on a phone). Only two routes get originals through: a file manager with all-files access, such as Material Files, picked as an app from ☰ in the picker, or a zip made by one, since Android never blanks a zip. So on Android only (`header/androidUpload.js`), the file input also accepts zips, which `header/unzipMedia.js` unpacks in the browser (stored and deflated entries, Zip64, via `DecompressionStream`). The gallery also shows a dismissible note with those steps (`gallery/KeepOriginalsNote.js`). Keep `audio/*` in the input's `accept`, since image/video-only makes Chrome open the photo picker, which can't reach Material Files. Don't open the picker with `showOpenFilePicker` either: in that mode Android's picker lists no apps, so Material Files disappears. Files picked on Android that still show Android's blanking (`metadata/strippedLocation.js`: EXIF GPS latitude/longitude zeroed down to 0/0 denominators, or an MP4 location box with its type wiped) are held back in `Uploader.js` with the same steps, or shared without location if the person asks. On an iPhone or iPad (`header/iphoneUpload.js`), keep `image/*` unnarrowed and never list `image/heic`: since WebKit 0f76043f (2024) that makes Safari hand over HEIC originals, while single image types make it convert to JPEG and `image/heic` makes Safari 17 turn JPEGs into HEIC. Safari still removes the location unless the person turns it on under Options in the photo picker, and still makes clips from the photo library smaller (only Files picks are originals); the same note says both. `gallery/metadata/iphonePick.js` logs what each picked file really is (format, size, camera, codec, location) and holds back iPhone-made photos and clips with no location in a "No location" dialog. Every way of adding files goes through `Uploader.receive`: Share, drops on the gallery, and photos shared from other apps, the last two via the `filesSelected` event. Shares from other apps land in the room used last (`share/shareTarget.js`). People can set or change a location (`metadata/LocationEditor.js`: Nominatim place search, device position, or dragging a `TileMap` under the pin) or hide the file's with `location: null`; saving writes it as XMP `exif:GPS*`, fills JPEG EXIF GPS fields in place when they exist (`embed/exifGps.js`), and as `©xyz` in MP4/MOV.

The gallery toolbar (`gallery/GalleryToolbar.js`) sorts and filters tiles through `gallery/arrangeTiles.js` (rating, date taken, place grouped by town and country, text search over titles, descriptions, keywords and places) and switches to `gallery/RoomMap.js`, which pins every located photo on one map; the viewer pages through the tiles the current view shows.

### Removing photos (`gallery/SelectionBar.js`, `server/Rooms.js`)

Remove takes a photo out of the room for everyone (the phones' own saved copies stay). One photo: its Remove button, no question asked. Several: every mode can select photos (Photographer: row boxes; simple: "Select" above the squares; geek: "Select photos" in the room menu, `gallery/SelectPhotos.js`), with "Select all N" and a bottom bar with Save N and Remove N; Remove N asks once, then sends `POST /api/rooms/:id/photos/remove` (`infoHashes`, session-gated). "Remove all photos" in the room menu is only for the browser that started the room: `createRoom` sends a random `creatorKey` (`roomCreator.js`, localStorage `photogroup.creatorKeys`), the server keeps only its SHA-256 (`creatorKeyHash`, saved in rooms.json), join answers `creator: true` when the key matches, and `POST /api/rooms/:id/clear` needs the key in `X-Creator-Key`. The room then gets a `room` event `cleared` (`"Ana removed all photos from the room."`). Rooms started before this have no creator.

### Problem reports (`ui/src/share/report/`, `server/ProblemReports.js`)

"Send a problem report" is in the room menu in every mode and a link at the end of both front pages (no room menu there). `buildReport.js` puts together what the person wrote, this device (user agent, screen, connection), the app log (`appLog.js`: js-logger lines from the Settings log handler, plus uncaught errors, newest 1500) and, in a room, geek mode's `buildExport` (packet log only while the map runs, via `master.geekTimeline`). No address after `#`, so never a private room key; in a private room every file, person and room name is replaced with "(not included)". It is cut to 1.8 MB, oldest lines first. `sendReport.js` posts it as `text/plain` (the app-wide JSON parser stops at 100 kB) to `POST /api/reports`, which checks `kind: 'problem-report'`, allows 6 per address per hour, and writes `data/reports/<time>_<ID>.json` (30 days, 500 at most) and answers `{ id }`, shown to the person. "Save as a file" downloads the same JSON when the server does not answer. `./get-reports.sh [ID]` copies reports off the VM. Geek mode's drawer keeps its own one-tap log export.

### Nearby pairing (`ui/src/share/nearby/`)

Extra ways to hand the room link to phones nearby; photos still go over WebRTC. Invite (`InviteCode.js` → `NearbyInvite.js`) can play the room code as sound (`soundModem.js`, ggwave, about 10 bytes per second, audible or near-ultrasound) and, on Chrome for Android only, write the link to an NFC tag (`nfcTag.js`). "Scan to join" can listen for the sound instead of using the camera (`SoundListen.js`). The sound carries `pg1:<room>[#<key>]` (`roomCode.js`). `pairingLog.js` keeps how codes moved, and geek mode logs them as `pair` lines. Web Bluetooth, vibration, torch light and magnetic channels were judged not usable from a browser; do not send photo pieces over sound (far too slow next to WebRTC).

**Photo by camera** (screen to camera, no network): a photo's viewer has "Send by camera" (`LightSend.js`, also in simple mode's viewer), which shows the photo's torrent bytes (`master.findPhotoBytes`) as a stream of QR codes; the room menu and the front page have "Get photos by camera" (`LightReceive.js`). Frames are `lightFrames.js` (20-byte header + one block) over a Luby transform fountain code (`fountain.js`: frame number alone picks the blocks; files under 64 blocks go block by block first, larger ones mixed from the start; expect 14-30% more codes than blocks, `framesNeeded`). ZXing (`zxing-wasm`, `qrCodec.js`) writes and reads the codes; its wasm files are bundled with `?url`, not fetched from a CDN. Speed levels are in `lightSpeed.js` (3, 10 and 36 kB/s when no code is lost); transfers start at "Slow and sure", because the 900-byte Normal codes are too dense for a handheld camera (blur, autofocus, glare). Codes are written at ZXing error correction M and read with `tryHarder`/`tryRotate`/`tryDownscale` (`qrCodec.js`). A stream's name is stable for the same photo (`lightSendId`), and the receiver is kept by the page (`getSharedLightReceiver`), so closing either dialog or a camera restart never throws away blocks already read — a second try carries on; the receiver also restarts a dead camera track itself and, when codes stop, says how many it has read and what to change. Senders loop the codes until closed and retry a failed code instead of stopping. A received photo goes in through `TorrentMaster.acceptNearbyPhoto` → `ServerFallback.deliverNearby`: same path as a server copy (fingerprint check, image cache, `fromServerCopy`) plus `fromLight`. E2E (`photo-by-camera.spec.js`) feeds Chromium's fake camera a Y4M video of the codes.

**Direct link** (two phones, no server): it is a fallback, not a menu item. While the server does not answer, a bar under the header (`ServerAwayBar.js`) says so and has "Connect to a phone near you" (`DirectLinkDialog.js`); the room menu has it only in geek mode while the server answers. Both phones open it; each shows a QR code and reads the other's with `cameraCodes.js`. The first code is a WebRTC offer, the second its answer (`linkCode.js`: only the ICE keys, the DTLS fingerprint and up to 6 UDP host/srflx addresses, about 90 bytes; the reader makes the SDP text again; a 16-bit mark of the room stops a link between two rooms). `directConnect.js` makes the connection with one negotiated data channel, STUN at most (never TURN), and does not wait for a STUN server that does not answer. `nearbyLinks.js` (on `master.nearbyLinks`) runs the exchange: both phones start with an offer, a phone that reads an offer shows an answer and keeps its own offer alive (so reading in either order works), and an answer that a browser gave up on is made again. The code is made only after the camera runs, because browsers give a page its real local address (not an mDNS name) only while it captures. Over the open link (`directLink.js`) each phone says which room photos it lacks (`master.missingPhotoIds`) and the other sends those it has, 16 KiB messages with backpressure, 256 MB per file at most; they go in through `acceptNearbyPhoto(…, { via: 'direct' })` (`fromDirect`). Before that each phone tells what its room lists (`photo` messages: the description and small picture of each photo, from `offlineRoom.descriptions()`), so a photo that was added with no server joins the room on the other phone (`offlineRoom.learn`). The link stays open after the dialog closes and ends with the page. Geek mode logs `pair` lines for the codes, the path and each photo. `preload.js` fetches the QR reader/writer and the sound modem a few seconds after a room opens (not with "Data saver"), since nothing can load once the server is gone. Do not use the browser's "offline" switch in tests: it stops WebRTC too (`direct-link.spec.js` blocks `/api` and draws the codes on a canvas camera).

**Room with no server** (`offlineRoom.js`, on `master.offlineRoom`): the app opens with no network because the service worker keeps it (`public/share-target-sw.js`: the page asks with a `keep-app` message and the list of a build's files, `app-files.json`, which a plugin in `vite.config.mjs` writes; the page is network first with the kept one after 1 s or a 5xx, built `/assets/` are cache first; `/api` is never kept; a development server keeps nothing). `RoomsService.joinRoom`/`createRoom` return `offlineRoom.openOffline()` when the server was not reached (`serverNotReached`: fetch failed, or 502/503/504, which is also what the wake proxy answers while the VM starts): the room opens from the copy that `offlineRoom` keeps in IndexedDB `room-snapshots` (the photos as the server describes them, and the settings), or empty when it is new. `share` and `sharePoster` hold what the server did not get; the next join that the server answers gives it the held photos first (`reconcile`, the server recreates a room it does not know), and a private room that started offline is made private then. `offlineRoom.away` (event `serverAway`) is true from the first request that did not reach the server, an `offline` event or a broken news stream whose probe fails; a probe every 15 s and the `online` event join again. Tests: `offline-room.spec.js` blocks `/api` from the start. To try the kept app with the network off: `npx vite build && npx vite preview` (port 4173, proxies `/api`).

**Photos by camera, small pictures first** (`lightBundle.js`, `LightSendMany.js`): "Send photos by camera" is on the front page (`NearbyFront.js`, any files, no room) and in the room menu (the room's photos that are on this phone). More than one photo goes in two steps over the same code stream: a "sheet" (name, size and a JPEG of 160 px and 12 kB at most for each of up to 60 photos), then the receiver taps the photos it wants and shows one "pick" code, which the sender's front camera reads, then a "bundle" with the picked photos in full (64 MB at most together). The sender can also tap "Send all". One photo goes in full at once. `LightReceive` reads all three kinds (a single photo, a sheet, a bundle). With no room, or from another room, a received photo is saved on the phone; from the same room (the bundle carries the room mark and the photo's description) an unknown photo joins the room (`TorrentMaster.learnNearbyPhoto`). Sound is not used for pictures: a 15 kB small picture is over 10 minutes.

**Changes with no server** (`nearbyNotes.js`, on `master.nearbyNotes`): when the server is not reached (fetch fails, or 502/503/504), `saveDetails` and `saveMyName` keep the change (localStorage `photogroup.held.<room>`), show it on this device and say so (`HELD_TEXT`); it goes to the server on `sseReconnected`, `online`, room open and every 30 s. A refusal (4xx) is still an error. Until then phones nearby can get it as a note (`notes.js`: name, star rating, list of photos held; a few bytes each, marked with FNV hashes of room, peer and photo): over an open direct link at once, or as sound from the room menu's "Send small changes by sound" (shown while the server does not answer, and in geek mode; `NotesBySound.js`, frames of 64 bytes or less as `pg2:<base64url>`, `playText` takes a list). A phone that gets a note shows it (`peers`/`photos` update events) but only the author sends it to the server. The app has no emoji reactions: the star rating is the reaction. "Send by camera" says when a nearby phone already has the photo (`whoHas`).

### Where a save lands

By default the app picks the folder. Where the browser has a save dialog -- Chrome on
Android and Chrome, Edge and Brave on computers, checked by `canChooseFolder()` in
`gallery/replaceOriginal.js` -- `gallery/saveToChosenFolder.js` offers the person the
choice instead: "Choose where to save" for one photo, "Choose where each one goes" for a
batch. The batch is walked one photo per tap because the dialog takes one file and only
opens on a tap, and a web page cannot name a directory at all. On a phone the point is
aiming a keeper at `DCIM/Camera` rather than the Download album.

It is offered on the gallery tile and the full-screen viewer (`ContentTile.js`,
`PhotoViewer.js`), the keep-or-skip chooser's end screen (`gallery/ChooseToSave.js`), the
gallery toolbar (`Gallery.js`), simple mode's viewer (`simple/SimpleGrid.js`) and the room
zip's menu (`gallery/DownloadRoomButton.js`). It always reads "Choose where to save…" and
opens the dialog every time: the app never writes over a file on the device by itself, because
the original can hold a location or metadata the room's copy lacks. The zip asks for its folder
*before* building the archive: the browser opens the dialog only while the tap is fresh, and zipping
a room - reading and rewriting a photo at a time - outlasts that window, so asking afterwards is
refused. `saveRoom` then awaits its `save`, so a refused dialog or a failed write leaves the room's
photos unmarked.

### Presence and server copies (fallback when P2P fails)

Peers drop their SSE stream whenever a phone switches apps, so presence has
two grace periods (`server/Peers.js`). A stream that closes is gone after
10 s. A tab that goes to the background first sends an `away` beacon
(`POST /api/rooms/:id/peers/:peerId/away`, session token in the query), and
keeps its place and its photo ownership for 10 minutes. On resume,
`torrent/TrackerKick.js` reopens tracker sockets at once instead of waiting
out bittorrent-tracker's reconnect timer (10 s plus up to 5 min of jitter).
It also works around that library's pooled-socket bug, where a tracker that
joins a socket still connecting never announces. `util/ConnectionRecovery.js`
reports hide and resume events.

When P2P and TURN both fail, a temporary server copy is the last tier. It is
pinned **only when needed**:

- **Receiver** (`torrent/ServerFallback.js`): after a 10 s stall it calls
  `POST .../photos/blob/request`.
- **Holder** (`torrent/ServerPinning.js`, any device that has the whole
  photo): it uploads when the photo carries `serverCopyRequestedAt`, or on
  its way into the background if someone present still lacks the photo.
  When the room setting `keepCopies` is on (`PUT /api/rooms/:id/settings`,
  SSE event `room`), it uploads right after sharing.

Uploads are resumable chunks of 8 MB or less:
`PUT .../photos/blob?infoHash&offset&size`, with `X-Session-Id` and
`X-Session-Token` headers. A wrong offset gets 409 with `received`. One
uploader holds a 60 s lease.

`server/PhotoRelay.js` stores copies on disk under `os.tmpdir()`, wiped at
startup. Limits are 100 MB per file, 1 GB per room and 2 GB in total.
Larger files (long clips) still share, P2P only: `ServerPinning` skips them
and tells the sharer to keep the page open. The UI says so
(`CLIP_SIZE_NOTE` in `torrent/ServerCopyLimits.js`).

### Previews and clip posters

Every non-encrypted share carries a `Thumbnail <name>` file per original in
the same torrent (`torrent/ThumbnailExtractor.js`): EXIF or canvas thumbnails
for photos, album art for audio, and for video one frame grabbed in the
sender's browser (`util/videoFrame.js`: hidden `<video>` seeks 0.1 s in,
painted to a canvas, ~5-30 KB JPEG; no server transcoding). Receivers read it
with `gallery/tilePreview.js` (WebTorrent 3 files have `blob()`, not
`getBlobURL`) and show it as the loading preview, the `<video poster>`, the
simple-mode tile and the geek-map thumbnail.

After a refresh, a clip (the image cache holds images only) comes back from
the torrent metadata `TorrentAddition.storeTorrent` keeps in the `torrents`
IndexedDB (parsed with `parse-torrent`; the old `public/parsetorrent.js`
rejects WebTorrent 3's Uint8Array) and its pieces in `indexeddb-chunk-store`.
When those are gone, `ServerFallback` fetches the server copy after the stall
and the gallery plays that file (`fromServerCopy`, no torrent file). jsdom can't decode video, so
`setupTests.js` mocks `util/videoFrame`.

A copy is deleted when any of these happens:

- everyone in the room has the photo (unless `keepCopies` is on);
- 24 h have passed;
- the photo is deleted.

Copy state (`hasServerCopy`, `serverCopyReceived`/`Size`/`Uploader`,
`serverCopyRequestedAt`) is server-managed. The generic photo PUT ignores it,
along with `owners` and `peerId`. `torrent/RoomPhotos.js` mirrors it, with
owners, for the client logic outside React. nginx needs
`client_max_body_size 10m` for the chunks.

### Notifications and push

Two tiers, one switch (`photogroup.notify` in localStorage, off until the person
says yes):

- **In-page notice** (`ui/src/share/newPhotoNotices.js`): the SSE `photos` event,
  shown while the tab is merely in the background. Needs the page to still run.
- **Web push** (`server/PushService.js` + the `push` handler in
  `ui/public/share-target-sw.js`): arrives with the browser shut, because the
  browser's own push service holds the connection, not this app.

`ui/src/share/NotifyPrompt.js` is where the choice gets made: mounted in
`ShareCanvas` for every mode, it offers a notice as soon as a room is open, since
the usual plan is to leave for the camera rather than wait. One answer per
browser (`photogroup.notifyAsked`); the Settings switch is the way to change it
afterwards, and simple mode -- which has no Settings button -- gets its only
entry point from that prompt. `syncPush` (`ui/src/share/pushNotices.js`) re-leaves
the endpoint with the server on every room open: a `sessionId` is made fresh each
start and the server matches a message against it, so without this a phone
looking at the room is also sent a push about it.

Server side: `GET /api/__pushConfig__` hands out the VAPID public key (this route
lives on `PushService`, like `__rtcConfig__` on `IceServers`); `PUT` and
`DELETE /api/rooms/:id/push` in `Rooms.js` add and drop an endpoint for one room.
`POST /api/rooms/:id/photos/` calls `push.photosAdded()` with the number of photos
the room did not already list -- a re-share is not news. A burst of uploads becomes
one message (`BATCH_MS`), and two kinds of subscription are skipped: the session
that shared the photos, and any session with an open update stream, which notices
on its own. `deliver()` drops an endpoint the push service answers with 404/410;
anything else (429, 500) keeps it.

What to know before changing this:

- **An endpoint is a URL the server POSTs to, so it is an SSRF door.** `PUSH_HOSTS`
  is the list of push services browsers actually hand out (verified October 2026:
  `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.notify.windows.com`,
  `*.push.apple.com`), matched exactly or as a subdomain. This is what stops a
  hostile subscription from pointing the VM at `169.254.169.254` and its metadata.
  Endpoints are never sent to another peer and are only handed out per room.
- **Keys must be stable.** `vapid.json` is made on first start (mode 0600) and
  reloaded; `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` override it for a moved machine.
  A pair that fails the library's validation leaves `publicKey` null, which makes
  `__pushConfig__` answer null, which makes the page ask for nothing -- push is off
  and the rooms are unaffected. Same for a missing room or an unreadable
  `push.json`: push is a nicety that must never stop `app.js` from listening.
- **iOS only pushes an installed app.** A plain Safari tab cannot subscribe, so
  `enablePush` returns false and the in-page notice is all that phone gets. Say so
  in any copy that promises a message with the browser closed.
- **The VM sleeps.** With wake proxy auto-stop, nothing is sent while it is down --
  and a photo can only arrive over HTTP, which wakes it, so the trigger always has
  a live server. `MESSAGE_TTL_SECONDS` bounds a message that could not be delivered.
- **The payload says almost nothing.** Count and public room name only; a private
  room's sealed name never goes out, and its own key is not in the payload -- a tap
  opens `/?room=<id>` and `restoreRoomKey` reads the key from where the page already
  keeps it. Room delete and `DELETE /api/rooms` clear the subscriptions with it, and
  "Forget this device" unsubscribes the browser.

Tests: `server/tests/unit/PushService.test.js` (endpoint guard, batching, who is
skipped, restart, keys), `server/tests/api/push.test.js` (routes and the share
trigger), `ui/src/share/pushNotices.test.js`, `ui/src/share/NotifyPrompt.test.js`.

### Important: what survives a restart

Room *identity* and *content* are persisted; live presence is not. `Rooms.start()`
calls `restoreRooms()`, which reads ids, photo metadata (incl. `details`), magnet
links and `settings` back from `server/data/rooms.json` (`RoomStore.js`, atomic
write-then-rename, debounced, 30-day idle expiry). `reset()` (DELETE /api/rooms)
clears the file too.

Not persisted, on purpose:

- **peers and connections** -- nobody is connected until they knock again;
- **photo `owners`** -- a peer id from before the restart claims nothing, and
  each device re-declares what it holds on join (`fillMissingOwners`). Restored
  photos get an empty `owners` list, which the owner routes rely on;
- **server copies** (`hasServerCopy` and friends) -- `PhotoRelay` wipes its
  scratch directory at startup, so a restored room must not point at bytes that
  were deleted. Clients re-request a copy if they still need one.

`server/data/` is gitignored: it holds photo names and magnets, and since push the
VAPID key pair (`vapid.json`, mode 0600) and the push subscriptions
(`push.json`) too. `deploy-docker.sh`
and `docker-compose.yml` mount the `photogroup-data` volume at `/app/data`, so the
rooms outlive a redeploy as well as a restart; the `Dockerfile` creates that
directory before `USER nodejs`, because Docker fills an empty named volume from
the image's ownership and a path it has never seen comes back root-owned. The same
mount is what keeps push working across an idle stop: new keys every start would
invalidate every subscription the browser made against the old ones, and lost
subscriptions are exactly the people who are not here to re-make them.

On the client, the mirror rule is in `torrent/TorrentDeletion.js`
(`holdsRoomSnapshot`): a room that lists *no* photos is treated as a server that
has forgotten the room, never as proof that the photos were deleted, so joining a
freshly-restarted server no longer destroys the only copy of a clip on the device
that shared it. Genuine deletions still arrive as a `photos` `type:'delete'`
event. The browser is also asked for durable storage on room open
(`util/PersistentStorage.js`), since it evicts large video pieces first.

## UI Architecture

```
App.js (theme, layout)
 └── ShareCanvas.js (main container)
      ├── RoomsService.js    -- state management, API calls, SSE subscription
      ├── header/            -- Settings, Uploader, AddPeersView (QR codes)
      ├── gallery/           -- photo grid display
      ├── torrent/           -- TorrentMaster (WebTorrent browser client)
      ├── metadata/          -- EXIF/XMP extraction and display
      ├── topology/          -- network graph visualization (vis-react)
      └── security/          -- encryption features
```

### Room flow: one way to do each thing, in every mode

- **Room menu** (`header/RoomMenu.js`): the room's name at the top left, in
  every mode. It holds "Name the room", "Privacy" (`RoomPrivacy.js`, a
  controlled dialog) and "Leave the room". Nothing else leaves a room.
- **Invite**: `InviteCode.js` (QR plus "Send the link instead") is the only
  invite UI. Simple shows it in the page (`simple/SimpleRoomBar.js`); default
  and geek open it from the header's Invite button (`header/AddPeersView.js`,
  which also holds the front page's "Scan to join" camera dialog).
- **Add photos**: the header's "Add photos" button (`header/Uploader.js`) in
  default and geek, the big button in simple. The gallery's empty state is a
  drop zone; there is no second strip once photos are there. Drops anywhere
  still work.
- **Room names** are optional and shared: `PUT /api/rooms/:id/settings` takes
  `name` (60 characters at most, '' clears) besides `keepCopies`, and the SSE
  `room` event sends it to everyone. `useRoom.js` puts it in the header and
  the tab title.
- **Screen on** (`screenAwake.js`, automatic): a Wake Lock while this phone
  still gets or still sends a photo someone present wants; let go after.
- **Keep copies**: the room menu's Privacy dialog (`RoomPrivacy.js`) holds
  the room's "Keep copies for people who join later" switch.
- **Settings** (header, default and geek only) holds only things about this
  browser: your name, Sharing switches (all off by default, `preferences.js`,
  localStorage `photogroup.*`): "Remove location when I share"
  (`gallery/metadata/removeLocation.js`: EXIF GPS blanked in place, HEIC Exif
  item too, XMP GPS and video location records dropped, then read back; a
  file that keeps a location is not shared; on Android it also skips the
  held-back dialog), "Data saver" (receivers add torrents with
  `deselect: true` and select only the `Thumbnail` files; tiles are
  `previewOnly` until `photo.loadFull()`, which selects the file, makes the
  peer an owner and starts the server-copy watch; peers carry `dataSaver`,
  and `wantsPhoto` in `RoomPhotos.js` keeps ServerPinning and the screen lock
  from counting them as waiting), "Tell me about new photos"
  (`newPhotoNotices.js` for the notice while the page runs in the background,
  `pushNotices.js` for the push message that reaches a closed browser -- see
  *Notifications and push* below); colors (`colors.js`: same as device, light or dark,
  localStorage `photogroup.colors`), logs (show, copy) and "Forget this
  device" (`forgetDevice.js`: clears localStorage, sessionStorage and the
  IndexedDB stores, then opens the front page). Room choices do not go here.
- **Going back**: `recentRooms.js` keeps the rooms this browser opened in
  localStorage (`photogroup.rooms`), and `RecentRooms.js` lists them as "Your
  rooms" on both front pages. A deleted room is taken off the list.
- **Private rooms** (opt in: the "Private room" switch under "Start a room"
  on both front pages, `PrivateRoomSwitch.js`, stored as localStorage
  `encrypt`, off by default). A room started with it on gets a random AES-GCM
  key in its link after `#k=` (`privateRoom.js`, `security/roomKey.js`); the
  browser never sends that part to the server. The room's settings get
  `private: true` (one way). Each file is sealed before it is seeded, under a
  neutral name (`photo-<stamp>-<i>`); its real name, type and date are inside.
  Receivers open it in `Gallery.finish` (`gallery/openSealed.js`). The room
  name is sealed too (`sealed:…`). Shared details (titles, ratings, places,
  renames) are off in a private room, since they would reach the server in
  clear. The key is kept in "Your rooms" so the room opens again without it
  in the link; a page without the key gets a notice and cannot add photos.

### Opening the page and a room

`ui/index.html` holds a small page that shows before the app's code is here
(about 0.5 MB on a first visit): the front page's heading, or the room as it
will look (its name, a small status bar, grey tiles) in the person's mode and
colors (geek mode lists each file and request with its real size and time).
Its script also starts `GET /api/__rtcConfig__` and `__trackerConfig__` at
once; `RoomsService.getRtcConfig`/`getTrackerConfig` use those answers once
(`takeEarly`).

Nothing waits for the server, which can take a minute to start (wake proxy).
The room shows at once: `TorrentMaster.showKeptRoom` (called by the gallery
when it listens) emits `photos` `{type: 'all', kept: true}` from the copy of
the room `offlineRoom` keeps, with the full photos from the image cache and
small pictures (`poster`) for the rest. A kept list is for the eye only: it
never marks the room synced (`useRoomSynced`, the gallery's empty state),
`RoomPhotos` and the geek packet log ignore it, and who has a photo and its
server copy are left out (`keptPhoto`). The server's list replaces it. The
steps go on in `share/loading/loadSteps.js` (on `master.loadSteps`, event
`loadSteps`) and show in `RoomLoading.js`, a small bar at the top of the room
(floating on the map in geek mode) that says the step that runs; a tap shows
all steps, with times in Photographer mode and the real events in geek mode.
It says "The room is open" for a moment, then goes. Photos picked while the
room opens wait in `Uploader` and are shared on `readyToUpload`. Simple
mode's bar says "Finding who is here…" and keeps the invite code folded until
the room's list is here. A photo still arriving says who it connects to
(`gallery/arrivingText.js`). Keep big libraries that only read photos (exifr,
music-metadata: `metadata/parsers.js`) out of the first download, and import
lodash one function at a time.

### State Management

No Redux/Zustand -- state lives in `RoomsService.js` which is a plain class managing room state, peer lists, and photo arrays. Components subscribe via React patterns.

## Testing

| Type | Location | Runner | Command |
|------|----------|--------|---------|
| UI unit | `ui/src/**/*.test.js` | Vitest | `cd ui && npm test` |
| Server unit | `server/tests/unit/` | Mocha | `cd server && npm test` |
| Server API | `server/tests/api/` | Mocha + Supertest | (included in server tests) |
| Server integration | `server/tests/integration/` | Mocha | (included in server tests) |
| E2E | `ui/e2e/tests/` | Playwright | `cd ui && npm run test:e2e` |

**Test setup files:**
- `server/tests/test-setup.js` -- suppresses console output during tests
- `ui/src/setupTests.js` -- jsdom env, polyfills
- `ui/playwright.config.js` -- auto-starts both servers for E2E

## Common Tasks

### Add a new API endpoint
1. Add route in `server/Rooms.js` (all routes are here)
2. Add API test in `server/tests/api/`
3. Call from UI via `RoomsService.js`

### Add a new UI feature
1. Create component under `ui/src/share/`
2. Wire into `ShareCanvas.js` or appropriate parent
3. Add unit test as `*.test.js` alongside component

### Modify P2P behavior
- Server-side torrent handling: `server/ServerPeer.js`
- Browser-side torrent handling: `ui/src/share/torrent/TorrentMaster.js`
- Connection analysis: `server/Topology.js`

### Change deployment
- Docker config: `Dockerfile`, `docker-compose.yml`
- GCP scripts: `create-vm.sh`, `deploy-docker.sh`, `deploy-nginx.sh`
- CI/CD: `.github/workflows/deploy.yml`

## Secrets & Config

- Twilio credentials: `server/secret/index.js` (gitignored) or env vars
- In CI: GitHub Secrets → written to `server/secret/index.js` during workflow
- Optional `WAKE_STOP_SECRET` GitHub Secret → enables Cloud Run `/__wake__/stop` for Scheduler backups
- Wake proxy bot filter + optional Cloudflare Bot Fight Mode — keep scanner traffic from starting/keeping the GCE VM awake (see `wake-proxy/README.md`)
- No `.env` files used -- secrets are either in the secret module or env vars

## Gotchas

- `ui/public/parsetorrent.js` is a browserified bundle of parse-torrent, not source code -- don't edit it
- The only service worker is `ui/public/share-target-sw.js`, registered in `ui/src/index.js`. It receives photos shared from other apps (the manifest's `share_target`) and caches nothing. `src/sw-template.js` and `sw-build.js` are unused Workbox leftovers; don't register another worker at `/`, or it replaces this one
- `server/ui/` contains the built UI copied during deploy -- it's gitignored, not source
- The WebSocket tracker port (9000) must be accessible alongside the HTTP port (8081)
- Node.js polyfills in `ui/src/compatibility/` and `ui/vite.config.mjs` are required because WebTorrent uses Node.js APIs
- `wrtc` npm package (native WebRTC for Node.js) can be tricky to install on some platforms
- Production DNS should target Cloud Run (`photogroup-wake`), not the VM IP; the VM uses an ephemeral IP that changes on each start
- CI deploy starts the VM if it was idle-stopped before pushing nginx/Docker updates

## Cursor Cloud specific instructions

### Node.js version
This project requires Node.js >= 24.0.0. The VM update script handles installing it via `nvm`.

### Running services for development
- **Backend server**: `cd server && node app.js` — runs on port 8081, also starts the WebSocket BitTorrent tracker on port 9000
- **UI dev server**: `cd ui && npx vite --host 0.0.0.0` — runs on port 3000, proxies `/api` to the backend
- Both must be running for full functionality. Start the backend first.

### Running tests
- Server tests (98 tests, Mocha): `cd server && npm test`
- UI unit tests (72 tests, Vitest): `cd ui && npm test -- --run`
- Wake proxy unit tests: `cd wake-proxy && npm test`
- E2E tests (Playwright): `cd ui && npm run test:e2e` — auto-starts both servers via `playwright.config.js`
- All tests: `node test-all.js` (note: `test-all.js` uses CommonJS `require()`, not ES modules)

### No external services required
No database, Redis, or Docker needed for development. All state is in-memory. Twilio credentials are optional (only needed for TURN relay NAT traversal; app falls back to Google STUN servers without them).

### Production wake / cost control
- Deploy wake proxy: `./deploy-wake-proxy.sh`
- Release static IP after DNS cutover: `./release-static-ip.sh`
- Idle stop runs on the VM via `photogroup-idle-stop.timer` (default 60 minutes)

### Pushing changes
Always push to `master`. It is the repository's default branch (`origin/HEAD`);
there is no `main` branch on the remote, though CI accepts either name. Before pushing:
1. Run all tests locally: `npm test` (runs both server and UI tests via `test-all.js`)
2. Verify the push succeeded by checking the GitHub Actions results at https://github.com/acuhlmann/photogroup/actions

### GCP Cloud access
Deployment uses `gcloud` CLI authenticated with a service account key (JSON). The secret `GCP_SERVICE_ACCOUNT_KEY` should be set in Cursor Secrets. To authenticate:
```bash
echo "$GCP_SERVICE_ACCOUNT_KEY" > /tmp/gcp-key.json
gcloud auth activate-service-account --key-file=/tmp/gcp-key.json
gcloud config set project photogroup-215600
rm /tmp/gcp-key.json
```
GCP project: `photogroup-215600`, zone: `us-central1-a`, VM instance: `main`. Deployment scripts: `deploy-docker.sh`, `deploy-nginx.sh`, `deploy-app.sh`. See `DEPLOYMENT.md` for full details.
