const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
