/**
 * Pure playlist helpers: HLS master/media parsing, candidate ranking, ad
 * filtering, and the small radio playlist files (.pls .m3u .asx .xspf).
 * KEEP IN SYNC with src/recorder/resolvers/playlist.js (parity test).
 */
const DASH_DETAIL = 'DASH is not supported, use the HLS (.m3u8) variant';
const AUDIO_EXTS = ['.mp3', '.aac', '.ogg', '.opus', '.flac'];
const AD_RE = /(^|[/_.-])(ssai|dai|preroll|ads?|advert\w*|vast)([/_.-]|$)/i;
const PLAYLIST_FILE_EXTS = ['.pls', '.m3u', '.asx', '.xspf'];
const PLAYLIST_FILE_TYPES = ['audio/x-scpls', 'audio/x-mpegurl', 'application/xspf+xml', 'video/x-ms-asf', 'application/pls+xml'];
const PLAYLIST_FILE_MAX_BYTES = 256 * 1024;

function pathOf(url) {
    try {
        return new URL(url).pathname.toLowerCase();
    } catch {
        return '';
    }
}
const isHlsPath = (url) => pathOf(url).endsWith('.m3u8');
const isDashPath = (url) => pathOf(url).endsWith('.mpd');
const isAudioPath = (url) => AUDIO_EXTS.some((e) => pathOf(url).endsWith(e));
const isPlaylistFilePath = (url) => PLAYLIST_FILE_EXTS.some((e) => pathOf(url).endsWith(e));
const isAdUrl = (url) => AD_RE.test(pathOf(url));

/** A body is HLS when it starts with #EXTM3U and carries #EXT-X- tags. */
function looksLikeHls(text) {
    const t = String(text || '').replace(/^\uFEFF/, '').trimStart();
    return t.startsWith('#EXTM3U') && /#EXT-X-/.test(t);
}
/** Plain (non-HLS) m3u list: #EXTM3U or bare URL lines without #EXT-X- tags. */
function looksLikePlainM3u(text) {
    const t = String(text || '').replace(/^\uFEFF/, '').trimStart();
    return !looksLikeHls(t) && (t.startsWith('#EXTM3U') || /^https?:\/\//i.test(t));
}

function parseAttrs(line) {
    const out = {};
    const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
    let m;
    while ((m = re.exec(line)) !== null) {
        out[m[1]] = m[3] !== undefined ? m[3] : m[2];
    }
    return out;
}

/**
 * Parse an HLS playlist. Returns { type:'master'|'media'|'none', variants, segments }.
 * Image and I-frame variants are ignored. A variant is audio-only when it has no
 * RESOLUTION and no video codec.
 */
function parseHls(text, baseUrl) {
    const lines = String(text || '').split(/\r?\n/).map((l) => l.trim());
    if (!lines.some((l) => l.startsWith('#EXTM3U'))) {
        return { type: 'none', variants: [], segments: [] };
    }
    const variants = [];
    const segments = [];
    let pending = null;
    for (const line of lines) {
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
            pending = parseAttrs(line.slice('#EXT-X-STREAM-INF:'.length));
        } else if (line && !line.startsWith('#')) {
            let abs;
            try {
                abs = new URL(line, baseUrl).toString();
            } catch {
                pending = null;
                continue;
            }
            if (pending) {
                const codecs = pending.CODECS || '';
                const hasVideo = Boolean(pending.RESOLUTION) || /avc1|hvc1|hev1|vp0?9|av01/i.test(codecs);
                const [w, h] = (pending.RESOLUTION || '').split('x').map(Number);
                variants.push({
                    url: abs,
                    bandwidth: Number(pending.BANDWIDTH) || 0,
                    pixels: (w || 0) * (h || 0),
                    resolution: pending.RESOLUTION || null,
                    codecs,
                    audioOnly: !hasVideo,
                });
                pending = null;
            } else {
                segments.push(abs);
            }
        }
    }
    return { type: variants.length > 0 ? 'master' : 'media', variants, segments };
}

/** Does a master have a variant matching `kind` (video needs video; audio always ok)? */
function masterSuits(master, kind) {
    if (kind === 'video') {
        return master.variants.some((v) => !v.audioOnly);
    }
    return master.variants.length > 0;
}
/** Best variant of a master for `kind` (used to verify; the master URL stays the result). */
function bestVariant(master, kind) {
    const vs = master.variants.filter((v) => !isAdUrl(v.url));
    const pool = vs.length ? vs : master.variants;
    if (kind === 'video') {
        const withVideo = pool.filter((v) => !v.audioOnly);
        return (withVideo.length ? withVideo : pool).slice().sort((a, b) => b.pixels - a.pixels || b.bandwidth - a.bandwidth)[0] || null;
    }
    const audioOnly = pool.filter((v) => v.audioOnly);
    return (audioOnly.length ? audioOnly : pool).slice().sort((a, b) => a.bandwidth - b.bandwidth)[0] || null;
}

/**
 * Order candidates { url, ... } for `kind`: ad URLs dropped (reported by the caller),
 * HLS masters before media/other; for audio mp3/aac before HLS. Stable. `kinds`
 * optionally maps url -> 'master'|'media' when already known.
 */
function rankCandidates(cands, kind, known = {}) {
    const score = (c) => {
        let s = 0;
        if (isHlsPath(c.url)) s += known[c.url] === 'master' ? 3 : 2;
        if (kind === 'audio' && isAudioPath(c.url)) s += 4;
        return s;
    };
    return cands
        .map((c, i) => ({ c, i, s: score(c) }))
        .sort((a, b) => b.s - a.s || a.i - b.i)
        .map((x) => x.c);
}

// --- radio playlist files -------------------------------------------------

function xmlUnescape(s) {
    return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}
/** Extract stream URLs from a .pls/.m3u/.asx/.xspf body (absolute http/https only, in order). */
function parsePlaylistFile(text, baseUrl) {
    const body = String(text || '').replace(/^\uFEFF/, '');
    const raw = [];
    if (/^\s*\[playlist\]/i.test(body)) {
        const files = [];
        for (const line of body.split(/\r?\n/)) {
            const m = /^\s*File(\d+)\s*=\s*(.+?)\s*$/i.exec(line);
            if (m) files.push([Number(m[1]), m[2]]);
        }
        files.sort((a, b) => a[0] - b[0]).forEach((f) => raw.push(f[1]));
    } else if (/<asx[\s>]/i.test(body)) {
        const re = /<ref\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi;
        let m;
        while ((m = re.exec(body)) !== null) raw.push(xmlUnescape(m[1]));
    } else if (/<playlist[\s>]/i.test(body) && /<location>/i.test(body)) {
        const re = /<location>\s*([^<]+?)\s*<\/location>/gi;
        let m;
        while ((m = re.exec(body)) !== null) raw.push(xmlUnescape(m[1]));
    } else {
        for (const line of body.split(/\r?\n/)) {
            const t = line.trim();
            if (t && !t.startsWith('#')) raw.push(t);
        }
    }
    const out = [];
    for (const r of raw) {
        try {
            const u = new URL(r, baseUrl);
            if ((u.protocol === 'http:' || u.protocol === 'https:') && !out.includes(u.toString())) {
                out.push(u.toString());
            }
        } catch { /* skip */ }
    }
    return out;
}
/** https first, otherwise keep order. */
function preferHttps(urls) {
    return [...urls.filter((u) => u.startsWith('https:')), ...urls.filter((u) => !u.startsWith('https:'))];
}

module.exports = {
    DASH_DETAIL,
    PLAYLIST_FILE_TYPES,
    PLAYLIST_FILE_MAX_BYTES,
    isHlsPath,
    isDashPath,
    isAudioPath,
    isPlaylistFilePath,
    isAdUrl,
    looksLikeHls,
    looksLikePlainM3u,
    parseHls,
    masterSuits,
    bestVariant,
    rankCandidates,
    parsePlaylistFile,
    preferHttps,
};
