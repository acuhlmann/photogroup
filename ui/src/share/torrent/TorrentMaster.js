import Logger from 'js-logger';

import ReopeningKvStore from '../util/ReopeningKvStore';
import Peers from '../topology/Peers';
import idb from 'indexeddb-chunk-store';
import TorrentAddition, { readFileBlob } from './TorrentAddition';
import TorrentDeletion, { holdsRoomSnapshot } from "./TorrentDeletion";
import TorrentCreator from "./TorrentCreator";
import FileUtil from '../util/FileUtil';
import platform from 'platform';
import throttle from 'lodash/throttle';
import humanizeDuration from 'humanize-duration'
import MetadataParser from "../gallery/metadata/MetadataParser";
import { getTorrent, getBaseInfoHash, getFilePathFromInfoHash, isCompoundInfoHash } from './WebTorrentUtils';
import { cacheGet, cachePut, shouldCacheBlob } from '../util/ImageBlobCache';
import ServerFallback, { isSharedPhoto } from './ServerFallback';
import ServerPinning from './ServerPinning';
import TransferLedger from './TransferLedger';
import DeviceTimes from './DeviceTimes';
import RoomPhotos from './RoomPhotos';
import TrackerKick from './TrackerKick';
import { watchPieces } from './pieceEvents';
import { holdersOf, activeHolders } from '../topology/presence';
import ConnectionRecovery, { freezesWhenHidden } from '../util/ConnectionRecovery';
import { requestPersistentStorage } from '../util/PersistentStorage';
import { leaveRoomNotice } from '../roomNotice';
import { forgetRoom } from '../recentRooms';
import { openSealedPhoto } from '../gallery/openSealed';
import { describeDevice, detectDevice } from '../util/deviceLabel';
import OfflineRoom from '../nearby/offlineRoom';
import NearbyNotes from '../nearby/nearbyNotes';
import NearbyLinks from '../nearby/nearbyLinks';
import { roomTag } from '../nearby/notes';
import { smallName } from '../nearby/smallSize';
import { holdPreview } from '../gallery/tilePreview';
import LoadSteps from '../loading/loadSteps';
import { clearedText } from '../gallery/removeLabel';
import { dropCreatorKey } from '../roomCreator';

/** The room's photos by the torrent that carries them (base infoHash), in room order. */
export function groupByTorrent(photos) {
    const groups = new Map();
    (photos || []).forEach(photo => {
        const base = getBaseInfoHash(photo?.infoHash);
        if (!base) return;
        if (!groups.has(base)) groups.set(base, []);
        groups.get(base).push(photo);
    });
    return groups;
}

/**
 * Whether saved torrent metadata that the room doesn't list may be deleted.
 * The store is shared by every room this browser opened, so metadata saved
 * in another room is not this room's to judge: deleting it cost the sharer
 * the torrents of photos shared there, and after that nobody could get them
 * by P2P. Only metadata saved in this room alone, and only against a room
 * snapshot that lists photos, is evidence of a deletion. Metadata saved
 * before rooms were recorded, or also used in another room, is kept.
 */
export function mayDeleteSavedTorrent(metadata, roomId, photos) {
    const rooms = metadata?.roomIds;
    return holdsRoomSnapshot(photos) && !!roomId
        && Array.isArray(rooms) && rooms.length === 1 && rooms[0] === roomId;
}

/** Whether a live torrent was added while this room was open (unknown counts as yes). */
export function addedInThisRoom(torrent, roomId) {
    return !torrent?.addedInRoom || !roomId || torrent.addedInRoom === roomId;
}

/**
 * A photo from the kept copy of the room, without what only the server can
 * say now: who has it and whether it has a server copy.
 */
export function keptPhoto(photo) {
    const kept = { ...photo, owners: [] };
    Object.keys(kept).forEach(key => {
        if (key === 'hasServerCopy' || key.startsWith('serverCopy')) delete kept[key];
    });
    return kept;
}

export default class TorrentMaster {

    constructor(service, emitter) {

        const self = this;
        this.numPeers = 0;

        this.service = service;
        this.service.master = this;
        this.emitter = emitter;
        // How far the page is with opening, for the steps people see.
        this.loadSteps = new LoadSteps(emitter);
        this.peers = new Peers(emitter, [], service);
        this.metadata = new MetadataParser(this);
        this.STREAMING_VIDEO_FORMATS = ['mp4', 'm4v', 'm4a'];
        this.STREAMING_AUDIO_FORMATS = ['mp3'];
        this.STREAMING_FORMATS = [...this.STREAMING_VIDEO_FORMATS, ...this.STREAMING_AUDIO_FORMATS];
        // Before anything else listens to 'photos': others read it.
        this.roomPhotos = new RoomPhotos(emitter);
        this.torrentsDb = new ReopeningKvStore('torrents');
        this.torrentsDb.on('open',() => {
            Logger.info('torrentsDb open');
        });
        this.torrentsDb.on('close',() => {
            Logger.info('torrentsDb close');
        });
        this.torrentsDb.on('error',(err) => {
            Logger.error('torrentsDb error ' + err);
        });
        this.torrentAddition = new TorrentAddition(this.service, this.torrentsDb, this.emitter, this);
        this.torrentDeletion = new TorrentDeletion(this.service, this.torrentsDb, this.emitter, this);

        this.creator = new TorrentCreator(service, emitter, this, this.torrentAddition);
        this.creator.start();

        // A name for this device when there is no nickname. The model comes
        // later from client hints; ICE gathering takes longer than that.
        this.device = describeDevice(typeof navigator === 'undefined' ? {} : navigator);
        detectDevice().then(device => { if (device) this.device = device; }).catch(() => {});

        this.emitter.on('iceDone', () => {

            const peer = {};
            peer.originPlatform = self.originPlatform = (platform.description
                + (navigator.platform ? ' ' + navigator.platform + ' ' : '' )
                + (navigator.oscpu ? navigator.oscpu : ''));
            peer.device = self.device;
            peer.name = localStorage.getItem('nickname');
            self.me = peer;

            self.emitter.emit('addPeerDone', peer);
            self.emitter.emit('topStateMessage', '');
        });

        this.syncWithPhotoEvents();

        // The network panel mounts whenever it is opened, long after these
        // fire once, so keep the latest values for it to start from.
        this.emitter.on('localNetwork', chain => {
            if (Array.isArray(chain) && chain.length > 0) this.localNetwork = chain;
        });
        this.emitter.on('connectionSpeedType', type => {
            this.connectionSpeedType = type;
        });

        // Last tier: when P2P stalls, ask for a server copy and fetch it...
        this.serverFallback = new ServerFallback({
            fetchCopy: (infoHash, opts) => this.service.fetchServerCopy ? this.service.fetchServerCopy(infoHash, opts) : Promise.resolve(null),
            requestCopy: async infoHash => {
                const state = await this.service.requestServerCopy(infoHash);
                // A copy may have been announced before we were listening
                // (joining while it was uploaded); the answer says so. Only
                // then: it can arrive after a newer broadcast about the copy.
                if (state?.hasServerCopy) this.emitter.emit('photos', { type: 'update', item: [state] });
                return state;
            },
            cachePut,
            verify: isSharedPhoto,
            emitter: this.emitter
        });
        // ...and leave one when someone needs a photo we have.
        this.serverPinning = new ServerPinning({
            service: this.service,
            roomPhotos: this.roomPhotos,
            getPeers: () => this.peers.items,
            getMyPeerId: () => this.client?.peerId,
            findBytes: infoHash => this.findPhotoBytes(infoHash),
            emitter: this.emitter
        });
        // What each transfer went through, for geek mode.
        this.ledger = new TransferLedger({ emitter: this.emitter });
        // How long each device took to its first photo and to all of them.
        this.deviceTimes = new DeviceTimes({
            emitter: this.emitter,
            getPeers: () => this.peers?.items || [],
            getPhotos: () => this.roomPhotos?.all?.() || [],
            getMyPeerId: () => this.client?.peerId,
        });
        this._serverCopies = new Map();
        // For when the server does not answer: changes that wait for it, and
        // links to phones nearby that need no server.
        this.offlineRoom = new OfflineRoom(this);
        this.nearbyNotes = new NearbyNotes(this);
        this.nearbyLinks = new NearbyLinks(this);
        this.emitter.on('serverCopyReady', photo => this.handleServerCopyReady(photo));

        // Phones freeze pages in background: on return, re-announce to
        // trackers, reopen SSE and re-sync anything missed while asleep.
        this._lastResumeAt = 0;
        this.trackerKick = new TrackerKick({ getTorrents: () => this.client?.torrents || [] });
        this.trackerKick.start();
        this.connectionRecovery = new ConnectionRecovery({
            onResume: (reason, details) => this.handleResume(reason, details),
            onHide: () => this.handleHide()
        });
        try { this.connectionRecovery.start(); } catch { /* non-browser env */ }

        this.emitter.on('sseReconnected', () => this.handleResume('sse'));
        this.emitter.on('fetchServerCopyNow', photo => { this.fetchServerCopyNow(photo).catch(() => {}); });
        this.emitter.on('roomDeleted', deleted => this.roomDeleted(deleted));
        // The photos go one by one with their own delete messages; this says who and why.
        this.emitter.on('roomCleared', cleared => this.emitter.emit('showInfo', clearedText(cleared, this.client?.peerId)));
        this.emitter.on('retryTorrent', photo => { this.retryPhoto(photo).catch(err => Logger.warn('retryPhoto: ' + err)); });
    }

    /**
     * What a receiver needs to decide about the server copy: whether one
     * exists, and whether anyone who has the photo is still in front.
     */
    copyState(infoHash) {
        const photo = this.roomPhotos.get(infoHash);
        if (!photo) return {};
        const peers = this.peers.items || [];
        const me = this.client?.peerId;
        return {
            hasServerCopy: !!photo.hasServerCopy,
            holders: holdersOf(photo, peers, me).length,
            activeHolders: activeHolders(photo, peers, me).length
        };
    }

    /** User tapped "use server copy" (or "ask for one") on a stalled tile. */
    async fetchServerCopyNow(photo) {
        if (!photo?.infoHash || !this.serverFallback) return false;
        if (!this.serverFallback.watched.has(photo.infoHash)) {
            const torrent = getTorrent(this.client, getBaseInfoHash(photo.infoHash));
            this.serverFallback.watch(photo, () => ({
                ...(torrent ? { progress: torrent.progress, received: torrent.received, done: torrent.done } : { progress: 0, done: false }),
                ...this.copyState(photo.infoHash)
            }));
        }
        return this.serverFallback.fetchNow(photo.infoHash);
    }

    /**
     * Got a photo from its server copy: tell the room we have it (so the
     * copy can go once everyone does) and keep the bytes, in case someone
     * else asks for a copy later.
     */
    handleServerCopyReady(photo) {
        if (!photo?.infoHash || !photo.file) return;
        this._serverCopies.set(photo.infoHash, photo.file);
        const peerId = this.client?.peerId;
        if (!peerId) return;
        const owner = () => [{ infoHash: photo.infoHash, peerId, loading: false }];
        Promise.resolve(this.service.addOwner?.(owner()))
            .then(() => this.service.updateOwner?.(owner()))
            .catch(err => Logger.warn('owner after server copy: ' + err));
    }

    /**
     * A photo that came from a phone nearby with no network: from its screen
     * by camera, or over a direct link. It joins the room photo with the
     * same id. One from another room is saved instead when it came by
     * camera; a direct link sends only this room's photos.
     *
     * With `small`, the bytes are the photo in small size (a JPEG), not the
     * photo itself: it cannot be checked against the room's fingerprint, so
     * it becomes the photo's preview, and the photo stays "not here" until
     * its full size comes.
     * @param {{via?: 'light'|'direct', small?: boolean}} [options]
     * @returns {Promise<'delivered'|'already'|'rejected'|'saved'|'unknown'|'small'|'smallSaved'>}
     */
    async acceptNearbyPhoto(details, bytes, { via = 'light', small = false } = {}) {
        const find = () => this.serverFallback?.watched.get(details?.id)?.original || this.roomPhotos?.get(details?.id);
        let photo = find();
        const blob = small
            ? new Blob([bytes], { type: 'image/jpeg' })
            : new Blob([bytes], { type: details?.type || '' });
        if (!photo && await this.learnNearbyPhoto(details)) photo = find();
        if (!photo) {
            // A private room's photo is sealed: only its room can open it.
            if (details?.sealed || via === 'direct') return 'unknown';
            const { default: download } = await import('downloadjs');
            if (small) {
                download(blob, smallName(details?.name), 'image/jpeg');
                return 'smallSaved';
            }
            download(blob, details?.name || 'photo', details?.type || 'application/octet-stream');
            return 'saved';
        }
        if (await this.hasPhotoBytes(photo.infoHash)) return 'already';
        if (small) {
            if (photo.secure) return 'unknown';
            const previewUrl = holdPreview(photo.infoHash, blob);
            this.emitter.emit('photos', { type: 'update', item: [{ infoHash: photo.infoHash, previewUrl, smallFromLight: true }] });
            Logger.info('Small size of ' + (photo.fileName || photo.infoHash) + ' by camera');
            return 'small';
        }
        return this.serverFallback.deliverNearby(photo, blob, via);
    }

    /**
     * A photo by camera from a phone in this same room, which this phone
     * does not know (it was added with no server): it joins the room here.
     * @returns {Promise<boolean>} whether the room has the photo now
     */
    async learnNearbyPhoto(details, { waitMs = 1500 } = {}) {
        const about = details?.about;
        if (!about || about.infoHash !== details.id || !this.service?.hasRoom || details.room !== roomTag(this.service.id)) return false;
        await this.offlineRoom?.load();
        if (!this.offlineRoom?.learn([about])) return false;
        // The tile is made in a moment: the bytes go to it.
        const until = Date.now() + waitMs;
        while (!this.serverFallback?.watched.get(details.id) && Date.now() < until) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        return !!this.roomPhotos?.get(details.id);
    }

    /** The torrent file that carries a room photo, or null. */
    photoFile(infoHash) {
        const torrent = getTorrent(this.client, getBaseInfoHash(infoHash));
        if (!torrent?.files) return null;
        const path = isCompoundInfoHash(infoHash) ? getFilePathFromInfoHash(infoHash) : null;
        return (path
            ? torrent.files.find(item => item.path === path)
            : torrent.files.find(item => !item.name.startsWith('Thumbnail '))) || null;
    }

    /**
     * Whether all of a photo's bytes are on this device, without reading
     * them. With "Data saver" a torrent can be done with only the preview.
     */
    async hasPhotoBytes(infoHash) {
        if (this._serverCopies.has(infoHash)) return true;
        const file = this.photoFile(infoHash);
        if (file && (file.done === true || (file.done === undefined && file.progress >= 1))) return true;
        if (this.roomPhotos.get(infoHash)?.secure) return false;
        return !!(await cacheGet(infoHash).catch(() => null));
    }

    /** The ids of the room photos that are not on this device in full. */
    async missingPhotoIds() {
        const ids = this.roomPhotos.all().map(photo => photo.infoHash);
        const here = await Promise.all(ids.map(id => this.hasPhotoBytes(id)));
        return ids.filter((id, index) => !here[index]);
    }

    /** The ids of the room photos that are on this device in full. */
    async heldPhotoIds() {
        // One list: a photo that comes while the others are checked is not in it.
        const ids = this.roomPhotos.all().map(photo => photo.infoHash);
        const here = await Promise.all(ids.map(id => this.hasPhotoBytes(id)));
        return ids.filter((id, index) => here[index]);
    }

    /**
     * The photo exactly as its torrent carries it (ciphertext for encrypted
     * shares), for leaving a server copy: what we got from the server, the
     * finished torrent, or the image cache.
     */
    async findPhotoBytes(infoHash) {
        const delivered = this._serverCopies.get(infoHash);
        if (delivered) return delivered;
        // This photo's file, not the torrent: other files of the torrent can
        // be unfinished, and with "Data saver" a done torrent can have the
        // preview only.
        const file = this.photoFile(infoHash);
        if (file && (file.done === true || (file.done === undefined && file.progress >= 1))) {
            const blob = await readFileBlob(file).catch(() => null);
            if (blob) return blob;
        }
        // The sharer's cache holds the decrypted original: never for encrypted shares.
        if (this.roomPhotos.get(infoHash)?.secure) return null;
        return cacheGet(infoHash).catch(() => null);
    }

    /** User tapped "retry connection": re-announce and re-add the torrent. */
    async retryPhoto(photo) {
        if (!photo?.infoHash) return false;
        try { this.restartTrackers(); } catch { /* trackers may not be ready */ }
        const baseInfoHash = getBaseInfoHash(photo.infoHash);
        const room = await this.service.getRoom();
        const photos = (room?.photos || [photo]).filter(item => getBaseInfoHash(item.infoHash) === baseInfoHash);
        const torrent = getTorrent(this.client, baseInfoHash);
        if (torrent) {
            await new Promise(resolve => {
                try { this.client.remove(baseInfoHash, () => resolve()); }
                catch { resolve(); }
            });
        }
        try {
            await this.torrentAddition.handlePhotoAddEvent(photos);
        } catch (err) {
            Logger.warn('retryPhoto add failed: ' + err);
        }
        return true;
    }

    /**
     * A phone going to the background (another app, screen lock) is about
     * to freeze: tell the room we're only away, so others keep counting on
     * us when we come back, and leave a server copy of what someone still
     * waits for. A desktop tab keeps running hidden, so neither applies.
     */
    handleHide({ freezes = freezesWhenHidden() } = {}) {
        if (!freezes) return;
        try { this.service.markAway?.(); } catch (err) { Logger.warn('markAway: ' + err); }
        try { this.serverPinning?.onHide(); } catch (err) { Logger.warn('serverPinning on hide: ' + err); }
    }

    handleResume(reason, { hiddenMs = 0, networkChanged = false } = {}) {
        if (hiddenMs > 0) this.serverFallback?.resetClocks();
        // Before the guard: a quick second resume still means we're in front.
        this.serverPinning?.onResume();
        const now = Date.now();
        if (now - this._lastResumeAt < 2000) return; // visibility + online fire together
        this._lastResumeAt = now;
        Logger.info('ConnectionRecovery: resuming (' + reason + ', away ' + Math.round(hiddenMs / 1000) + 's)');
        // Back in the swarm now, not after the tracker library's jitter.
        try { this.trackerKick?.kick({ hiddenMs, networkChanged }); } catch (err) { Logger.warn('trackerKick on resume: ' + err); }
        this.creator?.refreshIceServers?.().catch(err => Logger.warn('refreshIceServers: ' + err));
        if (reason !== 'sse') {
            try { this.service.reconnectUpdates?.(); } catch { /* SSE already handled */ }
        }
        if (this.service.hasRoom && this.service.joinRoom) {
            this.findExistingContent(this.service.joinRoom).catch(err => Logger.warn('resume re-sync failed: ' + err));
        }
    }

    /**
     * Fetch a room, publish its peers and cached photos, then restore local torrents
     * and start reconciling downloads and ownership. `roomPromise` is a function
     * invoked with the room service as `this`, not an already-created promise.
     * Resolve with the room's photos, or undefined for a falsy response. Room-request
     * failures reject; a torrent store that can't be read only logs; photo publication can precede failure.
     */
    async findExistingContent(roomPromise) {

        const requestedAt = Date.now();
        return roomPromise.call(this.service)
            .then(async response => {

                if(!response) return;

                // Ask once per room open, not per photo: this is about the
                // origin's quota, and it decides whether what is already
                // saved here stays saved after a refresh.
                requestPersistentStorage();

                const peers = this.peers.items = response.peers;
                this.peers.connections = response.connections;
                this.emitter.emit('peers', {type: 'all', item: peers});
                if (response.settings) this.emitter.emit('roomSettings', response.settings);

                const photos = response.photos;
                Logger.info(`photos: ${photos.length} peers ${peers.length}`);

                // Pre-populate photos from blob cache so they render immediately
                // without waiting for WebTorrent resurrection
                await this.serveCachedPhotos(photos);

                // Show the room now: re-adding every torrent can take a while
                // on a phone, and the gallery used to sit empty until it was done.
                this.roomSynced = true;
                if (this.loadSteps?.running('room')) {
                    const here = photos.filter(photo => photo.fromCache).length;
                    this.loadSteps.log('room', `${photos.length} ${photos.length === 1 ? 'photo' : 'photos'}`
                        + `${here ? ` (${here} kept on this device)` : ''} · ${peers.length} ${peers.length === 1 ? 'device' : 'devices'}`);
                    this.loadSteps.done('room');
                }
                this.emitter.emit('photos', {type: 'all', item: photos, requestedAt});

                const values = await this.resurrectLocallySavedTorrents(photos);
                Logger.info('done with resurrectAllTorrents ' + values);

                this.syncUiWithServerUrls(photos, requestedAt);

                this.fillMissingOwners(photos);

                return response.photos;
            });
    }

    /**
     * Show the room as this device kept it while the server still answers:
     * its photos (small pictures, and the full ones in the image cache) at
     * once, marked `kept`. The server's list replaces it when it comes. Once
     * per room, never after that list, and never an empty room: only the
     * server can say that a room is empty.
     */
    async showKeptRoom() {
        const room = this.service?.id;
        if (!this.service?.hasRoom || !room || this.roomSynced || this._keptShown === room || !this.offlineRoom) return false;
        this._keptShown = room;
        try {
            await this.offlineRoom.load();
            if (this.roomSynced || this.service.id !== room) return false;
            const photos = this.offlineRoom.descriptions().map(keptPhoto);
            if (!photos.length) return false;
            await this.serveCachedPhotos(photos);
            if (this.roomSynced || this.service.id !== room) return false;
            const here = photos.filter(photo => photo.fromCache).length;
            this.loadSteps?.log('room', `${photos.length} ${photos.length === 1 ? 'photo' : 'photos'} from this device's copy of the room`
                + (here ? ` (${here} in full)` : ''));
            this.emitter.emit('photos', { type: 'all', item: photos, kept: true });
            return true;
        } catch (err) {
            Logger.warn('Showing the kept room failed: ' + (err?.message || err));
            return false;
        }
    }

    /**
     * Check the blob cache for each photo and pre-populate image data
     * so photos render immediately on page reload without waiting for
     * WebTorrent peer/tracker connectivity.
     */
    async serveCachedPhotos(photos) {
        await Promise.all(photos.map(photo => this.serveCachedPhoto(photo)));
    }

    /** A deleted photo no longer needs its cached file or blob URL. */
    releaseCachedPhoto(infoHash) {
        const cached = infoHash && this._cachedPhotos?.get(infoHash);
        if (!cached) return;
        URL.revokeObjectURL(cached.img);
        this._cachedPhotos.delete(infoHash);
    }

    /**
     * Populate an image photo in place from its cached blob and mark it loaded.
     * Reuse the retained File and blob URL on later lookups of the same infoHash.
     * Missing hashes, non-image types, and cache misses are skipped; cache and blob
     * preparation errors are swallowed. Resolves without a value.
     */
    async serveCachedPhoto(photo) {
        if (!photo.infoHash) return;
        if (!shouldCacheBlob(photo.fileType)) return;
        try {
            // Resume re-syncs the room each time the phone wakes; reuse the
            // URL so the gallery doesn't reload every image.
            this._cachedPhotos = this._cachedPhotos || new Map();
            let cached = this._cachedPhotos.get(photo.infoHash);
            if (!cached) {
                const blob = await cacheGet(photo.infoHash);
                if (!blob) return;
                // A private room's photo is cached sealed: open it first.
                const file = photo.secure
                    ? await openSealedPhoto(photo, blob)
                    : new File([blob], photo.fileName || 'image', { type: photo.fileType || blob.type });
                cached = { file, img: URL.createObjectURL(file) };
                this._cachedPhotos.set(photo.infoHash, cached);
            }
            const file = cached.file;
            if (photo.secure) {
                photo.fileName = file.name;
                photo.fileType = file.type || photo.fileType;
                photo.isDecrypted = true;
            }
            photo.fromCache = true;
            photo.cachedFile = file;
            photo.img = cached.img;
            photo.elem = file;
            photo.loading = false;
            photo.fileSize = photo.fileSize || (file.size ? FileUtil.formatBytes(file.size) : '');
            photo.isImage = (photo.fileType || '').includes('image/');
            photo.isVideo = (photo.fileType || '').includes('video/');
            photo.isAudio = (photo.fileType || '').includes('audio/');
            Logger.info('serveCachedPhotos: served from cache ' + photo.fileName);
        } catch (e) {
            Logger.debug('serveCachedPhotos: cache miss for ' + photo.infoHash);
        }
    }

    fillMissingOwners(photos) {

        return new Promise((resolve, reject) => {
            const toBeAdded = photos
                .map(item => this.fillMissingOwnersItem(item))
                .filter(item => item);

            if(toBeAdded && toBeAdded.length > 0) {
                this.service.addOwner(toBeAdded).then(result => {
                    Logger.warn('found missing owners and filled ' + result);
                    resolve(result)
                }).catch(err => {
                    Logger.error('Error adding owners: ' + err);
                    reject(err);
                });
            } else {
                // No missing owners to fill, resolve immediately
                resolve([]);
            }
        });
    }

    fillMissingOwnersItem(item) {
        //check for missing owners - can happen after re-connections.
        const peerId = this.client.peerId;
        const torrent = getTorrent(this.client, getBaseInfoHash(item.infoHash));
        // Check that torrent exists, has files array, and files array has items
        const hasTorrent = torrent && torrent.files && torrent.files.length > 0;
        // The whole photo in this browser's cache, with no torrent to seed it
        // (its torrent was never stored, or it came as a server copy): we
        // still have it. Without saying so, a refresh leaves the room with
        // nobody who has the photo, and nobody answers a request for a
        // server copy. Private photos excluded: findPhotoBytes doesn't send
        // them from the cache.
        // The cache wins over a torrent that is still unfinished.
        const hasCached = !!item.cachedFile && !item.secure && !item.previewOnly;
        if(hasTorrent || hasCached) {
            const found = item.owners && item.owners.find(owner => owner.peerId === peerId);
            if(found && found.loading && hasCached) {
                // Listed as still loading, but the whole photo is here.
                found.loading = false;
                this.service.updateOwner?.([{ infoHash: item.infoHash, peerId, loading: false }]);
                return null;
            }
            if(!found) {
                // Metadata alone isn't the photo: others (and the server's
                // "everyone has it" check) must not count an unfinished download.
                return {
                    infoHash: item.infoHash,
                    peerId: peerId,
                    loading: hasCached ? false : !torrent.done
                }
            }
        }
        return null;
    }

    //more on the approach: https://github.com/SilentBot1/webtorrent-examples/blob/master/resurrection/index.js
    /**
     * Scan saved metadata and start restoring torrents against the room photos.
     * Return a promise for the scan; individual restoration rejections are caught,
     * while database iteration errors reject.
     */
    resurrectLocallySavedTorrents(photos) {
        //Iterates through all metadata from metadata store and attempts to resurrect them!
        const self = this;

        return new Promise((resolve, reject) => {

            let loopResolve;
            const loopPromise = new Promise(r => { loopResolve = r; });

            const allPendingTorrents = [loopPromise];
            // Without saved torrents the room still opens: its photos are
            // added from the room's own list. Failing here left a phone
            // with nothing added and nobody to connect to.
            const giveUp = err => {
                Logger.warn('resurrectAllTorrents: could not read saved torrents: ' + (err?.message || err));
                loopResolve(true);
            };
            try {
                self.torrentsDb.iterator((err, cursor) => {
                    if(err) {
                        giveUp(err);
                        return;
                    }
                    if(cursor) {
                        if(typeof cursor.value === 'object'){
                            // One torrent that can't come back must not hold up the rest.
                            allPendingTorrents.push(self.resurrectTorrent(cursor.value, photos).catch(err => {
                                Logger.warn('resurrectTorrent failed: ' + err);
                                return false;
                            }));
                        }
                        cursor.continue()
                    } else {
                        // Iterator finished — resolve the loop sentinel so Promise.all can proceed
                        loopResolve(true);
                    }
                });
            } catch (err) {
                giveUp(err);
            }

            Promise.all(allPendingTorrents).then(values => {
                Logger.info('resurrectAllTorrents ' + values);
                values.shift();
                resolve(values);
            }).catch(reject);
        });
    }

    /**
     * Restore saved metadata for photos matching its base infoHash, including
     * compound file IDs. Mark matching photos as rendering from cache.
     * Resolve with the supplied metadata if already active, the added torrent,
     * or false after starting deletion when no room photo matches. Deletion errors
     * are caught; addition promise rejections reject with descriptive strings.
     * Non-object or null metadata rejects with false. If photos are omitted for an
     * inactive torrent, the promise stays pending.
     */
    resurrectTorrent(metadata, photos){
        const self = this;

        return new Promise((resolve, reject) => {

            if(typeof metadata === 'object' && metadata != null) {
                const existingTorrent = getTorrent(self.client, metadata.infoHash);
                
                if(existingTorrent) {

                    Logger.info('resurrectTorrent.client.get ' + metadata.name);
                    // Already here from another room this page had open: this room uses it too.
                    if (photos?.some(item => getBaseInfoHash(item.infoHash) === metadata.infoHash)) {
                        self.torrentAddition?.rememberRoom?.(metadata.infoHash);
                    }
                    resolve(metadata);

                } else {

                    if(photos) {
                        // Photos of a multi-file upload are listed as "<infoHash>-<path>".
                        const matching = photos.filter(item => getBaseInfoHash(item.infoHash) === metadata.infoHash);
                        if(matching.length > 0) {
                            matching.forEach(photo => {
                                photo.rendering = true;
                                photo.fromCache = true;
                            });
                            const paths = matching.length > 1
                                ? matching.map(photo => getFilePathFromInfoHash(photo.infoHash))
                                : undefined;

                            self.torrentAddition._add(metadata, matching, true, paths).then(torrent => {

                                if(!torrent) {
                                    Logger.error('resurrectTorrent.add no torrent');
                                } else {
                                    Logger.info('resurrectTorrent.add ' + torrent.infoHash);
                                }
                                resolve(torrent);

                            }, error => {
                                const msg = 'error, failed to resurrect ' + metadata.infoHash + ': ' + error;
                                Logger.error(msg);
                                reject(msg);
                            });

                        } else {
                            // A photo the room still lists but no longer holds is
                            // gone: clear our copy. An empty room does not say
                            // that — see holdsRoomSnapshot.
                            // Metadata saved in another room is that room's: keep it.
                            if (mayDeleteSavedTorrent(metadata, self.service?.id, photos)) {
                                self.torrentDeletion.deleteTorrent(metadata).catch(err => Logger.warn('deleteTorrent: ' + err));
                            } else {
                                Logger.debug('resurrectTorrent: keeping ' + metadata.name + ', not this room\'s to judge');
                            }
                            resolve(false);
                        }
                    }
                }

            } else {
                reject(false);
            }
        });
    }

    get client() {
        return this.creator.client;
    }

    publishLoadingStatus(infoHash, progress) {
        //console.log('publishLoadingStatus: ' + progress);
        this.service.updateOwner([{
            infoHash: infoHash,
            peerId: this.client.peerId,
            progress: progress
        }]);
    }

    sendDownloadEvent(emitter, torrent, downloadSpeedLabel, progress, timeRemaining) {
        emitter.emit('downloadProgress', {
            torrent: torrent,
            speed: downloadSpeedLabel,
            progress: progress, timeRemaining: timeRemaining
        });
    }

    sendUploadEvent(emitter, torrent, uploadSpeedLabel, progressUp) {
        emitter.emit('uploadProgress', {
            torrent: torrent,
            speed: uploadSpeedLabel,
            progress: progressUp
        });
    }

    addSeedOrGetTorrent(addOrSeed, input, callback, extraOpts) {

        const opts = {'announce': window.WEBTORRENT_ANNOUNCE, private: true, ...extraOpts};
        opts.store = idb;
        let validInput = input;
        
        if(addOrSeed === 'seed') {
            // Handle FileList objects (from input[type="file"])
            if(input && typeof input[Symbol.iterator] === 'function' && !Array.isArray(input) && !(input instanceof File) && !(input instanceof Blob)) {
                // Convert iterable (like FileList) to array
                try {
                    validInput = Array.from(input);
                } catch(e) {
                    Logger.error('Failed to convert input to array: ' + e);
                    const error = new Error('Invalid torrent identifier: cannot convert input to array');
                    if(callback) {
                        callback(null, error);
                    }
                    return null;
                }
            }
            
            // Ensure input is an array and filter out any invalid items
            if(Array.isArray(validInput)) {
                // Filter out invalid items and ensure all are File objects
                validInput = validInput.filter(item => {
                    return item && (item instanceof File || item instanceof Blob);
                });
                
                if(validInput.length === 0) {
                    const error = new Error('No valid files to seed');
                    Logger.error(error.message);
                    if(callback) {
                        callback(null, error);
                    }
                    return null;
                }
                
                // Filter out thumbnails for strategy determination (thumbnails are identified by name prefix)
                const filesArr = validInput.filter(item => {
                    if(item instanceof File) {
                        return !item.name.startsWith('Thumbnail ');
                    }
                    return true;
                });
                
                if(filesArr.length > 0 && filesArr.every(file => {
                    // Check if file has type property and it's not a video
                    return file.type && !file.type.includes('video/');
                })) {
                    opts.strategy = 'rarest';
                }
            } else if(validInput && (validInput instanceof File || validInput instanceof Blob)) {
                // Single File or Blob is valid
                // No need to change validInput
            } else if(!validInput) {
                // Input is null, undefined, or falsy
                const error = new Error('Invalid torrent identifier: input is null or undefined');
                Logger.error(error.message);
                if(callback) {
                    callback(null, error);
                }
                return null;
            } else {
                // If input is not a valid file/blob and not an array, it's invalid
                const error = new Error('Invalid torrent identifier: input must be a File, Blob, or array of Files/Blobs');
                Logger.error(error.message);
                if(callback) {
                    callback(null, error);
                }
                return null;
            }
        } else if(addOrSeed === 'add' && input && input.files) {

            this.torrentAddition.defineStrategy(input.files, opts);
        }
        
        const torrent = this.client[addOrSeed](validInput, opts, callback);
        //const torrent = this.client[addOrSeed](uri, { 'announce': window.WEBTORRENT_ANNOUNCE}, callback);

        if(torrent) {
            // Scanning a code opens another room in this page, with this room's torrents still here.
            torrent.addedInRoom = this.service?.id;
            Logger.info('addSeedOrGetTorrent ' + torrent.infoHash + ' ' + torrent.name);
        } else {
            Logger.warn('addSeedOrGetTorrent returned null/undefined torrent');
            return null;
        }

        const self = this;
        const debouncedServerPublish = throttle(self.publishLoadingStatus.bind(self), 1000,
            { 'leading': true, 'trailing': false });
        const debouncedDownload = throttle(self.sendDownloadEvent.bind(self), 200,
            { 'leading': true, 'trailing': false });

        let lastProgress = 0;
        let lastDownloadSpeed = 0;
        torrent.on('download', bytes => {
            //Logger.trace('just downloaded: ' + bytes)
            //Logger.trace('total downloaded: ' + torrent.downloaded)
            const timeRemaining = humanizeDuration(Math.round(torrent.timeRemaining));
            //console.log('total timeRemaining: ' + timeRemaining);
            const progress = Math.round(torrent.progress * 100);
            const downloadSpeed = Math.round(torrent.downloadSpeed);
            const progressChange = progress !== lastProgress;
            if(progressChange || downloadSpeed !== lastDownloadSpeed) {
                lastProgress = progress;
                lastDownloadSpeed = downloadSpeed;
                const downloadSpeedLabel = FileUtil.formatBytes(downloadSpeed) + '/sec';
                //Logger.trace('torrent.download speed: ' + downloadSpeedLabel + ' ' + progress);

                if(progressChange) {
                    const infoHash = torrent.infoHash;
                    debouncedServerPublish(infoHash, progress);
                }

                debouncedDownload(self.emitter, torrent, downloadSpeedLabel, progress, timeRemaining);
            }
        });

        const debouncedUpload = throttle(self.sendUploadEvent.bind(self), 200,
            { 'leading': true, 'trailing': false });

        let lastUpProgress = 0;
        let lastUploadSpeed = 0;
        torrent.on('upload', bytes => {
            //Logger.trace('just uploaded: ' + bytes)
            //Logger.trace('total uploaded: ' + torrent.uploaded)

            const progressUp = torrent.uploaded / torrent.length * 100;//torrent.progress * 100;
            const uploadSpeed = torrent.uploadSpeed;
            if(progressUp !== lastUpProgress || uploadSpeed !== lastUploadSpeed) {
                lastUpProgress = progressUp;
                lastUploadSpeed = uploadSpeed;
                const uploadSpeedLabel = FileUtil.formatBytes(uploadSpeed) + '/sec';
                //Logger.trace('torrent.upload speed: ' + uploadSpeedLabel + ' ' + progressUp + ' t ' + torrent.progress + ' u ' + torrent.uploaded);

                debouncedUpload(self.emitter, torrent, uploadSpeedLabel, progressUp);
            }
        });
        torrent.on('metadata', () => self.torrentAddition.metadata(torrent));
        torrent.on('infoHash', infoHash => self.torrentAddition.infoHash(torrent, infoHash));
        torrent.on('noPeers', announceType => self.torrentAddition.noPeers(torrent, announceType));
        torrent.on('warning', err => self.torrentAddition.warning(torrent, err));
        torrent.on('wire', (wire, addr) => self.torrentAddition.wire(wire, addr, torrent));
        watchPieces(torrent, self.emitter);

        this.emitter.emit('newTorrent', torrent);

        return torrent;
    }

    /** Subscribe to photo changes to manage torrents, release deleted cache URLs, and watch server copies. */
    syncWithPhotoEvents() {
        this.emitter.on('photos', event => {

            if(event.type === 'add') {

                this.torrentAddition.handlePhotoAddEvent(event.item);

            } else if(event.type === 'delete') {

                const infoHash = typeof event.item === 'string' ? event.item : event.item?.infoHash;
                this.releaseCachedPhoto(infoHash);
                this.torrentDeletion.handlePhotoDeleteEvent(infoHash);
                this.serverFallback?.unwatch(infoHash);
                this._serverCopies?.delete(infoHash);
            }
        });
    }

    /**
     * Start adding missing room torrents and deleting local torrents absent from
     * the snapshot, matching compound photo IDs by base hash. Protect uploads still
     * hashing or unconfirmed as of `requestedAt` (epoch milliseconds); omitting it
     * also protects uploads with tracked confirmations. Return without waiting;
     * asynchronous add/delete rejections are caught.
     */
    syncUiWithServerUrls(photos, requestedAt) {
        const self = this;
        Logger.debug('syncUiWithServerUrls photos.length: '+photos.length);

        this.client.torrents.forEach(torrent => {
            // Still hashing (no infoHash yet) or an upload the server hasn't
            // confirmed: the snapshot just predates it.
            if(!torrent.infoHash || this.torrentAddition?.isUnconfirmedLocalShare?.(torrent, requestedAt)) {
                return;
            }
            const urlItem = this.findUrl(photos, torrent.infoHash);
            if(!urlItem) {
                // An empty room is not evidence that this photo was deleted;
                // dropping it here would destroy the only copy left on earth.
                if (!holdsRoomSnapshot(photos)) {
                    Logger.info('syncUiWithServerUrls: keeping ' + torrent.infoHash + ', the room listed no photos to judge by');
                    return;
                }
                // Added in another room this page had open: not this room's to delete.
                if (!addedInThisRoom(torrent, this.service?.id)) {
                    Logger.info('syncUiWithServerUrls: keeping ' + torrent.infoHash + ', it belongs to another room');
                    return;
                }
                self.torrentDeletion.deleteTorrent(torrent).then(infoHash => {
                    Logger.info('deleteTorrent done ' + infoHash);
                }).catch(err => Logger.warn('deleteTorrent: ' + err));
            }
        });

        // Photos shared together are one torrent, listed as "<infoHash>-<path>".
        // Add each torrent once with all its photos: adding them one by one
        // bound only the first photo to the torrent, and the rest failed with
        // "Cannot add duplicate torrent", so someone joining later never got
        // them by P2P.
        groupByTorrent(photos).forEach((group, baseInfoHash) => {
            if (getTorrent(self.client, baseInfoHash)) return;
            Logger.debug('syncUiWithServerUrls adding torrent: ' + baseInfoHash + ' with ' + group.length + ' photo(s)');
            Promise.resolve(self.torrentAddition.handlePhotoAddEvent(group)).then(result => {
                Logger.debug('syncUiWithServerUrls add success: ' + (result ? result.infoHash : 'null'));
            }).catch(err => {
                Logger.warn('syncUiWithServerUrls add failed: ' + err);
            });
        });
    }

    /** Return the first photo matching an exact ID or base torrent hash, or null. */
    findUrl(photos, infoHash) {
        // Photos of a multi-file torrent are listed as "<infoHash>-<path>".
        const index = photos.findIndex(item => item.infoHash === infoHash
            || getBaseInfoHash(item.infoHash) === infoHash);
        let foundItem = null;
        if(index >= 0) {
            foundItem = photos[index];
        }
        return foundItem;
    }

    /** Reconnect every tracker socket now and announce with fresh offers. */
    restartTrackers() {
        return this.trackerKick.kick({ networkChanged: true });
    }

    /**
     * Someone deleted the room: say so on the front page, where we go now.
     * The photos stay on the devices that have them.
     */
    roomDeleted(deleted) {
        const byMe = deleted?.peerId && deleted.peerId === this.client?.peerId;
        const note = byMe ? 'You deleted the room.' : `${deleted?.name || 'Someone'} deleted the room.`;
        leaveRoomNotice(note + ' The photos stay on the phones that have them.');
        // There is no room to go back to.
        forgetRoom(this.service?.id);
        dropCreatorKey(this.service?.id);
        this.leaveRoomAndReload();
    }

    leaveRoomAndReload() {
        const location = window.location;
        window.history.replaceState({}, '', decodeURIComponent(`${location.pathname}`));
        location.reload();
    }

    reload() {
        const location = window.location;
        location.reload();
    }
}
