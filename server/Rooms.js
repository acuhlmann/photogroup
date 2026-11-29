//----------------Domain - Content rooms

import ServerPeer from './ServerPeer.js';
import Topology from './Topology.js';
import Peers from './Peers.js';
import MyDht from './MyDht.js';
import PhotoRelay, { MAX_CHUNK_BYTES, RelayError } from './PhotoRelay.js';
import RoomStore from './RoomStore.js';
import { parseDetails, applyDetails, PhotoDetailsError } from './PhotoDetails.js';
import express from 'express';
import _ from 'lodash';
import { createHash, timingSafeEqual } from 'crypto';

const SAFE_MEDIA_TYPES = new Set([
    'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
    'image/x-icon', 'image/vnd.microsoft.icon',
    'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime',
    'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm', 'audio/wav', 'audio/x-wav',
    'audio/aac', 'audio/flac'
]);

// When a copy started and finished arriving, who sent it and when it goes,
// so the room can see what sits on the server and for how long.
const COPY_TIMES = ['serverCopyStartedAt', 'serverCopyStoredAt', 'serverCopyExpiresAt', 'serverCopyFrom'];
// Server-copy state is the server's to set: a client PUT carrying a stale
// view of it (the whole tile is sent after rendering) must not revive a
// deleted copy, and owners only change through the owner routes.
// A clip's poster frame, sent by a device that could decode the clip, for
// devices that can't (an iPhone's HEVC clip on a Linux laptop, say).
const MAX_POSTER_LENGTH = 64 * 1024;
const POSTER_PREFIX = 'data:image/jpeg;base64,';
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff]);
const SERVER_MANAGED_FIELDS = ['poster', 'owners', 'hasServerCopy', 'serverCopySize', 'serverCopyReceived',
    'serverCopyRequestedAt', 'serverCopyUploader', ...COPY_TIMES];
const RELAY_SWEEP_MS = 5 * 60 * 1000;
// The most photos one "remove these" request takes.
const MAX_REMOVE = 2000;

export default class Rooms {

    constructor(updateChannel, remoteLog, app, emitter, ice, tracker, store, push) {
        this.updateChannel = updateChannel;
        this.remoteLog = remoteLog;
        this.app = app;
        this.emitter = emitter;
        this.ice = ice;
        this.tracker = tracker;

        this.rooms = new Map();
        this.relay = new PhotoRelay();
        // Rooms outlive the process: an idle stop or a crash used to empty
        // every room, and a refresh then lost the photos they named.
        this.store = store || new RoomStore();
        // Push may be absent: app.js carries on without it when the keys or
        // the saved subscription list cannot be read.
        this.push = push || null;
        //this.dht = new MyDht();
        //this.dht.start();

        //dispatched by Peers when someone disconnects, need to remove all ownerships.
        emitter.on('removeOwner', (peerId) => {

            [...this.rooms.values()].forEach(room => {
                this.removeOwner(room, peerId);
                // The one still waiting may have been the one who left; it
                // is only dropped from the room's peers after this event.
                setImmediate(() => this.releaseCopiesEveryoneHas(room));
            });
        });
    }

    start() {
        const restored = this.restoreRooms();
        if (restored) this.remoteLog('[Rooms] restored ' + restored + ' room(s) from before this start');
        this.setupSSE();
        this.registerRoomRoutes(this.app);
        this.registerPeerRoutes(this.app);
        this.registerOwnerRoutes(this.app);
        this.registerConnectionRoutes(this.app);
        this.registerPhotoRelayRoutes(this.app);
        this.registerPushRoutes(this.app);
        this.sweepTimer = setInterval(() => this.sweepCopies(), RELAY_SWEEP_MS);
        this.sweepTimer.unref?.();
    }

    reset() {
        this.rooms.forEach(room => {
            if (room.photoIndex) room.photoIndex.clear();
        });
        this.rooms.clear();
        this.relay.clear();
        // Every room is gone, so every endpoint kept for one is gone with it.
        if (this.push) this.push.reset();
        // Dropping every room by hand means dropping the record of them too.
        this.store.clear().catch(() => {});
    }

    /**
     * A room's live shape. Peers and connections start empty: they belong to
     * the process, and everyone still in the room knocks again.
     */
    createRoom(id) {
        const room = {
            id: id,
            photos: [],
            photoIndex: new Map(),
            connections: [],
            // keepCopies: leave a server copy of every photo for people
            // who join later, instead of only when someone needs one.
            settings: { keepCopies: false },
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };
        room.peers = new Peers(this.updateChannel, this.remoteLog, this.app, this.emitter);
        room.topology = new Topology(room.peers, this.updateChannel);
        return room;
    }

    /**
     * Put the rooms back the way the last process left them, before any route
     * can answer a join. Owners and server copies are already gone from the
     * record (RoomStore drops them): a peer id from before the restart claims
     * nothing, and the relay's scratch directory is wiped when it starts.
     * Returns how many rooms came back.
     */
    restoreRooms() {
        let records;
        try {
            records = this.store.load();
        } catch (err) {
            this.remoteLog('[Rooms] cannot read the saved rooms: ' + (err?.message || err));
            return 0;
        }
        records.forEach(record => {
            if (this.rooms.has(record.id)) return;
            const room = this.createRoom(record.id);
            // Owners aren't saved, but every owner route expects the list:
            // without it the first join after a restart answered 500, and
            // the room never loaded (Share stayed greyed out, photos gone).
            room.photos = record.photos.map(photo => ({ ...photo, owners: [] }));
            room.photos.forEach(photo => this.addToPhotoIndex(room, photo));
            room.settings = { ...room.settings, ...record.settings };
            room.createdAt = record.createdAt;
            room.updatedAt = record.updatedAt;
            if (record.creatorKeyHash) room.creatorKeyHash = record.creatorKeyHash;
            this.rooms.set(record.id, room);
        });
        return records.length;
    }

    /**
     * Note a change and queue the write. `room` is the one that changed, so a
     * busy room is the one that stays freshest on disk.
     */
    persist(room) {
        if (room) room.updatedAt = Date.now();
        this.store.schedule([...this.rooms.values()]);
    }

    /** Register room and photo routes, including authenticated shared-detail updates. */
    registerRoomRoutes(app) {
        const rooms = this.rooms;
        const self = this;

        app.delete('/api/rooms', (request, response) => {
            this.reset();
            response.send({message: 'success'});
        });

        function joinRoom(room, request, response) {
            const peer = request.body.peer;
            const sessionToken = room.peers.claimSession(peer?.sessionId, request.body.sessionToken);
            const peers = room.peers.create(peer, !!sessionToken);
            response.send({
                photos: room.photos,
                peers: peers,
                connections: room.topology.connections,
                settings: room.settings,
                sessionToken: sessionToken || undefined,
                // This browser started the room: it may remove all photos at once.
                creator: self.isCreator(room, request.body.creatorKey),
            });
        }

        app.get('/api/rooms/:id', (request, response) => {

            const id = request.params.id;
            const room = rooms.get(id);
            if(room) {

                response.send({
                    photos: room.photos,
                    peers: room.peers.peers,
                    settings: room.settings,
                });

            } else {

                response.status(404).send('Room not found');
            }
        });

        //create room
        app.post('/api/rooms/', (request, response) => {

            const id = request.body.id;
            if (!request.body.peer) {
                return response.status(400).send({ error: 'Peer data is required' });
            }

            const existing = rooms.get(id);
            if (existing) {
                joinRoom(existing, request, response);
                return;
            }

            const room = this.createRoom(id);
            // Only a hash: rooms.json never holds a key that works.
            const creatorKeyHash = Rooms.creatorKeyHash(request.body.creatorKey);
            if (creatorKeyHash) room.creatorKeyHash = creatorKeyHash;
            rooms.set(id, room);

            joinRoom(room, request, response);
            this.persist();
        });

        //join room
        app.post('/api/rooms/:id', (request, response) => {

            const id = request.params.id;
            const room = rooms.get(id);
            if(room) {

                joinRoom(room, request, response);

            } else {

                response.status(404).send('Room not found');
            }
        });

        /*
        //TODO: add server peering back in.
        app.post('/api/rooms/:id/photos/server', (request, response) => {

            if(serverPeer && requestPhoto.url) {
                room.serverPeer.start(room, requestPhoto.url, request, response);
            }
        });
        */

        app.post('/api/rooms/:id/photos/', (request, response) => {

            const id = request.params.id;
            const room = rooms.get(id);

            if(!room) {

                return response.status(404).send('Room not found');

            } else {

                request.body.photos.forEach(item => {
                    if(item.infoHash) {
                        item.infoHash = decodeURIComponent(item.infoHash);
                    }
                });

                const responsePhotos = [];
                // How many of these the room did not already list: the news a
                // push message is about. Re-shares of a known photo are not.
                let added = 0;

                for (const requestPhoto of request.body.photos) {
                    const infoHash = requestPhoto.infoHash;

                    if (!infoHash) {
                        return response.status(400).send('Expected infoHash');
                    }

                    if(this.dht) {
                        this.dht.lookup(infoHash);
                    }

                    const peerId = requestPhoto.peerId;
                    if(!peerId) {
                        return response.status(400).send('Expected peerId');
                    }

                    let photo = this.findPhoto(room, infoHash);
                    if (!photo) {

                        photo = requestPhoto;
                        SERVER_MANAGED_FIELDS.forEach(field => delete photo[field]);
                        photo.owners = [];

                        room.photos.unshift(photo);
                        this.addToPhotoIndex(room, photo);
                        added++;
                    }
                    responsePhotos.push(photo);
                }

                const sessionId = request.body.sessionId;
                this.sendPhotos(room, this.allRoomClientsExcept(room, sessionId), 'add', responsePhotos);
                this.addOwner(room, responsePhotos.map(photo => {
                    return {
                        infoHash: photo.infoHash,
                        peerId: photo.peerId,
                        loading: false
                    }
                }));
                // Only news: a room re-announcing photos it already lists is
                // nobody's news, so a count of 0 sends nothing.
                if (added && this.push) {
                    this.push.photosAdded(room, { count: added, sessionId }).catch(err => {
                        this.remoteLog('[Push] ' + (err?.message || err));
                    });
                }
                this.persist(room);
                response.send(responsePhotos);
            }
        });

        app.put('/api/rooms/:id/photos/', (request, response) => {

            const id = request.params.id;
            const room = rooms.get(id);
            if(!room) {

                return response.status(404).send('Room not found');

            } else {

                request.body.forEach(item => {
                    if(item.infoHash) {
                        item.infoHash = decodeURIComponent(item.infoHash);
                    }
                });

                const updated = request.body.map(update => {
                    const infoHash = update.infoHash;
                    const existing = this.findPhoto(room, infoHash);
                    if (!existing) return null;
                    // Shared title/description/rating only change through the
                    // validated, attributed details route below.
                    delete update.details;
                    // Nor can anyone take over a photo by rewriting its owner,
                    // or its fingerprint, which receivers check copies against.
                    delete update.peerId;
                    delete update.fingerprint;
                    SERVER_MANAGED_FIELDS.forEach(field => delete update[field]);
                    _.merge(existing, update);
                    return existing;
                }).filter(item => item !== null);
                this.sendPhotos(room, this.allRoomClients(room),'update', updated);
                this.persist(room);
                response.send(updated);
            }
        });

        // Anyone in the room can title, describe and rate a photo; everyone
        // sees the change live and who made it.
        app.put('/api/rooms/:id/photos/details', (request, response) => {

            const room = rooms.get(request.params.id);
            if(!room) {
                return response.status(404).send('Room not found');
            }
            const body = request.body || {};
            if(typeof body.infoHash !== 'string' || !body.infoHash) {
                return response.status(400).send('Expected infoHash');
            }
            const editor = room.peers.peerForSession(body.sessionId, body.sessionToken);
            if(!editor) {
                return response.status(403).send('Join the room to edit photo details');
            }
            const photo = this.findPhoto(room, body.infoHash);
            if(!photo) {
                return response.status(404).send('Photo not found');
            }

            let changes;
            try {
                changes = parseDetails(body);
            } catch(err) {
                if(err instanceof PhotoDetailsError) {
                    return response.status(400).send(err.message);
                }
                throw err;
            }

            const details = applyDetails(photo, changes, {
                peerId: editor.peerId,
                name: editor.name || '',
                platform: editor.originPlatform || '',
                ...(editor.device ? { device: editor.device } : {}),
            });
            const item = { infoHash: photo.infoHash, details };
            this.sendPhotos(room, this.allRoomClients(room), 'update', [item]);
            this.persist(room);
            response.send(item);
        });

        // A clip shared without a poster frame (its sharer could not decode
        // it) gets the first one a device in the room manages to make.
        app.put('/api/rooms/:id/photos/poster', (request, response) => {
            const room = rooms.get(request.params.id);
            if(!room) {
                return response.status(404).send('Room not found');
            }
            const body = request.body || {};
            if(!this.sessionPeer(room, request)) {
                return response.status(403).send('Join the room to add a poster');
            }
            const poster = body.poster;
            if(typeof poster !== 'string' || !poster.startsWith(POSTER_PREFIX)
                || poster.length > MAX_POSTER_LENGTH || !/^[A-Za-z0-9+/=]+$/.test(poster.slice(POSTER_PREFIX.length))) {
                return response.status(400).send('Expected a small JPEG data URL');
            }
            // Only a real JPEG: the first poster stays, so junk would block a good one.
            if(!Buffer.from(poster.slice(POSTER_PREFIX.length), 'base64').subarray(0, 3).equals(JPEG_START)) {
                return response.status(400).send('Expected a small JPEG data URL');
            }
            const photo = typeof body.infoHash === 'string' && this.findPhoto(room, body.infoHash);
            if(!photo) {
                return response.status(404).send('Photo not found');
            }
            if(photo.secure) {
                return response.status(400).send('Private photos carry no poster');
            }
            if(!photo.poster) {
                photo.poster = poster;
                this.sendPhotos(room, this.allRoomClients(room), 'update', [{ infoHash: photo.infoHash, poster }]);
                this.persist(room);
            }
            response.send({ infoHash: photo.infoHash, poster: photo.poster });
        });

        app.delete('/api/rooms/:id/photos/', (request, response) => {

            const id = request.params.id;
            const room = rooms.get(id);
            if(room) {

                const infoHash = decodeURIComponent(request.body.infoHash);

                let found = undefined;
                if (infoHash) {
                    //room.serverPeer.removeTorrent(infoHash);
                    found = this.removePhotos(room, [infoHash]).length > 0;
                    if (!found) found = false;
                }
                response.send([found]);

            } else {
                response.status(404).send('Room not found');
            }
        });

        // Remove several photos at once, for everyone: what a selection's
        // Remove sends. Anyone in the room may, as with one photo.
        app.post('/api/rooms/:id/photos/remove', (request, response) => {
            const room = rooms.get(request.params.id);
            if (!room) return response.status(404).send('Room not found');
            if (!this.sessionPeer(room, request)) return response.status(403).send('Join the room first');
            const infoHashes = request.body?.infoHashes;
            if (!Array.isArray(infoHashes) || infoHashes.length > MAX_REMOVE
                || !infoHashes.every(item => typeof item === 'string' && item)) {
                return response.status(400).send('Expected infoHashes');
            }
            return response.send({ removed: this.removePhotos(room, infoHashes) });
        });

        // Remove every photo in the room, for everyone. Only the browser that
        // started the room may: it proves it with the key it made then.
        app.post('/api/rooms/:id/clear', (request, response) => {
            const room = rooms.get(request.params.id);
            if (!room) return response.status(404).send('Room not found');
            const key = request.get('X-Creator-Key') || request.body?.creatorKey;
            if (!this.isCreator(room, key)) return response.status(403).send('Only the person who started the room can do this');
            const peer = this.sessionPeer(room, request);
            const removed = this.removePhotos(room, room.photos.map(photo => photo.infoHash));
            this.updateChannel.send({ event: 'room', data: { cleared: {
                peerId: peer?.peerId || null, name: peer?.name || '', count: removed.length,
            } } }, this.allRoomClients(room));
            return response.send({ removed });
        });
    }

    /**
     * Take these photos out of the room, with their server copies, and tell
     * everyone. Unknown ones are skipped. Returns the infoHashes removed.
     */
    removePhotos(room, infoHashes) {
        const wanted = new Set(infoHashes);
        const removed = [];
        room.photos = room.photos.filter(photo => {
            if (!wanted.has(photo.infoHash)) return true;
            wanted.delete(photo.infoHash);
            removed.push(photo.infoHash);
            this.removeFromPhotoIndex(room, photo.infoHash);
            this.relay.delete(room.id, photo.infoHash);
            return false;
        });
        // One message each, the way a single Remove has always told the room.
        removed.forEach(infoHash => this.sendPhotos(room, this.allRoomClients(room), 'delete', infoHash));
        if (removed.length) this.persist(room);
        return removed;
    }

    /** The hash the server keeps of a room creator's key, or null for a key that isn't one. */
    static creatorKeyHash(key) {
        if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(key)) return null;
        return createHash('sha256').update(key).digest('hex');
    }

    /** Whether `key` is the one the room's creator made. Rooms from before keys have no creator. */
    isCreator(room, key) {
        if (!room?.creatorKeyHash) return false;
        const hash = Rooms.creatorKeyHash(key);
        if (!hash) return false;
        const given = Buffer.from(hash, 'hex');
        const kept = Buffer.from(room.creatorKeyHash, 'hex');
        return given.length === kept.length && timingSafeEqual(given, kept);
    }

    /**
     * The caller's peer, proven by its session token. Sent as headers by
     * fetch; JSON bodies may carry them as sessionId/sessionToken instead.
     */
    sessionPeer(room, request) {
        const sessionId = request.get('X-Session-Id') || request.body?.sessionId;
        const token = request.get('X-Session-Token') || request.body?.sessionToken;
        return room.peers.peerForSession(sessionId, token);
    }

    /** Someone who can upload the photo's bytes: its sharer or anyone who has it all. */
    static holds(photo, peerId) {
        return photo.peerId === peerId
            || (photo.owners || []).some(owner => owner.peerId === peerId && !owner.loading);
    }

    /**
     * A room name people typed, tidied: one line, spaces collapsed. '' clears
     * the name; null means it isn't a string or is too long.
     */
    static roomName(value) {
        if (typeof value !== 'string') return null;
        // A private room's name, sealed in the browser: kept as it is.
        if (value.startsWith('sealed:')) {
            return value.length <= Rooms.SEALED_NAME_MAX && /^sealed:[A-Za-z0-9_-]+$/.test(value) ? value : null;
        }
        // eslint-disable-next-line no-control-regex
        const name = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
        return name.length > Rooms.ROOM_NAME_MAX ? null : name;
    }

    /** Server-copy fields of a photo, sent to the room as a partial update. */
    static copyState(photo) {
        return {
            infoHash: photo.infoHash,
            hasServerCopy: !!photo.hasServerCopy,
            // null, not missing: a client merging this must forget a dropped
            // copy's progress and times, or it shows "uploading 100%" for a
            // copy that is gone.
            serverCopySize: photo.serverCopySize ?? null,
            serverCopyReceived: photo.serverCopyReceived ?? null,
            serverCopyRequestedAt: photo.serverCopyRequestedAt ?? null,
            serverCopyUploader: photo.serverCopyUploader ?? null,
            ...Object.fromEntries(COPY_TIMES.map(field => [field, photo[field] ?? null])),
        };
    }

    sendCopyState(room, photos) {
        if (photos.length > 0) {
            this.sendPhotos(room, this.allRoomClients(room), 'update', photos.map(photo => Rooms.copyState(photo)));
        }
    }

    dropCopy(room, photo) {
        this.relay.delete(room.id, photo.infoHash);
        photo.hasServerCopy = false;
        delete photo.serverCopySize;
        delete photo.serverCopyReceived;
        delete photo.serverCopyUploader;
        COPY_TIMES.forEach(field => delete photo[field]);
    }

    /**
     * A copy nobody needs any more goes: once everyone in the room has the
     * photo (unless the room keeps copies for latecomers). An empty room
     * keeps its copies until they expire; someone may come back for them.
     */
    releaseCopiesEveryoneHas(room) {
        const peers = room.peers.peers;
        if (peers.length === 0) return [];
        const everyoneHas = photo => peers.every(peer => Rooms.holds(photo, peer.peerId));
        // A request nobody needs answered any more: don't let a holder who
        // comes back later upload for it.
        const answered = room.photos.filter(photo => photo.serverCopyRequestedAt && everyoneHas(photo));
        answered.forEach(photo => delete photo.serverCopyRequestedAt);
        const released = room.settings?.keepCopies ? []
            : room.photos.filter(photo => this.relay.has(room.id, photo.infoHash) && everyoneHas(photo));
        released.forEach(photo => this.dropCopy(room, photo));
        this.sendCopyState(room, [...new Set([...answered, ...released])]);
        return released;
    }

    sweepCopies() {
        this.relay.sweep().forEach(entry => {
            const room = this.rooms.get(entry.roomId);
            const photo = room && this.findPhoto(room, entry.infoHash);
            if (photo) {
                this.dropCopy(room, photo);
                this.sendCopyState(room, [photo]);
            }
        });
        this.rooms.forEach(room => this.releaseCopiesEveryoneHas(room));
    }

    /**
     * Temporary server copy ("pin") of a photo, for when P2P can't connect.
     * Pinned only when needed: a receiver whose transfer stalled asks for
     * one (request), and a holder's app uploads it in resumable chunks; a
     * holder also pins on its way into the background if someone still
     * lacks the photo, and right after sharing when the room keeps copies.
     * The infoHash is a query parameter because compound hashes contain '/'.
     */
    registerPhotoRelayRoutes(app) {
        const rawChunk = express.raw({ type: () => true, limit: MAX_CHUNK_BYTES });

        // Room, photo and caller of a copy request, or null once it has answered.
        const lookup = (request, response) => {
            const fail = (status, message) => {
                response.status(status).send(message);
                return null;
            };
            const room = this.rooms.get(request.params.id);
            if (!room) return fail(404, 'Room not found');
            const infoHash = request.query.infoHash ? decodeURIComponent(request.query.infoHash) : null;
            if (!infoHash) return fail(400, 'Expected infoHash');
            const photo = this.findPhoto(room, infoHash);
            if (!photo) return fail(404, 'Photo not found');
            const peer = this.sessionPeer(room, request);
            if (!peer) return fail(403, 'Join the room first');
            return { room, infoHash, photo, peer };
        };

        app.put('/api/rooms/:id/photos/blob', rawChunk, async (request, response) => {
            const found = lookup(request, response);
            if (!found) return;
            const { room, infoHash, photo, peer } = found;
            if (!Rooms.holds(photo, peer.peerId)) {
                return response.status(403).send('Only someone who has the photo can leave a copy');
            }
            if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
                return response.status(400).send('Expected photo bytes');
            }
            let entry;
            try {
                entry = await this.relay.append(room.id, infoHash, {
                    offset: Number(request.query.offset),
                    size: Number(request.query.size),
                    buffer: request.body,
                    uploader: peer.peerId,
                    contentType: request.headers['content-type'],
                });
            } catch (err) {
                if (!(err instanceof RelayError)) throw err;
                const status = { TOO_LARGE: 413, QUOTA: 413, EXISTS: 409, BUSY: 409, OFFSET: 409 }[err.code] || 400;
                return response.status(status).send({
                    error: err.message, code: err.code,
                    received: err.received, exists: err.code === 'EXISTS', uploading: err.code === 'BUSY'
                });
            }
            if (this.findPhoto(room, infoHash) !== photo) return response.status(404).send('Photo not found');

            photo.serverCopySize = entry.size;
            photo.serverCopyReceived = entry.received;
            photo.serverCopyUploader = peer.peerId;
            photo.serverCopyFrom = peer.peerId;
            if (!photo.serverCopyStartedAt) photo.serverCopyStartedAt = Date.now();
            if (entry.complete) {
                photo.hasServerCopy = true;
                photo.serverCopyStoredAt = entry.completedAt;
                photo.serverCopyExpiresAt = entry.completedAt + this.relay.ttlMs;
                delete photo.serverCopyRequestedAt;
                delete photo.serverCopyUploader;
                if (!photo.fileType && entry.contentType !== 'application/octet-stream') {
                    photo.fileType = entry.contentType;
                }
            }
            this.sendCopyState(room, [photo]);
            return response.send({ infoHash, received: entry.received, size: entry.size, complete: entry.complete });
        });

        app.get('/api/rooms/:id/photos/blob', (request, response) => {
            const found = lookup(request, response);
            if (!found) return;
            const { room, infoHash, photo } = found;
            const copy = this.relay.get(room.id, infoHash);
            if (!copy) return response.status(404).send('No server copy for this photo');
            const safeName = String(photo.fileName || 'photo').replace(/["\r\n]/g, '');
            const contentType = String(photo.fileType || copy.contentType).split(';')[0].trim().toLowerCase();
            response.sendFile(copy.file, {
                dotfiles: 'allow',
                lastModified: false,
                cacheControl: false,
                headers: {
                    'Content-Type': SAFE_MEDIA_TYPES.has(contentType) ? contentType : 'application/octet-stream',
                    'X-Content-Type-Options': 'nosniff',
                    'Content-Disposition': `inline; filename="${safeName}"`,
                    'Cache-Control': 'private, no-store',
                },
            }, err => {
                if (err && !response.headersSent) response.status(err.status || 500).end();
            });
        });

        // A receiver whose transfer stalled: whoever holds the photo and is
        // awake uploads a copy (they hear this as a photo update).
        app.post('/api/rooms/:id/photos/blob/request', (request, response) => {
            const found = lookup(request, response);
            if (!found) return;
            const { room, photo } = found;
            if (photo.hasServerCopy) return response.send(Rooms.copyState(photo));
            photo.serverCopyRequestedAt = Date.now();
            this.sendCopyState(room, [photo]);
            return response.send(Rooms.copyState(photo));
        });

        app.use('/api/rooms/:id/photos/blob', (err, request, response, next) => {
            if (err?.type === 'entity.too.large') return response.status(413).send('Chunk too large');
            return next(err);
        });

        app.put('/api/rooms/:id/settings', (request, response) => {
            const room = this.rooms.get(request.params.id);
            if (!room) return response.status(404).send('Room not found');
            const peer = this.sessionPeer(room, request);
            if (!peer) return response.status(403).send('Join the room first');
            const { keepCopies, name } = request.body || {};
            const makePrivate = request.body?.private;
            if (keepCopies === undefined && name === undefined && makePrivate === undefined) {
                return response.status(400).send('Expected keepCopies, name or private');
            }
            if (keepCopies !== undefined && typeof keepCopies !== 'boolean') return response.status(400).send('Expected keepCopies true or false');
            // A private room stays private: its photos are sealed with a key the server never sees.
            if (makePrivate !== undefined && makePrivate !== true) return response.status(400).send('A room can only be made private');
            // Photos already shared in clear can't become private.
            if (makePrivate && !room.settings?.private && room.photos.length) {
                return response.status(400).send('A room can only be made private before photos are added');
            }
            const roomName = name === undefined ? undefined : Rooms.roomName(name);
            if (roomName === null) return response.status(400).send(`Expected a name of ${Rooms.ROOM_NAME_MAX} characters or less`);
            const settings = { ...room.settings };
            if (keepCopies !== undefined) {
                settings.keepCopies = keepCopies;
                settings.changedBy = { peerId: peer.peerId, name: peer.name || '' };
                settings.changedAt = Date.now();
            }
            if (roomName === '') delete settings.name;
            else if (roomName !== undefined) settings.name = roomName;
            if (makePrivate) settings.private = true;
            // A private room's name is sealed with its key, or there is none.
            if (settings.private && settings.name && !settings.name.startsWith('sealed:')) {
                return response.status(400).send('A private room name must be sealed');
            }
            room.settings = settings;
            this.updateChannel.send({ event: 'room', data: { settings: room.settings } }, this.allRoomClients(room));
            this.releaseCopiesEveryoneHas(room);
            this.persist(room);
            return response.send(room.settings);
        });

        // Anyone in the room can delete it for everyone: the room, its photo
        // list and its server copies go now, not after 30 days.
        app.delete('/api/rooms/:id', (request, response) => {
            const room = this.rooms.get(request.params.id);
            if (!room) return response.status(404).send('Room not found');
            const peer = this.sessionPeer(room, request);
            if (!peer) return response.status(403).send('Join the room first');
            this.updateChannel.send({ event: 'room', data: { deleted: { peerId: peer.peerId, name: peer.name || '' } } },
                this.allRoomClients(room));
            this.relay.deleteRoom(room.id);
            // Nobody is in this room to be told about, and an endpoint left
            // behind would be told about a room that no longer exists.
            if (this.push) this.push.forgetRoom(room.id);
            room.photoIndex?.clear();
            this.rooms.delete(room.id);
            this.store.schedule([...this.rooms.values()]);
            return response.send({ deleted: room.id });
        });
    }

    static addEmptySpaces(values) {
        return values
            .filter(item => item)
            .map(value => value && value !== null ? value + ' ' : '')
            .join('').replace(/ $/,'');
    }

    findPhoto(room, infoHash) {
        if (room.photoIndex) {
            return room.photoIndex.get(infoHash) || null;
        }
        // Fallback for rooms created before the index existed
        const found = room.photos.find(item => item.infoHash === infoHash);
        return found || null;
    }

    addToPhotoIndex(room, photo) {
        if (room.photoIndex && photo.infoHash) {
            room.photoIndex.set(photo.infoHash, photo);
        }
    }

    removeFromPhotoIndex(room, infoHash) {
        if (room.photoIndex) {
            room.photoIndex.delete(infoHash);
        }
    }

    /**
     * Ownership says who has a photo, which lets them leave its server copy
     * and lets the room drop a copy once everyone has it. So only a session
     * may record its own: `peerIds` must all be the caller's. Answers and
     * returns null when not.
     */
    ownerCaller(room, request, response, peerIds) {
        const peer = this.sessionPeer(room, request);
        if (!peer) {
            response.status(403).send('Join the room first');
            return null;
        }
        if (peerIds.some(peerId => peerId !== peer.peerId)) {
            response.status(403).send('Only your own ownership can change');
            return null;
        }
        return peer;
    }

    registerOwnerRoutes(app) {
        app.post('/api/rooms/:id/photos/owners/', (request, response) => {

            const id = request.params.id;
            const room = this.rooms.get(id);
            if(!room) {

                return response.status(404).send('Room not found');

            } else {

                if(!Array.isArray(request.body)) return response.status(400).send('Expected a list');
                if(!this.ownerCaller(room, request, response, request.body.map(item => item?.peerId))) return;
                request.body.forEach(item => {
                    if(item.infoHash) {
                        item.infoHash = decodeURIComponent(item.infoHash);
                    }
                });
                response.send(this.addOwner(room, request.body));
            }
        });

        app.delete('/api/rooms/:id/photos/owners/:peerId', (request, response) => {

            const room = this.rooms.get(request.params.id);
            if(!room) {

                return response.status(404).send('Room not found');

            } else {

                if(!this.ownerCaller(room, request, response, [request.params.peerId])) return;
                response.send(this.removeOwner(room, request.params.peerId));
            }
        });

        app.put('/api/rooms/:id/photos/owners/', (request, response) => {

            const id = request.params.id;
            const room = this.rooms.get(id);
            if(!room) {

                return response.status(404).send('Room not found');

            } else {

                if(!Array.isArray(request.body)) return response.status(400).send('Expected a list');
                if(!this.ownerCaller(room, request, response, request.body.map(item => item?.peerId))) return;
                request.body.forEach(item => {
                    if(item.infoHash) {
                        item.infoHash = decodeURIComponent(item.infoHash);
                    }
                });
                this.updateOwner(room, request.body, response);
            }
        });
    }

    addOwner(room, updates) {

        let anyAdded = false;
        const updated = updates.map(update => {
            const photo = this.findPhoto(room, update.infoHash);
            if (photo) {
                const found = photo.owners.find(item => item.peerId === update.peerId);
                if(!found) {
                    update = update || {};
                    photo.owners.push(update);
                }
                anyAdded = true;
            }
            return update;
        }).filter(item => item);

        if(anyAdded) {
            this.sendPhotos(room, this.allRoomClients(room),'addOwner', updated);
            this.releaseCopiesEveryoneHas(room);
        }

        return anyAdded;
    }

    removeOwner(room, peerId) {
        let deleted = false;
        room.photos.forEach(item => {
            const index = item.owners.findIndex(owner => owner.peerId === peerId);
            if(index >= 0) {
                item.owners.splice(index, 1);
                deleted = true;
                if(room.serverPeer && room.serverPeer.hasPeerId(peerId)) {
                    room.serverPeer.removeTorrent(item.infoHash);
                }
            }
        });

        this.sendPhotos(room, this.allRoomClients(room),'removeOwner', peerId);
        return deleted;
    }

    updateOwner(room, updates, response) {

        /*const infoHashes = [...new Set(room.photos
            .filter(item => item.includes('-'))
            .map(item => {
                return item.infoHash.split('-')[0];
            }))];

        const haveFileHashes = updates
            .filter(item => infoHashes.includes(item.infoHash))
            .map(item => item.infoHash);

        const photosWithFileHashes = room.photos.filter(item => haveFileHashes
            .includes(item.infoHash.split('-')[0]));*/

        const updated = updates.map(update => {
            const photo = this.findPhoto(room, update.infoHash);
            if(!photo) {

                return false

            } else {
                const owner = photo.owners.find(item => item.peerId === update.peerId);
                if(owner) {
                    _.merge(owner, update);
                    return owner;
                } else {
                    return false;
                }
            }
        }).filter(item => item);

        if(updated.length > 0) {
            this.sendPhotos(room, this.allRoomClients(room), 'updateOwner', updated);
            this.releaseCopiesEveryoneHas(room);
            return response.send(true);
        } else {
            //return response.status(404).send('Photo not found');
        }
        return response.send(true);
    }

    registerConnectionRoutes(app) {
        app.post('/api/rooms/:id/connections', (request, response) => {

            const room = this.rooms.get(request.params.id);
            if(!room) {

                return response.status(404).send('Room not found');

            } else {

                const connection = request.body;
                if(connection.infoHash) {
                    connection.infoHash = decodeURIComponent(connection.infoHash);
                }
                connection.fileName = decodeURIComponent(connection.fileName);
                room.topology.connect(connection);

                response.send(true)
            }
        });

        app.delete('/api/rooms/:id/connections', (request, response) => {

            const room = this.rooms.get(request.params.id);
            if(!room) {

                return response.status(404).send('Room not found');

            } else {

                const infoHash = decodeURIComponent(request.body.infoHash);
                room.topology.disconnect(infoHash);

                response.send(true)
            }
        });
    }

    /**
     * Web push subscriptions, one per browser per room. A browser that means
     * it will still be told when a photo arrives after its tab was closed.
     *
     * Registering needs proof of being in the room: the endpoint is a URL this
     * server will POST to, so it cannot be taken from someone who is not in it.
     * PushService checks the endpoint against the push services browsers
     * actually use before anything is ever sent to it.
     */
    registerPushRoutes(app) {

        app.put('/api/rooms/:id/push', (request, response) => {

            const room = this.rooms.get(request.params.id);
            if(!room) return response.status(404).send('Room not found');
            if(!this.push) return response.status(503).send('This server sends no push messages');
            if(!this.sessionPeer(room, request)) return response.status(403).send('Join the room first');

            const body = request.body || {};
            const subscription = body.subscription || body;
            const stored = this.push.add(room.id, {
                endpoint: subscription.endpoint,
                keys: subscription.keys,
                sessionId: body.sessionId || request.get('X-Session-Id'),
            });
            if (!stored) return response.status(400).send('Not a push subscription this server can use');
            return response.send({ subscribed: true });
        });

        app.delete('/api/rooms/:id/push', (request, response) => {

            const room = this.rooms.get(request.params.id);
            if(!room) return response.status(404).send('Room not found');
            if(!this.push) return response.status(503).send('This server sends no push messages');

            // The endpoint is a long unguessable URL its own browser is the
            // only holder of, so quoting it is the proof: that is also how a
            // page that already left the room takes itself off the list.
            const endpoint = request.body?.endpoint || request.query.endpoint;
            return response.send({ removed: this.push.remove(room.id, endpoint) });
        });
    }

    allRoomClients(room) {
        return [...room.peers.clientsBySessionId.values()];
    }

    allRoomClientsExcept(room, sessionId) {
        return [...room.peers.clientsBySessionId.entries()]
            .filter(item => {
                return item[0] !== sessionId
            })
            .map(item => item[1])
    }

    sendPhotos(room, clients, type, item) {

        this.updateChannel.send({
            event: 'photos',
            data: {
                type: type,
                item: item
            }
        }, clients);
    }

    registerPeerRoutes(app) {

        app.put('/api/rooms/:id/peers/:peerId', (request, response) => {

            const room = this.rooms.get(request.params.id);
            if(!room) {

                return response.status(404).send('Room not found');

            } else {

                room.peers.update(request, response, room);
            }
        });

        // Beacons carry the session token as their text/plain body, out of
        // the access logs. Tabs still running an older page send it in the query.
        const beaconToken = express.text({ type: 'text/plain', limit: '1kb' });
        const tokenOf = request => (typeof request.body === 'string' && request.body)
            ? request.body : request.query.token;

        // sendBeacon from a closing tab.
        app.post('/api/rooms/:id/peers/:peerId/leave', beaconToken, (request, response) => {

            const room = this.rooms.get(request.params.id);
            if(!room) {
                return response.status(404).send('Room not found');
            }
            const sessionId = request.query.sessionId;
            if(typeof sessionId !== 'string' || !sessionId) {
                return response.status(400).send('Expected sessionId');
            }
            response.send(room.peers.leaveNow(sessionId, request.params.peerId, tokenOf(request)));
        });

        // sendBeacon from a tab going to the background: only away, not gone.
        app.post('/api/rooms/:id/peers/:peerId/away', beaconToken, (request, response) => {

            const room = this.rooms.get(request.params.id);
            if(!room) {
                return response.status(404).send('Room not found');
            }
            const sessionId = request.query.sessionId;
            if(typeof sessionId !== 'string' || !sessionId) {
                return response.status(400).send('Expected sessionId');
            }
            response.send(room.peers.markAway(sessionId, request.params.peerId, tokenOf(request)));
        });
    }

    setupSSE() {

        this.app.get('/api/rooms/:id/updates/', (request, response) => {

            const id = request.params.id;
            const room = this.rooms.get(id);
            if(!room) {

                return response.status(404).send('Room not found');

            } else {

                response.header('X-Accel-Buffering', 'no');
                const client = response;
                this.updateChannel.addClient(request, response, error => {
                    const sessionId = client.req.query.sessionId;
                    room.peers.clientsBySessionId.set(sessionId, client);
                });
            }
        });

        this.updateChannel.on('connect', (channel, request) => {

            const id = request.params.id;
            const room = this.rooms.get(id);
            if(room) {
                room.peers.connect(request.query.sessionId);
            }
        });

        this.updateChannel.on('disconnect', (channel, response) => {

            const id = response.req.params.id;
            const room = this.rooms.get(id);
            if(room) {
                room.peers.disconnect(response.req, response);
            }
        });
    }
};
Rooms.ROOM_NAME_MAX = 60;
// 60 characters of UTF-8 (up to 240 bytes), sealed: header, IV and tag, in base64url.
Rooms.SEALED_NAME_MAX = 400;
