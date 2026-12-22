/**
 * Video probe for the Test button (kind=video): runs ffprobe on the (already
 * resolved) HLS URL and summarises what the recorder will store.
 *
 * The URL may be tokenised (resolver streams), so it is only ever passed to
 * ffprobe as an argv entry and NEVER logged or returned. The recorder stores the
 * source as delivered: capture container is fragmented MP4 (.mp4, plays on
 * phones) when h264/hevc + aac/mp3 can be copied into it, else Matroska (.mkv).
 * The decision is duplicated from src/recorder/video-options.js (separate images,
 * keep in sync). The audio companion is the extracted audio track
 * (-vn -c:a copy) as .aac or .mp3.
 */
const { execFile } = require('node:child_process');
/** ffprobe on an HLS master playlist can take a few seconds. */
const VIDEO_PROBE_TIMEOUT_MS = 25000;
const AUDIO_EXT = { aac: 'aac', mp3: 'mp3' };
const BROWSER_VIDEO = new Set(['h264', 'vp9', 'av1']);
const BROWSER_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
// Keep in sync with src/recorder/video-options.js.
const MP4_VIDEO_CODECS = new Set(['h264', 'hevc']);
const MP4_AUDIO_CODECS = new Set(['aac', 'mp3']);
function chooseContainer(videoCodec, audioCodec, otherStreams, explicitMap) {
    if (!MP4_VIDEO_CODECS.has(videoCodec)) return 'mkv';
    if (audioCodec != null && !MP4_AUDIO_CODECS.has(audioCodec)) return 'mkv';
    if (!explicitMap && otherStreams.some((o) => o.type === 'subtitle')) return 'mkv';
    return 'mp4';
}
function parseFps(rate) {
    const m = /^(\d+)\/(\d+)$/.exec(String(rate || ''));
    if (!m || Number(m[2]) === 0) {
        return null;
    }
    return Math.round((Number(m[1]) / Number(m[2])) * 100) / 100;
}
const bitrateOf = (s) => {
    if (!s) return null;
    const tags = s.tags || {};
    const raw = s.bit_rate ?? tags.variant_bitrate ?? tags.VARIANT_BITRATE;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
};
/**
 * Pure: ffprobe -of json document -> video summary, or null when there is no
 * video stream. Picks the highest-resolution video stream and the first audio
 * stream (what ffmpeg selects without -map).
 */
function parseVideoProbe(doc) {
    const streams = doc && Array.isArray(doc.streams) ? doc.streams : [];
    const videos = streams.filter((s) => s && s.codec_type === 'video');
    if (videos.length === 0) {
        return null;
    }
    const video = videos.reduce((best, s) =>
        (s.width || 0) * (s.height || 0) > (best.width || 0) * (best.height || 0) ? s : best
    );
    // HLS master playlist: each variant is a program with its own audio. Use the
    // audio of the chosen video's program (what the recorder maps), else the first.
    const programs = doc && Array.isArray(doc.programs) ? doc.programs : [];
    const program = programs.find((p) => p && Array.isArray(p.streams) && p.streams.some((s) => s && s.index === video.index));
    const sameProgramAudio = program
        ? streams.find((s) => s && s.codec_type === 'audio' && program.streams.some((ps) => ps && ps.index === s.index))
        : null;
    const audio = sameProgramAudio || streams.find((s) => s && s.codec_type === 'audio') || null;
    const inProgram = (s) => !program || program.streams.some((ps) => ps && ps.index === s.index);
    const otherStreams = streams
        .filter((s) => s && inProgram(s) && s.codec_type !== 'video' && s.codec_type !== 'audio')
        .map((s) => ({ type: s.codec_type || 'unknown', codec: s.codec_name || null }));
    const videoCodec = video.codec_name || null;
    const audioCodec = audio ? audio.codec_name || null : null;
    const audioExt = audioCodec && AUDIO_EXT[audioCodec] ? AUDIO_EXT[audioCodec] : null;
    const warnings = [];
    if (!audio) {
        warnings.push('No audio track: only video is recorded, there will be no audio version.');
    } else if (!audioExt) {
        warnings.push(
            `Audio codec ${audioCodec} cannot be extracted as an audio version: only video is recorded.`
        );
    }
    if (videoCodec && !BROWSER_VIDEO.has(videoCodec)) {
        warnings.push(
            videoCodec === 'hevc'
                ? 'Video codec HEVC may not play in all browsers; download still works.'
                : `Video codec ${videoCodec} may not play in a browser (download still works).`
        );
    }
    const videoBps = bitrateOf(video);
    const audioBps = bitrateOf(audio);
    const variant = Number((video.tags || {}).variant_bitrate ?? (video.tags || {}).VARIANT_BITRATE);
    const totalBps = Number.isFinite(variant) && variant > 0
        ? variant
        : videoBps && audioBps
          ? videoBps + audioBps
          : videoBps || null;
    return {
        videoCodec,
        profile: video.profile != null ? String(video.profile) : null,
        width: video.width || null,
        height: video.height || null,
        fps: parseFps(video.r_frame_rate),
        audioCodec,
        sampleRate: audio && audio.sample_rate ? Number(audio.sample_rate) : null,
        channels: audio && audio.channels ? Number(audio.channels) : null,
        container: chooseContainer(videoCodec, audioCodec, otherStreams, programs.length > 1),
        audioExt,
        otherStreams,
        bitrate_kbps: totalBps ? Math.round(totalBps / 1000) : null,
        browserPlayable:
            !!videoCodec && BROWSER_VIDEO.has(videoCodec) && (!audioCodec || BROWSER_AUDIO.has(audioCodec)),
        warnings,
    };
}
/** Default ffprobe seam. NEVER throws: any failure resolves to null. */
function runVideoProbe(url, deadline) {
    return new Promise((resolve) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            resolve(null);
            return;
        }
        execFile(
            'ffprobe',
            ['-v', 'error', '-show_streams', '-show_format', '-show_programs', '-of', 'json', url],
            { timeout: Math.max(1, remaining), maxBuffer: 8 * 1024 * 1024 },
            (err, stdout) => {
                if (err) {
                    resolve(null);
                    return;
                }
                try {
                    resolve(parseVideoProbe(JSON.parse(stdout)));
                } catch {
                    resolve(null);
                }
            }
        );
    });
}
module.exports = { parseVideoProbe, runVideoProbe, VIDEO_PROBE_TIMEOUT_MS };
