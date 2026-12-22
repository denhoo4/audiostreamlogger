/**
 * NPO radio resolver: turns a station page URL (e.g. https://www.npo3fm.nl/live)
 * into a fresh, tokenised HLS URL. Port of the proven bash resolve():
 *   1. GET the page, find https://play-api.nporadio.nl/play/<id>
 *   2. GET that URL -> JSON .playerToken
 *   3. POST https://prod.npoplayer.nl/stream-link -> JSON .stream.streamURL
 * The result is valid for ~24 h and MUST NOT be logged or stored. Error messages
 * never contain a URL or token.
 * KEEP IN SYNC with src/recorder/resolvers/npo.js (separate Docker contexts,
 * a parity test compares the two files).
 */
const { safeFetch } = require('./ssrf');
const PLAY_URL_RE = /https:\/\/play-api\.nporadio\.nl\/play\/[A-Za-z0-9._-]*/;
const STREAM_LINK_URL = 'https://prod.npoplayer.nl/stream-link';
const TIMEOUT_MS = 30000;
function isDirectPlaylist(url) {
    try {
        return new URL(url).pathname.toLowerCase().endsWith('.m3u8');
    } catch {
        return false;
    }
}
class ResolveError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ResolveError';
    }
}
async function request(fetchFn, url, init, timeoutMs, what) {
    let res;
    try {
        res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        if (err && err.name === 'SsrfBlockedError') {
            throw new ResolveError(`${what}: blocked: ${err.message}`);
        }
        const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError' || /timed out/.test(err.message || ''));
        throw new ResolveError(timedOut ? `${what}: timed out` : `${what}: request failed`);
    }
    if (!res.ok) {
        throw new ResolveError(`${what}: HTTP ${res.status}`);
    }
    return res;
}
async function readJson(res, what) {
    try {
        return await res.json();
    } catch {
        throw new ResolveError(`${what}: invalid JSON`);
    }
}
/**
 * @param {{url:string, resolver_config?:{profileName?:string, drmType?:string}|null}} item
 * @param {{fetch?:Function, timeoutMs?:number}} [deps]
 * @returns {Promise<{url:string}>}
 */
async function resolve(item, { fetch: fetchFn = (u, i) => safeFetch(u, i), timeoutMs = TIMEOUT_MS } = {}) {
    // A direct HLS playlist URL is not a page: nothing to resolve, use it as is.
    if (isDirectPlaylist(item.url)) {
        return { url: item.url };
    }
    const cfg = item.resolver_config || {};
    const page = await request(
        fetchFn,
        item.url,
        { headers: { 'User-Agent': 'Mozilla/5.0' } },
        timeoutMs,
        'page'
    );
    const html = await page.text();
    const match = PLAY_URL_RE.exec(html);
    if (!match) {
        throw new ResolveError('page: no play URL found');
    }
    const play = await request(fetchFn, match[0], {}, timeoutMs, 'play');
    const token = (await readJson(play, 'play')).playerToken;
    if (typeof token !== 'string' || token === '') {
        throw new ResolveError('play: no player token');
    }
    const link = await request(
        fetchFn,
        STREAM_LINK_URL,
        {
            method: 'POST',
            headers: { Authorization: token, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                profileName: cfg.profileName || 'hls',
                drmType: cfg.drmType || 'unencrypted',
            }),
        },
        timeoutMs,
        'stream-link'
    );
    const streamUrl = ((await readJson(link, 'stream-link')).stream || {}).streamURL;
    if (typeof streamUrl !== 'string' || streamUrl === '') {
        throw new ResolveError('stream-link: no stream URL');
    }
    return { url: streamUrl };
}
module.exports = { resolve, ResolveError, PLAY_URL_RE };
