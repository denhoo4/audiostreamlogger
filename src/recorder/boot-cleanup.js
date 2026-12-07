// One-time boot cleanup of leftovers from the old fragment model:
// `<folder>/.inprogress`, `<folder>/.live` and `.finalize.*` / `.live-tmp.*`
// temp files directly under a stream folder. Never touches recordings
// (`<folder>-<stamp>.<ext>` / `.partN`). Symlinks are never followed.
const fs = require('fs');
const path = require('path');
const { isValidFolder, isContainedPath } = require('./folder-utils');

const LEGACY_DIRS = ['.inprogress', '.live'];
const TEMP_PREFIXES = ['.finalize.', '.live-tmp.'];

function bootCleanup(audioBase, streams) {
    const result = { dirs: 0, files: 0 };
    let baseReal;
    try {
        baseReal = fs.realpathSync(audioBase);
    } catch {
        return result;
    }
    for (const item of streams || []) {
        const folder = item && item.folder;
        if (!isValidFolder(folder) || !isContainedPath(audioBase, folder)) {
            continue;
        }
        const dir = path.join(audioBase, folder);
        try {
            if (!fs.lstatSync(dir).isDirectory()) {
                continue; // missing, file or symlink: skip
            }
            if (!(fs.realpathSync(dir) + path.sep).startsWith(baseReal + path.sep)) {
                continue;
            }
        } catch {
            continue;
        }
        for (const name of LEGACY_DIRS) {
            const p = path.join(dir, name);
            try {
                const st = fs.lstatSync(p);
                if (st.isDirectory() || st.isSymbolicLink()) {
                    // rmSync on a symlink removes the link only, never its target.
                    fs.rmSync(p, { recursive: true, force: true });
                    result.dirs++;
                }
            } catch { /* absent */ }
        }
        let entries = [];
        try {
            entries = fs.readdirSync(dir);
        } catch {
            continue;
        }
        for (const name of entries) {
            if (!TEMP_PREFIXES.some((pre) => name.startsWith(pre))) {
                continue;
            }
            const p = path.join(dir, name);
            try {
                if (fs.lstatSync(p).isFile()) {
                    fs.rmSync(p, { force: true });
                    result.files++;
                }
            } catch { /* best-effort */ }
        }
    }
    return result;
}

module.exports = { bootCleanup };
