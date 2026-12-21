/**
 * Direct HLS "resolver": the stored URL is already the stream URL.
 * KEEP IN SYNC with src/recorder/resolvers/hls.js (separate Docker contexts,
 * a parity test compares the two files).
 */
async function resolve(item) {
    return { url: item.url };
}
module.exports = { resolve };
