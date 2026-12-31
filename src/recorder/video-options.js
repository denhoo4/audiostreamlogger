// Pure ffmpeg option builders for the video recorder (kind=video).
// One ffmpeg process writes TWO outputs from one input and uses NO -map, so ffmpeg
// picks the best video rendition and the first audio track (an explicit -map 0:v
// on an HLS master playlist would pull every rendition). Everything is stream
// copy, source metadata is carried over (-map_metadata 0) and no new metadata is
// added (-fflags +bitexact drops the muxer's encoder tag). See docs/VIDEO-LOGGER-SPIKE.md.
// Capture container: fragmented MP4 (plays on phones, a killed file stays
// readable) when the source codecs can be copied into MP4, else Matroska (as
// before). The container is chosen per recording and lives in the file
// extension. Keep in sync with src/api/lib/probe-video.js.
const MP4_VIDEO_CODECS = new Set(['h264', 'hevc']);
const MP4_AUDIO_CODECS = new Set(['aac', 'mp3']);
// Audio codecs that can be extracted as a standalone companion file.
const AUDIO_EXT = { aac: 'aac', mp3: 'mp3' };

// An HLS master playlist with several variants (programs) must be mapped
// explicitly: without -map ffmpeg takes the best video of one variant and the
// first audio of ANOTHER one, and downloads both variants. With one program
// (or no program info) ffmpeg's own selection is kept.
function useExplicitMap(detected) {
    return !!detected && detected.programCount > 1 && Number.isInteger(detected.videoIndex);
}
// 'mp4' when video and audio can be stream-copied into MP4 and no subtitle
// stream would be written, else 'mkv'.
function chooseContainer(detected) {
    if (!detected || !MP4_VIDEO_CODECS.has(detected.videoCodec)) {
        return 'mkv';
    }
    if (detected.audioCodec != null && !MP4_AUDIO_CODECS.has(detected.audioCodec)) {
        return 'mkv';
    }
    const others = Array.isArray(detected.otherStreams) ? detected.otherStreams : [];
    if (!useExplicitMap(detected) && others.some((o) => o && o.type === 'subtitle')) {
        return 'mkv';
    }
    return 'mp4';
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
    if (chooseContainer(detected) === 'mp4') {
        // delay_moov: HLS TS carries ADTS AAC and aac_adtstoasc only yields the
        // AudioSpecificConfig after the first packets (empty_moov alone writes an
        // empty audio extradata). flush_packets: a killed recording stays readable.
        if (detected.audioCodec === 'aac') {
            opts.push('-bsf:a', 'aac_adtstoasc');
        }
        opts.push('-movflags', '+frag_keyframe+empty_moov+delay_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4');
    } else {
        // stall-watch.js needs to see the file grow.
        opts.push('-flush_packets', '1');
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
    // Same as the MP4 video output: write every packet at once, so a killed ffmpeg
    // leaves the companion as long as the video (else the unflushed tail is lost and
    // the merged hour runs seconds ahead of the video after the kill point).
    opts.push('-flush_packets', '1');
    if (ext === 'aac') {
        opts.push('-f', 'adts');
    }
    return opts;
}

// -> { container, videoExt, audioExt|null }
function chooseContainerAndExt(detected) {
    const audioExt = (detected && AUDIO_EXT[detected.audioCodec]) || null;
    const container = chooseContainer(detected);
    return { container, videoExt: container, audioExt };
}

module.exports = { videoOutputOptions, audioCompanionOptions, chooseContainerAndExt, chooseContainer, AUDIO_EXT };
