import { describe, expect, it } from 'vitest';
import { appBase, appUrl } from './appBase';

describe('appBase', () => {
    it('is empty at the site root', () => {
        expect(appBase('/')).toBe('');
        expect(appBase('')).toBe('');
    });

    it('drops the trailing slash of a mount path', () => {
        expect(appBase('/share/')).toBe('/share');
        expect(appBase('/share')).toBe('/share');
    });
});

describe('appUrl', () => {
    it('leaves root paths unchanged', () => {
        expect(appUrl('/api/rooms', '/')).toBe('/api/rooms');
        expect(appUrl('/', '/')).toBe('/');
    });

    it('prefixes paths when the app is mounted under /share', () => {
        expect(appUrl('/api/rooms', '/share/')).toBe('/share/api/rooms');
        expect(appUrl('/ws', '/share/')).toBe('/share/ws');
        expect(appUrl('/', '/share/')).toBe('/share/');
        expect(appUrl('manifest.json', '/share/')).toBe('/share/manifest.json');
    });
});
