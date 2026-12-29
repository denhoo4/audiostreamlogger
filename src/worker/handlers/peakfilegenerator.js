/**
 * Peakfilegenerator job handler (ported from src/peakfilegenerator/peakfilegenerator.js,
 * FR-2.7 + MEDIUM-3).
 *
 * Reads the streams list via the RW handle (SELECT folder FROM streams) to know
 * which per-stream folders to scan, then keeps the faithful two-level directory
 * walk: readdirSync(AUDIO_DIR) -> directories -> readdirSync(subdir) -> .mp3.
 * extractFileDateTime(filename) === null skips the file (logged); current-hour
 * files are skipped; for the rest, a missing .json peak is generated with
 * execFileSync('audiowaveform', [...]) (no shell; paths passed as literal argv
 * elements via the pure builders in exec-args.js). A per-file audiowaveform failure is logged but
 * does not fail the job; a top-level directory-read failure throws -> failed.
 * The walk is explicit two-level readdir, never a glob shorthand.
 *
 * FEAT-003: after a file is handled (peak freshly generated OR already present),
 * fill duration_seconds (ffprobe) + size_bytes (fs.statSync) on its recordings
 * row via upsertRecordingMeta. A per-file metadata failure is logged + counted
 * and NEVER fails the job, mirroring the per-file audiowaveform handling.
 *
 * 63/60: the recorder records RECORD_MINUTES (default 63) per hour. Per file this
 * handler probes the duration once, cuts a file longer than KEEP_MINUTES (default
 * 60) + 2 s back to KEEP_MINUTES (trim-hour.js, stream copy, never pads a shorter
 * file) and only then generates the peaks. Files of an hour whose recorder
 * process may still be writing (hour end + overlap + 60 s) are skipped.
 */
const fs = require('fs');
const path = require('path');
const {
    audiowaveformArgs,
    ffprobeDurationArgs,
    ffprobeAacFrameCountArgs,
} = require('./exec-args');
const { execFileAsync, runPooled, streamAacPeaks } = require('./async-exec');
const { extractFileDateTime, parseRecordingParts, isIgnoredEntry } = require('../filename-utils');
const { upsertRecordingMetaBatch, splitStamp, streamFolderExists } = require('../recordings-db');
const { AUDIO_DIR } = require('./paths');
const { runMerges, currentHourStamp } = require('./merge-parts');
const { trimToHour } = require('./trim-hour');
const { scanAdts } = require('./adts');
const { parseWindow, isHourClosed, shouldKeepFull, nextStamp } = require('../hour-window');

// Allowlisted recording extensions the two-level walk picks up (FEAT-002/FEAT-003).
// audiowaveform/ffprobe infer the format from the extension and the §4 probe
// confirmed each is both encodable and peak-readable. .aac cannot be read by
// audiowaveform 1.10.2 directly, so it takes the decode-to-WAV pipe below.
const AUDIO_EXTS = new Set(['.mp3', '.opus', '.flac', '.aac']);

// At most this many ffprobe/ffmpeg/audiowaveform children run at once.
const CONCURRENCY = 2;
// A finished file counts as "too long" only above keep + this many seconds, so
// legacy hours of 3600.x s and rounding noise are never touched.
const TRIM_TOLERANCE_SECONDS = 2;
// Metadata rows are flushed to the DB in transactions of at most this size.
const META_BATCH_SIZE = 25;

/**
 * Probe the duration (seconds) of a recording via ffprobe (async: the event
 * loop, and with it the worker heartbeat, stays free). Factored out as an
 * overridable export so tests can stub it. Rejects on a probe/parse failure so
 * the caller can log + count the per-file error.
 *
 * FEAT-001: a raw ADTS .aac has no container duration, so the cheap
 * `format=duration` probe overshoots ~16x for 44.1 kHz AAC. For '.aac' ONLY we
 * instead count the frames by their headers (adts.js), or, when the file is not one
 * clean row of frames, the decoded frames + sample rate: nb_read_frames *
 * samples_per_frame / sample_rate. mp3/opus/flac keep the cheap container
 * `format=duration` path.
 */
async function probeDurationSeconds(audioFilePath, ext = path.extname(audioFilePath)) {
    if (ext === '.aac') {
        const scan = await scanAdts(audioFilePath).catch(() => null); // ffprobe reports an unreadable file
        if (scan !== null) {
            return scan.seconds;
        }
        const out = await execFileAsync('ffprobe', ffprobeAacFrameCountArgs(audioFilePath));
        // KEYED output: parse each field by NAME, not position.
        const pick = (key) => {
            const m = out.match(new RegExp(`^${key}=(.+)$`, 'm'));
            return m === null ? NaN : parseFloat(m[1]);
        };
        const frames = pick('nb_read_frames');
        const sampleRate = pick('sample_rate');
        // AAC-LC = 1024 PCM samples per frame; HE-AAC (SBR) = 2048.
        const profileMatch = out.match(/^profile=(.+)$/m);
        const samplesPerFrame = profileMatch !== null && /^HE-AAC/.test(profileMatch[1].trim()) ? 2048 : 1024;
        const seconds = (frames * samplesPerFrame) / sampleRate;
        if (!Number.isFinite(seconds)) {
            throw new Error(
                `ffprobe returned a non-finite AAC duration (nb_read_frames=${frames}, sample_rate=${sampleRate})`
            );
        }
        return seconds;
    }

    const out = await execFileAsync('ffprobe', ffprobeDurationArgs(audioFilePath));
    const seconds = parseFloat(out.trim());
    if (!Number.isFinite(seconds)) {
        throw new Error(`ffprobe returned a non-numeric duration: ${out.trim()}`);
    }
    return seconds;
}

/**
 * Generate a peak file for an .aac recording via the decode-to-WAV pipe
 * (ffmpeg stdout streamed into audiowaveform stdin, no big buffer). Rejects on
 * any failure; an overridable export so tests can stub the pipe.
 */
function generateAacPeak(inPath, outPath) {
    return streamAacPeaks(inPath, outPath);
}

/**
 * True when the recordings row cannot be trusted for this file: no duration yet,
 * or the file changed since the row was written (different size, or modified
 * after the row's updated_at, a UTC `datetime('now')` text).
 */
function needsProbe(row, stat) {
    if (row === undefined || row.duration_seconds === null || row.duration_seconds === undefined) {
        return true;
    }
    if (row.size_bytes !== stat.size) {
        return true;
    }
    const updated = Date.parse(`${String(row.updated_at).replace(' ', 'T')}Z`);
    return Number.isFinite(updated) && stat.mtimeMs / 1000 > updated / 1000 + 1;
}

/**
 * Run the peakfilegenerator once. Resolves with a summary string; a top-level
 * directory-read failure rejects -> failed.
 */
async function runPeakfileGenerator(db, options = {}) {
    const log = [];
    const window = parseWindow();
    const keepSeconds = options.keepSeconds ?? window.keepSeconds;
    const overlapSeconds = options.overlapSeconds ?? window.overlapSeconds;
    const now = options.now ?? new Date();

    // MEDIUM-3: read the streams folders from the DB. These are the per-stream
    // subdirectory names the two-level walk expects to find under AUDIO_DIR.
    // The codec columns (added by the api migration) feed the merge re-encode;
    // an older schema without them falls back to the folder list only.
    let streamRows;
    try {
        streamRows = db.prepare('SELECT folder, codec, bitrate_kbps, bit_depth FROM streams').all();
    } catch {
        streamRows = db.prepare('SELECT folder FROM streams').all();
    }
    const streamFolders = new Set(streamRows.map((r) => r.folder));
    // Video logger: folders of derived audio streams (the audio track of a video
    // stream) get the keep-63 fallback. Older schemas have no such column.
    let derivedFolders = new Set();
    try {
        derivedFolders = new Set(
            db.prepare('SELECT folder FROM streams WHERE derived_from IS NOT NULL').all().map((r) => r.folder)
        );
    } catch {
        /* old schema: plain audio behaviour everywhere */
    }
    const streamsByFolder = Object.fromEntries(streamRows.map((r) => [r.folder, r]));
    log.push(
        `Peakfile run at ${new Date().toISOString()}: ${streamFolders.size} stream folder(s) known, scanning ${AUDIO_DIR}.`
    );

    // Phase 1: glue the parts of every past hour into ONE file. Waveforms are
    // only ever generated afterwards, from the final file (phase 2).
    await runMerges({
        db,
        audioDir: AUDIO_DIR,
        streamFolders,
        streamsByFolder,
        now,
        log,
        probeDurationSeconds: (file, ext) => module.exports.probeDurationSeconds(file, ext),
        hourSeconds: keepSeconds,
        overlapSeconds,
    });

    const counters = {
        generated: 0, errors: 0, skipped: 0, unmerged: 0, metaFilled: 0, metaErrors: 0, probesSkipped: 0, trimmed: 0,
    };

    // Two-level walk. A top-level read failure throws -> the job fails.
    const topEntries = fs.readdirSync(AUDIO_DIR, { withFileTypes: true });
    const folders = topEntries
        .filter((dirent) => dirent.isDirectory())
        // Never descend into the recorder's hidden `.inprogress` work dir (or
        // any dotfile): its fragments are not finished hours (FEAT-002).
        .filter((dirent) => !isIgnoredEntry(dirent.name))
        .filter((dirent) => streamFolders.has(dirent.name))
        .map((dirent) => dirent.name);

    for (const folder of folders) {
        const outputFolder = path.join(AUDIO_DIR, folder);

        // One read of all rows for the folder (not one query per file).
        let rowsBySlot = new Map();
        try {
            const rows = db
                .prepare(
                    'SELECT date, hour, duration_seconds, size_bytes, updated_at FROM recordings WHERE stream_folder = ?'
                )
                .all(folder);
            rowsBySlot = new Map(rows.map((r) => [`${r.date}-${r.hour}`, r]));
        } catch (error) {
            log.push(`Cannot read recordings rows for ${folder} (probing every file): ${error.message}`);
        }

        const recordingFiles = fs
            .readdirSync(outputFolder)
            .filter((file) => !isIgnoredEntry(file))
            .filter((file) => AUDIO_EXTS.has(path.extname(file)));
        // Hours that still have a .partN file (not merged yet: too recent,
        // or the merge failed) get NO waveform and no metadata this run.
        const stampsWithParts = new Set(
            recordingFiles
                .map((file) => parseRecordingParts(file))
                .filter((p) => p !== null && p.part >= 2)
                .map((p) => p.stamp)
        );

        const isDerived = derivedFolders.has(folder);
        // Keep-63 fallback (derived audio only): the next hour started but left no
        // file in this folder, so the full recording is kept instead of the cut.
        const keepFullFor = (stamp) =>
            isDerived &&
            shouldKeepFull({
                stamp,
                now,
                nextHourFileExists: recordingFiles.some((f) => {
                    const p = parseRecordingParts(f);
                    return p !== null && p.stamp === nextStamp(stamp);
                }),
            });

        const work = [];
        for (const file of recordingFiles) {
            const fileExt = path.extname(file);
            const filename = path.basename(file, fileExt);
            const fileDateTime = extractFileDateTime(filename);
            if (fileDateTime === null) {
                log.push(`Skipping file with no date pattern: ${file}`);
                counters.skipped += 1;
                continue;
            }
            // Skip hours whose file may still be growing (the current hour, and
            // the previous one until its overlap window has passed).
            if (!isHourClosed(fileDateTime, now, overlapSeconds)) {
                continue;
            }
            const parts = parseRecordingParts(file);
            if (parts !== null && stampsWithParts.has(parts.stamp)) {
                log.push(`Skipping ${file}: hour ${parts.stamp} still has unmerged parts.`);
                counters.unmerged += 1;
                continue;
            }
            work.push({ file, fileExt, filename, parts });
        }

        // Metadata results are buffered and written in short batched
        // transactions; no transaction is ever open across an await.
        let pending = [];
        const flush = () => {
            if (pending.length === 0) return;
            const batch = pending;
            pending = [];
            // Stream deleted mid-job: drop the buffered rows instead of resurrecting them.
            if (!streamFolderExists(db, folder)) {
                log.push(`Stream ${folder} was deleted during the run; dropped ${batch.length} metadata row(s).`);
                return;
            }
            try {
                upsertRecordingMetaBatch(db, batch);
                counters.metaFilled += batch.length;
            } catch (error) {
                log.push(`Error writing ${batch.length} recording metadata row(s) for ${folder}: ${error.message}`);
                counters.metaErrors += batch.length;
            }
        };

        await runPooled(work, CONCURRENCY, async ({ file, fileExt, filename, parts }) => {
            const filePath = path.join(outputFolder, file);
            const jsonFilePath = path.join(outputFolder, `${filename}.json`);
            // FEAT-003 + trim: decide from the recordings row whether the file
            // needs a probe, probe once, cut it to keepSeconds when it is longer
            // (never pad a shorter one), and only then generate the peaks so the
            // waveform and the stored duration match the final file.
            let metaEntry = null;
            if (parts !== null) {
                try {
                    let stat = fs.statSync(filePath);
                    const split = splitStamp(parts.stamp);
                    const row = split === null ? undefined : rowsBySlot.get(`${split.date}-${split.hour}`);
                    const limit = keepSeconds + TRIM_TOLERANCE_SECONDS;
                    const keepFull = keepFullFor(parts.stamp);
                    const rowTooLong = !keepFull && row !== undefined && row.duration_seconds > limit;
                    if (needsProbe(row, stat) || rowTooLong) {
                        let durationSeconds = await module.exports.probeDurationSeconds(filePath, fileExt);
                        if (durationSeconds > limit && !keepFull) {
                            await module.exports.trimToHour(filePath, fileExt, keepSeconds);
                            fs.rmSync(jsonFilePath, { force: true });
                            durationSeconds = await module.exports.probeDurationSeconds(filePath, fileExt);
                            stat = fs.statSync(filePath);
                            counters.trimmed += 1;
                            log.push(`Trimmed ${file} to ${keepSeconds}s (was longer than ${limit}s).`);
                        }
                        metaEntry = {
                            folder,
                            stamp: parts.stamp,
                            durationSeconds,
                            sizeBytes: stat.size,
                            part: parts.part,
                            // The true on-disk extension so an INSERT builds the real-ext file_path.
                            ext: fileExt.slice(1),
                        };
                    } else {
                        counters.probesSkipped += 1;
                    }
                } catch (error) {
                    log.push(`Error filling recording metadata for ${filePath}: ${error.message}`);
                    counters.metaErrors += 1;
                }
            }
            if (!fs.existsSync(jsonFilePath)) {
                try {
                    // .aac cannot be read by audiowaveform directly, so it takes
                    // the decode-to-WAV pipe; other codecs go direct.
                    if (fileExt === '.aac') {
                        await module.exports.generateAacPeak(filePath, jsonFilePath);
                    } else {
                        await execFileAsync('audiowaveform', audiowaveformArgs(filePath, jsonFilePath));
                    }
                    log.push(`Generated peak file: ${jsonFilePath}`);
                    counters.generated += 1;
                } catch (error) {
                    log.push(`Error executing audiowaveform for ${filePath}: ${error.message}`);
                    counters.errors += 1;
                }
            }
            if (metaEntry !== null) {
                pending.push(metaEntry);
                if (pending.length >= META_BATCH_SIZE) {
                    flush();
                }
            }
        });
        flush();
    }

    log.push(
        `Peakfile done: ${counters.generated} generated, ${counters.skipped} skipped (no date pattern), ${counters.unmerged} skipped (unmerged parts), ${counters.errors} error(s), ${counters.trimmed} trimmed to ${keepSeconds}s; ${counters.metaFilled} recording row(s) metadata-filled, ${counters.probesSkipped} probes skipped (row unchanged), ${counters.metaErrors} metadata error(s).`
    );
    return log.join('\n');
}

module.exports = {
    runPeakfileGenerator,
    probeDurationSeconds,
    generateAacPeak,
    trimToHour,
    currentHourStamp,
    needsProbe,
};
