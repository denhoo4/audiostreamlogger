// Pure, side-effect-free helpers for the per-stream recorder supervisor.
// Kept in a separate module (mirroring time-helpers.js) so tests can require
// them without triggering recorder.js's boot side effects (DB read, cron
// register, signal handlers). No fs, no ffmpeg, no requiring recorder.js.

// Capped exponential backoff delay for restart attempt `attempt` (0-based).
// Grows as baseMs * 2**attempt, clamped into [baseMs, capMs]. A 0 or negative
// attempt is treated as 0 (returns baseMs); a very large attempt saturates at
// capMs without overflowing to Infinity. Guarantees a sane positive delay so
// the supervisor never busy-loops.
function backoffDelayMs(attempt, { baseMs, capMs }) {
    const n = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
    // Cap the exponent so 2**n cannot overflow to Infinity for huge attempts;
    // once baseMs * 2**n exceeds capMs the result is capMs anyway.
    const exponent = Math.min(n, 1023);
    const raw = baseMs * Math.pow(2, exponent);
    const clamped = Math.min(capMs, raw);
    return Math.max(baseMs, clamped);
}

// True only when more than `floorSeconds` remain in the current hour, meaning a
// mid-hour restart is still worth scheduling. Once the remaining time drops to
// the floor (or below), the hour is about to roll over and the next hourly cron
// tick takes over, so no restart is scheduled.
function shouldRestartWithinHour(remainingSeconds, floorSeconds) {
    return remainingSeconds > floorSeconds;
}

// Output filename for a given restart attempt (D2 in the plan). Attempt 0 keeps
// the EXACT current name `<folder>-<stamp>.<ext>` so the normal/catch-up path and
// all downstream consumers are unchanged. A mid-hour restart (attempt >= 1)
// writes a distinct same-hour segment `<folder>-<stamp>.part<attempt+1>.<ext>`
// (.part2, .part3, ...) so it never overwrites audio already captured.
//
// `ext` is the per-stream codec extension (mp3/opus/flac resolved via
// encoding.js); it defaults to 'mp3' so existing call sites and tests that omit
// it stay on today's behaviour (FEAT-002, design §5.1).
function segmentOutputName(folder, stamp, attempt, ext = 'mp3') {
    const n = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
    if (n === 0) {
        return `${folder}-${stamp}.${ext}`;
    }
    return `${folder}-${stamp}.part${n + 1}.${ext}`;
}

// Start backoff for audio and video streams: after `failures` consecutive failed
// starts wait 1, 2, 5, then 10 minutes (capped).
const VIDEO_BACKOFF_STEPS_MS = [60000, 120000, 300000, 600000];
// A run of at least this long counts as a healthy start and resets the counter.
const VIDEO_HEALTHY_RUN_MS = 60 * 1000;

// Delay before the next start attempt; 0 failures -> no delay.
function videoStartBackoffMs(failures) {
    const n = Number.isFinite(failures) && failures > 0 ? Math.floor(failures) : 0;
    if (n === 0) {
        return 0;
    }
    return VIDEO_BACKOFF_STEPS_MS[Math.min(n, VIDEO_BACKOFF_STEPS_MS.length) - 1];
}

// New failure count after an attempt that ran `runMs` (null = never started).
function nextVideoFailures(failures, runMs) {
    if (Number.isFinite(runMs) && runMs >= VIDEO_HEALTHY_RUN_MS) {
        return 0;
    }
    return (Number.isFinite(failures) && failures > 0 ? Math.floor(failures) : 0) + 1;
}

// Per-folder start backoff on top of the two pure helpers above. `map` holds
// { failures, notBefore } per folder. `seed` lets a restarted recorder continue
// the persisted failure count instead of starting from 0.
function createStartBackoff({ now = Date.now } = {}) {
    const map = new Map();
    return {
        map,
        blocked: (folder) => {
            const e = map.get(folder);
            return Boolean(e && now() < e.notBefore);
        },
        // -> { failures, delayMs }; failures 0 means a healthy-length run cleared the counter.
        noteFailure: (folder, runMs, seed = 0) => {
            const prev = map.get(folder);
            const failures = nextVideoFailures(prev ? prev.failures : seed, runMs);
            const delayMs = videoStartBackoffMs(failures);
            map.set(folder, { failures, notBefore: failures === 0 ? 0 : now() + delayMs });
            return { failures, delayMs };
        },
        noteClean: (folder) => map.delete(folder),
        forget: (folder) => map.delete(folder),
    };
}
module.exports = {
    backoffDelayMs,
    createStartBackoff,
    shouldRestartWithinHour,
    segmentOutputName,
    videoStartBackoffMs,
    nextVideoFailures,
    VIDEO_HEALTHY_RUN_MS,
};
