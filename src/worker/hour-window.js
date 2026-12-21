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
    // Test-only knob (default off, logged at worker boot): treat every valid hour
    // as closed so a just-recorded test file is finalised straight away.
    if (treatHoursClosed()) {
        return true;
    }
    const grace = overlapSeconds > 0 ? graceSeconds * 1000 : 0;
    return now.getTime() >= done + grace;
}

// TEST_TREAT_HOURS_CLOSED=1 (test only). Read per call so tests can toggle it.
function treatHoursClosed(env = process.env) {
    return env.TEST_TREAT_HOURS_CLOSED === '1';
}

// 'YYYY-MM-DD-HH' (local) of the hour after `stamp`, or null for a bad stamp.
function nextStamp(stamp) {
    const m = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})$/.exec(stamp || '');
    if (!m) {
        return null;
    }
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]) + 1, 0, 0, 0);
    const p2 = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}`;
}

// Keep-63 fallback for video and derived-audio hours: when the next hour has
// started (now >= hour end) but no file of the next hour exists in the folder
// (any extension, incl. .partN), the stream has a gap there, so the full
// RECORD_MINUTES recording is kept instead of being cut to KEEP_MINUTES.
function shouldKeepFull({ stamp, now, nextHourFileExists }) {
    const hourEnd = hourFileDoneMs(stamp, 0);
    if (!Number.isFinite(hourEnd)) {
        return false;
    }
    return now.getTime() >= hourEnd && !nextHourFileExists;
}

module.exports = { parseWindow, isHourClosed, hourFileDoneMs, shouldKeepFull, nextStamp, treatHoursClosed };
