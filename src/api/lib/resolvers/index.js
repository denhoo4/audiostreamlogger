/**
 * Resolver registry keyed by streams.source_type. A resolver turns the stored
 * stream URL (a page URL for 'npo') into the URL ffmpeg/ffprobe should open.
 * KEEP IN SYNC with src/recorder/resolvers/index.js.
 */
const hls = require('./hls');
const npo = require('./npo');
const RESOLVERS = { hls, npo };
function getResolver(sourceType) {
    return RESOLVERS[sourceType || 'hls'] || null;
}
/** Log-safe label of a (possibly tokenised) URL: host + path, no query, no userinfo. */
function safeUrlLabel(url) {
    try {
        const u = new URL(url);
        const path = u.pathname.length > 40 ? `${u.pathname.slice(0, 40)}...` : u.pathname;
        return `${u.host}${path}`;
    } catch {
        return '(invalid url)';
    }
}
async function resolveStreamUrl(item, deps) {
    const resolver = getResolver(item.source_type);
    if (!resolver) {
        throw new Error(`unknown source_type ${item.source_type}`);
    }
    return resolver.resolve(item, deps);
}
module.exports = { getResolver, resolveStreamUrl, safeUrlLabel, RESOLVERS };
