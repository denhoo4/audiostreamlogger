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
 */
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
    audiowaveformArgs,
    ffprobeDurationArgs,
    ffprobeAacFrameCountArgs,
    ffmpegDecodeToWavArgs,
    audiowaveformStdinArgs,
} = require('./exec-args');
const { extractFileDateTime, parseRecordingParts, isIgnoredEntry } = require('../filename-utils');
const { upsertRecordingMeta } = require('../recordings-db');
const { AUDIO_DIR } = require('./paths');
const { runMerges, currentHourStamp } = require('./merge-parts');

// Allowlisted recording extensions the two-level walk picks up (FEAT-002/FEAT-003).
// audiowaveform/ffprobe infer the format from the extension and the §4 probe
// confirmed each is both encodable and peak-readable. .aac cannot be read by
// audiowaveform 1.10.2 directly, so it takes the decode-to-WAV pipe below.
const AUDIO_EXTS = new Set(['.mp3', '.opus', '.flac', '.aac']);

// Max stdout/stdin buffer for the .aac decode-to-WAV pipe. A decoded one-hour
// WAV is ~635 MB (stereo 44.1 kHz 16-bit); 700 MiB gives headroom so the
// spawnSync buffer never truncates the stream.
const WAV_PIPE_MAX_BUFFER = 700 * 1024 * 1024;

/**
 * Probe the duration (seconds) of a recording via ffprobe (the ffmpeg package
 * in Dockerfile.worker provides ffprobe). Factored out as an overridable export
 * so tests can stub it and avoid needing a real audio file / ffprobe binary.
 * Throws on a probe/parse failure so the caller can log + count the per-file
 * error.
 *
 * FEAT-001: a raw ADTS .aac has no container duration, so the cheap
 * `format=duration` probe overshoots ~16x for 44.1 kHz AAC. For '.aac' ONLY we
 * instead count the decoded audio frames + sample rate and derive the real
 * length as nb_read_frames * 1024 / sample_rate (AAC-LC = 1024 samples/frame).
 * mp3/opus/flac keep the cheap container `format=duration` path unchanged. The
 * extension is derived from the file path when not given, so legacy callers
 * that pass only a path still get correct per-codec behaviour.
 */
function probeDurationSeconds(audioFilePath, ext = path.extname(audioFilePath)) {
    if (ext === '.aac') {
        const out = String(execFileSync('ffprobe', ffprobeAacFrameCountArgs(audioFilePath)));
        // KEYED output ("sample_rate=44100\nnb_read_frames=3576"): ffprobe emits
        // the fields in its own internal order, so parse each by NAME rather
        // than by position.
        const pick = (key) => {
            const m = out.match(new RegExp(`^${key}=(.+)$`, 'm'));
            return m === null ? NaN : parseFloat(m[1]);
        };
        const frames = pick('nb_read_frames');
        const sampleRate = pick('sample_rate');
        // AAC-LC = 1024 PCM samples per frame. HE-AAC (SBR) packs 2048 output
        // samples into the same frame and ffprobe reports the doubled output
        // rate, so those frames are twice as long (otherwise the duration of
        // an HE-AAC hour is halved).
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

    const out = execFileSync('ffprobe', ffprobeDurationArgs(audioFilePath));
    const seconds = parseFloat(String(out).trim());
    if (!Number.isFinite(seconds)) {
        throw new Error(`ffprobe returned a non-numeric duration: ${String(out).trim()}`);
    }
    return seconds;
}

/**
 * Generate a peak file for an .aac recording via the decode-to-WAV pipe
 * (FEAT-003). audiowaveform 1.10.2 cannot read a raw ADTS .aac directly, so we
 * decode it to a WAV stream with ffmpeg (`ffmpeg -i f -f wav -`) and feed that
 * WAV to audiowaveform on stdin (`audiowaveform --input-format wav -i - -o
 * out.json ...`). Both child_process calls use ARRAY args (no shell) and a
 * maxBuffer sized for the ~635 MB/hour decoded WAV. Throws on any failure so the
 * caller logs + counts the per-file error exactly like the direct path; this is
 * an overridable export so tests can stub the pipe.
 */
function generateAacPeak(inPath, outPath) {
    const decode = spawnSync('ffmpeg', ffmpegDecodeToWavArgs(inPath), {
        maxBuffer: WAV_PIPE_MAX_BUFFER,
    });
    if (decode.error) {
        throw decode.error;
    }
    if (decode.status !== 0) {
        throw new Error(
            `ffmpeg decode-to-wav exited ${decode.status}: ${String(decode.stderr).trim()}`
        );
    }

    const peaks = spawnSync('audiowaveform', audiowaveformStdinArgs(outPath), {
        input: decode.stdout,
        maxBuffer: WAV_PIPE_MAX_BUFFER,
    });
    if (peaks.error) {
        throw peaks.error;
    }
    if (peaks.status !== 0) {
        throw new Error(
            `audiowaveform (wav stdin) exited ${peaks.status}: ${String(peaks.stderr).trim()}`
        );
    }
}

/**
 * Run the peakfilegenerator once. Returns a summary string on success; a
 * top-level directory-read failure throws -> failed.
 */
function runPeakfileGenerator(db) {
    const log = [];
    const currentDateTime = currentHourStamp(new Date());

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
    const streamsByFolder = Object.fromEntries(streamRows.map((r) => [r.folder, r]));
    log.push(
        `Peakfile run at ${new Date().toISOString()}: ${streamFolders.size} stream folder(s) known, scanning ${AUDIO_DIR}.`
    );

    // Phase 1: glue the parts of every past hour into ONE file. Waveforms are
    // only ever generated afterwards, from the final file (phase 2).
    runMerges({
        db,
        audioDir: AUDIO_DIR,
        streamFolders,
        streamsByFolder,
        now: new Date(),
        log,
        probeDurationSeconds: (file, ext) => module.exports.probeDurationSeconds(file, ext),
    });

    const counters = { generated: 0, errors: 0, skipped: 0, unmerged: 0, metaFilled: 0, metaErrors: 0 };

    // Two-level walk. A top-level read failure throws -> the job fails.
    const topEntries = fs.readdirSync(AUDIO_DIR, { withFileTypes: true });
    topEntries
        .filter((dirent) => dirent.isDirectory())
        // Never descend into the recorder's hidden `.inprogress` work dir (or
        // any dotfile): its fragments are not finished hours (FEAT-002).
        .filter((dirent) => !isIgnoredEntry(dirent.name))
        .filter((dirent) => streamFolders.has(dirent.name))
        .forEach((dirent) => {
            const folder = dirent.name;
            const outputFolder = path.join(AUDIO_DIR, folder);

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

            recordingFiles.forEach((file) => {
                    // Derive the peak base from the REAL extension so <base>.json
                    // is correct for any codec (.mp3/.opus/.flac).
                    const fileExt = path.extname(file);
                    const filename = path.basename(file, fileExt);
                    const jsonFilePath = path.join(outputFolder, `${filename}.json`);

                    const fileDateTime = extractFileDateTime(filename);
                    if (fileDateTime === null) {
                        log.push(`Skipping file with no date pattern: ${file}`);
                        counters.skipped += 1;
                        return;
                    }

                    // Skip files of the current hour (still being recorded).
                    if (fileDateTime === currentDateTime) {
                        return;
                    }

                    const earlyParts = parseRecordingParts(file);
                    if (earlyParts !== null && stampsWithParts.has(earlyParts.stamp)) {
                        log.push(`Skipping ${file}: hour ${earlyParts.stamp} still has unmerged parts.`);
                        counters.unmerged += 1;
                        return;
                    }

                    const mp3FilePath = path.join(outputFolder, file);

                    if (!fs.existsSync(jsonFilePath)) {
                        try {
                            // .aac cannot be read by audiowaveform directly, so
                            // it takes the decode-to-WAV pipe; the other codecs
                            // keep the direct audiowaveform path.
                            if (fileExt === '.aac') {
                                module.exports.generateAacPeak(mp3FilePath, jsonFilePath);
                            } else {
                                execFileSync(
                                    'audiowaveform',
                                    audiowaveformArgs(mp3FilePath, jsonFilePath)
                                );
                            }
                            log.push(`Generated peak file: ${jsonFilePath}`);
                            counters.generated += 1;
                        } catch (error) {
                            log.push(
                                `Error executing audiowaveform for ${mp3FilePath}: ${error.message}`
                            );
                            counters.errors += 1;
                        }
                    }

                    // FEAT-003: fill duration + size on the recordings row. A
                    // per-file metadata failure is logged + counted, never fatal.
                    const parts = parseRecordingParts(file);
                    if (parts === null) {
                        return;
                    }
                    try {
                        const durationSeconds = module.exports.probeDurationSeconds(
                            mp3FilePath,
                            fileExt
                        );
                        const sizeBytes = fs.statSync(mp3FilePath).size;
                        upsertRecordingMeta(db, {
                            folder,
                            stamp: parts.stamp,
                            durationSeconds,
                            sizeBytes,
                            part: parts.part,
                            // The true on-disk extension so an INSERT builds the
                            // real-ext file_path (not a hard-coded .mp3).
                            ext: fileExt.slice(1),
                        });
                        counters.metaFilled += 1;
                    } catch (error) {
                        log.push(
                            `Error filling recording metadata for ${mp3FilePath}: ${error.message}`
                        );
                        counters.metaErrors += 1;
                    }
                });
        });

    log.push(
        `Peakfile done: ${counters.generated} generated, ${counters.skipped} skipped (no date pattern), ${counters.unmerged} skipped (unmerged parts), ${counters.errors} error(s); ${counters.metaFilled} recording row(s) metadata-filled, ${counters.metaErrors} metadata error(s).`
    );
    return log.join('\n');
}

module.exports = {
    runPeakfileGenerator,
    probeDurationSeconds,
    generateAacPeak,
    currentHourStamp,
};
