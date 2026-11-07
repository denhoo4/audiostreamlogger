const test = require('node:test');
const assert = require('node:assert');

const {
    ffprobeDurationArgs,
    ffprobeAacFrameCountArgs,
    measureFragmentDuration,
} = require('./measure-duration');

// --- pure argv builders -----------------------------------------------------

test('ffprobeDurationArgs: exact container-duration argv, path last', () => {
    assert.deepStrictEqual(ffprobeDurationArgs('/x/a.mp3'), [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=nk=1:noprint_wrappers=1',
        '/x/a.mp3',
    ]);
});

test('ffprobeAacFrameCountArgs: exact frame-count argv, path last', () => {
    assert.deepStrictEqual(ffprobeAacFrameCountArgs('/x/a.aac'), [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-count_frames',
        '-show_entries',
        'stream=nb_read_frames,sample_rate',
        '-of',
        'default=noprint_wrappers=1',
        '/x/a.aac',
    ]);
});

// --- measureFragmentDuration: mp3/opus/flac (container duration) ------------

test('mp3: parses format=duration and uses the duration argv', () => {
    const calls = [];
    const execFileSync = (bin, args) => {
        calls.push({ bin, args });
        return '48.432000\n';
    };
    const seconds = measureFragmentDuration('/x/38-0.mp3', '.mp3', { execFileSync });
    assert.strictEqual(seconds, 48.432);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].bin, 'ffprobe');
    assert.deepStrictEqual(calls[0].args, ffprobeDurationArgs('/x/38-0.mp3'));
});

test('ext derived from path when omitted (flac -> container duration)', () => {
    const execFileSync = () => '3595.004\n';
    assert.strictEqual(measureFragmentDuration('/x/a.flac', undefined, { execFileSync }), 3595.004);
});

// --- measureFragmentDuration: .aac (frame count) ----------------------------

test('aac: derives frames*1024/sample_rate, parsing fields BY NAME', () => {
    const calls = [];
    // ffprobe emits the fields in its OWN order (sample_rate first) — the parser
    // must key on names, not position.
    const execFileSync = (bin, args) => {
        calls.push({ bin, args });
        return 'sample_rate=44100\nnb_read_frames=1245\n';
    };
    const seconds = measureFragmentDuration('/x/40-0.aac', 'aac', { execFileSync });
    assert.strictEqual(seconds, (1245 * 1024) / 44100);
    assert.deepStrictEqual(calls[0].args, ffprobeAacFrameCountArgs('/x/40-0.aac'));
});

test('aac: leading-dot and mixed-case extension both route to frame count', () => {
    const execFileSync = () => 'nb_read_frames=100\nsample_rate=48000\n';
    const expected = (100 * 1024) / 48000;
    assert.strictEqual(measureFragmentDuration('/x/a.aac', '.aac', { execFileSync }), expected);
    assert.strictEqual(measureFragmentDuration('/x/a.aac', '.AAC', { execFileSync }), expected);
});

// --- failure handling: never throw, return null ----------------------------

test('returns null (never throws) when the probe throws', () => {
    const execFileSync = () => {
        throw new Error('ffprobe: No such file or directory');
    };
    assert.strictEqual(measureFragmentDuration('/x/missing.mp3', '.mp3', { execFileSync }), null);
});

test('returns null on a non-numeric container duration', () => {
    const execFileSync = () => 'N/A\n';
    assert.strictEqual(measureFragmentDuration('/x/a.mp3', '.mp3', { execFileSync }), null);
});

test('returns null on a non-finite AAC derivation (missing sample_rate)', () => {
    const execFileSync = () => 'nb_read_frames=1245\n';
    assert.strictEqual(measureFragmentDuration('/x/a.aac', '.aac', { execFileSync }), null);
});

// --- bounded-read safeguard: timeout + maxBuffer forwarded to execFileSync ---

test('mp3 container probe forwards a bounded-exec option (default timeout + maxBuffer)', () => {
    let optsSeen;
    const execFileSync = (_bin, _args, opts) => {
        optsSeen = opts;
        return '48.4\n';
    };
    measureFragmentDuration('/x/a.mp3', '.mp3', { execFileSync });
    assert.ok(optsSeen, 'the third execFileSync arg (exec options) must be present');
    assert.ok(Number.isFinite(optsSeen.timeout) && optsSeen.timeout > 0);
    assert.ok(Number.isFinite(optsSeen.maxBuffer) && optsSeen.maxBuffer > 0);
});

test('aac frame-count probe forwards a bounded-exec option too', () => {
    let optsSeen;
    const execFileSync = (_bin, _args, opts) => {
        optsSeen = opts;
        return 'sample_rate=44100\nnb_read_frames=1000\n';
    };
    measureFragmentDuration('/x/a.aac', '.aac', { execFileSync });
    assert.ok(optsSeen, 'the third execFileSync arg (exec options) must be present');
    assert.ok(Number.isFinite(optsSeen.timeout) && optsSeen.timeout > 0);
    assert.ok(Number.isFinite(optsSeen.maxBuffer) && optsSeen.maxBuffer > 0);
});

test('a caller may override the bounded-exec options via deps.execOptions', () => {
    let optsSeen;
    const execFileSync = (_bin, _args, opts) => {
        optsSeen = opts;
        return '12.0\n';
    };
    const execOptions = { timeout: 1234, maxBuffer: 4096 };
    measureFragmentDuration('/x/a.mp3', '.mp3', { execFileSync, execOptions });
    assert.strictEqual(optsSeen, execOptions);
});
