const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bootCleanup } = require('./boot-cleanup');

function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-'));
    const audio = path.join(root, 'audio');
    fs.mkdirSync(path.join(audio, 'stubru', '.inprogress', '2026-10-23-14'), { recursive: true });
    fs.mkdirSync(path.join(audio, 'stubru', '.live'), { recursive: true });
    fs.writeFileSync(path.join(audio, 'stubru', '.live', 'x.mp3'), 'x');
    for (const n of [
        'stubru-2026-10-23-14.mp3', 'stubru-2026-10-23-14.part2.mp3',
        '.finalize.1.2.mp3', '.live-tmp.1.2.mp3',
    ]) {
        fs.writeFileSync(path.join(audio, 'stubru', n), 'x');
    }
    return { root, audio };
}

test('removes legacy dirs and temp files, keeps recordings and parts', () => {
    const { root, audio } = setup();
    const r = bootCleanup(audio, [{ folder: 'stubru' }]);
    assert.deepStrictEqual(r, { dirs: 2, files: 2 });
    assert.deepStrictEqual(fs.readdirSync(path.join(audio, 'stubru')).sort(), [
        'stubru-2026-10-23-14.mp3', 'stubru-2026-10-23-14.part2.mp3',
    ]);
    fs.rmSync(root, { recursive: true, force: true });
});
test('invalid folder names are ignored', () => {
    const { root, audio } = setup();
    assert.deepStrictEqual(bootCleanup(audio, [{ folder: '../x' }, { folder: 'Stubru' }, null]), { dirs: 0, files: 0 });
    assert.strictEqual(fs.existsSync(path.join(audio, 'stubru', '.inprogress')), true);
    fs.rmSync(root, { recursive: true, force: true });
});
test('symlinked stream folder pointing outside is not followed', () => {
    const { root, audio } = setup();
    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(outside, '.inprogress'), { recursive: true });
    fs.writeFileSync(path.join(outside, '.finalize.1.2.mp3'), 'x');
    fs.symlinkSync(outside, path.join(audio, 'evil'));
    bootCleanup(audio, [{ folder: 'evil' }]);
    assert.strictEqual(fs.existsSync(path.join(outside, '.inprogress')), true);
    assert.strictEqual(fs.existsSync(path.join(outside, '.finalize.1.2.mp3')), true);
    fs.rmSync(root, { recursive: true, force: true });
});
test('symlinked .inprogress is unlinked without touching its target', () => {
    const { root, audio } = setup();
    const target = path.join(root, 'target');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'x');
    fs.rmSync(path.join(audio, 'stubru', '.inprogress'), { recursive: true });
    fs.symlinkSync(target, path.join(audio, 'stubru', '.inprogress'));
    bootCleanup(audio, [{ folder: 'stubru' }]);
    assert.strictEqual(fs.existsSync(path.join(target, 'keep.txt')), true);
    assert.strictEqual(fs.existsSync(path.join(audio, 'stubru', '.inprogress')), false);
    fs.rmSync(root, { recursive: true, force: true });
});
