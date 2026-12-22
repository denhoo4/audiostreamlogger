/**
 * Stream-folder lifecycle service — TODO items 25 (DELETE) + 26 (RENAME).
 *
 * EXECUTION MODEL: API-DIRECT HYBRID. The api performs the DB row changes
 * transactionally AND the filesystem rm/rename over its read-write ./audio
 * mount. There is NO new worker job type, NO new jobs.type value, NO schema
 * change and NO payload channel — all of this work lives in src/api.
 *
 * Every fs op is bounded by two guards before it runs:
 *   1. isValidFolder(folder)       — the ^[a-z0-9_-]+$ allowlist (new/renamed
 *                                    folders and the old folder being operated on).
 *   2. isContainedPath(base, folder) — the resolved path must stay strictly
 *                                    inside the audio base dir, so an op can
 *                                    never escape it even if the allowlist loosened.
 * The base dir is audioBaseDir() === `process.env.AUDIO_DIR || '/usr/src/app/audio'`,
 * the SAME expression the worker's reconcile scan uses to build every
 * recordings.file_path — see lib/audio-dir.js for why that identity matters.
 *
 * fs + db are injected (defaulting to the real node:fs and the api db handle) so
 * the temp-DB + temp-dir tests drive the real logic without touching production
 * volumes, and a crash can be simulated by throwing from an injected fs op.
 */
const realFs = require('fs');
const path = require('path');
const dbHandle = require('../db');
const { audioBaseDir } = require('../lib/audio-dir');
const { videoBaseDir } = require('../lib/video-dir');
const { isValidFolder, isContainedPath } = require('../lib/folder-utils');
const { parseRecordingFilename } = require('../lib/recording-name');
const { amsterdamSlot } = require('../lib/amsterdam-slot');

/** Delay of the second removal pass after a stream delete (see deleteStreamWithFolder). */
const DELETE_SWEEP_MS = 20000;
/** A rename was asked for a new folder that fails validation / collides. */
class RenameValidationError extends Error {
    constructor(message, field = 'folder') {
        super(message);
        this.name = 'RenameValidationError';
        this.field = field;
    }
}

/** The stream is recording the CURRENT hour-slot right now — op refused (409). */
class StreamRecordingNowError extends Error {
    constructor(message = 'stream is recording right now, try again next hour') {
        super(message);
        this.name = 'StreamRecordingNowError';
    }
}

/** A guard (allowlist / containment) rejected a folder path — never escapes base. */
class UnsafeFolderError extends Error {
    constructor(message = 'unsafe folder path') {
        super(message);
        this.name = 'UnsafeFolderError';
    }
}

/**
 * Resolve the absolute on-disk directory for a folder, proving it is both a
 * valid allowlisted folder AND contained under the audio base dir. Throws
 * UnsafeFolderError otherwise — the caller never reaches an fs op with an
 * unsafe path.
 */
function safeFolderPath(folder, base = audioBaseDir()) {
    if (!isValidFolder(folder) || !isContainedPath(base, folder)) {
        throw new UnsafeFolderError(`unsafe folder: ${folder}`);
    }
    return path.join(base, folder);
}

/** Folder of the derived audio stream of a video folder (see services/streams.js). */
const derivedAudioFolder = (videoFolder) => `${videoFolder}-audio`;
/** Does a derived audio companion row exist for this stream folder? */
function hasCompanionRow(db, folder) {
    try {
        return (
            db
                .prepare('SELECT 1 FROM streams WHERE folder = ? AND derived_from IS NOT NULL')
                .get(derivedAudioFolder(folder)) !== undefined
        );
    } catch {
        return false;
    }
}
/**
 * The (folder, base dir) pairs a stream owns on disk. A stream converted between
 * audio and video keeps its folder, so its footprint is not a function of `kind`
 * alone: audio/<f> and video/<f> (either may be empty or absent) plus, when a
 * derived companion row exists (or the stream is video), audio/<f>-audio.
 * Ownership is safe: folder <f> is unique, and audio/<f>-audio is only included
 * when its derived row exists. Nonexistent dirs are skipped by the callers.
 */
function dirsForStream(db, stream) {
    const folder = stream.folder;
    const dirs = [
        { folder, base: audioBaseDir() },
        { folder, base: videoBaseDir() },
    ];
    if (stream.kind === 'video' || hasCompanionRow(db, folder)) {
        dirs.push({ folder: derivedAudioFolder(folder), base: audioBaseDir() });
    }
    return dirs;
}
/**
 * Is `stream` (by its folder) recording the CURRENT Amsterdam-local hour-slot
 * RIGHT NOW? Concrete current-slot predicate (NOT a tautology over history): a
 * recordings row for THIS stream_folder whose (date, hour) equals the current
 * Europe/Amsterdam slot AND status = 'recording'. A purely historical row —
 * any other slot, or a finalized current-slot row — does NOT count. The current
 * slot is computed via the shared amsterdamSlot helper (DST-correct), injected
 * `now` defaulting to the real clock.
 */
function isRecordingNow(db, folder, now = new Date()) {
    const slot = amsterdamSlot(now);
    const row = db
        .prepare(
            `SELECT 1 FROM recordings
             WHERE stream_folder = ? AND date = ? AND hour = ? AND status = 'recording'
             LIMIT 1`
        )
        .get(folder, slot.date, slot.hour);
    return row !== undefined;
}

/**
 * ADVISORY deletion-impact snapshot for a stream's on-disk folder: the file
 * count + summed byte size under audio/<folder>/. Advisory only — the real gate
 * is the typed-folder confirmation in the UI; this just tells the admin how much
 * they are about to destroy. A missing folder reports zeros (nothing on disk).
 * Returns { folder, fileCount, totalBytes, recordingNow }; recordingNow tells the
 * UI that deleting stops a running recording and discards the current hour.
 */
function deletionImpact(folder, { fs = realFs, kind = 'audio', db = dbHandle, now = new Date() } = {}) {
    let fileCount = 0;
    let recordingNow = false;
    let totalBytes = 0;
    // A stream owns audio/<folder>, video/<folder> and (with a companion) audio/<folder>-audio.
    for (const dir of dirsForStream(db, { folder, kind })) {
        const folderPath = safeFolderPath(dir.folder, dir.base);
        try {
            if (isRecordingNow(db, dir.folder, now)) {
                recordingNow = true;
            }
        } catch {
            // Advisory only: a DB hiccup must not break the impact snapshot.
        }
        let entries;
        try {
            entries = fs.readdirSync(folderPath, { withFileTypes: true });
        } catch (err) {
            if (err.code === 'ENOENT') {
                continue;
            }
            throw err;
        }
        for (const entry of entries) {
            if (!entry.isFile()) {
                continue;
            }
            fileCount += 1;
            try {
                totalBytes += fs.statSync(path.join(folderPath, entry.name)).size;
            } catch {
                // A file vanishing mid-scan is advisory-only; skip it.
            }
        }
    }
    return { folder, fileCount, totalBytes, recordingNow };
}

/**
 * DELETE a stream: remove its recordings rows AND the on-disk audio/<folder>/
 * dir AND the streams row.
 *
 * ORDERING (HARD REQUIREMENT): the DB rows (recordings + the streams row) are
 * removed TRANSACTIONALLY FIRST, and ONLY THEN is the folder rm'd from disk.
 *
 *   Rationale — fs-first is unsafe. The live recorder re-reads the stream list
 *   every ~30s; if the folder were deleted while the streams row still existed,
 *   the recorder could resurrect the folder by starting a new recording into it
 *   within that window. Removing the streams row FIRST closes that window: once
 *   the row is gone the recorder will never record into the folder again, so the
 *   subsequent rm cannot be undone by a resurrection.
 *
 *   If fs.rm fails AFTER the rows are gone, we log it and carry on: the stream
 *   is already logically deleted, and the worker reconcile / a retry can clean
 *   the orphaned dir later. We do NOT roll back the row deletion (that would
 *   reopen the resurrection window).
 *
 * A stream that is recording right now CAN be deleted. The recorder's reaper
 * (src/recorder/reap-removed.js) notices the vanished streams row within ~5 s and
 * stops the ffmpeg child; until then ffmpeg writes into unlinked inodes, which is
 * harmless. A delayed sweep (DELETE_SWEEP_MS) removes the dirs once more, unless
 * a stream with the same folder exists again, to cover a recorder start that was
 * already in flight. The sweep timer is lost on api restart by design.
 *
 * Returns { removed:true, folder, fsError:null|string, wasRecording:boolean }, or
 * null when the id is unknown.
 */
function deleteStreamWithFolder(
    id,
    { fs = realFs, db = dbHandle, now = new Date(), sweepDelayMs = DELETE_SWEEP_MS, schedule = setTimeout } = {}
) {
    const stream = db
                .prepare('SELECT id, folder, kind FROM streams WHERE id = ?')
        .get(id);
    if (!stream) {
        return null;
    }
    const folder = stream.folder;
    // Prove every path is safe BEFORE we touch any row, so a bad folder is a
    // clean refusal rather than a half-done delete. A video stream removes both
    // its video folder and its derived audio folder (and the derived row).
    const dirs = dirsForStream(db, stream).map((d) => ({
        ...d,
        path: safeFolderPath(d.folder, d.base),
    }));
    const wasRecording = dirs.some((d) => isRecordingNow(db, d.folder, now));

    // STEP 1 — rows first, transactionally. recordings rows key on stream_folder
    // (not a FK), so they are deleted explicitly alongside the streams row.
    db.exec('BEGIN');
    try {
        for (const f of new Set(dirs.map((d) => d.folder))) {
            db.prepare('DELETE FROM recordings WHERE stream_folder = ?').run(f);
        }
        db.prepare('DELETE FROM streams WHERE id = ? OR derived_from = ?').run(id, id);
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }

    // STEP 2 — folder rm SECOND. The stream is already logically gone; an rm
    // failure here leaves only an orphaned dir (reconcile/retry cleans it).
        let fsError = null;
    for (const d of dirs) {
        try {
            fs.rmSync(d.path, { recursive: true, force: true });
        } catch (err) {
            fsError = err.message;
            // eslint-disable-next-line no-console
            console.error(
                `DELETE stream ${id}: rows removed but folder rm failed for ${d.path} ` +
                    `(stream is logically deleted; reconcile/retry can clean the orphaned dir): ${err.message}`
            );
        }
    }

    if (sweepDelayMs !== null) {
        const timer = schedule(() => sweepDeleted(dirs, { fs, db }), sweepDelayMs);
        if (timer && typeof timer.unref === 'function') {
            timer.unref();
        }
    }
    return { removed: true, folder, fsError, wasRecording };
}
/**
 * Second removal pass after a delete: drops a dir the recorder may have
 * recreated from an in-flight start. A dir is only removed when no stream with
 * that folder exists (a re-created stream with the same folder keeps its dir).
 */
function sweepDeleted(dirs, { fs = realFs, db = dbHandle } = {}) {
    for (const d of dirs) {
        try {
            const exists = db.prepare('SELECT 1 FROM streams WHERE folder = ?').get(d.folder);
            if (exists === undefined) {
                fs.rmSync(d.path, { recursive: true, force: true });
            }
        } catch (err) {
            // eslint-disable-next-line no-console
            console.error(`delete sweep failed for ${d.path}: ${err.message}`);
        }
    }
}

/**
 * Rebuild one recordings row's file_path for a folder rename, STAMP-ANCHORED.
 *
 * A blind SQL REPLACE(old,new) corrupts the YYYY-MM-DD-HH stamp for NUMERIC
 * folder names (the live stream list HAS numeric folders: 100nl, z100, m2o) —
 * e.g. renaming `100nl` would also rewrite the `100` inside a date. Instead we
 * PARSE the on-disk name with parseRecordingFilename (boundary-safe: the date
 * stamp is matched structurally, never by substring) and rebuild the canonical
 * name `<newFolder>-<date>-<hour>[.part<N>].<ext>` — identical to the recorder's
 * segmentOutputName — then join it under the new folder with the SAME base dir
 * the reconcile scan uses, so the rebuilt absolute path matches byte-for-byte.
 *
 * Returns the rebuilt absolute file_path, or null when the basename does not
 * parse as a recording (the row is left untouched by the caller).
 */
function rebuildFilePath(oldFilePath, newFolder, baseDir = audioBaseDir()) {
    const name = path.basename(oldFilePath);
    const parsed = parseRecordingFilename(name);
    if (!parsed) {
        return null;
    }
    const partSuffix = parsed.part > 1 ? `.part${parsed.part}` : '';
    const newName = `${newFolder}-${parsed.date}-${parsed.hour}${partSuffix}.${parsed.ext}`;
    return path.join(baseDir, newFolder, newName);
}

/**
 * RENAME a stream's folder (invoked when an update changes `folder`): validate,
 * refuse if recording now, MOVE the dir, re-point every recordings row.
 *
 * Validation (RenameValidationError -> 400):
 *   - newFolder passes the allowlist (isValidFolder) and differs from oldFolder;
 *   - newFolder is NOT already an existing folder on disk.
 * Live-recorder guard: the SAME concrete current-slot predicate as DELETE
 * (StreamRecordingNowError -> 409) — never rename a folder recorded into this
 * very hour.
 *
 * Move: fs.rename(oldPath -> newPath) relocates every recording + .json peak
 * sibling in one dir move. Then, for each recordings row of oldFolder, the row's
 * stream_folder is set to newFolder and file_path is REBUILT stamp-anchored
 * (rebuildFilePath) — NOT a blind REPLACE. Inner-file handling iterates
 * readdir(newPath) after the move so the .json peak siblings travel with their
 * recordings (they share the dir move; fs.existsSync is used when a sibling must
 * be checked individually).
 *
 * After the move + row rebuild, disk and DB agree, so a subsequent reconcile is
 * a true no-op. Returns { from, to, movedFiles, rowsRepointed }.
 */
function renameInBase(oldFolder, newFolder, base, { fs = realFs, db = dbHandle, now = new Date(), rowFilter = null } = {}) {
    if (!isValidFolder(newFolder)) {
        throw new RenameValidationError(`invalid folder: ${newFolder}`);
    }
    if (newFolder === oldFolder) {
        throw new RenameValidationError('new folder must differ from the current folder');
    }

    const oldPath = safeFolderPath(oldFolder, base);
    const newPath = safeFolderPath(newFolder, base);

    if (fs.existsSync(newPath)) {
        throw new RenameValidationError(`folder already exists on disk: ${newFolder}`);
    }

    if (isRecordingNow(db, oldFolder, now)) {
        throw new StreamRecordingNowError();
    }

    // MOVE the whole dir (fs.rename of oldPath -> newPath relocates every file
    // in one cheap op). A missing source dir is tolerated: the stream may simply
    // have no recordings yet, in which case there are no rows to re-point either.
    //
    // The recorder's canonical name EMBEDS the folder as a prefix
    // (`<folder>-YYYY-MM-DD-HH[.partN].<ext>` and the `<folder>-...-HH.json` peak
    // sibling), so after the dir move each inner file still carries the OLD
    // prefix. We rename every recording + its .json sibling to the NEW prefix so
    // the on-disk basename matches the stamp-anchored file_path we rebuild for
    // the DB rows — otherwise a later reconcile would see a mismatch and "fix" it.
    let movedFiles = [];
    if (fs.existsSync(oldPath)) {
        fs.renameSync(oldPath, newPath);

        // Inner-file handling: iterate readdir(newPath) and rename each recording
        // to the new folder prefix. Its .json peak sibling is renamed too (checked
        // with fs.existsSync, since a recording may not have peaks yet).
        for (const entry of fs.readdirSync(newPath)) {
            const parsed = parseRecordingFilename(entry);
            if (!parsed) {
                continue; // not a recording (e.g. an unrelated file) — leave it
            }
            const partSuffix = parsed.part > 1 ? `.part${parsed.part}` : '';
            const stamp = `${parsed.date}-${parsed.hour}`;
            const newName = `${newFolder}-${stamp}${partSuffix}.${parsed.ext}`;
            if (newName !== entry) {
                fs.renameSync(path.join(newPath, entry), path.join(newPath, newName));
            }

            // The .json peak sibling is named `<folder>-<date>-<hour>.json` (one
            // per hour, shared across .partN segments). We attempt the rename for
            // every segment of the hour; existsSync makes it a safe no-op once the
            // sibling is already renamed (or when a recording has no peaks yet).
            const oldJson = path.join(newPath, `${parsed.folder}-${stamp}.json`);
            const newJson = path.join(newPath, `${newFolder}-${stamp}.json`);
            if (oldJson !== newJson && fs.existsSync(oldJson)) {
                fs.renameSync(oldJson, newJson);
            }
        }
        movedFiles = fs.readdirSync(newPath);
    }

    // Re-point every recordings row for the old folder: new stream_folder +
    // stamp-anchored rebuilt file_path, in one transaction.
    let rowsRepointed = 0;
    db.exec('BEGIN');
    try {
        const rows = db
            .prepare(
                'SELECT id, file_path, media_type FROM recordings WHERE stream_folder = ?'
            )
            .all(oldFolder)
            // A converted stream shares one stream_folder between audio/ and video/:
            // each pair only re-points the rows that belong to its own base dir.
            .filter((row) => (rowFilter ? rowFilter(row) : true));
        const update = db.prepare(
            "UPDATE recordings SET stream_folder = ?, file_path = ?, updated_at = datetime('now') WHERE id = ?"
        );
        for (const row of rows) {
            const rebuilt = rebuildFilePath(row.file_path, newFolder, base);
            // If the stored basename does not parse (unexpected), fall back to a
            // boundary-safe dirname swap so the row still points under newFolder
            // without risking a substring clobber of the stamp.
            const newFilePath =
                rebuilt ??
                path.join(base, newFolder, path.basename(row.file_path));
            update.run(newFolder, newFilePath, row.id);
            rowsRepointed += 1;
        }
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }

    return { from: oldFolder, to: newFolder, movedFiles, rowsRepointed };
}

/** Is this recordings row a video hour (media_type, else the file extension)? */
function isVideoRow(row) {
    if (row.media_type) {
        return row.media_type === 'video';
    }
    return /\.(mkv|mp4|ts)$/i.test(String(row.file_path || ''));
}
/**
 * Rename a stream's folder. The whole footprint moves together (audio/<f>,
 * video/<f> when it exists, and the derived audio/<f>-audio when a companion
 * row exists); everything is validated before the first move so a refusal
 * leaves every folder untouched. `kind` is kept for compatibility: a video
 * stream always includes its video dir and companion.
 */
function renameStreamFolder(oldFolder, newFolder, { kind = 'audio', ...ctx } = {}) {
    const { fs = realFs, db = dbHandle, now = new Date() } = ctx;
    const isVideo = kind === 'video';
    const videoExists = isVideo || fs.existsSync(safeFolderPath(oldFolder, videoBaseDir()));
    const companion = isVideo || hasCompanionRow(db, oldFolder);
    const audioPairNeeded = !isVideo || fs.existsSync(safeFolderPath(oldFolder, audioBaseDir()));
    if (!videoExists && !companion) {
        return renameInBase(oldFolder, newFolder, audioBaseDir(), ctx);
    }
    if (!isValidFolder(newFolder)) {
        throw new RenameValidationError(`invalid folder: ${newFolder}`);
    }
    if (newFolder === oldFolder) {
        throw new RenameValidationError('new folder must differ from the current folder');
    }
    const pairs = [];
    if (videoExists) {
        pairs.push({ from: oldFolder, to: newFolder, base: videoBaseDir(), rowFilter: audioPairNeeded ? isVideoRow : null });
    }
    if (audioPairNeeded) {
        pairs.push({ from: oldFolder, to: newFolder, base: audioBaseDir(), rowFilter: videoExists ? (row) => !isVideoRow(row) : null });
    }
    if (companion) {
        pairs.push({
            from: derivedAudioFolder(oldFolder),
            to: derivedAudioFolder(newFolder),
            base: audioBaseDir(),
            rowFilter: null,
        });
    }
    for (const pair of pairs) {
        safeFolderPath(pair.from, pair.base);
        if (fs.existsSync(safeFolderPath(pair.to, pair.base))) {
            throw new RenameValidationError(`folder already exists on disk: ${pair.to}`);
        }
        if (isRecordingNow(db, pair.from, now)) {
            throw new StreamRecordingNowError();
        }
    }
    const results = pairs.map((pair) => renameInBase(pair.from, pair.to, pair.base, { ...ctx, rowFilter: pair.rowFilter }));
    const main = results[0];
    const derived = companion ? results[results.length - 1] : undefined;
    return {
        from: oldFolder,
        to: newFolder,
        movedFiles: main.movedFiles,
        rowsRepointed: results.reduce((n, r) => n + r.rowsRepointed, 0),
        ...(derived ? { derived } : {}),
    };
}
module.exports = {
    dirsForStream,
    isVideoRow,
    deletionImpact,
    deleteStreamWithFolder,
    sweepDeleted,
    DELETE_SWEEP_MS,
    renameStreamFolder,
    rebuildFilePath,
    isRecordingNow,
    safeFolderPath,
    RenameValidationError,
    StreamRecordingNowError,
    UnsafeFolderError,
};
