/**
 * Async child-process helpers for the worker handlers.
 *
 * Long ffprobe/ffmpeg/audiowaveform calls used to run through execFileSync /
 * spawnSync, which blocks the event loop: the 5 s heartbeat timer could not fire
 * during a job, the compose healthcheck went unhealthy and the DB stayed busy.
 * These helpers keep the loop free. `child_process` is looked up at call time
 * (not destructured) so tests can stub it.
 */
const childProcess = require('child_process');
const { ffmpegDecodeToWavArgs, audiowaveformStdinArgs } = require('./exec-args');

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

/** Promise wrapper over execFile (no shell). Resolves with stdout (string). */
function execFileAsync(file, args, options = {}) {
    return new Promise((resolve, reject) => {
        childProcess.execFile(
            file,
            args,
            { encoding: 'utf8', maxBuffer: DEFAULT_MAX_BUFFER, ...options },
            (error, stdout, stderr) => {
                if (error) {
                    if (stderr) {
                        error.message = `${error.message} ${String(stderr).trim().slice(-500)}`;
                    }
                    reject(error);
                    return;
                }
                resolve(String(stdout));
            }
        );
    });
}

/**
 * Run fn(item, index) over items with at most `limit` in flight. Resolves with
 * the results in input order; fn is expected to handle its own errors (a
 * rejection rejects the whole pool after in-flight work settles).
 */
async function runPooled(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const size = Math.max(1, Math.min(limit, items.length));
    const workers = Array.from({ length: size }, async () => {
        while (next < items.length) {
            const index = next;
            next += 1;
            results[index] = await fn(items[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}

/**
 * Generate a peak file for a raw ADTS .aac: ffmpeg decodes to WAV on stdout and
 * that stream is piped straight into audiowaveform's stdin (no ~700 MB buffer).
 * Rejects when either process fails.
 */
function streamAacPeaks(inPath, outPath) {
    return new Promise((resolve, reject) => {
        const decode = childProcess.spawn('ffmpeg', ffmpegDecodeToWavArgs(inPath), {
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const peaks = childProcess.spawn('audiowaveform', audiowaveformStdinArgs(outPath), {
            stdio: ['pipe', 'ignore', 'pipe'],
        });
        let decodeErr = '';
        let peaksErr = '';
        let decodeCode = null;
        let peaksCode = null;
        let failed = false;
        const fail = (error) => {
            if (failed) return;
            failed = true;
            decode.kill();
            peaks.kill();
            reject(error);
        };
        const settle = () => {
            if (failed || decodeCode === null || peaksCode === null) return;
            if (decodeCode !== 0) {
                fail(new Error(`ffmpeg decode-to-wav exited ${decodeCode}: ${decodeErr.trim().slice(-500)}`));
            } else if (peaksCode !== 0) {
                fail(new Error(`audiowaveform (wav stdin) exited ${peaksCode}: ${peaksErr.trim().slice(-500)}`));
            } else {
                resolve();
            }
        };
        decode.stderr.on('data', (d) => {
            decodeErr = (decodeErr + d).slice(-4000);
        });
        peaks.stderr.on('data', (d) => {
            peaksErr = (peaksErr + d).slice(-4000);
        });
        decode.on('error', fail);
        peaks.on('error', fail);
        // audiowaveform may exit early (EPIPE on its stdin): reported via exit code.
        peaks.stdin.on('error', () => {});
        decode.stdout.pipe(peaks.stdin);
        decode.on('close', (code) => {
            decodeCode = code === null ? -1 : code;
            settle();
        });
        peaks.on('close', (code) => {
            peaksCode = code === null ? -1 : code;
            settle();
        });
    });
}

module.exports = { execFileAsync, runPooled, streamAacPeaks, DEFAULT_MAX_BUFFER };
