/**
 * Bounded ffprobe of a (resolved) HLS URL for the video recorder.
 * `detectVideo(url, { runFfprobe })` RESOLVES a summary or null and NEVER rejects.
 * The URL may be tokenised: it is only passed to ffprobe as an argv entry and is
 * never logged or returned. Picks what ffmpeg selects without -map: the video
 * stream with the largest width*height and the first audio stream.
 */
const { execFile } = require('child_process');
// HLS master playlists can take several seconds to probe.
const PROBE_TIMEOUT_MS = 25000;
const AUDIO_EXT = { aac: 'aac', mp3: 'mp3' };

function bitrateOf(s) {
    if (!s) return null;
    const tags = s.tags || {};
    const n = Number(s.bit_rate ?? tags.variant_bitrate ?? tags.VARIANT_BITRATE);
    return Number.isFinite(n) && n > 0 ? n : null;
}

// Pure: ffprobe JSON document -> summary | null (no video stream).
function parseVideoDoc(doc) {
    const streams = doc && Array.isArray(doc.streams) ? doc.streams : [];
    const videos = streams.filter((s) => s && s.codec_type === 'video');
    if (videos.length === 0) {
        return null;
    }
    const video = videos.reduce((best, s) =>
        (s.width || 0) * (s.height || 0) > (best.width || 0) * (best.height || 0) ? s : best);
    // On an HLS master playlist every variant is a program with its own audio:
    // take the audio of the chosen video's program, else the first audio stream.
    const programs = doc && Array.isArray(doc.programs) ? doc.programs : [];
    const program = programs.find((p) => p && Array.isArray(p.streams) && p.streams.some((s) => s && s.index === video.index));
    const sameProgramAudio = program
        ? streams.find((s) => s && s.codec_type === 'audio' && program.streams.some((ps) => ps && ps.index === s.index))
        : null;
    const audio = sameProgramAudio || streams.find((s) => s && s.codec_type === 'audio') || null;
    const audioCodec = audio ? audio.codec_name || null : null;
    const bps = bitrateOf(video) && bitrateOf(audio) ? bitrateOf(video) + bitrateOf(audio) : bitrateOf(video);
    return {
        videoCodec: video.codec_name || null,
        width: video.width || null,
        height: video.height || null,
        audioCodec,
        videoIndex: Number.isInteger(video.index) ? video.index : null,
        audioIndex: audio && Number.isInteger(audio.index) ? audio.index : null,
        programCount: programs.length,
        audioExt: audioCodec && AUDIO_EXT[audioCodec] ? AUDIO_EXT[audioCodec] : null,
        bitrate_kbps: bps ? Math.round(bps / 1000) : null,
        otherStreams: streams
            .filter((s) => s && (!program || program.streams.some((ps) => ps && ps.index === s.index)))
            .filter((s) => s.codec_type !== 'video' && s.codec_type !== 'audio')
            .map((s) => ({ type: s.codec_type || 'unknown', codec: s.codec_name || null })),
        formatName: doc.format && typeof doc.format.format_name === 'string' ? doc.format.format_name : null,
    };
}

function defaultRunFfprobe(url) {
    return new Promise((resolve) => {
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
            resolve(null);
            return;
        }
        execFile(
            'ffprobe',
            ['-v', 'error', '-show_streams', '-show_format', '-show_programs', '-of', 'json', url],
            { timeout: PROBE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
            (err, stdout) => resolve(err ? null : String(stdout)),
        );
    });
}

// runFfprobe may resolve the raw JSON string or an already parsed document.
async function detectVideo(url, { runFfprobe = defaultRunFfprobe } = {}) {
    try {
        const out = await runFfprobe(url);
        if (out == null) {
            return null;
        }
        return parseVideoDoc(typeof out === 'string' ? JSON.parse(out) : out);
    } catch {
        return null;
    }
}

module.exports = { detectVideo, parseVideoDoc, defaultRunFfprobe, PROBE_TIMEOUT_MS };
