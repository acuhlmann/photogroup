// Production builds can mount the app under a path such as /share.
// Vite sets BASE_URL from `base`; local dev and tests stay at the site root.

/** Vite base without a trailing slash. Empty when the app is at /. */
export function appBase(base = import.meta.env.BASE_URL) {
    if (!base || base === '/') return '';
    return base.endsWith('/') ? base.slice(0, -1) : base;
}

/** Absolute path on this origin, under the app mount. */
export function appUrl(path = '/', base = import.meta.env.BASE_URL) {
    const prefix = appBase(base);
    if (!path || path === '/') return prefix ? prefix + '/' : '/';
    return prefix + (path.startsWith('/') ? path : '/' + path);
}
