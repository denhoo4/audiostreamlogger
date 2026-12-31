const test = require('node:test');
const assert = require('node:assert');
const { videoOutputOptions, audioCompanionOptions, chooseContainerAndExt, chooseContainer } = require('./video-options');

const MP4_FLAGS = ['-movflags', '+frag_keyframe+empty_moov+delay_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4'];
test('videoOutputOptions: h264+aac -> fragmented mp4, source metadata, no new metadata, no -map', () => {
    const o = videoOutputOptions({ videoCodec: 'h264', audioCodec: 'aac' });
    assert.deepStrictEqual(o, ['-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-bsf:a', 'aac_adtstoasc', ...MP4_FLAGS]);
    assert.ok(!o.includes('-map'));
    assert.ok(!o.includes('-metadata'));
});

test('videoOutputOptions: mp3 audio has no aac bitstream filter, no audio is fine', () => {
    assert.ok(!videoOutputOptions({ videoCodec: 'h264', audioCodec: 'mp3' }).includes('-bsf:a'));
    const o = videoOutputOptions({ videoCodec: 'hevc', audioCodec: null });
    assert.deepStrictEqual(o, ['-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', ...MP4_FLAGS]);
});
test('videoOutputOptions: mkv fallback options are exactly the old ones', () => {
    for (const d of [{ videoCodec: 'mpeg2video', audioCodec: 'mp2' }, { videoCodec: 'h264', audioCodec: 'ac3' }]) {
        assert.deepStrictEqual(videoOutputOptions(d), ['-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-flush_packets', '1']);
    }
});
test('chooseContainer: mp4 for h264/hevc + aac/mp3/none, mkv otherwise', () => {
    assert.strictEqual(chooseContainer({ videoCodec: 'h264', audioCodec: 'aac' }), 'mp4');
    assert.strictEqual(chooseContainer({ videoCodec: 'hevc', audioCodec: 'mp3' }), 'mp4');
    assert.strictEqual(chooseContainer({ videoCodec: 'h264', audioCodec: null }), 'mp4');
    for (const [v, a] of [['mpeg2video', 'aac'], ['vc1', 'aac'], ['h264', 'mp2'], ['h264', 'ac3'], ['h264', 'eac3'], ['h264', 'dts'], ['h264', 'flac'], ['h264', 'opus']]) {
        assert.strictEqual(chooseContainer({ videoCodec: v, audioCodec: a }), 'mkv', `${v}+${a}`);
    }
    assert.strictEqual(chooseContainer(null), 'mkv');
});
test('chooseContainer: subtitle stream -> mkv unless the explicit map drops it', () => {
    const base = { videoCodec: 'h264', audioCodec: 'aac', otherStreams: [{ type: 'subtitle', codec: 'webvtt' }] };
    assert.strictEqual(chooseContainer(base), 'mkv');
    assert.strictEqual(chooseContainer({ ...base, programCount: 2, videoIndex: 0, audioIndex: 1 }), 'mp4');
    assert.strictEqual(chooseContainer({ ...base, otherStreams: [{ type: 'data', codec: 'scte_35' }, { type: 'data', codec: 'timed_id3' }] }), 'mp4');
});
test('audioCompanionOptions: aac is copied as adts', () => {
    assert.deepStrictEqual(audioCompanionOptions({ audioCodec: 'aac' }), [
        '-vn', '-c:a', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-flush_packets', '1', '-f', 'adts',
    ]);
});

test('audioCompanionOptions: mp3 needs no -f', () => {
    const o = audioCompanionOptions({ audioCodec: 'mp3' });
    assert.ok(!o.includes('-f'));
    assert.deepStrictEqual(o.slice(0, 3), ['-vn', '-c:a', 'copy']);
});

test('audioCompanionOptions: unsupported or missing audio -> null', () => {
    assert.strictEqual(audioCompanionOptions({ audioCodec: 'opus' }), null);
    assert.strictEqual(audioCompanionOptions({ audioCodec: null }), null);
    assert.strictEqual(audioCompanionOptions(null), null);
});

test('chooseContainerAndExt: container follows the codecs, audio extension from the codec', () => {
    assert.deepStrictEqual(chooseContainerAndExt({ videoCodec: 'h264', audioCodec: 'aac' }), { container: 'mp4', videoExt: 'mp4', audioExt: 'aac' });
    assert.deepStrictEqual(chooseContainerAndExt({ videoCodec: 'mpeg2video', audioCodec: 'aac' }), { container: 'mkv', videoExt: 'mkv', audioExt: 'aac' });
    assert.deepStrictEqual(chooseContainerAndExt({ audioCodec: 'mp3' }).audioExt, 'mp3');
    assert.strictEqual(chooseContainerAndExt({ audioCodec: 'ac3' }).audioExt, null);
    assert.strictEqual(chooseContainerAndExt(null).videoExt, 'mkv');
});
const { parseVideoDoc } = require('./detect-video');
const master538 = require('./test-fixtures/ffprobe-538-hls-master.json');
test('multi-variant master: video and companion map the video and the audio of the same variant', () => {
    const d = parseVideoDoc(master538);
    assert.deepStrictEqual(videoOutputOptions(d), ['-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-map', '0:16', '-map', '0:17', '-bsf:a', 'aac_adtstoasc', ...MP4_FLAGS]);
    assert.deepStrictEqual(audioCompanionOptions(d), ['-vn', '-c:a', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-map', '0:17', '-flush_packets', '1', '-f', 'adts']);
});
test('single-program source keeps ffmpeg default selection (no -map)', () => {
    const d = { audioCodec: 'aac', programCount: 1, videoIndex: 0, audioIndex: 1 };
    assert.ok(!videoOutputOptions(d).includes('-map'));
    assert.ok(!audioCompanionOptions(d).includes('-map'));
});
