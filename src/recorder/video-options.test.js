const test = require('node:test');
const assert = require('node:assert');
const { videoOutputOptions, audioCompanionOptions, chooseContainerAndExt } = require('./video-options');

test('videoOutputOptions: stream copy, source metadata, no new metadata, no -map', () => {
    const o = videoOutputOptions({ videoCodec: 'h264', audioCodec: 'aac' });
    assert.deepStrictEqual(o, ['-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact']);
    assert.ok(!o.includes('-map'));
    assert.ok(!o.includes('-metadata'));
});

test('audioCompanionOptions: aac is copied as adts', () => {
    assert.deepStrictEqual(audioCompanionOptions({ audioCodec: 'aac' }), [
        '-vn', '-c:a', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-f', 'adts',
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

test('chooseContainerAndExt: mkv capture, audio extension from the codec', () => {
    assert.deepStrictEqual(chooseContainerAndExt({ audioCodec: 'aac' }), { container: 'mkv', videoExt: 'mkv', audioExt: 'aac' });
    assert.deepStrictEqual(chooseContainerAndExt({ audioCodec: 'mp3' }).audioExt, 'mp3');
    assert.strictEqual(chooseContainerAndExt({ audioCodec: 'ac3' }).audioExt, null);
    assert.strictEqual(chooseContainerAndExt(null).videoExt, 'mkv');
});
const { parseVideoDoc } = require('./detect-video');
const master538 = require('./test-fixtures/ffprobe-538-hls-master.json');
test('multi-variant master: video and companion map the video and the audio of the same variant', () => {
    const d = parseVideoDoc(master538);
    assert.deepStrictEqual(videoOutputOptions(d), ['-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-map', '0:16', '-map', '0:17']);
    assert.deepStrictEqual(audioCompanionOptions(d), ['-vn', '-c:a', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-map', '0:17', '-f', 'adts']);
});
test('single-program source keeps ffmpeg default selection (no -map)', () => {
    const d = { audioCodec: 'aac', programCount: 1, videoIndex: 0, audioIndex: 1 };
    assert.ok(!videoOutputOptions(d).includes('-map'));
    assert.ok(!audioCompanionOptions(d).includes('-map'));
});
