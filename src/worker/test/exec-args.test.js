const { test } = require('node:test');
const assert = require('node:assert');
const {
    audiowaveformArgs,
    ffprobeDurationArgs,
    ffprobeAacFrameCountArgs,
    ffmpegDecodeToWavArgs,
    audiowaveformStdinArgs,
} = require('../handlers/exec-args');

// These assert the EXACT argv arrays, proving that paths are passed through as
// separate, verbatim elements with no shell quoting/interpolation — which is
// what makes execFileSync (no shell) safe against awkward paths.

test('audiowaveformArgs returns the exact argv with paths passed through verbatim', () => {
    const args = audiowaveformArgs('/a/in file.mp3', '/a/out".json');
    assert.deepStrictEqual(args, [
        '-i',
        '/a/in file.mp3',
        '-o',
        '/a/out".json',
        '--pixels-per-second',
        '20',
        '--bits',
        '8',
    ]);
    // The in/out paths are discrete elements, not embedded in a quoted string.
    assert.strictEqual(args[1], '/a/in file.mp3');
    assert.strictEqual(args[3], '/a/out".json');
});

test('ffprobeDurationArgs returns the exact argv ending in the raw path', () => {
    const args = ffprobeDurationArgs('/a/in file.mp3');
    assert.deepStrictEqual(args, [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=nk=1:noprint_wrappers=1',
        '/a/in file.mp3',
    ]);
    assert.strictEqual(args[args.length - 1], '/a/in file.mp3');
});

test('ffprobeAacFrameCountArgs returns the exact frame-count argv ending in the raw path', () => {
    const args = ffprobeAacFrameCountArgs('/a/in file.aac');
    assert.deepStrictEqual(args, [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-count_frames',
        '-show_entries',
        'stream=nb_read_frames,sample_rate,profile',
        '-of',
        'default=noprint_wrappers=1',
        '/a/in file.aac',
    ]);
    // The path is a discrete, verbatim final element (no shell quoting).
    assert.strictEqual(args[args.length - 1], '/a/in file.aac');
});

test('ffmpegDecodeToWavArgs returns the exact argv decoding to a WAV stream on stdout', () => {
    const args = ffmpegDecodeToWavArgs('/a/in file.aac');
    assert.deepStrictEqual(args, ['-i', '/a/in file.aac', '-f', 'wav', '-']);
    // The input path is a discrete element; output goes to stdout ('-').
    assert.strictEqual(args[1], '/a/in file.aac');
    assert.strictEqual(args[args.length - 1], '-');
});

test('audiowaveformStdinArgs returns the exact argv reading WAV from stdin', () => {
    const args = audiowaveformStdinArgs('/a/out".json');
    assert.deepStrictEqual(args, [
        '--input-format',
        'wav',
        '-i',
        '-',
        '-o',
        '/a/out".json',
        '--pixels-per-second',
        '20',
        '--bits',
        '8',
    ]);
    // Input is stdin ('-'); the output path is a discrete, verbatim element.
    assert.strictEqual(args[3], '-');
    assert.strictEqual(args[5], '/a/out".json');
});

const { ffmpegTrimArgs } = require('../handlers/exec-args');
test('ffmpegTrimArgs: .aac is stream-copied as raw adts', () => {
    assert.deepStrictEqual(ffmpegTrimArgs('/a/in.aac', '/a/.t.aac', 3600, '.aac'), [
        '-y', '-v', 'error', '-i', '/a/in.aac', '-t', '3600', '-c', 'copy', '-f', 'adts', '/a/.t.aac',
    ]);
});
test('ffmpegTrimArgs: mp3/opus are stream-copied, audio stream only', () => {
    for (const ext of ['.mp3', '.opus']) {
        assert.deepStrictEqual(ffmpegTrimArgs(`/a/in${ext}`, `/a/.t${ext}`, 3600, ext), [
            '-y', '-v', 'error', '-i', `/a/in${ext}`, '-map', '0:a', '-t', '3600', '-c', 'copy', `/a/.t${ext}`,
        ]);
    }
});
test('ffmpegTrimArgs: .flac is re-encoded losslessly so the header length is correct', () => {
    assert.ok(ffmpegTrimArgs('/a/in.flac', '/a/.t.flac', 3600, '.flac').join(' ').includes('-c flac'));
});
