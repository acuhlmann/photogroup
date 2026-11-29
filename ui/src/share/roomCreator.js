// The browser that starts a room keeps a key for it. The server keeps only
// a hash of the key, and a request that carries the key proves "I started
// this room" (for "Remove all photos"). Kept in localStorage, so it outlives
// the tab and a server restart; "Forget this device" deletes it.

const KEY = 'photogroup.creatorKeys';
// The most rooms remembered; the oldest go first.
const LIMIT = 200;

function read(storage) {
    try {
        const parsed = JSON.parse(storage.getItem(KEY) || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function write(storage, keys) {
    try {
        const ids = Object.keys(keys);
        const kept = ids.length > LIMIT ? Object.fromEntries(ids.slice(-LIMIT).map(id => [id, keys[id]])) : keys;
        storage.setItem(KEY, JSON.stringify(kept));
    } catch { /* storage blocked: this browser cannot prove it started the room */ }
}

function randomKey(cryptoApi) {
    const bytes = new Uint8Array(24);
    cryptoApi.getRandomValues(bytes);
    let text = '';
    bytes.forEach(byte => { text += String.fromCharCode(byte); });
    return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** This browser's key for the room, or null when it did not start it. */
export function creatorKeyFor(roomId, { storage = globalThis.localStorage } = {}) {
    if (!roomId || !storage) return null;
    const key = read(storage)[roomId];
    return typeof key === 'string' ? key : null;
}

/** The key to send when this browser starts the room: the one it has, or a new one. */
export function makeCreatorKey(roomId, { storage = globalThis.localStorage, cryptoApi = globalThis.crypto } = {}) {
    const known = creatorKeyFor(roomId, { storage });
    if (known || !roomId || !storage || !cryptoApi?.getRandomValues) return known;
    const keys = read(storage);
    keys[roomId] = randomKey(cryptoApi);
    write(storage, keys);
    return keys[roomId];
}

/** Forget the key, e.g. when the room is deleted. */
export function dropCreatorKey(roomId, { storage = globalThis.localStorage } = {}) {
    if (!roomId || !storage) return;
    const keys = read(storage);
    if (!(roomId in keys)) return;
    delete keys[roomId];
    write(storage, keys);
}
