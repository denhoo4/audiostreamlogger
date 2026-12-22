/**
 * MP4 layout check for videofinalize.
 *
 * The recorder writes a fragmented MP4 (moov, then moof/mdat pairs) so a killed
 * ffmpeg still leaves a playable file. The finalised hour must be a regular
 * MP4 with the moov atom before mdat (+faststart). needsFaststart() walks the
 * top-level boxes and tells which of the two a file is. Only box headers are
 * read, never the media payload.
 */
const fs = require('fs');

/**
 * True when the file still needs the one remux to a faststart MP4: it has a
 * moof box (fragmented) or its mdat comes before the moov. False for a regular
 * faststart file, for a file with no box at all, and when the file cannot be
 * read (the probe step reports that case).
 */
function needsFaststart(filePath, fsImpl = fs) {
    let fd;
    try {
        fd = fsImpl.openSync(filePath, 'r');
        const total = fsImpl.fstatSync(fd).size;
        const head = Buffer.alloc(16);
        let pos = 0;
        let seenMoov = false;
        while (pos + 8 <= total) {
            const got = fsImpl.readSync(fd, head, 0, 16, pos);
            if (got < 8) {
                break;
            }
            let size = head.readUInt32BE(0);
            const type = head.toString('latin1', 4, 8);
            if (size === 1) {
                if (got < 16) {
                    break;
                }
                size = Number(head.readBigUInt64BE(8));
            } else if (size === 0) {
                size = total - pos; // box runs to the end of the file
            }
            if (type === 'moof') {
                return true;
            }
            if (type === 'moov') {
                seenMoov = true;
            } else if (type === 'mdat') {
                return !seenMoov;
            }
            if (size < 8) {
                break; // corrupt header, stop walking
            }
            pos += size;
        }
        return false;
    } catch {
        return false;
    } finally {
        if (fd !== undefined) {
            try {
                fsImpl.closeSync(fd);
            } catch {
                /* ignore */
            }
        }
    }
}

module.exports = { needsFaststart };
