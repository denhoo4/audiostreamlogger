/**
 * Generic page scan: find stream URLs (.m3u8, and for kind=audio .mp3/.aac/...)
 * in a page, in the places sites really put them. Pure extraction plus a
 * bounded, guarded follow of same-origin / known-player iframes and player
 * scripts (one level, at most MAX_EXTRA_FETCHES extra fetches).
 * KEEP IN SYNC with src/recorder/resolvers/scan.js (parity test).
 */
const { DASH_DETAIL, isHlsPath, isDashPath, isAudioPath, isAdUrl } = require('./playlist');

const MAX_EXTRA_FETCHES = 5;
const PAGE_TYPES = [
    'text/', 'application/json', 'application/ld+json', 'application/javascript',
    'application/x-javascript', 'application/xhtml+xml',
];
// Hosts of embedded players that are followed even when cross-origin.
const KNOWN_PLAYER_HOSTS = ['player.mediaklikk.hu'];
const SCRIPT_NAME_RE = /player|config|stream/i;
const JSON_KEYS = 'hlsUrl|hls_url|streamUrl|stream_url|stream|manifest|file|src|url|source|contentUrl';

/** Undo the escaping sites use inside inline JSON / attributes. */
function normalizeText(text) {
    let t = String(text)
        .replace(/&amp;/g, '&')
        .replace(/\\u002[fF]/g, '/')
        .replace(/\\u0026/g, '&')
        .replace(/\\u003[dD]/g, '=')
        .replace(/\\\//g, '/');
    t = t.replace(/https?(?::|%3A)(?:\/\/|%2F%2F)[^\s"'<>\\]+/gi, (m) => {
        if (!/%2F|%3A/i.test(m)) return m;
        try {
            return decodeURIComponent(m);
        } catch {
            return m;
        }
    });
    return t;
}

function isStreamLike(url, kind) {
    return isHlsPath(url) || isDashPath(url) || (kind === 'audio' && isAudioPath(url));
}

/**
 * Collect candidates from one document.
 * @returns {{url:string, source:string}[]} absolute URLs in document order, deduplicated.
 */
function extractCandidates(text, baseUrl, kind) {
    const doc = normalizeText(text);
    const raw = [];
    const push = (value, source) => {
        if (typeof value !== 'string') return;
        const v = value.trim();
        if (!v || v.startsWith('data:') || v.startsWith('javascript:')) return;
        try {
            const abs = new URL(v, baseUrl).toString();
            if (/^https?:/i.test(abs) && isStreamLike(abs, kind)) raw.push({ url: abs, source });
        } catch { /* skip */ }
    };
    let m;
    const tagRe = /<(video|source|audio)\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;
    while ((m = tagRe.exec(doc)) !== null) push(m[2], 'video-tag');
    const dataRe = /\bdata-[a-z0-9_-]+\s*=\s*["']([^"']+)["']/gi;
    while ((m = dataRe.exec(doc)) !== null) push(m[1], 'data-attr');
    const ogRe = /<meta\b[^>]*?\bproperty\s*=\s*["']og:(?:video|audio)[a-z:_]*["'][^>]*?\bcontent\s*=\s*["']([^"']+)["']/gi;
    while ((m = ogRe.exec(doc)) !== null) push(m[1], 'og-video');
    const ldRe = /"contentUrl"\s*:\s*"([^"]+)"/gi;
    while ((m = ldRe.exec(doc)) !== null) push(m[1], 'json-ld');
    const jsonRe = new RegExp(`["'](?:${JSON_KEYS})["']\\s*:\\s*["']([^"']+)["']`, 'gi');
    while ((m = jsonRe.exec(doc)) !== null) push(m[1], 'script-json');
    const urlRe = /https?:\/\/[^\s"'<>\\)]+/gi;
    while ((m = urlRe.exec(doc)) !== null) push(m[0], 'regex');
    const seen = new Set();
    return raw.filter((c) => (seen.has(c.url) ? false : (seen.add(c.url), true)));
}

/** Iframe and script URLs worth following (resolved against the page URL). */
function followTargets(text, baseUrl) {
    const doc = normalizeText(text);
    let base;
    try {
        base = new URL(baseUrl);
    } catch {
        return [];
    }
    const out = [];
    const add = (value, kind) => {
        try {
            const u = new URL(value, base);
            if (!/^https?:$/.test(u.protocol)) return;
            const sameOrigin = u.origin === base.origin;
            const known = KNOWN_PLAYER_HOSTS.includes(u.hostname.toLowerCase());
            if (kind === 'iframe' && (sameOrigin || known)) out.push({ url: u.toString(), source: `iframe:${u.hostname}` });
            if (kind === 'script' && sameOrigin && SCRIPT_NAME_RE.test(u.pathname.split('/').pop() || '')) {
                out.push({ url: u.toString(), source: `script:${u.hostname}` });
            }
        } catch { /* skip */ }
    };
    let m;
    const iframeRe = /<iframe\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;
    while ((m = iframeRe.exec(doc)) !== null) add(m[1], 'iframe');
    const scriptRe = /<script\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;
    while ((m = scriptRe.exec(doc)) !== null) add(m[1], 'script');
    return out;
}

/** Classify one candidate for `kind`: { accepted, reason }. */
function judge(c, kind) {
    if (isDashPath(c.url)) return { accepted: false, reason: DASH_DETAIL };
    if (isAdUrl(c.url)) return { accepted: false, reason: 'ad/preroll playlist ignored' };
    if (kind === 'video' && !isHlsPath(c.url)) return { accepted: false, reason: 'audio-only candidate, video requested' };
    return { accepted: true, reason: '' };
}

/**
 * Fetch a page and collect candidates, following iframes/scripts one level.
 * `fetch` is the guarded fetch. Throws what the guarded fetch throws for the
 * main page; extra fetches that fail are skipped.
 * @returns {Promise<{candidates:{url,source,accepted,reason}[], fetches:number}>}
 */
async function scanPage(pageUrl, { fetch, kind, first }) {
    const res = first || await fetch(pageUrl, { headers: { Accept: 'text/html,application/xhtml+xml,*/*' }, bodyTypes: PAGE_TYPES });
    if (!res.ok) {
        const err = new Error(`page: HTTP ${res.status}`);
        err.name = 'ScanPageError';
        throw err;
    }
    const finalUrl = res.url || pageUrl;
    const mainText = first ? first.bodyText : await res.text();
    const found = extractCandidates(mainText, finalUrl, kind);
    let extra = 0;
    for (const t of followTargets(mainText, finalUrl)) {
        if (extra >= MAX_EXTRA_FETCHES) break;
        extra += 1;
        try {
            const r = await fetch(t.url, { headers: { Accept: '*/*', Referer: finalUrl }, bodyTypes: PAGE_TYPES });
            if (!r.ok) continue;
            for (const c of extractCandidates(await r.text(), r.url || t.url, kind)) {
                if (!found.some((f) => f.url === c.url)) found.push({ url: c.url, source: t.source });
            }
        } catch { /* skipped */ }
    }
    return { candidates: found.map((c) => ({ ...c, ...judge(c, kind) })), fetches: 1 + extra };
}

module.exports = { scanPage, extractCandidates, followTargets, normalizeText, KNOWN_PLAYER_HOSTS, MAX_EXTRA_FETCHES, PAGE_TYPES };
