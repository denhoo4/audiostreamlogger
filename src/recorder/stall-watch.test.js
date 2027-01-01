const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createStallWatch, watch, runLength, sizeOf, MAX_STILL_CHECKS } = require('./stall-watch');

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
    const t = { stamp: '2026-12-31-16', nowMs: 1000000, stopped: [], logs: [], running: new Map() };
    t.check = createStallWatch({
        running: t.running,
        currentStamp: () => t.stamp,
        stop: (c) => t.stopped.push(c),
        log: { error: (m) => t.logs.push(m) },
        now: () => t.nowMs,
    });
    t.checks = (n) => {
        for (let i = 0; i < n; i++) {
            t.nowMs += 15000;
            t.check();
        }
    };
    t.add = (folder, names) => {
        const files = names.map((n) => path.join(dir, n));
        const entry = { command: new EventEmitter(), stamp: t.stamp, intentionalStop: false };
        watch(entry, entry.command, files, t.nowMs);
        t.running.set(folder, entry);
        return { entry, files };
    };
    return t;
}

test('a recording that stops growing is stopped once, after the full period', () => {
    const t = setup();
    const { entry, files } = t.add('a', ['a.mp4', 'a.aac']);
    fs.writeFileSync(files[0], 'xx');
    entry.command.emit('stderr', 'frame=1 size=1kB time=00:26:11.04 bitrate=1');
    t.checks(1);
    t.checks(MAX_STILL_CHECKS - 1);
    assert.deepStrictEqual(t.stopped, []);
    t.checks(1);
    assert.deepStrictEqual(t.stopped, [entry.command]);
    assert.strictEqual(entry.stalled, true);
    assert.match(t.logs[0], /folder a .*2 bytes, ffmpeg at 00:26:11/);
    t.checks(20);
    assert.strictEqual(t.stopped.length, 1);
});

test('a growing recording is never stopped, also when it grows slowly or in one file only', () => {
    const t = setup();
    const { files } = t.add('a', ['a.mp4', 'a.aac']);
    fs.writeFileSync(files[0], 'x');
    for (let i = 0; i < 30; i++) {
        fs.appendFileSync(files[1], 'x');
        t.checks(MAX_STILL_CHECKS);
    }
    assert.deepStrictEqual(t.stopped, []);
});

test('only the stalled recording is stopped', () => {
    const t = setup();
    const bad = t.add('bad', ['bad.mp3']);
    const good = t.add('good', ['good.mp3']);
    for (let i = 0; i < 20; i++) {
        fs.appendFileSync(good.files[0], 'x');
        t.checks(1);
    }
    assert.deepStrictEqual(t.stopped, [bad.entry.command]);
});

test('ending, previous-hour, stopped and not yet started recordings are left alone', () => {
    const t = setup();
    t.add('ending', ['1.mp3']).entry.exited = true;
    t.add('stopped', ['2.mp3']).entry.intentionalStop = true;
    t.add('old', ['3.mp3']).entry.stamp = '2026-12-31-15';
    t.running.set('probing', { command: null, stamp: t.stamp });
    t.checks(30);
    assert.deepStrictEqual(t.stopped, []);
});

test('a long pause of the machine does not count as a stall', () => {
    const t = setup();
    const { files } = t.add('a', ['a.mp3']);
    fs.writeFileSync(files[0], 'x');
    t.checks(1);
    t.nowMs += 8 * 3600 * 1000;
    t.checks(1);
    assert.deepStrictEqual(t.stopped, []);
});

test('a disk that gives an error does not count as a stall', () => {
    const t = setup();
    const { files } = t.add('a', ['file']);
    fs.writeFileSync(files[0], 'x');
    const entry = t.running.get('a');
    entry.watch.outputs = [path.join(files[0], 'below-a-file')]; // ENOTDIR
    assert.strictEqual(sizeOf(entry.watch.outputs), null);
    t.checks(30);
    assert.deepStrictEqual(t.stopped, []);
});

test('the run length of a stalled recording ends at its last growth', () => {
    const t = setup();
    const never = t.add('never', ['n.mp3']).entry;
    const { entry, files } = t.add('late', ['l.mp3']);
    const start = t.nowMs;
    fs.writeFileSync(files[0], 'x');
    t.checks(4);
    fs.appendFileSync(files[0], 'x');
    t.checks(20);
    assert.strictEqual(runLength(never, t.nowMs), 0);
    assert.strictEqual(runLength(entry, t.nowMs), 75000);
    assert.strictEqual(runLength({ watch: { startedAt: start } }, start + 5), 5);
});

test('a recording that still grows a minute after its start is reported healthy, once', () => {
    const t = setup();
    const { entry, files } = t.add('a', ['a.mp4']);
    let healthy = 0;
    entry.onHealthy = () => { healthy += 1; };
    for (let i = 1; i <= 10; i++) {
        fs.appendFileSync(files[0], 'x');
        t.checks(1);
        assert.strictEqual(healthy, i < 4 ? 0 : 1, `after ${i * 15} s`);
    }
});

test('a recording that writes nothing is never reported healthy', () => {
    const t = setup();
    const { entry } = t.add('a', ['a.mp4']);
    entry.onHealthy = () => assert.fail('not healthy');
    t.checks(MAX_STILL_CHECKS);
    assert.strictEqual(entry.stalled, true);
});
