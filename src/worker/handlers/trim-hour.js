/**
 * Cut a finished hour recording back to `keepSeconds` (the recorder records
 * RECORD_MINUTES, default 63, so the next hour has no gap). Stream copy only:
 * no re-encode. A clean raw .aac is truncated at a frame border (no writes, see
 * adts.js). Otherwise the cut goes to a dotfile next to the original and is
 * renamed over it, so a failure leaves the original untouched.
 */
const fs = require('fs');
const path = require('path');
const { execFileAsync } = require('./async-exec');
const { ffmpegTrimArgs } = require('./exec-args');
const { truncateAdts } = require('./adts');

const TRIM_TMP_PREFIX = '.trim-tmp-';

/** Resolves { trimmed: true }; rejects (tmp removed, original kept) on failure. */
async function trimToHour(filePath, ext, keepSeconds) {
    const tmp = path.join(path.dirname(filePath), `${TRIM_TMP_PREFIX}${path.basename(filePath)}`);
    try {
        if (ext === '.aac' && (await truncateAdts(filePath, keepSeconds))) {
            return { trimmed: true };
        }
        await execFileAsync('ffmpeg', ffmpegTrimArgs(filePath, tmp, keepSeconds, ext));
        if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
            throw new Error('trim produced no output');
        }
        fs.renameSync(tmp, filePath);
        return { trimmed: true };
    } catch (error) {
        fs.rmSync(tmp, { force: true });
        throw new Error(`trim failed: ${error.message}`.slice(0, 700));
    }
}

module.exports = { trimToHour, TRIM_TMP_PREFIX };
