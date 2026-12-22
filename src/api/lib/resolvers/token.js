/**
 * Token detection and verification. A "tokenised" URL carries an opaque,
 * short-lived auth part (query params, a JWT-like or long path segment). We try
 * to strip it and verify the stream still plays; if so the tokenless URL is
 * stable and can be cached. A URL that stays tokenised is re-resolved from its
 * page on every attempt. URLs are never logged: callers only get labels.
 * KEEP IN SYNC with src/recorder/resolvers/token.js (parity test).
 */
const { parseHls, looksLikeHls, bestVariant, isHlsPath } = require('./playlist');

const SUSPECT_KEYS = new Set([
    'token', 'hdnts', 'hdnea', 'hdntl', 'exp', 'expires', 'e', 'st', 'sig', 'signature', 'hmac', 'auth', 'key', 'v',
]);
const OPAQUE_VALUE_RE = /^[A-Za-z0-9_\-+/=.~%]{24,}$/;
const JWT_SEGMENT_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const LONG_SEGMENT_RE = /^[A-Za-z0-9_-]{40,}$/;

function suspectParams(u) {
    const out = [];
    for (const [k, v] of u.searchParams) {
        if (SUSPECT_KEYS.has(k.toLowerCase())) {
            out.push({ key: k, reason: `query parameter "${k.toLowerCase()}"` });
        } else if (OPAQUE_VALUE_RE.test(v)) {
            out.push({ key: k, reason: 'opaque query value' });
        }
    }
    return out;
}
function suspectSegments(u) {
    const segs = u.pathname.split('/');
    const out = [];
    segs.forEach((s, i) => {
        if (JWT_SEGMENT_RE.test(s) && !/\.(m3u8|mp3|aac|ogg|opus|flac|ts|m4s|mp4)$/i.test(s)) {
            out.push({ index: i, reason: 'JWT-like path segment' });
        } else if (LONG_SEGMENT_RE.test(s)) {
            out.push({ index: i, reason: 'long opaque path segment' });
        }
    });
    return out;
}

/** -> { tokenised, reasons[], variants:[{label, url}] } (variants differ from the input). */
function analyzeUrl(url) {
    let u;
    try {
        u = new URL(url);
    } catch {
        return { tokenised: false, reasons: [], variants: [] };
    }
    const params = suspectParams(u);
    const segs = suspectSegments(u);
    const reasons = [...new Set([...params.map((p) => p.reason), ...segs.map((s) => s.reason)])];
    if (reasons.length === 0) {
        return { tokenised: false, reasons: [], variants: [] };
    }
    const variants = [];
    const add = (label, mutate) => {
        const v = new URL(url);
        mutate(v);
        const s = v.toString();
        if (s !== url && !variants.some((x) => x.url === s)) {
            variants.push({ label, url: s });
        }
    };
    const dropSegs = (v) => {
        const keep = new Set(segs.map((s) => s.index));
        v.pathname = v.pathname.split('/').filter((_s, i) => !keep.has(i)).join('/');
    };
    if (params.length) {
        add('without token parameters', (v) => params.forEach((p) => v.searchParams.delete(p.key)));
    }
    if (u.search) {
        add('without query string', (v) => { v.search = ''; });
    }
    if (segs.length) {
        add('without token path segment', dropSegs);
        if (u.search) {
            add('without token path segment and query', (v) => { dropSegs(v); v.search = ''; });
        }
    }
    return { tokenised: true, reasons, variants };
}

const PLAYLIST_CAP = 512 * 1024;
const LIVE_TYPES = ['audio/', 'application/ogg', 'application/octet-stream'];

async function getText(fetch, url) {
    const res = await fetch(url, { headers: { Accept: '*/*' }, maxBytes: PLAYLIST_CAP, truncate: true });
    return { res, text: res.ok ? await res.text() : '' };
}

/**
 * Verify an HLS URL: playlist 200 + #EXTM3U, for a master the best variant too,
 * then the first segment answers 200/206 with a non-empty body.
 * @returns {Promise<{ok:boolean, reason:string}>}
 */
async function verifyHls(url, fetch) {
    try {
        let { res, text } = await getText(fetch, url);
        if (!res.ok) return { ok: false, reason: `playlist HTTP ${res.status}` };
        if (!looksLikeHls(text)) return { ok: false, reason: 'not an HLS playlist' };
        let parsed = parseHls(text, res.url || url);
        let hasVideo = null;
        if (parsed.type === 'master') {
            hasVideo = parsed.variants.some((v) => !v.audioOnly);
            const v = bestVariant(parsed, 'video') || parsed.variants[0];
            ({ res, text } = await getText(fetch, v.url));
            if (!res.ok) return { ok: false, reason: `variant playlist HTTP ${res.status}` };
            if (!looksLikeHls(text)) return { ok: false, reason: 'variant is not an HLS playlist' };
            parsed = parseHls(text, res.url || v.url);
        }
        const seg = parsed.segments[0];
        if (!seg) return { ok: false, reason: 'playlist has no segments' };
        const sres = await fetch(seg, { headers: { Range: 'bytes=0-1023' }, maxBytes: 1024, truncate: true });
        if (sres.status !== 200 && sres.status !== 206) return { ok: false, reason: `segment HTTP ${sres.status}` };
        if (!sres.bytes || sres.bytes.length === 0) return { ok: false, reason: 'segment is empty' };
        return { ok: true, reason: 'playlist and segment reachable', hasVideo };
    } catch (err) {
        return { ok: false, reason: err && err.name === 'SsrfBlockedError' ? `blocked: ${err.message}` : 'request failed' };
    }
}

/** Verify a non-HLS audio stream URL: 200 plus an audio content type or ICY header. */
async function verifyAudioStream(url, fetch) {
    try {
        const res = await fetch(url, { headers: { Accept: '*/*' }, bodyFilter: () => false });
        if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
        const type = String(res.headers.get('content-type') || '').toLowerCase();
        const icy = res.headers.get('icy-name') !== null || res.headers.get('icy-br') !== null;
        const ok = icy || LIVE_TYPES.some((t) => type.startsWith(t)) || type.startsWith('application/vnd.apple.mpegurl');
        return ok ? { ok: true, reason: 'audio stream reachable' } : { ok: false, reason: 'not an audio stream' };
    } catch (err) {
        return { ok: false, reason: err && err.name === 'SsrfBlockedError' ? `blocked: ${err.message}` : 'request failed' };
    }
}

/** Dispatch on the URL shape. */
function verifyUrl(url, fetch) {
    return isHlsPath(url) ? verifyHls(url, fetch) : verifyAudioStream(url, fetch);
}

module.exports = { analyzeUrl, verifyHls, verifyAudioStream, verifyUrl, SUSPECT_KEYS };
