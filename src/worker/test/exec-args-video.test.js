const { test } = require('node:test');
const assert = require('node:assert');
const {
    ffmpegVideoFinalizeArgs,
    ffprobeVideoInfoArgs,
    ffprobeStartTimesArgs,
    ffmpegAudioExtractArgs,
    ffmpegConcatArgs,
} = require('../handlers/exec-args');

test('ffmpegVideoFinalizeArgs: mkv trim keeps all streams and metadata, no faststart', () => {
    assert.deepStrictEqual(ffmpegVideoFinalizeArgs('/v/a b.mkv', '/v/.t.mkv', { keepSeconds: 3600, container: 'mkv' }), [
        '-y', '-v', 'error', '-i', '/v/a b.mkv',
        '-map', '0', '-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact',
        '-t', '3600', '-avoid_negative_ts', 'make_zero', '/v/.t.mkv',
    ]);
});

test('ffmpegVideoFinalizeArgs: mp4 adds +faststart, null keepSeconds adds no -t', () => {
    const args = ffmpegVideoFinalizeArgs('in.ts', 'out.mp4', { keepSeconds: null, container: 'mp4' });
    assert.ok(!args.includes('-t'));
    const i = args.indexOf('-movflags');
    assert.strictEqual(args[i + 1], '+faststart');
    assert.strictEqual(args[args.length - 1], 'out.mp4');
});

test('ffmpegVideoFinalizeArgs never injects -metadata or re-encode flags', () => {
    const args = ffmpegVideoFinalizeArgs('i', 'o', { keepSeconds: 60, container: 'mp4' });
    for (const bad of ['-metadata', '-vf', '-r', '-s', '-ar', '-c:v', '-c:a']) {
        assert.ok(!args.includes(bad), bad);
    }
});

test('ffprobe video builders pass the path as the last literal element', () => {
    const a = ffprobeVideoInfoArgs('/v/x; rm -rf.mkv');
    assert.strictEqual(a[a.length - 1], '/v/x; rm -rf.mkv');
    assert.ok(a.includes('json'));
    const b = ffprobeStartTimesArgs('/v/x.mkv');
    assert.deepStrictEqual(b, ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'json', '/v/x.mkv']);
});

test('ffmpegAudioExtractArgs: adts only for aac', () => {
    const aac = ffmpegAudioExtractArgs('v.mkv', 'a.aac', '.aac');
    assert.deepStrictEqual(aac.slice(-3), ['-f', 'adts', 'a.aac']);
    assert.ok(aac.includes('-vn'));
    assert.ok(!ffmpegAudioExtractArgs('v.mkv', 'a.mp3', '.mp3').includes('-f'));
});

test('ffmpegConcatArgs: concat demuxer, copy, optional cut in the same pass', () => {
    const args = ffmpegConcatArgs('/t/list.txt', '/t/o.mkv', { keepSeconds: 60, container: 'mkv' });
    assert.deepStrictEqual(args.slice(0, 11), ['-y', '-v', 'error', '-fflags', '+discardcorrupt', '-f', 'concat', '-safe', '0', '-i', '/t/list.txt']);
    assert.ok(args.includes('-t'));
    assert.strictEqual(args[args.length - 1], '/t/o.mkv');
    assert.ok(!ffmpegConcatArgs('l', 'o', { keepSeconds: null }).includes('-t'));
});

test('mp4 with a moovSize reserves the moov instead of +faststart, mkv ignores it', () => {
    for (const build of [ffmpegVideoFinalizeArgs, ffmpegConcatArgs]) {
        const args = build('in', 'out.mp4', { keepSeconds: 60, container: 'mp4', moovSize: 1000000 });
        assert.strictEqual(args[args.indexOf('-moov_size') + 1], '1000000');
        assert.ok(!args.includes('-movflags'));
        assert.ok(!build('in', 'out.mkv', { container: 'mkv', moovSize: 1000000 }).includes('-moov_size'));
    }
});
