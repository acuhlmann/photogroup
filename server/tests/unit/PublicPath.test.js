import assert from 'assert';
import { PUBLIC_BASE, requestBase, stripPublicBase } from '../../PublicPath.js';

function strip(url) {
    const req = { url };
    stripPublicBase(req, {}, () => {});
    return req;
}

describe('stripPublicBase', () => {
    it('leaves root requests unchanged', () => {
        const req = strip('/api/rooms');
        assert.strictEqual(req.url, '/api/rooms');
        assert.strictEqual(req.publicBase, undefined);
        assert.strictEqual(requestBase(req), '');
    });

    it('strips the /share mount', () => {
        assert.strictEqual(strip('/share').url, '/');
        assert.strictEqual(strip('/share/').url, '/');
        assert.strictEqual(strip('/share/api/__rtcConfig__').url, '/api/__rtcConfig__');
        assert.strictEqual(strip('/share?room=abc').url, '/?room=abc');
        const mounted = strip('/share/ws');
        assert.strictEqual(mounted.publicBase, PUBLIC_BASE);
        assert.strictEqual(requestBase(mounted), '/share');
    });
});
