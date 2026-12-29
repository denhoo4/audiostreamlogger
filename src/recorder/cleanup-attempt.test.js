const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { cleanupEmptyAttempt } = require('./cleanup-attempt');

function tmp() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-'));
}
const okProbe = async () => JSON.stringify({ streams: [{ codec_name: 'mp3' }] });

test('missing file -> not kept, nothing to delete', async () => {
    const r = await cleanupEmptyAttempt('/nonexistent-dir-xyz/a.mp3', { runFfprobe: okProbe });
    assert.deepStrictEqual(r, { kept: false, reason: 'missing' });
});
test('0-byte file is removed', async () => {
    const d = tmp();
    const f = path.join(d, 'a.mp3');
    fs.writeFileSync(f, '');
    const r = await cleanupEmptyAttempt(f, { runFfprobe: okProbe });
    assert.strictEqual(r.kept, false);
    assert.strictEqual(fs.existsSync(f), false);
    fs.rmSync(d, { recursive: true, force: true });
});
test('file without audio stream is removed', async () => {
    const d = tmp();
    const f = path.join(d, 'a.mp3');
    fs.writeFileSync(f, 'junk');
    const r = await cleanupEmptyAttempt(f, { runFfprobe: async () => JSON.stringify({ streams: [] }) });
    assert.strictEqual(r.reason, 'no-audio-stream');
    assert.strictEqual(fs.existsSync(f), false);
    fs.rmSync(d, { recursive: true, force: true });
});
test('undecodable file (ffprobe fails) is removed', async () => {
    const d = tmp();
    const f = path.join(d, 'a.mp3');
    fs.writeFileSync(f, 'junk');
    const r = await cleanupEmptyAttempt(f, { runFfprobe: async () => { throw new Error('Invalid data'); } });
    assert.strictEqual(r.reason, 'undecodable');
    assert.strictEqual(fs.existsSync(f), false);
    fs.rmSync(d, { recursive: true, force: true });
});
test('real audio file is kept', async () => {
    const d = tmp();
    const f = path.join(d, 'a.mp3');
    fs.writeFileSync(f, 'audio');
    const r = await cleanupEmptyAttempt(f, { runFfprobe: okProbe });
    assert.deepStrictEqual(r, { kept: true, reason: 'ok' });
    assert.strictEqual(fs.existsSync(f), true);
    fs.rmSync(d, { recursive: true, force: true });
});
test('ffprobe missing (ENOENT) keeps the file', async () => {
    const d = tmp();
    const f = path.join(d, 'a.mp3');
    fs.writeFileSync(f, 'audio');
    const r = await cleanupEmptyAttempt(f, { runFfprobe: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
    assert.strictEqual(r.kept, true);
    assert.strictEqual(fs.existsSync(f), true);
    fs.rmSync(d, { recursive: true, force: true });
});
test('interrupted probe (timeout) keeps the file', async () => {
    const d = tmp();
    const f = path.join(d, 'a.mp4');
    fs.writeFileSync(f, 'video');
    // Same error shape as execFile gives on its timeout.
    const timeout = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null });
    const r = await cleanupEmptyAttempt(f, { runFfprobe: async () => { throw timeout; } });
    assert.deepStrictEqual(r, { kept: true, reason: 'probe-interrupted' });
    assert.strictEqual(fs.existsSync(f), true);
    fs.rmSync(d, { recursive: true, force: true });
});
test('execFile timeout really has the shape the check relies on', async () => {
    const d = tmp();
    const f = path.join(d, 'a.mp4');
    fs.writeFileSync(f, 'video');
    const runFfprobe = () => new Promise((resolve, reject) => {
        execFile(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeout: 100 }, (err, out) => (err ? reject(err) : resolve(out)));
    });
    const r = await cleanupEmptyAttempt(f, { runFfprobe });
    assert.strictEqual(r.reason, 'probe-interrupted');
    assert.strictEqual(fs.existsSync(f), true);
    fs.rmSync(d, { recursive: true, force: true });
});
test('large files are probed one at a time, also after a failure; small files do not wait', async () => {
    const d = tmp();
    const files = ['a', 'b', 'c'].map((n) => path.join(d, `${n}.mp4`));
    files.forEach((f) => fs.writeFileSync(f, 'large-video'));
    const small = path.join(d, 'small.mp3');
    fs.writeFileSync(small, 'x');
    let active = 0;
    let maxActive = 0;
    let finished = 0;
    const slowProbe = async (args) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => { setTimeout(r, 30); });
        active -= 1;
        finished += 1;
        if (args.at(-1) === files[0]) {
            throw new Error('Invalid data');
        }
        return okProbe();
    };
    const large = files.map((f) => cleanupEmptyAttempt(f, { runFfprobe: slowProbe, largeFileBytes: 5 }));
    const s = await cleanupEmptyAttempt(small, { runFfprobe: okProbe, largeFileBytes: 5 });
    assert.strictEqual(s.reason, 'ok');
    assert.strictEqual(finished, 0);
    const res = await Promise.all(large);
    assert.deepStrictEqual(res.map((r) => r.reason), ['undecodable', 'ok', 'ok']);
    assert.strictEqual(maxActive, 1);
    fs.rmSync(d, { recursive: true, force: true });
});
