import { creatorKeyFor, dropCreatorKey, makeCreatorKey } from './roomCreator';

function memoryStorage() {
    const map = new Map();
    return {
        getItem: key => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => map.set(key, String(value)),
    };
}

describe('roomCreator', () => {
    it('makes a key once per room and keeps it', () => {
        const storage = memoryStorage();
        expect(creatorKeyFor('room1', { storage })).toBeNull();
        const key = makeCreatorKey('room1', { storage });
        expect(key).toMatch(/^[A-Za-z0-9_-]{32}$/);
        expect(makeCreatorKey('room1', { storage })).toBe(key);
        expect(creatorKeyFor('room1', { storage })).toBe(key);
        expect(makeCreatorKey('room2', { storage })).not.toBe(key);
    });

    it('forgets a key', () => {
        const storage = memoryStorage();
        makeCreatorKey('room1', { storage });
        dropCreatorKey('room1', { storage });
        expect(creatorKeyFor('room1', { storage })).toBeNull();
    });

    it('reads a broken entry as no keys', () => {
        const storage = memoryStorage();
        storage.setItem('photogroup.creatorKeys', 'not json');
        expect(creatorKeyFor('room1', { storage })).toBeNull();
        expect(makeCreatorKey('room1', { storage })).toMatch(/^[A-Za-z0-9_-]{32}$/);
    });

    it('works with no storage', () => {
        expect(creatorKeyFor('room1', { storage: null })).toBeNull();
        expect(makeCreatorKey('room1', { storage: null })).toBeNull();
    });
});
