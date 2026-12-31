/**
 * Production mounts PhotoGroup at /share. The same process still answers
 * at the site root so local development and tests keep working.
 */

export const PUBLIC_BASE = '/share';

/**
 * If the request is under /share, strip that prefix and remember it.
 * /share → /, /share/api/x → /api/x, /share?room=1 → /?room=1
 */
export function stripPublicBase(req, _res, next) {
    const url = req.url || '/';
    if (url === PUBLIC_BASE || url.startsWith(PUBLIC_BASE + '/') || url.startsWith(PUBLIC_BASE + '?')) {
        req.publicBase = PUBLIC_BASE;
        let rest = url.slice(PUBLIC_BASE.length) || '/';
        if (rest.startsWith('?')) rest = '/' + rest;
        req.url = rest;
    }
    next();
}

/** Path prefix for redirects and tracker URLs on this request. */
export function requestBase(req) {
    return req.publicBase || '';
}
