/**
 * Per-codec fragment duration MEASURER for the recorder (finalise-duration-fix).
 *
 * WHY THIS EXISTS — the ~3x/~5x defect
 * ------------------------------------
 * The recorder used to store each fragment's `actualDuration` as the WALL-CLOCK
 * time ffmpeg ran: `Math.round((Date.now() - startedAtMs) / 1000)`. On a
 * well-behaved source that is close to the real encoded length, but on a source
 * that STALLS / underruns, ffmpeg stays alive far longer than the audio it
 * actually captured, so the wall-clock value overshoots the real audio length.
 * Measured on the live stack this was ~3x (npo_radio_1 `38-0.mp3` recorded
 * actualDuration 148 vs ffprobe 48.4s) and ~5x (joe_nl `40-0.aac` recorded 158
 * vs a frame-count of ~29s). The magnitude VARIES with how badly the source
 * stalls, which is exactly what proves it is wall-clock-vs-real-audio confusion
 * rather than a fixed bitrate constant.
 *
 * `buildTimeline` (finalize-timeline.js) tiles each fragment by its stored
 * duration, so an inflated value makes the timeline claim far more audio than
 * exists on disk — the concat overruns, the finalised hour / live preview is
 * broken or overlong, and a preview over an inflated elapsed-window never
 * completes in time. The fix: MEASURE each fragment's real length from the
 * encoded file when it is CLOSED and store THAT, never a planned/wall-clock
 * value.
 *
 * WHY A SEPARATE PATH FOR .aac
 * ----------------------------
 * A raw ADTS `.aac` has no reliable container duration, so the cheap
 * `format=duration` probe overshoots (~16x for 44.1 kHz AAC). For `.aac` ONLY we
 * count the decoded audio frames + the stream sample rate and derive the real
 * length as `nb_read_frames * 1024 / sample_rate` (AAC-LC = 1024 PCM samples per
 * frame). This mirrors the worker's proven `probeDurationSeconds`
 * (src/worker/handlers/peakfilegenerator.js). mp3/opus/flac keep the cheap
 * container `format=duration` probe.
 *
 * The argv builders are PURE (no I/O) so they can be unit-tested without a real
 * ffprobe, and `execFileSync` is injected via `deps.execFileSync` so the whole
 * measurer runs in tests with a stub binary. On ANY probe/parse failure the
 * measurer returns `null` (it NEVER throws) so the caller can fall back to its
 * previous estimate without crashing capture.
 *
 * BOUNDED READ — the live-preview hang fix
 * ----------------------------------------
 * The live current-hour preview measures a still-GROWING fragment in place. To
 * guarantee the probe is a bounded, non-blocking read that can never hang the
 * preview tick (an earlier failure mode fed a growing file to ffmpeg and hung
 * >120s), every `execFileSync` here is given a hard `timeout` + a `maxBuffer`
 * cap via `deps.execOptions`. A timeout makes `execFileSync` throw, which the
 * surrounding `try/catch` already turns into `null` (the safe fallback). The
 * default is additive and safe; callers may override it.
 */

const nodeChildProcess = require('child_process');
const path = require('path');

// Default bounded-exec options for the ffprobe calls: a hard 10s timeout so a
// probe of a pathological/growing file can never block the preview tick, and a
// 1 MiB stdout cap so a runaway ffprobe cannot OOM the recorder.
const DEFAULT_EXEC_OPTIONS = { timeout: 10000, maxBuffer: 1024 * 1024 };

/**
 * argv for the ffprobe container-duration probe (mp3/opus/flac). Ported
 * verbatim from the worker's exec-args.ffprobeDurationArgs. Returns an ARRAY so
 * the caller uses execFileSync — the path is a literal final arg, never a shell
 * string, so no quoting/interpolation/injection.
 */
function ffprobeDurationArgs(inPath) {
    return [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=nk=1:noprint_wrappers=1',
        inPath,
    ];
}

/**
 * argv for the ffprobe AAC frame-count probe. Ported verbatim from the worker's
 * exec-args.ffprobeAacFrameCountArgs. A raw ADTS `.aac` has no container
 * duration, so we count decoded frames + sample rate and derive seconds in the
 * caller (`nb_read_frames * 1024 / sample_rate`). ffprobe emits the two fields
 * in its OWN internal order, so the caller parses them BY KEY NAME.
 */
function ffprobeAacFrameCountArgs(inPath) {
    return [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-count_frames',
        '-show_entries',
        'stream=nb_read_frames,sample_rate',
        '-of',
        'default=noprint_wrappers=1',
        inPath,
    ];
}

/**
 * Measure the REAL encoded length of a fragment file in seconds.
 *
 * mirrors src/worker/handlers/peakfilegenerator.probeDurationSeconds: for
 * `.aac`/`aac` it counts frames and derives `frames * 1024 / sample_rate`; for
 * every other extension it reads `format=duration`. The ffprobe binary is
 * invoked via the injected `deps.execFileSync` (default: child_process
 * execFileSync) so tests stub it with no real ffprobe.
 *
 * Unlike the worker's throwing probe, this NEVER throws: on a non-finite result
 * or any probe/parse error it returns `null`, so `closeFragment` can keep its
 * wall-clock fallback and a probe failure can never crash capture.
 *
 * @param {string} filePath  absolute path to the encoded fragment on disk.
 * @param {string} [ext]     codec extension (with or without a leading dot);
 *                           defaults to the file's own extension.
 * @param {object} [deps]    injectable seams for testing.
 * @returns {number|null} the measured duration in seconds, or null on failure.
 */
function measureFragmentDuration(filePath, ext = path.extname(filePath), deps = {}) {
    const execFileSync = deps.execFileSync || nodeChildProcess.execFileSync;
    // Bounded-read safeguard: a hard timeout + stdout cap forwarded to every
    // ffprobe call so a probe of a growing file can never hang/OOM the preview
    // tick. Additive and default-safe; a caller may override via deps.
    const execOptions = deps.execOptions || DEFAULT_EXEC_OPTIONS;
    // Normalise the extension so '.aac', 'aac', '.AAC' all route the same way.
    const normExt = String(ext || '')
        .toLowerCase()
        .replace(/^\./, '');

    try {
        if (normExt === 'aac') {
            const out = String(
                execFileSync('ffprobe', ffprobeAacFrameCountArgs(filePath), execOptions),
            );
            // KEYED output ("sample_rate=44100\nnb_read_frames=3576"): parse each
            // field by NAME since ffprobe chooses its own field order.
            const pick = (key) => {
                const m = out.match(new RegExp(`^${key}=(.+)$`, 'm'));
                return m === null ? NaN : parseFloat(m[1]);
            };
            const frames = pick('nb_read_frames');
            const sampleRate = pick('sample_rate');
            // AAC-LC = 1024 PCM samples per frame.
            const seconds = (frames * 1024) / sampleRate;
            return Number.isFinite(seconds) ? seconds : null;
        }

        const out = execFileSync('ffprobe', ffprobeDurationArgs(filePath), execOptions);
        const seconds = parseFloat(String(out).trim());
        return Number.isFinite(seconds) ? seconds : null;
    } catch {
        // Best-effort: a throwing/garbage probe yields null so the caller falls
        // back to its wall-clock estimate rather than crashing capture.
        return null;
    }
}

module.exports = {
    ffprobeDurationArgs,
    ffprobeAacFrameCountArgs,
    measureFragmentDuration,
};
