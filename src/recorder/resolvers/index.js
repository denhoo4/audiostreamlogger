/**
 * Generic URL resolver. One user-entered URL becomes the URL ffmpeg opens, at the
 * start of EVERY recording attempt and in the Test button:
 *   1. legacy source_type 'npo'            -> npo resolver
 *   2. direct by path (.m3u8, audio exts)   -> used as typed
 *   3. site registry by hostname (npo)
 *   4. playlist files (.pls .m3u .asx .xspf, by path or content)
 *   5. sniff (HLS / audio stream / page) -> generic page scan
 * then token handling: a tokenised result is tested without its token; a
 * working tokenless URL is cached, otherwise the stream stays 'dynamic' and is
 * re-resolved from the page on every attempt.
 * Resolved/tokenised URLs are never logged, stored or returned in labels.
 * KEEP IN SYNC with src/recorder/resolvers/index.js (parity test).
 */
const hls = require('./hls');
const npo = require('./npo');
const ssrf = require('./ssrf');
const pl = require('./playlist');
const { scanPage, PAGE_TYPES } = require('./scan');
const { analyzeUrl, verifyUrl } = require('./token');
const state = require('./state');

const { ResolveError } = npo;
const RESOLVERS = { hls, npo };
// Site-specific resolvers by hostname. Order matters; a new site is one line.
const REGISTRY = [
    { name: 'npo', match: /(^|\.)(3fm|npo[a-z0-9]*|funx|npoklassiek)\.nl$/i, resolver: npo },
];
const MAX_PLAYLIST_DEPTH = 2;
const MAX_VERIFIED_CANDIDATES = 3;
const SNIFF_TYPES = [
    ...PAGE_TYPES, 'application/dash+xml', 'application/xml', 'application/vnd.apple.mpegurl', 'application/x-mpegurl',
    'audio/mpegurl', 'audio/x-mpegurl', 'audio/x-scpls', 'application/xspf+xml', 'video/x-ms-asf', 'application/pls+xml',
];

function getResolver(sourceType) {
    return RESOLVERS[sourceType || 'hls'] || null;
}

/** Log-safe label of a (possibly tokenised) URL: host + path, long segments hidden, no query, no userinfo. */
function safeUrlLabel(url) {
    try {
        const u = new URL(url);
        const path = u.pathname.split('/').map((s) => (s.length > 24 ? '...' : s)).join('/');
        return `${u.host}${path}`;
    } catch {
        return '(invalid url)';
    }
}

const contentType = (res) => String((res.headers && res.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
const isBlocked = (err) => err && err.name === 'SsrfBlockedError';
function wrapFetchError(err, what) {
    if (err instanceof ResolveError) return err;
    if (isBlocked(err)) return new ResolveError(`${what}: blocked: ${err.message}`);
    if (err && err.name === 'FetchError') return new ResolveError(`${what}: ${err.message}`);
    return new ResolveError(`${what}: request failed`);
}
const SOURCE_SELECTOR = (source) => {
    if (/^iframe:/.test(source)) return { type: 'iframe', hint: source };
    if (source === 'regex') return { type: 'regex', hint: source };
    if (source === 'script-json' || source === 'json-ld') return { type: 'json-key', hint: source };
    return { type: 'attr', hint: source };
};

/** One resolution run; collects candidates/notes for the Test output. */
class Run {
    constructor(item, deps) {
        this.kind = item.kind === 'video' ? 'video' : 'audio';
        this.item = { ...item, kind: this.kind };
        this.deps = deps;
        this.now = deps.now ? deps.now() : Date.now();
        this.fetch = deps.fetch || ((u, i) => ssrf.safeFetch(u, i, deps));
        this.candidates = [];
        this.notes = [];
    }
    reject(url, source, reason) {
        this.candidates.push({ label: safeUrlLabel(url), source, accepted: false, reason });
    }
    accept(url, source) {
        this.candidates.push({ label: safeUrlLabel(url), source, accepted: true, reason: '' });
    }
}

/** Check a candidate really plays for this kind; returns { ok, reason }. */
async function checkCandidate(run, url) {
    const v = await verifyUrl(url, run.fetch);
    if (v.ok && run.kind === 'video' && v.hasVideo === false) {
        return { ok: false, reason: 'audio-only HLS, video requested' };
    }
    return v;
}

async function viaNpo(run, url) {
    try {
        const out = await npo.resolve({ ...run.item, url }, { fetch: run.fetch });
        return { url: out.url, strategy: 'npo', selector: { type: 'regex', hint: 'npo play-api' } };
    } catch (err) {
        throw wrapFetchError(err, 'npo');
    }
}

async function viaPlaylistFile(run, url, text, depth, visited) {
    if (depth >= MAX_PLAYLIST_DEPTH) {
        throw new ResolveError('playlist: nested too deeply');
    }
    if (text.length > pl.PLAYLIST_FILE_MAX_BYTES) {
        throw new ResolveError('playlist: file too large');
    }
    const entries = pl.preferHttps(pl.parsePlaylistFile(text, url));
    if (entries.length === 0) {
        throw new ResolveError('playlist: no stream entries');
    }
    for (const entry of entries) {
        try {
            const cand = await findCandidate(run, entry, depth + 1, visited);
            const check = await checkCandidate(run, cand.url);
            if (!check.ok) {
                run.reject(entry, 'playlist-entry', check.reason);
                continue;
            }
            run.accept(entry, 'playlist-entry');
            return { url: cand.url, strategy: 'playlist', selector: { type: 'regex', hint: `playlist via ${cand.strategy}` }, dynamic: true };
        } catch (err) {
            run.reject(entry, 'playlist-entry', err instanceof ResolveError ? err.message : 'failed');
        }
    }
    throw new ResolveError('playlist: no working entry');
}

async function viaPage(run, url, first) {
    let scan;
    try {
        scan = await scanPage(url, { fetch: run.fetch, kind: run.kind, first });
    } catch (err) {
        throw wrapFetchError(err, 'page');
    }
    for (const c of scan.candidates) {
        if (!c.accepted) run.reject(c.url, c.source, c.reason);
    }
    const ok = scan.candidates.filter((c) => c.accepted);
    const known = {};
    const ranked = pl.rankCandidates(ok, run.kind, known).slice(0, MAX_VERIFIED_CANDIDATES);
    for (const c of ranked) {
        const check = await checkCandidate(run, c.url);
        if (check.ok) {
            run.accept(c.url, c.source);
            return { url: c.url, strategy: 'scan', selector: SOURCE_SELECTOR(c.source) };
        }
        run.reject(c.url, c.source, `verification failed: ${check.reason}`);
    }
    if (scan.candidates.some((c) => !c.accepted && c.reason === pl.DASH_DETAIL) && ok.length === 0) {
        throw new ResolveError(pl.DASH_DETAIL);
    }
    throw new ResolveError('no stream found on page');
}

/** Strategies 2-5 for one URL. Returns { url, strategy, selector?, dynamic? }. */
async function findCandidate(run, url, depth = 0, visited = new Set()) {
    if (visited.has(url)) {
        throw new ResolveError('playlist: loop detected');
    }
    visited.add(url);
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        throw new ResolveError('invalid URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ResolveError('unsupported URL scheme: only http and https are supported (no rtmp, rtsp, mms or rtp)');
    }
    if (pl.isDashPath(url)) {
        throw new ResolveError(pl.DASH_DETAIL);
    }
    if (pl.isHlsPath(url) || (run.kind === 'audio' && pl.isAudioPath(url))) {
        return { url, strategy: 'direct' };
    }
    const site = REGISTRY.find((r) => r.match.test(parsed.hostname));
    if (site) {
        return viaNpo(run, url);
    }
    const failOpen = (reason) => {
        run.notes.push(`${reason}; using the URL as typed`);
        return { url, strategy: 'direct' };
    };
    if (pl.isPlaylistFilePath(url)) {
        let res;
        try {
            res = await run.fetch(url, { maxBytes: pl.PLAYLIST_FILE_MAX_BYTES + 1, truncate: true, bodyTypes: SNIFF_TYPES.concat(['application/octet-stream']) });
        } catch (err) {
            throw wrapFetchError(err, 'playlist');
        }
        if (!res.ok) throw new ResolveError(`playlist: HTTP ${res.status}`);
        const body = await res.text();
        // A .m3u that carries #EXT-X- tags is an HLS playlist, not a list of streams.
        if (pl.looksLikeHls(body)) return { url, strategy: 'direct' };
        return viaPlaylistFile(run, url, body, depth, visited);
    }
    // Sniff: headers first, body only for page/playlist content types.
    let res;
    try {
        res = await run.fetch(url, { headers: { Accept: '*/*' }, bodyTypes: SNIFF_TYPES });
    } catch (err) {
        if (run.kind === 'audio') {
            return failOpen(isBlocked(err) ? 'address not allowed for page scanning' : 'could not read the URL');
        }
        throw wrapFetchError(err, 'page');
    }
    if (!res.ok) {
        if (run.kind === 'audio') return failOpen(`HTTP ${res.status}`);
        throw new ResolveError(`page: HTTP ${res.status}`);
    }
    const type = contentType(res);
    if (type === 'application/dash+xml') {
        throw new ResolveError(pl.DASH_DETAIL);
    }
    if (res.skipped) {
        // audio/*, ogg, octet-stream, video/*: a stream, not a document.
        return { url, strategy: 'direct' };
    }
    const text = await res.text();
    if (pl.looksLikeHls(text)) {
        return { url, strategy: 'direct' };
    }
    if (pl.PLAYLIST_FILE_TYPES.includes(type) || pl.looksLikePlainM3u(text) || /^\s*\[playlist\]/i.test(text)
        || /<asx[\s>]/i.test(text) || (/<playlist[\s>]/i.test(text) && /<location>/i.test(text))) {
        return viaPlaylistFile(run, url, text, depth, visited);
    }
    return viaPage(run, url, Object.assign(res, { bodyText: text }));
}

/**
 * Resolve one stream attempt.
 * @param {{url:string, kind?:string, source_type?:string, resolver_config?:object, resolver_state?:object|string|null}} item
 * @param {{fetch?:Function, lookup?:Function, request?:Function, env?:object, now?:Function, forceProbe?:boolean}} [deps]
 * @returns {Promise<{url:string, strategy:string, mode:string, tokenised:boolean,
 *   tokenless:{works:boolean|null, tried:object[]}, candidates:object[], notes:string[], state:object, cached:boolean}>}
 */
async function resolveStreamUrl(item, deps = {}) {
    const run = new Run(item, deps);
    try {
        return await resolveWith(run, item, deps);
    } catch (err) {
        // The Test button shows what was tried even when nothing was found.
        if (err && typeof err === 'object') {
            err.candidates = run.candidates;
            err.notes = run.notes;
        }
        throw err;
    }
}
async function resolveWith(run, item, deps) {
    const { kind, now } = run;
    const src = state.srcKey(item.url, kind);
    const prev = state.stateFor(item.resolver_state, run.item);
    const make = (cand, extra) => ({
        url: cand.url,
        strategy: cand.strategy,
        mode: extra.mode,
        tokenised: extra.tokenised,
        tokenless: extra.tokenless || { works: null, tried: [] },
        candidates: run.candidates,
        notes: run.notes,
        cached: Boolean(extra.cached),
        state: state.nextState(parseAny(item.resolver_state), {
            src,
            strategy: cand.strategy,
            mode: extra.mode,
            tokenised: extra.tokenised,
            tokenlessUrl: extra.tokenlessUrl,
            selector: cand.selector,
            tokenlessChecked: extra.tokenlessChecked,
        }, now),
    });

    // Cached stable URL (tokenless, or a page result without any token).
    if (!deps.forceProbe && prev && prev.tokenlessUrl && prev.strategy !== 'playlist') {
        const fresh = state.isFresh(prev.tokenlessCheckedAt, now);
        const check = fresh ? { ok: true } : await verifyUrl(prev.tokenlessUrl, run.fetch);
        if (check.ok) {
            run.notes.push(fresh ? 'using the cached stable URL' : 're-verified the cached stable URL');
            return make({ url: prev.tokenlessUrl, strategy: prev.strategy, selector: prev.selector }, {
                mode: prev.mode, tokenised: prev.tokenised, cached: true, tokenlessUrl: prev.tokenlessUrl,
                tokenless: { works: prev.mode === 'tokenless' ? true : null, tried: [] }, tokenlessChecked: !fresh,
            });
        }
        run.notes.push('cached stable URL no longer works; resolving again');
    }
    // Plain typed URL that was already sniffed within the last day: use as is.
    if (!deps.forceProbe && prev && prev.strategy === 'direct' && prev.mode === 'direct' && !prev.tokenised && state.isFresh(prev.verifiedAt, now)) {
        return make({ url: item.url, strategy: 'direct' }, { mode: 'direct', tokenised: false, cached: true });
    }

    const cand = item.source_type === 'npo' ? await viaNpo(run, item.url) : await findCandidate(run, item.url);
    const a = analyzeUrl(cand.url);
    if (!a.tokenised) {
        // Stable URL: keep it for non-direct strategies so the page is not fetched every hour.
        const keep = cand.strategy === 'scan' || cand.strategy === 'npo';
        return make(cand, {
            mode: cand.dynamic ? 'dynamic' : 'direct', tokenised: false,
            tokenlessUrl: keep && !cand.dynamic ? cand.url : undefined, tokenlessChecked: true,
        });
    }
    // Tokenised: test without the token, at most once a day (always in the Test).
    const probe = deps.forceProbe || !prev || !prev.tokenised || !state.isFresh(prev.tokenlessCheckedAt, now);
    const tokenless = { works: null, tried: [] };
    if (cand.dynamic) {
        return make(cand, { mode: 'dynamic', tokenised: true, tokenless, tokenlessChecked: false });
    }
    if (!probe) {
        return make(cand, { mode: cand.strategy === 'direct' ? 'direct' : 'dynamic', tokenised: true, tokenless: { works: false, tried: [] }, tokenlessChecked: false });
    }
    for (const v of a.variants) {
        const check = await verifyUrl(v.url, run.fetch);
        tokenless.tried.push({ label: v.label, ok: check.ok, reason: check.reason });
        if (check.ok && !(run.kind === 'video' && check.hasVideo === false)) {
            tokenless.works = true;
            return make({ ...cand, url: v.url }, { mode: 'tokenless', tokenised: true, tokenless, tokenlessUrl: v.url, tokenlessChecked: true });
        }
    }
    tokenless.works = false;
    return make(cand, { mode: cand.strategy === 'direct' ? 'direct' : 'dynamic', tokenised: true, tokenless, tokenlessChecked: true });
}

function parseAny(raw) {
    return state.parseState(raw);
}

module.exports = {
    getResolver,
    resolveStreamUrl,
    safeUrlLabel,
    RESOLVERS,
    REGISTRY,
    ResolveError,
    DASH_DETAIL: pl.DASH_DETAIL,
};
