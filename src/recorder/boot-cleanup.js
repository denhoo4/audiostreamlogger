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

// Sweep the audio tree and the video tree. Video streams also own a derived audio
// folder (`audio_folder`) that the same ffmpeg process writes into.
function bootCleanupAll({ audioBase, videoBase }, streams) {
    const list = (streams || []).filter(Boolean);
    const videos = list.filter((s) => s.kind === 'video');
    const audioFolders = list.map((s) => ({ folder: s.kind === 'video' ? s.audio_folder : s.folder }));
    const a = bootCleanup(audioBase, audioFolders);
    const v = bootCleanup(videoBase, videos);
    return { dirs: a.dirs + v.dirs, files: a.files + v.files };
}
module.exports = { bootCleanup, bootCleanupAll };
