const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decideStart, scanHour } = require('./supervise');

const base = { folder: 'stubru', stamp: '2026-10-23-14', ext: 'mp3', secondsLeft: 1800 };

test('decideStart: no files -> primary file', () => {
    const d = decideStart({ ...base, running: false, primaryExists: false, existingParts: [] });
    assert.deepStrictEqual(d, { action: 'start', outputName: 'stubru-2026-10-23-14.mp3', partNumber: 1 });
});
test('decideStart: primary exists -> part2', () => {
    const d = decideStart({ ...base, running: false, primaryExists: true, existingParts: [] });
    assert.strictEqual(d.outputName, 'stubru-2026-10-23-14.part2.mp3');
    assert.strictEqual(d.partNumber, 2);
});
test('decideStart: parts numbering uses max+1 even with gaps', () => {
    const d = decideStart({ ...base, running: false, primaryExists: true, existingParts: [2, 5] });
    assert.strictEqual(d.outputName, 'stubru-2026-10-23-14.part6.mp3');
});
test('decideStart: orphan parts without primary still go to next part', () => {
    const d = decideStart({ ...base, running: false, primaryExists: false, existingParts: [2] });
    assert.strictEqual(d.partNumber, 3);
});
test('decideStart: running stream is never started twice', () => {
    const d = decideStart({ ...base, running: true, primaryExists: false });
    assert.deepStrictEqual(d, { action: 'skip', reason: 'running' });
});
test('decideStart: remaining-time floor of 30s', () => {
    assert.strictEqual(decideStart({ ...base, running: false, primaryExists: false, secondsLeft: 29 }).action, 'skip');
    assert.strictEqual(decideStart({ ...base, running: false, primaryExists: false, secondsLeft: 30 }).action, 'start');
});
test('decideStart: boundary - exactly top of hour (3600s left) starts primary', () => {
    const d = decideStart({ ...base, running: false, primaryExists: false, secondsLeft: 3600 });
    assert.strictEqual(d.partNumber, 1);
});
test('decideStart: opus extension is used for the file name', () => {
    const d = decideStart({ ...base, ext: 'opus', running: false, primaryExists: true });
    assert.strictEqual(d.outputName, 'stubru-2026-10-23-14.part2.opus');
});

test('scanHour: finds primary and parts of this hour only', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-'));
    try {
        for (const n of [
            'stubru-2026-10-23-14.mp3', 'stubru-2026-10-23-14.part2.mp3', 'stubru-2026-10-23-14.part10.aac',
            'stubru-2026-10-23-15.mp3', 'stubru-2026-10-23-14.json', 'stubru-2026-10-23-14.part2.mp3.tmp',
        ]) {
            fs.writeFileSync(path.join(dir, n), 'x');
        }
        const r = scanHour(dir, 'stubru', '2026-10-23-14');
        assert.deepStrictEqual(r.primary.sort(), ['stubru-2026-10-23-14.json', 'stubru-2026-10-23-14.mp3']);
        assert.deepStrictEqual(r.parts.map((p) => p.n).sort((a, b) => a - b), [2, 10]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
test('scanHour: missing dir -> empty', () => {
    assert.deepStrictEqual(scanHour('/nonexistent-dir-xyz', 'a', '2026-10-23-14'), { primary: [], parts: [] });
});
const { isStaleEntry } = require('./supervise');
test('isStaleEntry: same hour is not stale, previous hour is', () => {
    assert.strictEqual(isStaleEntry({ stamp: '2026-10-23-14' }, '2026-10-23-14'), false);
    assert.strictEqual(isStaleEntry({ stamp: '2026-10-23-13' }, '2026-10-23-14'), true);
});
test('isStaleEntry: missing entry or stamp is never stale', () => {
    assert.strictEqual(isStaleEntry(undefined, '2026-10-23-14'), false);
    assert.strictEqual(isStaleEntry({ command: null }, '2026-10-23-14'), false);
});
test('entry ownership guard: old handler leaves the new entry in place', () => {
    const running = new Map();
    const oldEntry = { stamp: 'a' };
    const newEntry = { stamp: 'b' };
    running.set('f', newEntry);
    // same guard recorder.js uses in its end/error handler
    if (running.get('f') === oldEntry) {
        running.delete('f');
    }
    assert.strictEqual(running.get('f'), newEntry);
});
const { otherKindHasHour, freshItem } = require('./supervise');
test('otherKindHasHour: primary and .partN of the same stamp count, sidecars and other hours do not', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'otherkind-'));
    try {
        const dir = path.join(base, 'f');
        fs.mkdirSync(dir);
        assert.strictEqual(otherKindHasHour(base, 'f', '2026-10-23-14'), false);
        fs.writeFileSync(path.join(dir, 'f-2026-10-23-14.json'), '{}');
        fs.writeFileSync(path.join(dir, 'f-2026-10-23-13.mp3'), 'x');
        assert.strictEqual(otherKindHasHour(base, 'f', '2026-10-23-14'), false);
        fs.writeFileSync(path.join(dir, 'f-2026-10-23-14.mp3'), 'x');
        assert.strictEqual(otherKindHasHour(base, 'f', '2026-10-23-14'), true);
        assert.strictEqual(otherKindHasHour(base, 'f', '2026-10-23-15'), false);
        fs.writeFileSync(path.join(dir, 'f-2026-10-23-15.part2.mkv'), 'x');
        assert.strictEqual(otherKindHasHour(base, 'f', '2026-10-23-15'), true);
        assert.strictEqual(otherKindHasHour(base, 'missing', '2026-10-23-14'), false);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
test('freshItem: current row wins, gone stream -> null, failed read keeps the captured item', () => {
    const captured = { folder: 'f', kind: 'audio' };
    const fresh = { folder: 'f', kind: 'video' };
    assert.strictEqual(freshItem({ ok: true, streams: [fresh] }, 'f', captured), fresh);
    assert.strictEqual(freshItem({ ok: true, streams: [] }, 'f', captured), null);
    assert.strictEqual(freshItem({ ok: false, streams: [] }, 'f', captured), captured);
});
test('scanHour: mixed .mkv/.mp4/.ts history of one hour is one hour (decideStart numbers past all parts)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-mixed-'));
    try {
        for (const n of ['v-2026-10-23-14.mkv', 'v-2026-10-23-14.part2.mp4', 'v-2026-10-23-14.part3.ts', 'v-2026-10-23-13.mp4']) {
            fs.writeFileSync(path.join(dir, n), 'x');
        }
        const r = scanHour(dir, 'v', '2026-10-23-14');
        assert.deepStrictEqual(r.primary, ['v-2026-10-23-14.mkv']);
        assert.deepStrictEqual(r.parts.map((p) => p.n).sort((a, b) => a - b), [2, 3]);
        const d = decideStart({ folder: 'v', stamp: '2026-10-23-14', ext: 'mp4', running: false, primaryExists: r.primary.length > 0, existingParts: r.parts.map((p) => p.n), secondsLeft: 3000, minRemaining: 60 });
        assert.strictEqual(d.outputName, 'v-2026-10-23-14.part4.mp4');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
