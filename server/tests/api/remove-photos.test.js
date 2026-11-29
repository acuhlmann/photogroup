import '../test-setup.js';

import request from 'supertest';
import assert from 'assert';
import { app, started } from '../../app.js';
import RoomStore from '../../RoomStore.js';

describe('Removing several photos, and all of them', () => {
    let roomId;
    let roomNumber = 0;
    const creatorKey = 'creator-key-0123456789abcdef';

    async function join(name, extra = {}) {
        const peer = { peerId: name + '-peer-' + Date.now(), sessionId: name + '-session-' + Date.now() + '-' + roomNumber, originPlatform: 'test', name };
        const res = await request(app).post('/api/rooms/').send({ id: roomId, peer, ...extra }).expect(200);
        return { ...peer, sessionToken: res.body.sessionToken, creator: res.body.creator };
    }

    async function addPhotos(who, hashes) {
        await request(app).post(`/api/rooms/${roomId}/photos/`).send({
            sessionId: who.sessionId,
            photos: hashes.map(infoHash => ({ infoHash, peerId: who.peerId, fileName: infoHash + '.jpg', fileType: 'image/jpeg' })),
        }).expect(200);
    }

    const listed = async () => (await request(app).get(`/api/rooms/${roomId}`).expect(200)).body.photos.map(p => p.infoHash);

    let alice;
    let bob;
    beforeEach(async () => {
        await started;
        roomId = 'remove-room-' + Date.now() + '-' + roomNumber++;
        alice = await join('Alice', { creatorKey });
        bob = await join('Bob', { creatorKey: 'not-the-key-0123456789abcdef' });
        await addPhotos(alice, ['h1', 'h2', 'h3']);
    });

    it('tells the browser that started the room, and nobody else, that it did', async () => {
        assert.strictEqual(alice.creator, true);
        assert.strictEqual(bob.creator, false);
        // Joining again with the key, from another tab, says so too.
        const again = await request(app).post(`/api/rooms/${roomId}`)
            .send({ peer: { peerId: 'alice-2', sessionId: 'alice-tab-2-' + roomNumber, originPlatform: 'test' }, creatorKey }).expect(200);
        assert.strictEqual(again.body.creator, true);
        // The room's description never carries the key or its hash.
        const room = await request(app).get(`/api/rooms/${roomId}`).expect(200);
        assert.ok(!JSON.stringify(room.body).includes('creatorKey'));
    });

    it('removes the photos asked for, for anyone in the room', async () => {
        const res = await request(app).post(`/api/rooms/${roomId}/photos/remove`)
            .set('X-Session-Id', bob.sessionId).set('X-Session-Token', bob.sessionToken)
            .send({ infoHashes: ['h1', 'h3', 'unknown'] }).expect(200);
        assert.deepStrictEqual(res.body.removed.sort(), ['h1', 'h3']);
        assert.deepStrictEqual(await listed(), ['h2']);
    });

    it('needs a session in the room to remove several', async () => {
        await request(app).post(`/api/rooms/${roomId}/photos/remove`).send({ infoHashes: ['h1'] }).expect(403);
        await request(app).post(`/api/rooms/${roomId}/photos/remove`)
            .set('X-Session-Id', bob.sessionId).set('X-Session-Token', 'wrong')
            .send({ infoHashes: ['h1'] }).expect(403);
        assert.strictEqual((await listed()).length, 3);
    });

    it('refuses a list that is not one', async () => {
        const send = body => request(app).post(`/api/rooms/${roomId}/photos/remove`)
            .set('X-Session-Id', bob.sessionId).set('X-Session-Token', bob.sessionToken).send(body);
        await send({}).expect(400);
        await send({ infoHashes: 'h1' }).expect(400);
        await send({ infoHashes: [1] }).expect(400);
        await send({ infoHashes: Array.from({ length: 2001 }, (_, i) => 'x' + i) }).expect(400);
    });

    it('lets only the room creator remove all photos', async () => {
        await request(app).post(`/api/rooms/${roomId}/clear`)
            .set('X-Session-Id', bob.sessionId).set('X-Session-Token', bob.sessionToken).expect(403);
        await request(app).post(`/api/rooms/${roomId}/clear`)
            .set('X-Creator-Key', 'not-the-key-0123456789abcdef').expect(403);
        assert.strictEqual((await listed()).length, 3);

        const res = await request(app).post(`/api/rooms/${roomId}/clear`)
            .set('X-Session-Id', alice.sessionId).set('X-Session-Token', alice.sessionToken)
            .set('X-Creator-Key', creatorKey).expect(200);
        assert.deepStrictEqual(res.body.removed.sort(), ['h1', 'h2', 'h3']);
        assert.deepStrictEqual(await listed(), []);
        // The room stays, for new photos.
        await addPhotos(bob, ['h4']);
        assert.deepStrictEqual(await listed(), ['h4']);
    });

    it('has no creator for a room started without a key', async () => {
        roomId = 'remove-room-nokey-' + Date.now() + '-' + roomNumber++;
        const first = await join('Carol');
        assert.strictEqual(first.creator, false);
        await request(app).post(`/api/rooms/${roomId}/clear`).set('X-Creator-Key', creatorKey).expect(403);
    });

    it('404s for a room that does not exist', async () => {
        await request(app).post('/api/rooms/no-such-room/clear').set('X-Creator-Key', creatorKey).expect(404);
        await request(app).post('/api/rooms/no-such-room/photos/remove').send({ infoHashes: [] }).expect(404);
    });

    it('keeps the creator over a restart, as a hash only', async () => {
        const fs = await import('fs');
        const os = await import('os');
        const path = await import('path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-store-'));
        const file = path.join(dir, 'rooms.json');
        try {
            const store = new RoomStore({ file, debounceMs: 0, setTimer: fn => { fn(); return 0; }, clearTimer: () => {} });
            await store.schedule([{ id: 'r', photos: [], settings: {}, createdAt: Date.now(), updatedAt: Date.now(), creatorKeyHash: 'ab'.repeat(32) }]);
            await store.flush();
            assert.ok(!fs.readFileSync(file, 'utf8').includes(creatorKey));
            assert.strictEqual(store.load()[0].creatorKeyHash, 'ab'.repeat(32));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
