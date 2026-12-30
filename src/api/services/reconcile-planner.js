/**
 * Shared pure two-way reconcile planner — FEAT-001.
 *
 * This is the SINGLE implementation of the on-disk <-> recordings-table
 * reconcile, reused by the api's startup backfill (runBackfill, insert-only) and
 * (FEAT-002) by the worker's reconcile job (which applies all three directions).
 * It is PURE: no fs, no DB. The caller scans the audio tree and loads the DB rows;
 * the planner only diffs the two sides and returns the work to do.
 *
 * reconcilePlan(existingRows, scannedFiles, options) -> { inserts, removes, updates }
 *
 *   existingRows  array of DB rows { stream_folder, date, hour, status,
 *                 segment_count, file_path } (the current recordings table).
 *   scannedFiles  array of parsed on-disk files { folder, date, hour, part,
 *                 file_path } (part 1 = primary, 2+ = a `.partN` segment).
 *   options       { currentStamp } where currentStamp is the local
 *                 'YYYY-MM-DD-HH' slot actively being recorded (may be null).
 *
 * Folding: scanned files collapse into one slot per 'folder|date|hour'.
 * segment_count = number of distinct files folded; file_path is the primary file
 * when present, else the lowest-part segment seen. FEAT-004 retired the mid-hour
 * 'partial' status: a folded slot is ALWAYS 'complete', even a legacy multi-part
 * `.partN` hour (those files are kept for READ back-compat but fold into one
 * 'complete' slot — capture no longer writes `.partN`). segment_count still
 * reflects how many files were folded.
 *
 *   inserts  folded slots with NO matching existingRow, as
 *            { stream_folder, date, hour, file_path, status, segment_count }
 *            — identical to the original plan shape so upsertRecording keeps
 *            working unchanged. Idempotent: empty when every folded slot already
 *            exists with matching metadata.
 *   removes  existingRows with NO scanned slot, as { stream_folder, date, hour }.
 *   updates  slots present on BOTH sides whose derived status / segment_count /
 *            file_path differ from the existingRow, as { stream_folder, date,
 *            hour, status, segment_count, file_path }.
 *
 * Design decision 2 — remove-not-missing (full-sync): a DB row with no file on
 * disk is REMOVED, not just skipped. This makes reconcile a true full-sync of the
 * table against the disk and matches the cleaner handler, which already deletes a
 * recordings row when it unlinks the backing file.
 *
 * Design decision 3 — current-hour / 'recording' guard: the slot that is actively
 * being recorded is mid-write — its files and derived status are in flux — so it
 * is NEVER removed and NEVER restatused. A slot is guarded when its 'date-hour'
 * equals options.currentStamp. For `updates` a 'recording' row of the hour before is
 * guarded too, because recordings overlap into the next hour. An older 'recording'
 * row is stale (the recorder was stopped before it could finish the row): with a
 * file it becomes 'complete', without one it is removed. Guarded slots
 * are excluded from `removes` / `updates` (a brand-new slot for the current hour
 * can still be inserted — there is no row to disturb yet).
 */

/** Fold parsed scanned files into one derived slot per 'folder|date|hour'. */
function foldScannedFiles(scannedFiles) {
    const slots = new Map();

    for (const file of scannedFiles || []) {
        const key = `${file.folder}|${file.date}|${file.hour}`;

        let slot = slots.get(key);
        if (!slot) {
            slot = {
                stream_folder: file.folder,
                date: file.date,
                hour: file.hour,
                file_path: file.file_path,
                _primaryPath: null,
                _minPart: file.part,
                segment_count: 0,
            };
            slots.set(key, slot);
        }

        slot.segment_count += 1;
        if (file.part === 1) {
            slot._primaryPath = file.file_path;
        }
        if (file.part < slot._minPart) {
            slot._minPart = file.part;
            if (file.part !== 1) {
                slot.file_path = file.file_path;
            }
        }
    }

    const folded = new Map();
    for (const [key, slot] of slots) {
        folded.set(key, {
            stream_folder: slot.stream_folder,
            date: slot.date,
            hour: slot.hour,
            file_path: slot._primaryPath || slot.file_path,
            // FEAT-004: a folded hour is always 'complete' — the mid-hour
            // 'partial' status was retired. A legacy multi-part `.partN` hour on
            // disk folds to one 'complete' slot (segment_count keeps the count).
            status: 'complete',
            segment_count: slot.segment_count,
        });
    }
    return folded;
}

/**
 * Two-way reconcile between the recordings table and the scanned audio tree.
 * Pure; see the file header for the full contract and the two design decisions.
 */
function reconcilePlan(existingRows, scannedFiles, options = {}) {
    const currentStamp = options.currentStamp ?? null;
    const previousStamp = previousHourStamp(currentStamp);

    const existingByKey = new Map();
    for (const row of existingRows || []) {
        existingByKey.set(`${row.stream_folder}|${row.date}|${row.hour}`, row);
    }

    const foldedByKey = foldScannedFiles(scannedFiles);

    const inserts = [];
    const updates = [];
    const removes = [];

    // Walk the scanned side: a slot is an insert (no row) or possibly an update.
    for (const [key, slot] of foldedByKey) {
        const row = existingByKey.get(key);
        if (!row) {
            inserts.push({
                stream_folder: slot.stream_folder,
                date: slot.date,
                hour: slot.hour,
                file_path: slot.file_path,
                status: slot.status,
                segment_count: slot.segment_count,
            });
            continue;
        }

        // Present on both sides. Guard the actively-recording slot: never
        // restatus a mid-write hour (design decision 3).
        if (isGuardedSlot(slot, row, currentStamp, previousStamp)) {
            continue;
        }

        if (
            row.status !== slot.status ||
            row.segment_count !== slot.segment_count ||
            row.file_path !== slot.file_path
        ) {
            updates.push({
                stream_folder: slot.stream_folder,
                date: slot.date,
                hour: slot.hour,
                status: slot.status,
                segment_count: slot.segment_count,
                file_path: slot.file_path,
            });
        }
    }

    // Walk the DB side: a row with no scanned slot is a remove (full-sync),
    // unless it is the guarded current-hour / 'recording' slot.
    for (const [key, row] of existingByKey) {
        if (foldedByKey.has(key)) {
            continue;
        }
        // A 'recording' row of a PAST hour without a file is stale (the attempt
        // left nothing behind): only the current hour is protected here.
        if (isGuardedSlot(row, null, currentStamp)) {
            continue;
        }
        removes.push({
            stream_folder: row.stream_folder,
            date: row.date,
            hour: row.hour,
        });
    }

    return { inserts, removes, updates };
}

/** The hour before a 'YYYY-MM-DD-HH' stamp, or null. */
function previousHourStamp(stamp) {
    const m = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})$/.exec(String(stamp));
    if (!m) {
        return null;
    }
    const before = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 1));
    return before.toISOString().slice(0, 13).replace('T', '-');
}

/**
 * A slot is guarded (never removed, never restatused) when it is being recorded:
 * its 'date-hour' equals currentStamp, or `row` (null on the remove side) still
 * says 'recording' for the hour before. Without a currentStamp every 'recording'
 * row is guarded.
 */
function isGuardedSlot(slot, row, currentStamp, previousStamp) {
    const stamp = `${slot.date}-${slot.hour}`;
    if (row && row.status === 'recording' && (!currentStamp || stamp === previousStamp)) {
        return true;
    }
    return Boolean(currentStamp) && stamp === currentStamp;
}

module.exports = { reconcilePlan };
