// Pure helpers for the "record 63 minutes, keep 60" window. Kept free of
// recorder.js boot side effects so tests can require them directly.
// The worker has its own copy of the parsing in src/worker/hour-window.js (the
// services are separate Docker build contexts); keep the two in sync.
const log = require('./log');

const DEFAULT_RECORD_MINUTES = 63;
const MIN_RECORD_MINUTES = 60;
const MAX_RECORD_MINUTES = 70;
const TAIL_KILL_GRACE_MS = 30 * 1000;

// RECORD_MINUTES: integer 60..70, else the default (with one WARN). 60 = no overlap.
function parseRecordMinutes(env = process.env) {
    const raw = env.RECORD_MINUTES;
    if (raw === undefined || raw === '') {
        return DEFAULT_RECORD_MINUTES;
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < MIN_RECORD_MINUTES || n > MAX_RECORD_MINUTES) {
        log.warn(`recorder: invalid RECORD_MINUTES=${JSON.stringify(raw)} (want an integer ${MIN_RECORD_MINUTES}..${MAX_RECORD_MINUTES}); using ${DEFAULT_RECORD_MINUTES}.`);
        return DEFAULT_RECORD_MINUTES;
    }
    return n;
}

// Seconds every hourly ffmpeg runs past the hour boundary.
function overlapSeconds(env = process.env) {
    return (parseRecordMinutes(env) - 60) * 60;
}

// Epoch ms at which the hour `stamp` (YYYY-MM-DD-HH, LOCAL time) plus the overlap ends.
function tailDeadlineMs(stamp, overlap) {
    const m = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})$/.exec(stamp || '');
    if (!m) {
        return NaN;
    }
    // Date() normalises hour 24 into the next day, and handles DST in local time.
    const hourEnd = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]) + 1, 0, 0, 0);
    return hourEnd.getTime() + overlap * 1000;
}

// A previous-hour ffmpeg is expired once its own -t has had time to finish plus a grace.
function isTailExpired(entry, nowMs, overlap, graceMs = TAIL_KILL_GRACE_MS) {
    if (!entry || !entry.stamp) {
        return false;
    }
    const deadline = tailDeadlineMs(entry.stamp, overlap);
    return Number.isFinite(deadline) && nowMs >= deadline + graceMs;
}

module.exports = {
    parseRecordMinutes,
    overlapSeconds,
    tailDeadlineMs,
    isTailExpired,
    DEFAULT_RECORD_MINUTES,
    TAIL_KILL_GRACE_MS,
};
