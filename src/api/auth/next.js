/**
 * Open-redirect-safe `next` handling: only a same-origin relative path (plus
 * query) survives; anything else collapses to '/'.
 */
const BLOCKED_PREFIXES = [
    '/auth/',
    '/api/',
    '/util/',
    '/audio/',
    '/internal/',
    '/settings',
];

function sanitizeNext(raw) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) {
        return '/';
    }
    if (/[\u0000-\u001f\u007f\\]/.test(raw)) {
        return '/';
    }
    let decoded;
    try {
        decoded = decodeURIComponent(raw);
    } catch {
        return '/';
    }
    if (/[\u0000-\u001f\u007f\\]/.test(decoded)) {
        return '/';
    }
    if (!raw.startsWith('/') || raw.startsWith('//') || decoded.startsWith('//')) {
        return '/';
    }
    let url;
    try {
        url = new URL(raw, 'http://placeholder.invalid');
    } catch {
        return '/';
    }
    if (url.origin !== 'http://placeholder.invalid') {
        return '/';
    }
    const p = url.pathname;
    if (p === '/login' || p.startsWith('/login/')) {
        return '/';
    }
    for (const prefix of BLOCKED_PREFIXES) {
        if (p.startsWith(prefix) || p === prefix.replace(/\/$/, '')) {
            return '/';
        }
    }
    return p + url.search;
}

module.exports = { sanitizeNext };
