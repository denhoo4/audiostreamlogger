const { test, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync, execFileSync } = require('node:child_process');
const { scanAdts, truncateAdts } = require('../handlers/adts');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-adts-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** One ADTS frame with a payload of `n` bytes (rate index 3 = 48 kHz). */
function frame(n, rateIndex = 3) {
    const size = n + 7;
    const b = Buffer.alloc(size, 0x55);
    b.set([0xff, 0xf1, 0x40 | (rateIndex << 2), 0x80 | (size >> 11), (size >> 3) & 0xff, ((size & 7) << 5) | 0x1f, 0xfc]);
    return b;
}
const frames = (n, rate) => Buffer.concat(Array.from({ length: n }, (_, i) => frame(100 + (i % 50), rate)));
let n = 0;
const file = (buf) => {
    const p = path.join(dir, `f${n++}.aac`);
    fs.writeFileSync(p, buf);
    return p;
};

test('counts the frames of a clean file, across read borders', async () => {
    const count = 20000; // about 2.6 MB, more than two reads
    const scan = await scanAdts(file(frames(count)));
    assert.strictEqual(scan.seconds, (count * 1024) / 48000);
    assert.strictEqual(scan.cutAt, null);
});

test('truncate keeps exactly the frames that start before the limit', async () => {
    const f = file(frames(1000));
    const before = fs.readFileSync(f);
    assert.strictEqual(await truncateAdts(f, 10), true);
    const kept = Math.ceil((10 * 48000) / 1024);
    assert.strictEqual((await scanAdts(f)).seconds, (kept * 1024) / 48000);
    assert.ok(before.subarray(0, fs.statSync(f).size).equals(fs.readFileSync(f)));
});

test('a shorter file is never touched', async () => {
    const f = file(frames(100));
    const size = fs.statSync(f).size;
    assert.strictEqual(await truncateAdts(f, 10), true);
    assert.strictEqual(fs.statSync(f).size, size);
});

test('junk, a cut-off last frame, a rate change and an empty file go to ffmpeg', async () => {
    const a = frames(10);
    for (const buf of [
        Buffer.concat([a, Buffer.from('junk junk junk'), a]),
        a.subarray(0, a.length - 3),
        Buffer.concat([a, frame(50).subarray(0, 4)]),
        Buffer.concat([a, frames(10, 4)]),
        Buffer.alloc(0),
    ]) {
        const f = file(buf);
        assert.strictEqual(await scanAdts(f), null);
        assert.strictEqual(await truncateAdts(f, 0.01), false);
        assert.strictEqual(fs.statSync(f).size, buf.length);
    }
});

const skip = spawnSync('ffmpeg', ['-version']).status === 0 ? false : 'ffmpeg not installed';
test('the cut is byte-identical to the one ffmpeg makes', { skip }, async () => {
    const src = path.join(dir, 'real.aac');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20:sample_rate=44100', '-c:a', 'aac', '-f', 'adts', src]);
    const byFfmpeg = path.join(dir, 'cut.aac');
    execFileSync('ffmpeg', ['-v', 'error', '-i', src, '-t', '12', '-c', 'copy', '-f', 'adts', byFfmpeg]);
    assert.strictEqual(await truncateAdts(src, 12), true);
    assert.ok(fs.readFileSync(src).equals(fs.readFileSync(byFfmpeg)));
});
