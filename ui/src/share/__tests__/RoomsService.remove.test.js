import { describe, it, expect, vi, afterEach } from 'vitest';
import EventEmitter from 'eventemitter3';
import RoomsService from '../RoomsService';
import * as roomCreator from '../roomCreator';

const answer = (status, body = {}) => ({ ok: status < 300, status, json: async () => body, text: async () => '' });

function service() {
    const emitter = new EventEmitter();
    const rooms = new RoomsService(emitter);
    rooms.id = 'room1';
    rooms.hasRoom = true;
    rooms.sessionToken = 'token';
    rooms.master = { client: { peerId: 'peer1' } };
    return { rooms, emitter };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('RoomsService: removing several photos, and all of them', () => {
    it('removes several photos in one request, as a member of the room', async () => {
        const fetch = vi.fn().mockResolvedValue(answer(200, { removed: ['a', 'b'] }));
        vi.stubGlobal('fetch', fetch);
        const { rooms } = service();
        await expect(rooms.removePhotos(['a', 'b'])).resolves.toEqual(['a', 'b']);
        const [url, init] = fetch.mock.calls[0];
        expect(url).toBe('/api/rooms/room1/photos/remove');
        expect(JSON.parse(init.body)).toEqual({ infoHashes: ['a', 'b'] });
        expect(init.headers['X-Session-Token']).toBe('token');
    });

    it('sends the creator key to remove all photos', async () => {
        vi.spyOn(roomCreator, 'creatorKeyFor').mockReturnValue('the-key-0123456789');
        const fetch = vi.fn().mockResolvedValue(answer(200, { removed: ['a'] }));
        vi.stubGlobal('fetch', fetch);
        const { rooms } = service();
        await expect(rooms.clearRoom()).resolves.toEqual(['a']);
        expect(fetch.mock.calls[0][0]).toBe('/api/rooms/room1/clear');
        expect(fetch.mock.calls[0][1].headers['X-Creator-Key']).toBe('the-key-0123456789');
    });

    it('says when removing all photos is refused', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(404)));
        const { rooms } = service();
        await expect(rooms.clearRoom()).rejects.toThrow('Could not remove all photos (404)');
    });

    it('notes whether the server says this browser started the room', () => {
        const { rooms, emitter } = service();
        const heard = vi.fn();
        emitter.on('roomCreator', heard);
        expect(rooms.isCreator).toBe(false);
        rooms.noteCreator({ creator: true });
        expect(rooms.isCreator).toBe(true);
        rooms.noteCreator({ creator: true });
        expect(heard).toHaveBeenCalledTimes(1);
        rooms.noteCreator({});
        expect(rooms.isCreator).toBe(false);
    });

    it('sends a creator key when it starts a room', async () => {
        vi.spyOn(roomCreator, 'makeCreatorKey').mockReturnValue('new-key-0123456789');
        const fetch = vi.fn().mockResolvedValue(answer(200, { photos: [], peers: [], creator: true }));
        vi.stubGlobal('fetch', fetch);
        const { rooms } = service();
        rooms.listenToUrlChanges = () => {};
        await rooms.createRoom();
        expect(JSON.parse(fetch.mock.calls[0][1].body).creatorKey).toBe('new-key-0123456789');
        expect(rooms.isCreator).toBe(true);
    });
});
