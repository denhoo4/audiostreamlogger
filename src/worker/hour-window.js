// Pure helpers for the "record RECORD_MINUTES, keep KEEP_MINUTES" window.
// The recorder has its own copy of the RECORD_MINUTES parsing in
// src/recorder/record-window.js (separate Docker build contexts); keep in sync.
const log = require('./log');

const DEFAULT_RECORD_MINUTES = 63;
const DEFAULT_KEEP_MINUTES = 60;
const MIN_RECORD_MINUTES = 60;
const MAX_RECORD_MINUTES = 70;
const warned = new Set();

function warnOnce(message) {
    if (!warned.has(message)) {
        warned.add(message);
        log.warn(message);
    }
}

function parseInteger(env, name, min, max, fallback) {
    const raw = env[name];
    if (raw === undefined || raw === '') {
        return fallback;
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
        warnOnce(`worker: invalid ${name}=${JSON.stringify(raw)} (want an integer ${min}..${max}); using ${fallback}.`);
        return fallback;
    }
    return n;
}

// -> { recordSeconds, keepSeconds, overlapSeconds }. RECORD_MINUTES 60..70
// (default 63), KEEP_MINUTES 1..RECORD_MINUTES (default 60).
function parseWindow(env = process.env) {
    const recordMinutes = parseInteger(env, 'RECORD_MINUTES', MIN_RECORD_MINUTES, MAX_RECORD_MINUTES, DEFAULT_RECORD_MINUTES);
    const keepMinutes = parseInteger(env, 'KEEP_MINUTES', 1, recordMinutes, DEFAULT_KEEP_MINUTES);
    return {
        recordSeconds: recordMinutes * 60,
        keepSeconds: keepMinutes * 60,
        overlapSeconds: (recordMinutes - 60) * 60,
    };
}

// Epoch ms at which the recorder's ffmpeg for hour `stamp` (YYYY-MM-DD-HH, LOCAL
// time) has finished: hour end + overlap.
function hourFileDoneMs(stamp, overlapSeconds) {
    const m = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})$/.exec(stamp || '');
    if (!m) {
        return NaN;
    }
    const hourEnd = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]) + 1, 0, 0, 0);
    return hourEnd.getTime() + overlapSeconds * 1000;
}

// True when the file of hour `stamp` can no longer be growing. With an overlap
// the recorder keeps writing until hour end + overlap, so wait for that plus a
// grace. Without an overlap this is simply "the hour is over".
function isHourClosed(stamp, now, overlapSeconds, graceSeconds = 60) {
    const done = hourFileDoneMs(stamp, overlapSeconds);
    if (!Number.isFinite(done)) {
        return false;
    }
    const grace = overlapSeconds > 0 ? graceSeconds * 1000 : 0;
    return now.getTime() >= done + grace;
}

module.exports = { parseWindow, isHourClosed, hourFileDoneMs };
