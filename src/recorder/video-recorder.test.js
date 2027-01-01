const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createVideoRecorder, parseVideoTestSecs, redact } = require('./video-recorder');
const { currentHourStamp } = require('./time-helpers');
const { createStallWatch } = require('./stall-watch');
const { createAttemptTracker } = require('./start-attempt');

const SECRET = 'https://cdn.example.test/live/master.m3u8?token=SECRET123';
const DETECTED = { videoCodec: 'h264', width: 1920, height: 1080, audioCodec: 'aac', audioExt: 'aac' };

// Fake fluent-ffmpeg command: records every call, run() is driven by the test.
class FakeCommand extends EventEmitter {
    constructor() {
        super();
        this.calls = [];
        this.killed = null;
    }
    input(u) { this.calls.push(['input', u]); return this; }
    inputOptions(...a) { this.calls.push(['inputOptions', ...a]); return this; }
    output(p) { this.calls.push(['output', p]); return this; }
    outputOptions(o) { this.calls.push(['outputOptions', o]); return this; }
    duration(n) { this.calls.push(['duration', n]); return this; }
    run() { this.ran = true; }
    kill(sig) { this.killed = sig; }
}

function setup(over = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videorec-'));
    const videoBase = path.join(root, 'video');
    const audioBase = path.join(root, 'audio');
    const logs = [];
    const db = [];
    const cmds = [];
    const log = {
        info: (...a) => logs.push(a.join(' ')),
        warn: (...a) => logs.push(a.join(' ')),
        error: (...a) => logs.push(a.join(' ')),
    };
    const recordingsDb = {
        upsertRecordingStart: (_d, a) => db.push(['start', a.folder, a.stamp, a.ext]),
        markSegment: (_d, a) => db.push(['segment', a.folder, a.attempt]),
        markComplete: (_d, a) => db.push(['complete', a.folder, a.sizeBytes]),
        deleteRecordingRow: (_d, a) => db.push(['delete', a.folder]),
        setVideoInfo: (_d, a) => db.push(['info', a.folder, a.videoCodec, a.width, a.height]),
    };
    const running = new Map();
    const tails = new Map();
    const rec = createVideoRecorder({
        ffmpegFactory: () => { const c = new FakeCommand(); cmds.push(c); return c; },
        videoBase, audioBase, running, tails,
        overlapSeconds: 180,
        dbWrite: (_l, fn) => fn({}),
        recordingsDb,
        resolveStreamUrl: async () => ({ url: SECRET }),
        detectVideo: async () => DETECTED,
        cleanupEmptyAttempt: async () => ({ kept: true, reason: 'ok' }),
        sleep: async () => {},
        now: () => new Date(2026, 9, 23, 14, 10, 0),
        log,
        ...over,
    });
    return { root, videoBase, audioBase, logs, db, cmds, running, tails, rec };
}
const ITEM = { name: '3FM', folder: '3fm', audio_folder: '3fm-audio', kind: 'video', source_type: 'npo', url: 'https://www.npo3fm.nl/live' };
const tick = () => new Promise((r) => setImmediate(r));

test('video start: ONE ffmpeg, two outputs, exact options and -t per output', async () => {
    const t = setup();
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.cmds.length, 1);
    const c = t.cmds[0];
    assert.ok(c.ran);
    const v = path.join(t.videoBase, '3fm', '3fm-2026-10-23-14.mp4');
    const a = path.join(t.audioBase, '3fm-audio', '3fm-audio-2026-10-23-14.aac');
    assert.deepStrictEqual(c.calls, [
        ['input', SECRET],
        ['inputOptions', '-rw_timeout', '20000000'],
        ['inputOptions', '-user_agent', '3FM Logger'],
        ['output', v],
        ['outputOptions', ['-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-bsf:a', 'aac_adtstoasc', '-movflags', '+frag_keyframe+empty_moov+delay_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4']],
        ['duration', 50 * 60 + 180],
        ['output', a],
        ['outputOptions', ['-vn', '-c:a', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-flush_packets', '1', '-f', 'adts']],
        ['duration', 50 * 60 + 180],
    ]);
    assert.ok(!JSON.stringify(c.calls).includes('-map"'), 'no -map');
    assert.deepStrictEqual(t.db.filter((r) => r[0] === 'start'), [['start', '3fm', '2026-10-23-14', 'mp4'], ['start', '3fm-audio', '2026-10-23-14', 'aac']]);
    assert.deepStrictEqual(t.db.find((r) => r[0] === 'info'), ['info', '3fm', 'h264', 1920, 1080]);
    assert.ok(t.running.has('3fm'));
});

test('the resolved URL never appears in the logs', async () => {
    const t = setup();
    await t.rec.startIfIdle(ITEM);
    t.cmds[0].emit('start', `ffmpeg -i ${SECRET}`);
    t.cmds[0].emit('error', new Error(`Server returned 403 for ${SECRET}`));
    await tick(); await tick();
    assert.ok(t.logs.length > 0);
    assert.ok(!t.logs.join('\n').includes('SECRET123'));
    assert.ok(!t.logs.join('\n').includes('cdn.example.test'));
});

test('the resolver runs again for every attempt', async () => {
    let n = 0;
    const t = setup({ resolveStreamUrl: async () => ({ url: `${SECRET}&n=${++n}` }) });
    await t.rec.startIfIdle(ITEM);
    t.cmds[0].emit('error', new Error('x'));
    await tick(); await tick();
    // failed start sets backoff; clear it to simulate the later 60s loop
    t.rec.backoff.clear();
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(n, 2);
    assert.ok(t.cmds[1].calls[0][1].endsWith('n=2'));
});

test('resolve retries 3 times 10 s apart, then gives up and backs off', async () => {
    const sleeps = [];
    let tries = 0;
    const t = setup({
        resolveStreamUrl: async () => { tries++; throw new Error(`boom ${SECRET}`); },
        sleep: async (ms) => { sleeps.push(ms); },
    });
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(tries, 3);
    assert.deepStrictEqual(sleeps, [10000, 10000]);
    assert.strictEqual(t.cmds.length, 0);
    assert.strictEqual(t.running.size, 0);
    assert.strictEqual(t.rec.backoff.get('3fm').failures, 1);
    assert.ok(!t.logs.join('\n').includes('SECRET123'));
    // within the backoff window nothing is attempted
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(tries, 3);
});

test('mid-hour restart writes aligned .part2 files for video and audio', async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.videoBase, '3fm'), { recursive: true });
    fs.mkdirSync(path.join(t.audioBase, '3fm-audio'), { recursive: true });
    fs.writeFileSync(path.join(t.videoBase, '3fm', '3fm-2026-10-23-14.mkv'), 'x');
    fs.writeFileSync(path.join(t.audioBase, '3fm-audio', '3fm-audio-2026-10-23-14.aac'), 'x');
    await t.rec.startIfIdle(ITEM);
    const outs = t.cmds[0].calls.filter((c) => c[0] === 'output').map((c) => path.basename(c[1]));
    assert.deepStrictEqual(outs, ['3fm-2026-10-23-14.part2.mp4', '3fm-audio-2026-10-23-14.part2.aac']);
    assert.deepStrictEqual(t.db.filter((r) => r[0] === 'segment'), [['segment', '3fm', 1], ['segment', '3fm-audio', 1]]);
});

test('part numbers stay aligned when only one folder has parts', async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.videoBase, '3fm'), { recursive: true });
    fs.mkdirSync(path.join(t.audioBase, '3fm-audio'), { recursive: true });
    for (const n of ['3fm-2026-10-23-14.mkv', '3fm-2026-10-23-14.part2.mkv']) fs.writeFileSync(path.join(t.videoBase, '3fm', n), 'x');
    fs.writeFileSync(path.join(t.audioBase, '3fm-audio', '3fm-audio-2026-10-23-14.aac'), 'x');
    await t.rec.startIfIdle(ITEM);
    const outs = t.cmds[0].calls.filter((c) => c[0] === 'output').map((c) => path.basename(c[1]));
    assert.deepStrictEqual(outs, ['3fm-2026-10-23-14.part3.mp4', '3fm-audio-2026-10-23-14.part3.aac']);
});

test('unsupported audio codec: warning, video only, single output', async () => {
    const t = setup({ detectVideo: async () => ({ ...DETECTED, audioCodec: 'opus', audioExt: null }) });
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.cmds[0].calls.filter((c) => c[0] === 'output').length, 1);
    assert.ok(t.logs.some((l) => /cannot be extracted/.test(l)));
    assert.ok(!t.db.some((r) => r[1] === '3fm-audio'));
});

test('VIDEO_TEST_SECS shortens -t of both outputs and prevents an immediate restart', async () => {
    const t = setup({ testSecs: 180 });
    await t.rec.startIfIdle(ITEM);
    assert.deepStrictEqual(t.cmds[0].calls.filter((c) => c[0] === 'duration'), [['duration', 180], ['duration', 180]]);
    const realNow = Date.now;
    Date.now = () => realNow() + 5 * 60 * 1000;
    try {
        t.cmds[0].emit('end');
        await tick(); await tick();
    } finally {
        Date.now = realNow;
    }
    assert.strictEqual(t.cmds.length, 1);
    assert.strictEqual(t.running.size, 0);
});

test('exit: both files are checked and both folders synced; empty attempt leaves no row', async () => {
    const checked = [];
    const t = setup({ cleanupEmptyAttempt: async (p) => { checked.push(path.basename(p)); return { kept: false, reason: 'empty' }; } });
    await t.rec.startIfIdle(ITEM);
    t.cmds[0].emit('error', new Error('exit 1'));
    await tick(); await tick();
    assert.deepStrictEqual(checked, ['3fm-2026-10-23-14.mp4', '3fm-audio-2026-10-23-14.aac']);
    assert.deepStrictEqual(t.db.filter((r) => r[0] === 'delete'), [['delete', '3fm'], ['delete', '3fm-audio']]);
    assert.strictEqual(t.running.size, 0);
});

test('probe failure: nothing is spawned, a backoff is recorded', async () => {
    const t = setup({ detectVideo: async () => null });
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.cmds.length, 0);
    assert.strictEqual(t.running.size, 0);
    assert.strictEqual(t.rec.backoff.get('3fm').failures, 1);
});

test('a running recording is not started twice', async () => {
    const t = setup();
    await Promise.all([t.rec.startIfIdle(ITEM), t.rec.startIfIdle(ITEM)]);
    assert.strictEqual(t.cmds.length, 1);
});

test('invalid folder is skipped', async () => {
    const t = setup();
    await t.rec.startIfIdle({ ...ITEM, folder: '../x' });
    assert.strictEqual(t.cmds.length, 0);
});

test('parseVideoTestSecs: off by default, positive integers only', () => {
    assert.strictEqual(parseVideoTestSecs({}), null);
    assert.strictEqual(parseVideoTestSecs({ VIDEO_TEST_SECS: '' }), null);
    assert.strictEqual(parseVideoTestSecs({ VIDEO_TEST_SECS: '180' }), 180);
    assert.strictEqual(parseVideoTestSecs({ VIDEO_TEST_SECS: '0' }), null);
    assert.strictEqual(parseVideoTestSecs({ VIDEO_TEST_SECS: 'abc' }), null);
});

test('redact strips URLs', () => {
    assert.strictEqual(redact(`fail ${SECRET} end`), 'fail <url> end');
});

test('real fluent-ffmpeg places -t after each output', async () => {
    const t = setup({ ffmpegFactory: () => require('fluent-ffmpeg')() });
    // capture the command before run() would spawn ffmpeg
    const ff = require('fluent-ffmpeg');
    const origRun = ff.prototype.run;
    let args;
    ff.prototype.run = function () { args = this._getArguments(); };
    try {
        await t.rec.startIfIdle(ITEM);
    } finally {
        ff.prototype.run = origRun;
    }
    const s = args.join(' ');
    assert.match(s, /-c copy -map_metadata 0 -fflags \+bitexact -bsf:a aac_adtstoasc -movflags \+frag_keyframe\+empty_moov\+delay_moov\+default_base_moof -flush_packets 1 -f mp4 -t 3180 \S+\.mp4/);
    assert.match(s, /-vn -c:a copy -map_metadata 0 -fflags \+bitexact -flush_packets 1 -f adts -t 3180 \S+\.aac/);
});
test('stream deleted while resolving: no dir, no row, no ffmpeg', async () => {
    const t = setup({ isStreamKnown: () => false });
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.cmds.length, 0);
    assert.ok(!fs.existsSync(path.join(t.videoBase, '3fm')));
    assert.ok(!fs.existsSync(path.join(t.audioBase, '3fm-audio')));
    assert.deepStrictEqual(t.db.filter((r) => r[0] === 'start'), []);
    assert.strictEqual(t.running.size, 0);
});
test('forget clears the backoff of a folder', async () => {
    const t = setup({ detectVideo: async () => null });
    await t.rec.startIfIdle(ITEM);
    assert.ok(t.rec.backoff.has('3fm'));
    t.rec.forget('3fm');
    assert.ok(!t.rec.backoff.has('3fm'));
});
test('an entry removed mid-resolve makes the start bail out', async () => {
    let t;
    t = setup({
        resolveStreamUrl: async () => { t.running.delete('3fm'); return { url: SECRET }; },
    });
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.cmds.length, 0);
    assert.ok(!fs.existsSync(path.join(t.videoBase, '3fm')));
});
test('a stream removed while running: the dying ffmpeg writes no row and does not restart', async () => {
    const t = setup();
    await t.rec.startIfIdle(ITEM);
    const entry = t.running.get('3fm');
    // What the reaper does: mark, forget, kill.
    entry.intentionalStop = true;
    t.running.delete('3fm');
    fs.rmSync(path.join(t.videoBase, '3fm'), { recursive: true, force: true });
    fs.rmSync(path.join(t.audioBase, '3fm-audio'), { recursive: true, force: true });
    const before = t.db.length;
    t.cmds[0].emit('error', new Error('killed'));
    await tick(); await tick();
    assert.strictEqual(t.cmds.length, 1, 'no restart');
    assert.deepStrictEqual(t.db.slice(before).filter((r) => r[0] === 'start' || r[0] === 'complete'), []);
    assert.ok(!fs.existsSync(path.join(t.videoBase, '3fm')));
    assert.ok(!fs.existsSync(path.join(t.audioBase, '3fm-audio')));
});
test('clean hour end restarts through the injected restart(folder, item), not the captured item', async () => {
    const calls = [];
    let clock = new Date(2026, 9, 23, 14, 10, 0);
    const t = setup({ now: () => clock, restart: (folder, item) => calls.push([folder, item.kind]) });
    await t.rec.startIfIdle(ITEM);
    const realNow = Date.now;
    Date.now = () => realNow() + 2 * 60 * 1000; // ran longer than the 60 s immediate-restart threshold
    try {
        t.cmds[0].emit('end');
        await tick(); await tick();
    } finally {
        Date.now = realNow;
    }
    assert.deepStrictEqual(calls, [['3fm', 'video']]);
});
test('hour guard: video start is skipped while audio/<folder> holds the current hour, allowed next hour', async () => {
    let clock = new Date(2026, 9, 23, 14, 10, 0);
    const t = setup({ now: () => clock });
    const dir = path.join(t.audioBase, '3fm');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '3fm-2026-10-23-14.mp3'), 'x');
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.cmds.length, 0, 'no ffmpeg while the audio kind owns the hour');
    assert.strictEqual(t.running.size, 0);
    assert.strictEqual(t.db.length, 0);
    assert.ok(t.logs.some((l) => l.includes('converted')));
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.logs.filter((l) => l.includes('converted')).length, 1, 'logged once per hour');
    clock = new Date(2026, 9, 23, 15, 0, 5);
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.cmds.length, 1);
    assert.ok(t.cmds[0].calls.some((c) => c[0] === 'output' && c[1].endsWith('3fm-2026-10-23-15.mp4')));
});
test('hour guard: the video recording itself and the companion folder never trigger it', async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.audioBase, '3fm-audio'), { recursive: true });
    fs.writeFileSync(path.join(t.audioBase, '3fm-audio', '3fm-audio-2026-10-23-14.aac'), 'x');
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.cmds.length, 1);
    assert.ok(t.cmds[0].calls.some((c) => c[0] === 'output' && /3fm-audio-2026-10-23-14\.part2\.aac$/.test(c[1])));
});
test('video start records media type video for the primary file and audio for the companion', async () => {
    const seen = [];
    const t = setup({
        recordingsDb: {
            upsertRecordingStart: (_d, a) => seen.push([a.folder, a.mediaType]),
            markSegment() {}, markComplete() {}, deleteRecordingRow() {}, setVideoInfo() {},
        },
    });
    await t.rec.startIfIdle(ITEM);
    assert.deepStrictEqual(seen, [['3fm', 'video'], ['3fm-audio', 'audio']]);
});

test('mixed history: existing .mkv/.mp4 primary hour -> next attempt is .partN.mp4 (aligned with audio)', async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.videoBase, '3fm'), { recursive: true });
    fs.mkdirSync(path.join(t.audioBase, '3fm-audio'), { recursive: true });
    for (const n of ['3fm-2026-10-23-14.mkv', '3fm-2026-10-23-14.part2.mp4']) fs.writeFileSync(path.join(t.videoBase, '3fm', n), 'x');
    fs.writeFileSync(path.join(t.audioBase, '3fm-audio', '3fm-audio-2026-10-23-14.aac'), 'x');
    await t.rec.startIfIdle(ITEM);
    const outs = t.cmds[0].calls.filter((c) => c[0] === 'output').map((c) => path.basename(c[1]));
    assert.deepStrictEqual(outs, ['3fm-2026-10-23-14.part3.mp4', '3fm-audio-2026-10-23-14.part3.aac']);
});
test('mkv fallback: mpeg2video/ac3 source still writes .mkv with the old options', async () => {
    const t = setup({ detectVideo: async () => ({ videoCodec: 'mpeg2video', width: 720, height: 576, audioCodec: 'ac3', audioExt: null }) });
    await t.rec.startIfIdle(ITEM);
    const calls = t.cmds[0].calls;
    assert.ok(calls.some((c) => c[0] === 'output' && c[1].endsWith('3fm-2026-10-23-14.mkv')));
    assert.deepStrictEqual(calls.find((c) => c[0] === 'outputOptions')[1], ['-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-flush_packets', '1']);
    assert.deepStrictEqual(t.db.find((r) => r[0] === 'start'), ['start', '3fm', '2026-10-23-14', 'mkv']);
});

test('starts nothing while another recorder does this hour, also when that changes during the probe', async () => {
    let mine = false;
    const t = setup({ mayStart: () => mine, detectVideo: async () => { mine = false; return DETECTED; } });
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.running.size, 0);
    mine = true;
    await t.rec.startIfIdle(ITEM);
    assert.deepStrictEqual([t.cmds.length, t.running.size, t.db.length], [0, 0, 0]);
});

test('the recorder that is finishing leaves the previous hour running', async () => {
    const t = setup({ mayStart: () => false });
    const command = new FakeCommand();
    // Whether its window has passed is judged by the real clock, so use the real hour.
    const entry = { command, intentionalStop: false, stamp: currentHourStamp(new Date()) };
    t.running.set('3fm', entry);
    await t.rec.startIfIdle(ITEM);
    assert.strictEqual(t.tails.get('3fm'), entry);
    assert.strictEqual(command.killed, null);
    assert.strictEqual(t.cmds.length, 0);
});

test('a stalled recording gets a new part at once and keeps the earlier part', async () => {
    const restarted = [];
    const t = setup({ restart: (folder) => { restarted.push(folder); return t.rec.startIfIdle(ITEM); } });
    await t.rec.startIfIdle(ITEM);
    const entry = t.running.get('3fm');
    fs.writeFileSync(entry.watch.outputs[0], 'video');
    fs.writeFileSync(entry.watch.outputs[1], 'audio');
    entry.watch.grewAt += 26 * 60 * 1000;
    entry.stalled = true;
    t.cmds[0].emit('error', new Error('ffmpeg exited with code 255'));
    for (let i = 0; i < 5; i++) await tick();
    assert.deepStrictEqual(restarted, ['3fm']);
    assert.strictEqual(t.cmds.length, 2);
    assert.ok(t.running.get('3fm').watch.outputs.every((p) => p.includes('.part2.')));
    assert.ok(fs.existsSync(entry.watch.outputs[0]));
});

test('a source that stalls right after the start gets the normal backoff', async () => {
    const t = setup({ restart: () => t.rec.startIfIdle(ITEM) });
    await t.rec.startIfIdle(ITEM);
    t.running.get('3fm').stalled = true;
    t.cmds[0].emit('error', new Error('ffmpeg was killed with signal SIGKILL'));
    for (let i = 0; i < 5; i++) await tick();
    assert.strictEqual(t.rec.backoff.get('3fm').failures, 1);
    assert.strictEqual(t.cmds.length, 1);
});

// Lets a recording grow for just over a minute under the real stall watch.
function growForAMinute(t, entry) {
    let nowMs = entry.watch.startedAt;
    const check = createStallWatch({ running: t.running, currentStamp: () => entry.stamp, stop() {}, log: { error() {} }, now: () => nowMs });
    for (let i = 0; i < 5; i++) {
        fs.appendFileSync(entry.watch.outputs[0], 'x');
        nowMs += 15000;
        check();
    }
}

test('a healthy hour resets the failure counter, also when it is stopped past its window', async () => {
    let clock = new Date(2026, 9, 23, 14, 10, 0);
    const saved = [];
    const attempts = createAttemptTracker({
        resolveStreamUrl: async () => ({ url: SECRET }),
        saveState: (_f, s) => saved.push(s.failures),
        log: { info() {}, warn() {}, error() {} },
    });
    const t = setup({ now: () => clock, attempts, restart() {} });
    for (const failures of [1, 2]) {
        await t.rec.startIfIdle(ITEM);
        t.cmds.at(-1).emit('error', new Error('ffmpeg exited with code 1'));
        for (let i = 0; i < 5; i++) await tick();
        assert.strictEqual(t.rec.backoff.get('3fm').failures, failures);
        t.rec.backoff.get('3fm').notBefore = 0;
    }
    await t.rec.startIfIdle(ITEM);
    const hour = t.running.get('3fm');
    growForAMinute(t, hour);
    assert.strictEqual(t.rec.backoff.has('3fm'), false);
    assert.strictEqual(saved.at(-1), 0);

    // The next hour fails while this one is still running: that is failure 1, not 3.
    t.running.delete('3fm');
    t.tails.set('3fm', hour);
    clock = new Date(2026, 9, 23, 15, 0, 5);
    await t.rec.startIfIdle(ITEM);
    t.cmds.at(-1).emit('error', new Error('ffmpeg exited with code 1'));
    for (let i = 0; i < 5; i++) await tick();
    assert.strictEqual(t.rec.backoff.get('3fm').failures, 1);

    // The end of the earlier hour does not clear that newer failure.
    t.cmds[2].emit('end');
    for (let i = 0; i < 5; i++) await tick();
    assert.strictEqual(t.rec.backoff.get('3fm').failures, 1);
});
