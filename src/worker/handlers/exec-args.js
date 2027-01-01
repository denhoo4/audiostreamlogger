/**
 * Pure argv-array builders for the external binaries the peakfilegenerator
 * handler shells out to. Returning an ARRAY (never a shell string) lets the
 * handler use execFileSync, so file paths are passed as literal arguments and
 * never go through a shell — no quoting, no interpolation, no injection.
 *
 * These functions are intentionally pure (no I/O, no child_process) so they can
 * be unit-tested without invoking the real binaries.
 */

/**
 * argv for `audiowaveform -i <in> -o <out> --pixels-per-second 20 --bits 8`.
 * Same flags, same order as the previous shell command; only the shell +
 * string-quoting layer is gone.
 */
function audiowaveformArgs(inPath, outPath) {
    return ['-i', inPath, '-o', outPath, '--pixels-per-second', '20', '--bits', '8'];
}

/**
 * argv for the ffprobe duration probe. Matches the previous shell command
 * (`ffprobe -v error -show_entries format=duration -of
 * default=nk=1:noprint_wrappers=1 <in>`) with the path as a literal final arg.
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
 * argv for the ffprobe AAC frame-count probe (FEAT-001). A raw ADTS .aac has no
 * container duration, so `ffprobe format=duration` overshoots ~16x for 44.1 kHz
 * AAC. Instead we count the decoded audio frames and the stream sample rate and
 * derive the real length in the caller: for AAC-LC each frame is 1024 samples,
 * so seconds = nb_read_frames * 1024 / sample_rate. The path is a literal final
 * argv element (no shell).
 */
function ffprobeAacFrameCountArgs(inPath) {
    return [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-count_frames',
        '-show_entries',
        'stream=nb_read_frames,sample_rate,profile',
        // KEYED output (no nk=1): ffprobe emits the two fields in its OWN
        // internal order (sample_rate before nb_read_frames), not the order
        // requested here, so the caller must parse by key name rather than by
        // position. noprint_wrappers drops the [STREAM]/[/STREAM] wrapper lines.
        '-of',
        'default=noprint_wrappers=1',
        inPath,
    ];
}

/**
 * argv for `ffmpeg -i <in> -f wav -` (FEAT-003). audiowaveform 1.10.2 cannot
 * read a raw ADTS .aac directly, so for .aac ONLY we decode to a WAV stream on
 * stdout and pipe it into audiowaveform (see audiowaveformStdinArgs). The path
 * is a literal argv element; the WAV is written to stdout (`-`).
 */
function ffmpegDecodeToWavArgs(inPath) {
    return ['-i', inPath, '-f', 'wav', '-'];
}

/**
 * argv for `audiowaveform --input-format wav -i - -o <out> --pixels-per-second
 * 20 --bits 8` (FEAT-003). Same flags/values as audiowaveformArgs but reads the
 * decoded WAV from stdin (`-i -`) with an explicit `--input-format wav`, since
 * the input no longer has a filename extension to infer the format from.
 */
function audiowaveformStdinArgs(outPath) {
    return [
        '--input-format',
        'wav',
        '-i',
        '-',
        '-o',
        outPath,
        '--pixels-per-second',
        '20',
        '--bits',
        '8',
    ];
}

/**
 * argv for the ffprobe stream-parameter probe used by the part merge: the codec
 * name, sample rate, channel count and sample format of the first audio stream
 * (KEYED output, parse by name). Two parts can be stream-copied together only
 * when all four match.
 */
function ffprobeStreamInfoArgs(inPath) {
    return [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=codec_name,sample_rate,channels,sample_fmt',
        '-of',
        'default=noprint_wrappers=1',
        inPath,
    ];
}

/**
 * argv to cut `src` to its first `keepSeconds` into `tmp` (stream copy; FLAC is
 * re-encoded losslessly, see below).
 * `ext` is the dotted extension ('.aac', '.mp3', ...). A raw ADTS .aac needs an
 * explicit adts muxer (same recipe the part merge uses); the other containers
 * infer the format from the tmp name, which must carry the same extension.
 */
function ffmpegTrimArgs(src, tmp, keepSeconds, ext) {
    if (ext === '.aac') {
        return ['-y', '-v', 'error', '-i', src, '-t', String(keepSeconds), '-c', 'copy', '-f', 'adts', tmp];
    }
    // A stream-copied FLAC keeps the source STREAMINFO total_samples, so the
    // container would still report the old length. FLAC is lossless, so a
    // re-encode of the cut is bit-exact and writes a correct header.
    const codec = ext === '.flac' ? 'flac' : 'copy';
    return ['-y', '-v', 'error', '-i', src, '-map', '0:a', '-t', String(keepSeconds), '-c', codec, tmp];
}
/**
 * Both variants put the moov before the mdat. '+faststart' writes the file and
 * then rewrites it completely to make room for the moov; a reserved moov
 * (`moovSize` bytes) is filled in at the end, so the file is written once.
 * ffmpeg fails when the reservation is too small.
 */
function mp4LayoutArgs(moovSize) {
    return moovSize ? ['-moov_size', String(moovSize)] : ['-movflags', '+faststart'];
}
/**
 * argv to remux (and optionally cut) one video file by stream copy (video
 * logger). Keeps every stream and the source metadata; `-fflags +bitexact`
 * keeps the muxer from adding an encoder tag. keepSeconds (or null) is an OUTPUT
 * `-t`, container 'mp4' adds +faststart (a regular MP4 with the moov first; the
 * input may be the recorder's fragmented MP4). The first keepSeconds are kept;
 * the start is never touched.
 */
function ffmpegVideoFinalizeArgs(src, tmp, { keepSeconds = null, container = 'mkv', moovSize = null } = {}) {
    return [
        '-y', '-v', 'error', '-i', src,
        '-map', '0', '-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact',
        ...(keepSeconds ? ['-t', String(keepSeconds)] : []),
        ...(container === 'mp4' ? mp4LayoutArgs(moovSize) : []),
        '-avoid_negative_ts', 'make_zero',
        tmp,
    ];
}

/** argv for one JSON ffprobe of the streams (type/codec/size/start) + format duration. */
function ffprobeVideoInfoArgs(inPath) {
    return [
        '-v', 'error',
        '-show_entries', 'format=duration:stream=index,codec_type,codec_name,width,height,start_time',
        '-of', 'json',
        inPath,
    ];
}

/** argv for the per-stream start_time probe (JSON), used for av_offset_ms. */
function ffprobeStartTimesArgs(inPath) {
    return ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'json', inPath];
}

/**
 * argv to copy the audio track of a video file into a standalone audio file
 * (repair path for a missing derived audio hour). A raw ADTS .aac needs the
 * explicit adts muxer.
 */
function ffmpegAudioExtractArgs(src, tmp, ext) {
    return [
        '-y', '-v', 'error', '-i', src,
        '-vn', '-c:a', 'copy', '-map_metadata', '0', '-fflags', '+bitexact',
        ...(ext === '.aac' || ext === 'aac' ? ['-f', 'adts'] : []),
        tmp,
    ];
}

/**
 * argv to join several parts (concat demuxer list file) and optionally cut the
 * result in the same pass. Stream copy, all streams, source metadata kept.
 * Fragmented MP4 parts (same codecs) concat fine; 'mp4' adds +faststart.
 * A part that ends halfway a frame (power cut, reboot) makes ffmpeg stop there
 * without an error and skip the parts after it; +discardcorrupt drops only that
 * half frame.
 */
function ffmpegConcatArgs(listPath, tmp, { keepSeconds = null, container = 'mkv', moovSize = null } = {}) {
    return [
        '-y', '-v', 'error', '-fflags', '+discardcorrupt', '-f', 'concat', '-safe', '0', '-i', listPath,
        '-map', '0', '-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact',
        ...(keepSeconds ? ['-t', String(keepSeconds)] : []),
        ...(container === 'mp4' ? mp4LayoutArgs(moovSize) : []),
        '-avoid_negative_ts', 'make_zero',
        tmp,
    ];
}

module.exports = {
    ffmpegVideoFinalizeArgs,
    ffprobeVideoInfoArgs,
    ffprobeStartTimesArgs,
    ffmpegAudioExtractArgs,
    ffmpegConcatArgs,
    ffmpegTrimArgs,
    ffprobeStreamInfoArgs,
    audiowaveformArgs,
    ffprobeDurationArgs,
    ffprobeAacFrameCountArgs,
    ffmpegDecodeToWavArgs,
    audiowaveformStdinArgs,
};
