/**
 * Pure, injectable stale-temp sweeper (finalise-duration-fix, Defect 3b).
 *
 * Two kinds of temp file can be left behind on an aborted/failed finalise or
 * live-preview write:
 *   - `.finalize.<pid>.<ts>.<ext>` directly under a stream folder (written by
 *     finalize-sidecar.js's finalise runner), and
 *   - `.live-tmp.<pid>.<ts>.<ext>` under the stream folder's hidden `.live/`
 *     preview dir (written by live-preview.js's writeLivePreview).
 *
 * The in-code failure paths now remove their own temp, but a crash/SIGKILL
 * between create and rename, or a pre-fix backlog on disk, still leaves temps
 * around. This boot sweep clears BOTH kinds. It is deliberately a pure helper
 * with its fs, path join, isValidFolder, isContainedPath and logger INJECTED so
 * it unit-tests against a throwaway temp tree without booting the recorder
 * module (which opens the DB and schedules cron on require).
 *
 * Safety: it only ever touches entries whose name starts with `.finalize.`
 * (under a contained, valid folder) or `.live-tmp.` (under that folder's
 * `.live/`), never recurses further, never removes a canonical
 * `<folder>-<stamp>.<ext>` primary or a real `.live/<stamp>.<ext>` preview, and
 * never throws — a per-entry failure only logs. Returns the number removed.
 */

const FINALIZE_PREFIX = '.finalize.';
const LIVE_TMP_PREFIX = '.live-tmp.';
const LIVE_DIR_NAME = '.live';

function sweepStaleTemps(audioBase, streams, deps = {}) {
    const fs = deps.fs || require('fs');
    const path = deps.path || require('path');
    const log = deps.log || console;
    const isValidFolder = deps.isValidFolder || (() => true);
    const isContainedPath = deps.isContainedPath || (() => true);

    const list = Array.isArray(streams) ? streams : [];
    let removed = 0;

    const rm = (p) => {
        try {
            fs.rmSync(p, { force: true });
            removed += 1;
        } catch (err) {
            (log.error || log.log).call(
                log,
                `recorder: could not remove stale temp ${p}:`,
                err && err.message,
            );
        }
    };

    for (const item of list) {
        const folder = item && item.folder;
        if (!isValidFolder(folder) || !isContainedPath(audioBase, folder)) {
            continue;
        }
        const folderDir = path.join(audioBase, folder);

        // 1) `.finalize.*` directly under the stream folder.
        let entries;
        try {
            entries = fs.readdirSync(folderDir, { withFileTypes: true });
        } catch {
            continue; // folder not present yet / unreadable — nothing to sweep
        }
        for (const ent of entries) {
            if (ent.isFile() && ent.name.startsWith(FINALIZE_PREFIX)) {
                rm(path.join(folderDir, ent.name));
            }
        }

        // 2) `.live-tmp.*` ONE level down, inside the folder's `.live/` dir.
        const liveDirPath = path.join(folderDir, LIVE_DIR_NAME);
        let liveEntries;
        try {
            liveEntries = fs.readdirSync(liveDirPath, { withFileTypes: true });
        } catch {
            continue; // no `.live` dir yet — nothing to sweep there
        }
        for (const ent of liveEntries) {
            if (ent.isFile() && ent.name.startsWith(LIVE_TMP_PREFIX)) {
                rm(path.join(liveDirPath, ent.name));
            }
        }
    }

    if (removed > 0) {
        (log.info || log.log).call(
            log,
            `recorder: swept ${removed} stale .finalize/.live-tmp temp file(s) at boot.`,
        );
    }
    return removed;
}

module.exports = {
    sweepStaleTemps,
    FINALIZE_PREFIX,
    LIVE_TMP_PREFIX,
    LIVE_DIR_NAME,
};
