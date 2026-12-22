/**
 * Worker-side writes to the shared `recordings` table (FEAT-003).
 *
 * The api owns the schema + config/stream/job writes; the worker owns ONLY the
 * per-file metadata it discovers while processing (duration_seconds/size_bytes)
 * and the removal of a row when the cleaner unlinks its file. Both run over the
 * worker's own RW handle (src/worker/db.js) and are wrapped in withBusyRetry so
 * the api's brief write lock is ridden out (MEDIUM-1 / NFR-4).
 *
 * Row grain matches FEAT-001: one row per (stream_folder, date, hour) hour-slot.
 * A `.partN` segment folds into the same hour row. The stamp is the recorder's
 * `YYYY-MM-DD-HH` local stamp; here it is split into `date` ('YYYY-MM-DD') and
 * `hour` ('HH') to match the table's two columns.
 */
const { withBusyRetry } = require('./db');

const VIDEO_EXTS = new Set(['mkv', 'mp4', 'ts']);

/** 'video' for a video container extension (or a path ending in one), else 'audio'. */
function mediaTypeOf(extOrPath) {
    const ext = String(extOrPath || '').split('.').pop().toLowerCase();
    return VIDEO_EXTS.has(ext) ? 'video' : 'audio';
}

// Does the recordings table have the media_type column? Only a positive answer is
// cached per handle (the api may add the column while this process runs); old
// schemas (api not yet migrated, test DBs) keep working without it.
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
    return false;
}

// Split a 'YYYY-MM-DD-HH' stamp into { date, hour } matching the recordings
// table columns, or null when the stamp is not the expected shape.
function splitStamp(stamp) {
    if (typeof stamp !== 'string') {
        return null;
    }
    const match = stamp.match(/^(\d{4}-\d{2}-\d{2})-(\d{2})$/);
    if (!match) {
        return null;
    }
    return { date: match[1], hour: match[2] };
}

/**
 * Fill duration_seconds + size_bytes on the (stream_folder,date,hour) row.
 *
 * - If the row exists: UPDATE its duration_seconds/size_bytes/updated_at. The
 *   hour's status is left untouched (the recorder's finalise owns it).
 * - If no row exists yet (the recorder has not written one, or backfill has not
 *   run): INSERT one with status 'complete', segment_count = max(part,1), and
 *   file_path `${folder}/${folder}-${stamp}.${ext}` (ext is the real codec
 *   extension, default 'mp3'). `ext` is consulted ONLY on the INSERT branch; the
 *   UPDATE branch keys on (folder,date,hour) only.
 *
 * FEAT-004: capture no longer writes `.partN` so `part` is 1 for every new file;
 * a reconciled LEGACY multi-part hour (`part` > 1 still parses for READ
 * back-compat) folds to a 'complete' hour — the mid-hour 'partial' status was
 * retired. segment_count still reflects the part count on insert so a folded
 * legacy hour keeps its count.
 *
 * Returns true when a row was written. Throws only on a non-busy DB error.
 */
function upsertRecordingMeta(db, { folder, stamp, durationSeconds, sizeBytes, part, ext = 'mp3' }) {
    const split = splitStamp(stamp);
    if (split === null) {
        return false;
    }
    const { date, hour } = split;
    const segment = typeof part === 'number' && part > 1 ? part : 1;
    const duration = durationSeconds == null ? null : durationSeconds;
    const size = sizeBytes == null ? null : sizeBytes;

    return withBusyRetry(() => {
        const existing = db
            .prepare(
                'SELECT id FROM recordings WHERE stream_folder = ? AND date = ? AND hour = ?'
            )
            .get(folder, date, hour);

        if (existing === undefined) {
            // file_path is required NOT NULL; reconstruct the on-disk basename
            // with the real codec extension (defaults to mp3 — FEAT-002 §5.5).
            // A folded legacy multi-part hour inserts as 'complete' (FEAT-004).
            const filePath = `${folder}/${folder}-${stamp}.${ext}`;
            if (hasMediaType(db)) {
                db.prepare(
                    `INSERT INTO recordings
                       (stream_folder, date, hour, file_path, status, duration_seconds, size_bytes, segment_count, media_type)
                     VALUES (?, ?, ?, ?, 'complete', ?, ?, ?, ?)`
                ).run(folder, date, hour, filePath, duration, size, segment, mediaTypeOf(ext));
                return true;
            }
            db.prepare(
                `INSERT INTO recordings
                   (stream_folder, date, hour, file_path, status, duration_seconds, size_bytes, segment_count)
                 VALUES (?, ?, ?, ?, 'complete', ?, ?, ?)`
            ).run(folder, date, hour, filePath, duration, size, segment);
            return true;
        }

        // Only fill in the per-file metadata; never restatus an existing hour
        // (the recorder's finalise owns status). segment_count is bumped for a
        // folded legacy multi-part hour so the count reflects the files seen.
        db.prepare(
            `UPDATE recordings
               SET duration_seconds = ?, size_bytes = ?,
                   segment_count = MAX(segment_count, ?), updated_at = datetime('now')
             WHERE stream_folder = ? AND date = ? AND hour = ?`
        ).run(duration, size, segment, folder, date, hour);
        return true;
    });
}

/**
 * Write many metadata rows inside ONE short BEGIN IMMEDIATE ... COMMIT (rows is
 * an array of upsertRecordingMeta argument objects; the caller keeps batches
 * small, <= 25). Callers must have finished every ffprobe/await BEFORE calling,
 * so no transaction is ever held across async work. ROLLBACK on any error,
 * which is then re-thrown. Returns the number of rows written.
 */
function upsertRecordingMetaBatch(db, rows) {
    if (rows.length === 0) {
        return 0;
    }
    return withBusyRetry(() => {
        db.exec('BEGIN IMMEDIATE');
        try {
            let written = 0;
            for (const row of rows) {
                if (upsertRecordingMeta(db, row)) {
                    written += 1;
                }
            }
            db.exec('COMMIT');
            return written;
        } catch (error) {
            try {
                db.exec('ROLLBACK');
            } catch {
                // no active transaction (e.g. BEGIN itself failed)
            }
            throw error;
        }
    });
}

/**
 * After a successful part merge: point the hour's single row at the merged file
 * (real extension), refresh duration/size, reset segment_count to 1 and mark it
 * 'complete'. INSERTs the row when it does not exist yet. Wrapped in
 * withBusyRetry. Returns true when a row was written.
 */
function updateRecordingAfterMerge(db, { folder, stamp, ext, durationSeconds, sizeBytes }) {
    const split = splitStamp(stamp);
    if (split === null) {
        return false;
    }
    const { date, hour } = split;
    const withMedia = hasMediaType(db);
    withBusyRetry(() =>
        db
            .prepare(
                `INSERT INTO recordings
                   (stream_folder, date, hour, file_path, status, duration_seconds, size_bytes, segment_count${withMedia ? ', media_type' : ''})
                 VALUES (?, ?, ?, ?, 'complete', ?, ?, 1${withMedia ? ', ?' : ''})
                 ON CONFLICT (stream_folder, date, hour) DO UPDATE SET
                   file_path        = excluded.file_path,
                   status           = 'complete',
                   duration_seconds = excluded.duration_seconds,
                   size_bytes       = excluded.size_bytes,
                   segment_count    = 1,${withMedia ? '\n                   media_type       = excluded.media_type,' : ''}
                   updated_at       = datetime('now')`
            )
            .run(
                folder, date, hour, `${folder}/${folder}-${stamp}.${ext}`, durationSeconds ?? null, sizeBytes ?? null,
                ...(withMedia ? [mediaTypeOf(ext)] : [])
            )
    );
    return true;
}

/**
 * DELETE the (stream_folder,date,hour) row when the cleaner unlinks its file.
 * Returns the number of rows removed (0 or 1). A `.partN` file maps to the same
 * hour row, so the first deleted segment removes the row for the hour.
 */
function deleteRecordingByFile(db, { folder, stamp }) {
    const split = splitStamp(stamp);
    if (split === null) {
        return 0;
    }
    const { date, hour } = split;
    const result = withBusyRetry(() =>
        db
            .prepare(
                'DELETE FROM recordings WHERE stream_folder = ? AND date = ? AND hour = ?'
            )
            .run(folder, date, hour)
    );
    return result.changes;
}

/**
 * INSERT-or-UPDATE a reconcile slot keyed on (stream_folder, date, hour) — the
 * worker-side mirror of src/api/services/recordings.js::upsertRecording, used by
 * the reconcile job (FEAT-002) to apply plan.inserts. The slot already carries
 * the derived file_path/status/segment_count from the planner, so this writes
 * them verbatim; duration_seconds/size_bytes are left for the peakfilegenerator
 * to fill. Wrapped in withBusyRetry. Returns the run result (`changes`).
 */
function upsertRecordingRow(db, { stream_folder, date, hour, file_path, status, segment_count }) {
    const withMedia = hasMediaType(db);
    return withBusyRetry(() =>
        db
            .prepare(
                `INSERT INTO recordings
                   (stream_folder, date, hour, file_path, status, segment_count${withMedia ? ', media_type' : ''})
                 VALUES (?, ?, ?, ?, ?, ?${withMedia ? ', ?' : ''})
                 ON CONFLICT (stream_folder, date, hour) DO UPDATE SET
                   file_path     = excluded.file_path,
                   status        = excluded.status,
                   segment_count = excluded.segment_count,${withMedia ? '\n                   media_type    = excluded.media_type,' : ''}
                   updated_at    = datetime('now')`
            )
            .run(
                stream_folder, date, hour, file_path, status, segment_count ?? 1,
                ...(withMedia ? [mediaTypeOf(file_path)] : [])
            )
    );
}

/**
 * UPDATE the status/segment_count/file_path of an existing (stream_folder,date,
 * hour) row to the planner's derived values (reconcile plan.updates). Leaves
 * duration_seconds/size_bytes untouched. Wrapped in withBusyRetry. Returns the
 * number of rows changed (0 when the row no longer exists).
 */
function updateRecordingRow(db, { stream_folder, date, hour, status, segment_count, file_path }) {
    const withMedia = hasMediaType(db);
    const result = withBusyRetry(() =>
        db
            .prepare(
                `UPDATE recordings
                   SET status = ?, segment_count = ?, file_path = ?,${withMedia ? ' media_type = ?,' : ''}
                       updated_at = datetime('now')
                 WHERE stream_folder = ? AND date = ? AND hour = ?`
            )
            .run(
                status, segment_count ?? 1, file_path,
                ...(withMedia ? [mediaTypeOf(file_path)] : []),
                stream_folder, date, hour
            )
    );
    return result.changes;
}

/**
 * DELETE the row for a (stream_folder,date,hour) slot (reconcile plan.removes,
 * the full-sync removal of a DB row whose file is gone from disk). Wrapped in
 * withBusyRetry. Returns the number of rows removed (0 or 1).
 */
function deleteRecordingBySlot(db, { stream_folder, date, hour }) {
    const result = withBusyRetry(() =>
        db
            .prepare(
                'DELETE FROM recordings WHERE stream_folder = ? AND date = ? AND hour = ?'
            )
            .run(stream_folder, date, hour)
    );
    return result.changes;
}

/**
 * After a video hour was finalised (merged, cut, remuxed or just measured):
 * point the hour's single row at the final file and store the measured
 * duration/size/width/height/codec and av_offset_ms. INSERTs the row when it does
 * not exist yet. Needs the FEAT-001 video columns (throws on an older schema).
 */
function updateVideoRecording(
    db,
    { folder, stamp, ext, durationSeconds, sizeBytes, width, height, videoCodec, avOffsetMs }
) {
    const split = splitStamp(stamp);
    if (split === null) {
        return false;
    }
    const { date, hour } = split;
    const withMedia = hasMediaType(db);
    withBusyRetry(() =>
        db
            .prepare(
                `INSERT INTO recordings
                   (stream_folder, date, hour, file_path, status, duration_seconds, size_bytes, segment_count,
                    width, height, video_codec, av_offset_ms${withMedia ? ', media_type' : ''})
                 VALUES (?, ?, ?, ?, 'complete', ?, ?, 1, ?, ?, ?, ?${withMedia ? ", 'video'" : ''})
                 ON CONFLICT (stream_folder, date, hour) DO UPDATE SET
                   file_path        = excluded.file_path,
                   status           = 'complete',
                   duration_seconds = excluded.duration_seconds,
                   size_bytes       = excluded.size_bytes,
                   segment_count    = 1,
                   width            = excluded.width,
                   height           = excluded.height,
                   video_codec      = excluded.video_codec,
                   av_offset_ms     = excluded.av_offset_ms,${withMedia ? "\n                   media_type       = 'video'," : ''}
                   updated_at       = datetime('now')`
            )
            .run(
                folder, date, hour, `${folder}/${folder}-${stamp}.${ext}`,
                durationSeconds ?? null, sizeBytes ?? null,
                width ?? null, height ?? null, videoCodec ?? null, avOffsetMs ?? null
            )
    );
    return true;
}

/**
 * Does a streams row with this folder still exist? Jobs call this before writing
 * rows or dirs for a folder, so a stream deleted mid-job is not resurrected.
 * Fails open (true) on a schema error so old/partial DBs keep working.
 */
function streamFolderExists(db, folder) {
    try {
        return db.prepare('SELECT 1 FROM streams WHERE folder = ?').get(folder) !== undefined;
    } catch {
        return true;
    }
}

module.exports = {
    mediaTypeOf,
    hasMediaType,
    streamFolderExists,
    updateVideoRecording,
    upsertRecordingMeta,
    upsertRecordingMetaBatch,
    updateRecordingAfterMerge,
    deleteRecordingByFile,
    splitStamp,
    upsertRecordingRow,
    updateRecordingRow,
    deleteRecordingBySlot,
};
