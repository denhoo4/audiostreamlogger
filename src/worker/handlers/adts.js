/**
 * Length and cut of a raw ADTS .aac by its frame headers.
 *
 * ffprobe -count_frames decodes the whole hour to learn its length, and an ffmpeg
 * cut writes the whole hour again. A raw .aac is only a row of frames that each
 * start with their own size, so one pass over the headers gives the exact length,
 * and the cut is a truncate at a frame border: nothing is written.
 */
const fs = require('fs');

const READ_SIZE = 1024 * 1024;
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/**
 * Resolves { seconds, cutAt } for a file that is one unbroken row of frames with one
 * sample rate, else null (the caller then uses ffprobe/ffmpeg). cutAt is the offset
 * of the first frame that starts at or after keepSeconds, the same rule as
 * `ffmpeg -t` with stream copy; null when there is none.
 */
async function scanAdts(filePath, keepSeconds = Infinity) {
    const fh = await fs.promises.open(filePath, 'r');
    try {
        const buf = Buffer.alloc(READ_SIZE);
        let base = 0; // file offset of buf[0]
        let len = 0;
        let pos = 0;
        let rate = null;
        let samples = 0;
        let cutAt = null;
        for (;;) {
            if (pos + 7 > base + len) {
                // Continue at the frame that did not fit.
                const { bytesRead } = await fh.read(buf, 0, READ_SIZE, pos);
                base = pos;
                len = bytesRead;
                if (len === 0) {
                    break;
                }
                if (len < 7) {
                    return null;
                }
            }
            const p = pos - base;
            // Sync word plus layer 0; the header rate is that of the core, for HE-AAC too.
            if (buf[p] !== 0xff || (buf[p + 1] & 0xf6) !== 0xf0) {
                return null;
            }
            const frameRate = RATES[(buf[p + 2] >> 2) & 0xf];
            const size = ((buf[p + 3] & 3) << 11) | (buf[p + 4] << 3) | (buf[p + 5] >> 5);
            if (!frameRate || size < 7 || (rate !== null && rate !== frameRate)) {
                return null;
            }
            rate = frameRate;
            if (cutAt === null && samples / rate >= keepSeconds) {
                cutAt = pos;
            }
            samples += 1024 * ((buf[p + 6] & 3) + 1);
            pos += size;
        }
        const { size } = await fh.stat();
        if (rate === null || pos !== size) {
            return null; // empty, or the last frame is incomplete
        }
        return { seconds: samples / rate, cutAt };
    } finally {
        await fh.close();
    }
}

/** Cut a clean ADTS file to keepSeconds in place. Resolves false when it is not clean. */
async function truncateAdts(filePath, keepSeconds) {
    const scan = await scanAdts(filePath, keepSeconds);
    if (scan === null) {
        return false;
    }
    if (scan.cutAt !== null) {
        await fs.promises.truncate(filePath, scan.cutAt);
    }
    return true;
}

module.exports = { scanAdts, truncateAdts };
