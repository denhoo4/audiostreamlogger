/**
 * /api/video routes: what the player needs to offer the video of an hour.
 *
 *   GET /api/video/hour?folder=<videoFolder>&date=YYYY-MM-DD&hour=HH (requireUser)
 *
 * The file name comes from the recordings row (never from the client) and is
 * checked to exist under VIDEO_DIR/<folder>. The file itself is served by nginx
 * at /video/<folder>/<file> (Range + download), behind the same auth check as
 * /audio/.
 */
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const router = express.Router();
const { requireUser } = require('../auth/require-user');
const db = require('../db');
const { videoBaseDir } = require('../lib/video-dir');
const { isValidFolder, isContainedPath } = require('../lib/folder-utils');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HOUR_RE = /^([01]\d|2[0-3])$/;
const FINAL_EXTS = new Set(['mkv', 'mp4']);
const CONTAINER = { mkv: 'matroska', mp4: 'mp4', ts: 'mpegts' };
const NOT_AVAILABLE = { available: false, final: false };
/**
 * Find the file of an hour on disk: the row's file name first, then the same
 * stem with another video extension (a worker remux may have renamed the file
 * before the row was updated).
 */
function findVideoFile(dir, rowFilePath) {
    const name = path.basename(String(rowFilePath || ''));
    const stem = name.replace(/\.[^.]+$/, '');
    for (const candidate of [name, `${stem}.mkv`, `${stem}.mp4`, `${stem}.ts`]) {
        if (!candidate || candidate.startsWith('.')) continue;
        try {
            if (fs.statSync(path.join(dir, candidate)).isFile()) {
                return candidate;
            }
        } catch {
            /* try the next candidate */
        }
    }
    return null;
}
router.get('/hour', requireUser, (req, res) => {
    const { folder, date, hour } = req.query;
    if (typeof folder !== 'string' || !isValidFolder(folder)) {
        return res.status(400).json({ error: 'invalid folder', field: 'folder' });
    }
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
        return res.status(400).json({ error: 'invalid date', field: 'date' });
    }
    if (typeof hour !== 'string' || !HOUR_RE.test(hour)) {
        return res.status(400).json({ error: 'invalid hour', field: 'hour' });
    }
    try {
        const base = videoBaseDir();
        if (!isContainedPath(base, folder)) {
            return res.status(400).json({ error: 'invalid folder', field: 'folder' });
        }
        const stream = db
            .prepare("SELECT kind FROM streams WHERE folder = ? AND kind = 'video'")
            .get(folder);
        if (!stream) {
            return res.json(NOT_AVAILABLE);
        }
        const row = db
            .prepare(
                `SELECT file_path, status, duration_seconds, size_bytes, segment_count, width, height, video_codec, av_offset_ms
                 FROM recordings WHERE stream_folder = ? AND date = ? AND hour = ?`
            )
            .get(folder, date, hour);
        if (!row) {
            return res.json(NOT_AVAILABLE);
        }
        const file = findVideoFile(path.join(base, folder), row.file_path);
        if (!file) {
            return res.json(NOT_AVAILABLE);
        }
        const ext = file.slice(file.lastIndexOf('.') + 1);
        const final =
            FINAL_EXTS.has(ext) && row.status !== 'recording' && (row.segment_count || 1) <= 1;
        let size = row.size_bytes;
        try {
            size = fs.statSync(path.join(base, folder, file)).size;
        } catch {
            /* keep the row value */
        }
        return res.json({
            available: true,
            final,
            url: `/video/${folder}/${file}`,
            file,
            ext,
            container: CONTAINER[ext] || ext,
            duration_seconds: row.duration_seconds ?? null,
            size_bytes: size ?? null,
            width: row.width ?? null,
            height: row.height ?? null,
            video_codec: row.video_codec ?? null,
            av_offset_ms: row.av_offset_ms ?? null,
            status: row.status,
        });
    } catch (err) {
        console.error('Error reading video hour:', err);
        return res.status(500).json({ error: `Internal Server Error: ${err.message}` });
    }
});
module.exports = router;
