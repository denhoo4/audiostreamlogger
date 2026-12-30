/**
 * Recorder recordings DB handle (FEAT-002).
 *
 * The recorder opens its OWN long-lived read-write DatabaseSync against the same
 * app.db the api owns, mirroring src/worker/db.js. Like the worker it NEVER
 * issues `PRAGMA journal_mode` — the api owns the journal mode (DELETE). This
 * handle sets ONLY `busy_timeout` (+ `foreign_keys`), and both the open and
 * those PRAGMAs run INSIDE the bounded SQLITE_BUSY retry wrapper so a transient
 * lock held by the api/worker (or a not-yet-ready DB at boot) is ridden out
 * rather than crashing the recorder (the service's not-ready posture).
 *
 * This is a deliberate, bounded relaxation of "the api is the only writer": the
 * recorder writes only recordings rows for the hours it is capturing. The api
 * still owns every schema/config/stream/job write. The ./data mount for the
 * recorder is therefore now read-write (see docker-compose.yml).
 *
 * node:sqlite (DatabaseSync) only — better-sqlite3 does not compile on Node 26.
 */
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DB_PATH || '/usr/src/app/data/app.db';
const SERVICE_NAME = 'recorder';

// Bounded SQLITE_BUSY retry (mirrors src/worker/db.js). The DELETE journal keeps
// a single writer at a time, so another writer's brief lock can make a write
// throw SQLITE_BUSY past busy_timeout; a handful of short synchronous retries
// ride it out.
const BUSY_MAX_ATTEMPTS = 5;
const BUSY_SLEEP_MS = 200;

/**
 * Synchronous sleep via Atomics.wait on a throwaway SharedArrayBuffer (mirrors
 * the worker). A short blocking sleep between retries keeps the loop simple.
 */
function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * True for SQLITE_BUSY: another process holds the lock. node:sqlite puts only
 * "database is locked" in the message and the number in errcode.
 */
function isBusyError(err) {
    return (err.errcode & 0xff) === 5 || /SQLITE_BUSY/i.test(err.message);
}

/**
 * Run `fn`, retrying on SQLITE_BUSY up to BUSY_MAX_ATTEMPTS with a short
 * synchronous sleep between attempts. Any non-busy error (or a busy error on the
 * final attempt) is re-thrown.
 */
function withBusyRetry(fn) {
    for (let attempt = 0; attempt < BUSY_MAX_ATTEMPTS; attempt++) {
        try {
            return fn();
        } catch (err) {
            if (!isBusyError(err) || attempt === BUSY_MAX_ATTEMPTS - 1) {
                throw err;
            }
            sleepSync(BUSY_SLEEP_MS);
        }
    }
}

/**
 * Open the single read-write handle. The open + PRAGMAs run inside the busy
 * retry so a not-yet-migrated DB (api still bootstrapping) or a brief lock is
 * tolerated. NEVER sets journal_mode.
 */
function openDb() {
    return withBusyRetry(() => {
        const db = new DatabaseSync(DB_PATH);
        db.exec('PRAGMA busy_timeout = 5000');
        db.exec('PRAGMA foreign_keys = ON');
        return db;
    });
}

// Split a `YYYY-MM-DD-HH` stamp (currentHourStamp from time-helpers.js) into the
// table's date ('YYYY-MM-DD') + hour ('HH') columns. Returns null for a stamp
// that does not match the expected shape so a caller never writes a garbage row.
function parseStamp(stamp) {
    const m = /^(\d{4}-\d{2}-\d{2})-(\d{2})$/.exec(String(stamp));
    if (!m) {
        return null;
    }
    return { date: m[1], hour: m[2] };
}

// INSERT the hour row on record start with status 'recording' and segment_count
// 1. file_path is the primary name `<folder>-<stamp>.<ext>` (segmentOutputName
// attempt 0 with the stream's resolved codec extension — FEAT-002). ext defaults
// to 'mp3' so existing callers/tests stay on today's behaviour. ON
// CONFLICT(stream_folder,date,hour) DO NOTHING so a retry/catch-up start for an
// hour already tracked never clobbers a 'partial'/'complete' row.
//
// mediaType ('audio' | 'video') is stored in recordings.media_type; when omitted
// it is derived from ext. A schema without the column (api not yet migrated)
// falls back to the legacy insert.
const VIDEO_EXTS = new Set(['mkv', 'mp4', 'ts']);
const mediaTypeSupport = new WeakSet();
function hasMediaType(db) {
    if (mediaTypeSupport.has(db)) {
        return true;
    }
    try {
        if (db.prepare('PRAGMA table_info(recordings)').all().some((c) => c.name === 'media_type')) {
            mediaTypeSupport.add(db);
            return true;
        }
    } catch {
        /* no recordings table */
    }
    return false; // not cached: the api may add the column after we boot
}
function upsertRecordingStart(db, { folder, stamp, ext = 'mp3', mediaType }) {
    const parts = parseStamp(stamp);
    if (!parts) {
        throw new Error(`recorder: cannot parse hour stamp ${JSON.stringify(stamp)}`);
    }
    const filePath = `${folder}-${stamp}.${ext}`;
    const media = mediaType || (VIDEO_EXTS.has(String(ext).toLowerCase()) ? 'video' : 'audio');
    return withBusyRetry(() => {
        if (hasMediaType(db)) {
            db.prepare(
                `INSERT INTO recordings (stream_folder, date, hour, file_path, status, segment_count, media_type)
                 VALUES (?, ?, ?, ?, 'recording', 1, ?)
                 ON CONFLICT (stream_folder, date, hour) DO NOTHING`
            ).run(folder, parts.date, parts.hour, filePath, media);
            return;
        }
        db.prepare(
            `INSERT INTO recordings (stream_folder, date, hour, file_path, status, segment_count)
             VALUES (?, ?, ?, ?, 'recording', 1)
             ON CONFLICT (stream_folder, date, hour) DO NOTHING`
        ).run(folder, parts.date, parts.hour, filePath);
    });
}

// A mid-hour segment restart (attempt >= 1) flips the hour row to 'partial' and
// sets segment_count = attempt + 1 (.part2 == attempt 1, matching
// backoff-helpers.js::segmentOutputName). Only touches an existing row for the
// hour (the start insert already created it); updated_at is bumped.
function markSegment(db, { folder, stamp, attempt }) {
    const parts = parseStamp(stamp);
    if (!parts) {
        throw new Error(`recorder: cannot parse hour stamp ${JSON.stringify(stamp)}`);
    }
    const segmentCount = (Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0) + 1;
    return withBusyRetry(() => {
        db.prepare(
            `UPDATE recordings
                SET status = 'partial',
                    segment_count = ?,
                    updated_at = datetime('now')
              WHERE stream_folder = ? AND date = ? AND hour = ?`
        ).run(segmentCount, folder, parts.date, parts.hour);
    });
}

// Sets size_bytes and flips the row to 'complete'. An already-'partial' row
// (hour with .partN files) stays 'partial'. gap_seconds/has_silence are no longer
// written (columns are kept, no migration). Only touches an existing row.
function markComplete(db, { folder, stamp, sizeBytes }) {
    const parts = parseStamp(stamp);
    if (!parts) {
        throw new Error(`recorder: cannot parse hour stamp ${JSON.stringify(stamp)}`);
    }
    const size = Number.isFinite(sizeBytes) ? Math.floor(sizeBytes) : null;
    return withBusyRetry(() => {
        db.prepare(
            `UPDATE recordings
                SET status = CASE WHEN status = 'partial' THEN 'partial' ELSE 'complete' END,
                    size_bytes = ?,
                    updated_at = datetime('now')
              WHERE stream_folder = ? AND date = ? AND hour = ?`
        ).run(size, folder, parts.date, parts.hour);
    });
}
// Drop a still-'recording' row for an hour whose attempt left no files (broken
// stream URL), so a dead URL leaves no trace. Rows in any other status are kept.
function deleteRecordingRow(db, { folder, stamp }) {
    const parts = parseStamp(stamp);
    if (!parts) {
        throw new Error(`recorder: cannot parse hour stamp ${JSON.stringify(stamp)}`);
    }
    return withBusyRetry(() => {
        db.prepare(
            `DELETE FROM recordings
              WHERE stream_folder = ? AND date = ? AND hour = ? AND status = 'recording'`
        ).run(folder, parts.date, parts.hour);
    });
}
// Video hours: store what is being captured on the hour row (the columns come
// from the api migration; callers wrap this in dbWrite so an old schema only logs).
function setVideoInfo(db, { folder, stamp, videoCodec, width, height }) {
    const parts = parseStamp(stamp);
    if (!parts) {
        throw new Error(`recorder: cannot parse hour stamp ${JSON.stringify(stamp)}`);
    }
    return withBusyRetry(() => {
        db.prepare(
            `UPDATE recordings
                SET video_codec = ?, width = ?, height = ?, updated_at = datetime('now')
              WHERE stream_folder = ? AND date = ? AND hour = ?`
        ).run(videoCodec || null, Number.isFinite(width) ? width : null, Number.isFinite(height) ? height : null,
            folder, parts.date, parts.hour);
    });
}
// Persists the resolver state (JSON object, never a URL) of one stream, looked up
// by folder. A missing column (api not migrated yet) is tolerated by the caller's
// dbWrite wrapper, which logs and moves on.
function saveResolverState(db, { folder, state }) {
    const text = state === null || state === undefined ? null : JSON.stringify(state);
    return withBusyRetry(() => {
        db.prepare('UPDATE streams SET resolver_state = ? WHERE folder = ? AND derived_from IS NULL').run(text, folder);
    });
}
// Publishes "the recorder is alive" for the api's Telegram monitor, which cannot
// read this container's /tmp/heartbeat. Upserts app_config.recorder_last_heartbeat.
function writeHeartbeat(db, now = new Date()) {
    return withBusyRetry(() => {
        db.prepare(
            `INSERT INTO app_config (key, value) VALUES ('recorder_last_heartbeat', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        ).run(now.toISOString());
    });
}
module.exports = {
    openDb,
    writeHeartbeat,
    withBusyRetry,
    sleepSync,
    parseStamp,
    upsertRecordingStart,
    markSegment,
    markComplete,
    deleteRecordingRow,
    setVideoInfo,
    saveResolverState,
    DB_PATH,
    SERVICE_NAME,
};
