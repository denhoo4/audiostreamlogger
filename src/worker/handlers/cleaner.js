/**
 * Cleaner job handler (ported from src/cleaner/deletefiles.js, FR-2.6 + MEDIUM-2).
 *
 * Reads `log_retention` from app_config via the passed-in RW handle, validates it
 * with validateRetentionHours (1..8760), and THROWS on out-of-bounds so the job
 * becomes `failed` (no process.exit — the worker survives multiple jobs). The
 * threshold is recomputed relative to "now" each run. Files older than the
 * threshold are collected first and then deleted one by one, with pauses (see
 * deletePaced), so the disk keeps time for the running recordings. A per-file delete
 * error is logged into the output buffer but does not fail the job; a top-level
 * unreadable-dir error throws -> failed.
 *
 * FEAT-003: when an unlinked file parses as a recording (parseRecordingParts),
 * its matching (stream_folder,date,hour) recordings row is deleted so the row
 * goes away with the file. The folder is the immediate parent directory name
 * under AUDIO_DIR. A row-delete failure is logged + counted, never fatal.
 */
const fs = require('fs');
const path = require('path');
const { validateRetentionHours } = require('../settings-utils');
const { parseRecordingParts, isIgnoredEntry } = require('../filename-utils');
const { deleteRecordingByFile } = require('../recordings-db');
const { AUDIO_DIR, VIDEO_DIR } = require('./paths');

const DEFAULT_RETENTION_HOURS = 2;

// Deleting a big file keeps a disk busy after the call returns (freeing the blocks, and
// a discard to the disk or the host below it). Deleting two hours of video at once kept
// a hard disk busy for 20 minutes, and recordings lost minutes. So: this many bytes per
// second, but never more than MAX_PAUSE_MS of pauses in a run, because the worker does
// one job at a time. Everything that is too old is always deleted in the same run.
const BYTES_PER_SECOND = 20 * 1000 * 1000;
const MAX_PAUSE_MS = 25 * 60 * 1000;
// Small files are deleted without a pause until this much is due.
const MIN_PAUSE_MS = 1000;
const sleepMs = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Read log_retention from app_config, falling back to 2 if unset. Validates the
 * resolved value and throws on out-of-bounds.
 */
function resolveRetentionHours(db) {
    const row = db
        .prepare("SELECT value FROM app_config WHERE key='log_retention'")
        .get();
    const hours =
        row === undefined ? DEFAULT_RETENTION_HOURS : parseInt(row.value, 10);
    const check = validateRetentionHours(hours);
    if (!check.ok) {
        throw new Error(check.message);
    }
    return hours;
}

/**
 * Read the per-stream retention overrides (streams.retention_hours, NULL = use
 * the global value) as a Map folder -> hours. Tolerates an older schema that
 * has no such column (returns an empty Map -> global behaviour everywhere).
 */
function resolveStreamOverrides(db) {
    const overrides = new Map();
    // A derived audio stream (the audio track of a video stream) follows its
    // parent's retention, so both files of one hour are deleted together.
    const queries = [
        `SELECT s.folder AS folder, COALESCE(p.retention_hours, s.retention_hours) AS retention_hours
           FROM streams s LEFT JOIN streams p ON p.id = s.derived_from
          WHERE COALESCE(p.retention_hours, s.retention_hours) IS NOT NULL`,
        'SELECT folder, retention_hours FROM streams WHERE retention_hours IS NOT NULL',
    ];
    for (const sql of queries) {
        try {
            for (const row of db.prepare(sql).all()) {
                if (validateRetentionHours(row.retention_hours).ok) {
                    overrides.set(row.folder, row.retention_hours);
                }
            }
            break;
        } catch {
            /* older schema without the column(s): try the simpler query, then global retention */
        }
    }
    return overrides;
}
/**
 * Collect old files under AUDIO_DIR in `found`. Each top-level folder (= stream folder) uses
 * its own override threshold when one exists, otherwise the global one. Files
 * directly in AUDIO_DIR use the global threshold.
 */
function findOldFilesPerStream(rootDir, globalThreshold, overrideThresholds, found, log, counters) {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
        if (isIgnoredEntry(entry.name)) {
            continue;
        }
        const entryPath = path.join(rootDir, entry.name);
        const threshold = overrideThresholds.get(entry.name) ?? globalThreshold;
        if (entry.isDirectory()) {
            try {
                findOldFiles(entryPath, threshold, found, log, counters);
            } catch (err) {
                log.push(`Error reading directory ${entryPath}: ${err.message}`);
            }
        } else {
            addIfOld(rootDir, entry.name, threshold, found, log, counters);
        }
    }
}
/**
 * Recursively collect files older than `thresholdTime` under `dir` using
 * synchronous fs. Per-file errors are pushed into `log`; a readdir failure on a
 * subdirectory is pushed and that subtree is skipped. A failure to read the
 * top-level dir is surfaced to the caller (throws -> failed) by the caller
 * invoking this on AUDIO_DIR without a guard.
 */
function findOldFiles(dir, thresholdTime, found, log, counters) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        // Never descend into or stat a dotfile entry (e.g. the worker's
        // `.merge-tmp-*` files while a merge is running).
        if (isIgnoredEntry(entry.name)) {
            continue;
        }
        const filePath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            try {
                findOldFiles(filePath, thresholdTime, found, log, counters);
            } catch (err) {
                log.push(`Error reading directory ${filePath}: ${err.message}`);
            }
        } else {
            addIfOld(dir, entry.name, thresholdTime, found, log, counters);
        }
    }
}
function addIfOld(dir, name, thresholdTime, found, log, counters) {
    const filePath = path.join(dir, name);
    try {
        const stats = fs.statSync(filePath);
        if (stats.mtime < thresholdTime) {
            found.push({ dir, name, thresholdTime, size: stats.size });
        }
    } catch (err) {
        log.push(`Error processing file ${filePath}: ${err.message}`);
        counters.errors += 1;
    }
}

function deleteIfOld(db, { dir, name, thresholdTime }, log, counters) {
    const filePath = path.join(dir, name);
    try {
        // Looked at again: it may have been written to since it was found.
        if (fs.statSync(filePath).mtime < thresholdTime) {
            fs.unlinkSync(filePath);
            log.push(`Deleting: ${filePath}`);
            counters.deleted += 1;
            removeRecordingRow(db, dir, name, log, counters);
        }
    } catch (err) {
        log.push(`Error processing file ${filePath}: ${err.message}`);
        counters.errors += 1;
    }
}

/** Delete `files` in order. `pace` ({ msPerByte, due, sleep }) is shared by all roots. */
async function deletePaced(db, files, pace, log, counters) {
    for (const file of files) {
        if (pace.due >= MIN_PAUSE_MS) {
            await pace.sleep(pace.due);
            pace.due = 0;
        }
        deleteIfOld(db, file, log, counters);
        pace.due += file.size * pace.msPerByte;
    }
}

/** True when a recording file of the hour `stamp` is still present in `dir`. */
function hourHasFiles(dir, stamp) {
    return fs.readdirSync(dir).some((n) => parseRecordingParts(n)?.stamp === stamp);
}

/**
 * After a recording mp3 is unlinked, delete its matching recordings row so the
 * row goes away with the file. The folder is the immediate parent directory
 * name under AUDIO_DIR; the stamp comes from parseRecordingParts. A non-recording
 * filename is a no-op. A row-delete failure is logged + counted, never fatal.
 */
function removeRecordingRow(db, dir, fileName, log, counters) {
    const parts = parseRecordingParts(fileName);
    if (parts === null) {
        return;
    }
    const folder = path.basename(dir);
    try {
        // One row covers every segment of the hour (`.mkv`/`.mp4`, `.partN.<ext>`).
        // Keep it while any segment of the same hour is still on disk, so a
        // surviving file never becomes invisible orphan in the UI.
        if (hourHasFiles(dir, parts.stamp)) {
            return;
        }
        const removed = deleteRecordingByFile(db, { folder, stamp: parts.stamp });
        if (removed > 0) {
            counters.rowsRemoved += removed;
        }
    } catch (err) {
        log.push(
            `Error removing recordings row for ${path.join(dir, fileName)}: ${err.message}`
        );
        counters.rowErrors += 1;
    }
}

function rootSummary(label, c) {
    return `${label}: ${c.deleted} file(s) deleted, ${c.errors} error(s), ${c.rowsRemoved} row(s) removed.`;
}

/**
 * Run the cleaner once. Resolves to a summary string; rejects on an
 * out-of-bounds retention value or a top-level unreadable audio dir (-> failed).
 */
async function runCleaner(db, { sleep = sleepMs } = {}) {
    const log = [];
    const hours = resolveRetentionHours(db);
    const now = Date.now();
    // Recompute the threshold on every run so the cutoff stays relative to "now".
    const thresholdTime = new Date(now - hours * 60 * 60 * 1000);
    log.push(
        `Cleaner run at ${new Date().toISOString()}: deleting files older than ${hours} hour(s) under ${AUDIO_DIR} and ${VIDEO_DIR}.`
    );

    const overrideThresholds = new Map();
    for (const [folder, h] of resolveStreamOverrides(db)) {
        overrideThresholds.set(folder, new Date(now - h * 60 * 60 * 1000));
        log.push(`Retention override: ${folder} keeps ${h} hour(s).`);
    }
    const newCounters = () => ({ deleted: 0, errors: 0, rowsRemoved: 0, rowErrors: 0 });
    const audio = { found: [], counters: newCounters() };
    const video = { found: [], counters: newCounters() };
    // A top-level unreadable audio dir throws -> the job fails.
    findOldFilesPerStream(AUDIO_DIR, thresholdTime, overrideThresholds, audio.found, log, audio.counters);
    // Video root: same per-stream thresholds. The folder may not exist (no video
    // stream yet); any other read error is logged and never fails the job.
    try {
        findOldFilesPerStream(VIDEO_DIR, thresholdTime, overrideThresholds, video.found, log, video.counters);
    } catch (err) {
        if (err.code !== 'ENOENT') {
            log.push(`Error reading video directory ${VIDEO_DIR}: ${err.message}`);
            video.counters.errors += 1;
        }
    }

    const bytes = [...audio.found, ...video.found].reduce((sum, f) => sum + f.size, 0);
    const pace = { msPerByte: Math.min(1000 / BYTES_PER_SECOND, MAX_PAUSE_MS / Math.max(bytes, 1)), due: 0, sleep };
    for (const [label, root] of [['audio', audio], ['video', video]]) {
        await deletePaced(db, root.found, pace, log, root.counters);
        log.push(rootSummary(label, root.counters));
    }
    const total = (key) => audio.counters[key] + video.counters[key];
    log.push(
        `Cleaner done: ${total('deleted')} file(s) deleted, ${total('errors')} per-file error(s); ${total('rowsRemoved')} recordings row(s) removed, ${total('rowErrors')} row error(s).`
    );
    return log.join('\n');
}

module.exports = { runCleaner };
