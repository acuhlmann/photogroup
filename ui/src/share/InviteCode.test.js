import { describe, expect, it, vi } from 'vitest';

vi.mock('./nearby/NearbyInvite', () => ({ default: () => null }));

const { roomUrl } = await import('./InviteCode');
const { openRoomLink } = await import('./RecentRooms');

describe('room links', () => {
    it('keeps the app path slash so /share?room= is not the invite URL', () => {
        expect(roomUrl('room-1')).toBe(window.location.origin + '/?room=room-1');
    });

    it('opens a recent room on the app path', () => {
        expect(openRoomLink({ id: 'room-1' })).toBe('/?room=room-1');
    });
});
