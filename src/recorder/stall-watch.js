/**
 * Stops a recording whose ffmpeg is still running but no longer writes anything, so
 * that the recorder starts a new part. The input timeout (-rw_timeout) does not see
 * this: a live HLS playlist that keeps loading without new segments, for example,
 * still delivers data.
 *
 * Every output is written with -flush_packets 1, so a healthy recording grows every
 * few seconds, also when the source is silent. It counts checks and not time on the
 * clock: after a pause of the machine a recording gets the full period again.
 */
const fs = require('fs');
const { VIDEO_HEALTHY_RUN_MS } = require('./backoff-helpers');

const CHECK_INTERVAL_MS = 15 * 1000;
// Checks in a row without growth before a recording is stopped (2 minutes).
const MAX_STILL_CHECKS = 8;

// Total size of the outputs; a file that does not exist (yet) counts as empty.
// null when the disk cannot tell: that says nothing about the recording.
function sizeOf(paths) {
    let total = 0;
    for (const p of paths) {
        try {
            total += fs.statSync(p).size;
        } catch (err) {
            if (err.code !== 'ENOENT') {
                return null;
            }
        }
    }
    return total;
}

// Called at the start of ffmpeg. `entry` is the one in the running map. `onHealthy`
// is called once with the run length, when the recording still grows a minute after its start.
function watch(entry, command, outputs, startedAt, onHealthy = () => {}) {
    entry.onHealthy = onHealthy;
    entry.watch = { outputs, startedAt, size: 0, still: 0, grewAt: startedAt, mediaTime: null };
    command.on('stderr', (line) => {
        const m = /\btime=(\d+:\d+:\d+)/.exec(line);
        if (m) {
            entry.watch.mediaTime = m[1];
        }
    });
}

// How long the recording ran. A stalled one only counts until its last growth, so a
// source that never delivers anything gets the normal backoff and failure counter.
function runLength(entry, nowMs = Date.now()) {
    return (entry.stalled ? entry.watch.grewAt : nowMs) - entry.watch.startedAt;
}

function createStallWatch({ running, currentStamp, stop, log, now = Date.now, maxStill = MAX_STILL_CHECKS }) {
    return function check() {
        for (const [folder, entry] of running) {
            const w = entry.watch;
            // Left alone: not started yet, already ending (its files are being checked),
            // or of the previous hour, which ends by itself and needs no new part.
            if (!w || entry.exited || entry.stalled || entry.intentionalStop || entry.stamp !== currentStamp()) {
                continue;
            }
            const size = sizeOf(w.outputs);
            if (size === null) {
                continue;
            }
            if (size !== w.size) {
                w.size = size;
                w.still = 0;
                w.grewAt = now();
                // Not left to the end of the run: a previous-hour recording that is
                // stopped past its window never reports a clean end.
                const ranMs = runLength(entry, w.grewAt);
                if (!entry.healthy && ranMs >= VIDEO_HEALTHY_RUN_MS) {
                    entry.healthy = true;
                    entry.onHealthy(ranMs);
                }
                continue;
            }
            w.still += 1;
            if (w.still < maxStill) {
                continue;
            }
            entry.stalled = true;
            log.error(`recorder: folder ${folder} has written nothing since ${new Date(w.grewAt).toISOString()} (${size} bytes, ffmpeg at ${w.mediaTime || 'no media time'}); restarting this recording.`);
            stop(entry.command);
        }
    };
}

module.exports = { createStallWatch, watch, runLength, sizeOf, CHECK_INTERVAL_MS, MAX_STILL_CHECKS };
