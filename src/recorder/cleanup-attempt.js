// Remove the output of an ffmpeg attempt that produced nothing usable (broken
// stream URL: file missing, 0 bytes, or no decodable audio stream), so a dead
// URL leaves zero files and never consumes a part number.
const fs = require('fs');
const { execFile } = require('child_process');

const PROBE_TIMEOUT_MS = 120000;

// Default probe: ffprobe with ARRAY args (never a shell string). Rejects on a
// non-zero exit; err.code === 'ENOENT' means ffprobe itself is missing.
function defaultRunFfprobe(args) {
    return new Promise((resolve, reject) => {
        execFile('ffprobe', args, { timeout: PROBE_TIMEOUT_MS }, (err, stdout) => {
            if (err) {
                reject(err);
                return;
            }
            resolve(String(stdout));
        });
    });
}

// Returns { kept: boolean, reason: string }. Never throws.
async function cleanupEmptyAttempt(outPath, { runFfprobe = defaultRunFfprobe } = {}) {
    let st;
    try {
        st = fs.statSync(outPath);
    } catch {
        return { kept: false, reason: 'missing' };
    }
    const remove = (reason) => {
        try {
            fs.rmSync(outPath, { force: true });
        } catch { /* best-effort */ }
        return { kept: false, reason };
    };
    if (!st.isFile() || st.size === 0) {
        return remove('empty');
    }
    try {
        const out = await runFfprobe(['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'json', outPath]);
        const streams = (JSON.parse(out).streams) || [];
        if (streams.length === 0) {
            return remove('no-audio-stream');
        }
    } catch (err) {
        if (err && err.code === 'ENOENT') {
            // ffprobe unavailable: cannot judge, keep the file (non-destructive).
            return { kept: true, reason: 'ffprobe-unavailable' };
        }
        return remove('undecodable');
    }
    return { kept: true, reason: 'ok' };
}

module.exports = { cleanupEmptyAttempt, defaultRunFfprobe };
