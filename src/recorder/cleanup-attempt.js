// Remove the output of an ffmpeg attempt that produced nothing usable (broken
// stream URL: file missing, 0 bytes, or no decodable audio stream), so a dead
// URL leaves zero files and never consumes a part number.
const fs = require('fs');
const { execFile } = require('child_process');

const PROBE_TIMEOUT_MS = 120000;
// ffprobe reads a fragmented MP4 hour (1-3 GB) from start to end. Files this big
// are probed one at a time, so that video streams ending together do not slow
// each other down past the timeout. Small files (audio, dead URLs) never wait.
const LARGE_FILE_BYTES = 256 * 1024 * 1024;
let largeProbeQueue = Promise.resolve();

function runQueued(fn) {
    const result = largeProbeQueue.then(fn);
    largeProbeQueue = result.catch(() => {});
    return result;
}

// True when the probe was stopped (timeout or signal) instead of ffprobe itself
// rejecting the file: that says nothing about the file.
function probeWasInterrupted(err) {
    return Boolean(err && (err.killed || err.signal));
}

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
async function cleanupEmptyAttempt(outPath, { runFfprobe = defaultRunFfprobe, largeFileBytes = LARGE_FILE_BYTES } = {}) {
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
        const probe = () => runFfprobe(['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'json', outPath]);
        const out = await (st.size >= largeFileBytes ? runQueued(probe) : probe());
        const streams = (JSON.parse(out).streams) || [];
        if (streams.length === 0) {
            return remove('no-audio-stream');
        }
    } catch (err) {
        if (err && err.code === 'ENOENT') {
            // ffprobe unavailable: cannot judge, keep the file (non-destructive).
            return { kept: true, reason: 'ffprobe-unavailable' };
        }
        if (probeWasInterrupted(err)) {
            // Slow disk or shutdown: never delete a recording that was not judged.
            return { kept: true, reason: 'probe-interrupted' };
        }
        return remove('undecodable');
    }
    return { kept: true, reason: 'ok' };
}

module.exports = { cleanupEmptyAttempt, defaultRunFfprobe };
