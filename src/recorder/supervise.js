// Pure start-decision for the simple recorder (60s supervision loop + hourly
// tick). No ffmpeg, no DB; scanHour is the only fs touch and is a thin readdir.
// Kept separate from recorder.js so tests can require it without boot side effects.
const fs = require('fs');
const path = require('path');
const { segmentOutputName } = require('./backoff-helpers');

// Do not start a new ffmpeg when fewer seconds than this remain in the hour: the
// hourly tick is about to start the next hour anyway and a tiny file is useless.
const MIN_REMAINING_SECONDS = 30;

// decideStart({running, secondsLeft, minRemaining, primaryExists, existingParts, folder, stamp, ext})
//   -> {action:'skip', reason} | {action:'start', outputName, partNumber}
// - running: a recording for this stream is already in flight -> skip.
// - primaryExists false (and no parts) -> record into the primary file.
// - otherwise the next free part number N >= 2 (max existing + 1, gaps allowed).
function decideStart({
    running,
    secondsLeft,
    minRemaining = MIN_REMAINING_SECONDS,
    primaryExists,
    existingParts = [],
    folder,
    stamp,
    ext = 'mp3',
}) {
    if (running) {
        return { action: 'skip', reason: 'running' };
    }
    if (!(secondsLeft >= minRemaining)) {
        return { action: 'skip', reason: 'too-little-time-left' };
    }
    const parts = Array.isArray(existingParts) ? existingParts.filter((n) => Number.isInteger(n) && n >= 2) : [];
    if (!primaryExists && parts.length === 0) {
        return { action: 'start', outputName: segmentOutputName(folder, stamp, 0, ext), partNumber: 1 };
    }
    const next = Math.max(1, ...parts) + 1;
    return { action: 'start', outputName: segmentOutputName(folder, stamp, next - 1, ext), partNumber: next };
}

// Scan a stream folder for one hour's files: the primary `<folder>-<stamp>.<ext>`
// (any extension, codec may change mid-hour) and `<folder>-<stamp>.partN.<ext>`.
// Returns { primary: [names], parts: [{n, name}] } (names only, no temp files).
function scanHour(dir, folder, stamp) {
    let entries = [];
    try {
        entries = fs.readdirSync(dir);
    } catch {
        return { primary: [], parts: [] };
    }
    const prefix = `${folder}-${stamp}.`;
    const primary = [];
    const parts = [];
    for (const name of entries) {
        if (!name.startsWith(prefix)) {
            continue;
        }
        const rest = name.slice(prefix.length);
        const m = /^part(\d+)\.[a-z0-9]+$/.exec(rest);
        if (m) {
            parts.push({ n: Number(m[1]), name });
        } else if (/^[a-z0-9]+$/.test(rest)) {
            primary.push(name);
        }
    }
    return { primary, parts };
}

// A running entry is stale when it belongs to an hour other than the current one
// (its ffmpeg should have ended at the hour boundary). Entries without a stamp are never stale.
function isStaleEntry(entry, currentStamp) {
    return Boolean(entry && entry.stamp && entry.stamp !== currentStamp);
}

// Hour guard for a stream converted between audio and video: the same folder slug
// is used under audio/ and video/, and recordings has UNIQUE(stream_folder, date,
// hour). A start for `stamp` is refused while the OTHER kind's base dir already
// holds a recording (primary or .partN) of that hour, so one hour never belongs
// to two kinds and no part file collides. Peak/other sidecar files do not count.
function otherKindHasHour(baseOther, folder, stamp) {
    const { primary, parts } = scanHour(path.join(baseOther, folder), folder, stamp);
    return parts.length > 0 || primary.some((name) => !name.endsWith('.json'));
}
// The stream item to restart with: the CURRENT streams row for `folder` (so an
// edited kind/url/options applies at the hour rollover), not the item captured
// when the previous ffmpeg started. `result` is readStreamsResult()'s shape
// ({ok, streams}). A failed DB read keeps the captured item (fail open); a stream
// that is gone yields null (nothing to restart).
function freshItem(result, folder, captured) {
    if (!result || !result.ok) {
        return captured;
    }
    return result.streams.find((s) => s.folder === folder) || null;
}
module.exports = { decideStart, scanHour, isStaleEntry, otherKindHasHour, freshItem, MIN_REMAINING_SECONDS };
