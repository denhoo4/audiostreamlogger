// Pure ffmpeg option builders for the video recorder (kind=video).
// One ffmpeg process writes TWO outputs from one input and uses NO -map, so ffmpeg
// picks the best video rendition and the first audio track (an explicit -map 0:v
// on an HLS master playlist would pull every rendition). Everything is stream
// copy, source metadata is carried over (-map_metadata 0) and no new metadata is
// added (-fflags +bitexact drops the muxer's encoder tag). See docs/VIDEO-LOGGER-SPIKE.md.

// Capture container. Matroska keeps the source stream tags (language, variant
// bitrate); a .ts capture loses them (spike decision).
const VIDEO_CONTAINER = 'mkv';
const VIDEO_EXT = 'mkv';
// Audio codecs that can be extracted as a standalone companion file.
const AUDIO_EXT = { aac: 'aac', mp3: 'mp3' };

// An HLS master playlist with several variants (programs) must be mapped
// explicitly: without -map ffmpeg takes the best video of one variant and the
// first audio of ANOTHER one, and downloads both variants. With one program
// (or no program info) ffmpeg's own selection is kept.
function useExplicitMap(detected) {
    return !!detected && detected.programCount > 1 && Number.isInteger(detected.videoIndex);
}
// Output 1: the video file (stream copy of the selected video and audio).
function videoOutputOptions(detected) {
    const opts = ['-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact'];
    if (useExplicitMap(detected)) {
        opts.push('-map', `0:${detected.videoIndex}`);
        if (Number.isInteger(detected.audioIndex)) {
            opts.push('-map', `0:${detected.audioIndex}`);
        }
    }
    return opts;
}

// Output 2: the audio track of the same input, copied as is. Raw AAC needs the
// ADTS muxer to be named explicitly. Returns null when the codec has no
// supported companion extension (video is then recorded without audio output).
function audioCompanionOptions(detected) {
    const ext = detected && AUDIO_EXT[detected.audioCodec];
    if (!ext) {
        return null;
    }
    const opts = ['-vn', '-c:a', 'copy', '-map_metadata', '0', '-fflags', '+bitexact'];
    if (useExplicitMap(detected) && Number.isInteger(detected.audioIndex)) {
        opts.push('-map', `0:${detected.audioIndex}`);
    }
    if (ext === 'aac') {
        opts.push('-f', 'adts');
    }
    return opts;
}

// -> { container, videoExt, audioExt|null }
function chooseContainerAndExt(detected) {
    const audioExt = (detected && AUDIO_EXT[detected.audioCodec]) || null;
    return { container: VIDEO_CONTAINER, videoExt: VIDEO_EXT, audioExt };
}

module.exports = { videoOutputOptions, audioCompanionOptions, chooseContainerAndExt, VIDEO_CONTAINER, VIDEO_EXT, AUDIO_EXT };
