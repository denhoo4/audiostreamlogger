/**
 * /api/video routes: what the player needs to offer the video of an hour.
 *
 *   GET /api/video/hour?folder=<stream folder>&date=YYYY-MM-DD&hour=HH (requireUser)
 *
 * The stream may be video OR (after a conversion) audio with older video hours;
 * the response also names the audio file of the hour (`audio`), which can live in
 * the companion folder (<folder>-audio) or in the plain audio/<folder>.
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
const { audioBaseDir } = require('../lib/audio-dir');
const { isValidFolder, isContainedPath } = require('../lib/folder-utils');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HOUR_RE = /^([01]\d|2[0-3])$/;
const FINAL_EXTS = new Set(['mkv', 'mp4']);
const CONTAINER = { mkv: 'matroska', mp4: 'mp4', ts: 'mpegts' };
const NOT_AVAILABLE = { available: false, final: false };
const VIDEO_FILE_EXTS = new Set(['mkv', 'mp4', 'ts']);
const AUDIO_EXTS = ['aac', 'mp3', 'opus', 'flac', 'ogg', 'm4a'];
/**
 * The audio file of an hour: the first candidate folder that holds
 * `<candidate>-<date>-<hour>.<ext>` (final file, no .partN). Null when none.
 */
function findAudioFile(candidates, date, hour) {
    const base = audioBaseDir();
    for (const candidate of candidates) {
        if (!isValidFolder(candidate) || !isContainedPath(base, candidate)) continue;
        let names;
        try {
            names = fs.readdirSync(path.join(base, candidate));
        } catch {
            continue;
        }
        const prefix = `${candidate}-${date}-${hour}.`;
        for (const ext of AUDIO_EXTS) {
            if (names.includes(`${prefix}${ext}`)) {
                return { folder: candidate, ext };
            }
        }
    }
    return null;
}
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
            .prepare('SELECT id, kind FROM streams WHERE folder = ? AND derived_from IS NULL')
            .get(folder);
        if (!stream) {
            return res.json(NOT_AVAILABLE);
        }
        const companion = `${folder}-audio`;
        const audio = findAudioFile(stream.kind === 'video' ? [companion, folder] : [folder, companion], date, hour);
        const notAvailable = { ...NOT_AVAILABLE, audio };
        const row = db
            .prepare(
                `SELECT file_path, status, duration_seconds, size_bytes, segment_count, width, height, video_codec, av_offset_ms, media_type
                 FROM recordings WHERE stream_folder = ? AND date = ? AND hour = ?`
            )
            .get(folder, date, hour);
        if (!row) {
            return res.json(notAvailable);
        }
        // Only a row of the video kind points at a video file: an old audio hour of
        // a stream that is video now (same folder slug) has no video to offer.
        const rowExt = path.basename(String(row.file_path || '')).split('.').pop().toLowerCase();
        const isVideoRow = row.media_type ? row.media_type === 'video' : VIDEO_FILE_EXTS.has(rowExt);
        if (!isVideoRow) {
            return res.json(notAvailable);
        }
        const file = findVideoFile(path.join(base, folder), row.file_path);
        if (!file) {
            return res.json(notAvailable);
        }
        const ext = file.slice(file.lastIndexOf('.') + 1);
        // The recorder marks the row 'complete' when the capture ends, but the file is
        // then still a fragmented MP4 without an index, which a browser can hardly
        // open or seek. Only the videofinalize job measures the duration of a video
        // row, after its remux, so a missing duration means "not processed yet".
        const processed = row.duration_seconds !== null && row.duration_seconds !== undefined;
        const final =
            processed && FINAL_EXTS.has(ext) && row.status !== 'recording' && (row.segment_count || 1) <= 1;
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
            audio,
        });
    } catch (err) {
        console.error('Error reading video hour:', err);
        return res.status(500).json({ error: `Internal Server Error: ${err.message}` });
    }
});
module.exports = router;
