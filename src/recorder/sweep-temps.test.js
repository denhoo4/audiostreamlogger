const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { sweepStaleTemps } = require('./sweep-temps');
const { LIVE_DIR } = require('./live-preview');

function tmpAudioBase() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-temps-'));
}

// Build a realistic stream folder tree with BOTH temp kinds plus the real
// files the sweep must NEVER touch.
function seedFolder(audioBase, folder) {
    const folderDir = path.join(audioBase, folder);
    const liveDirPath = path.join(folderDir, LIVE_DIR);
    const inprog = path.join(folderDir, '.inprogress', '2026-10-23-13');
    fs.mkdirSync(liveDirPath, { recursive: true });
    fs.mkdirSync(inprog, { recursive: true });

    // Temps that MUST be removed.
    const finalizeTemp = path.join(folderDir, '.finalize.123.456.mp3');
    const liveTmp = path.join(liveDirPath, '.live-tmp.123.456.mp3');
    fs.writeFileSync(finalizeTemp, 'half');
    fs.writeFileSync(liveTmp, 'half');

    // Real files that MUST survive.
    const primary = path.join(folderDir, `${folder}-2026-10-23-13.mp3`);
    const preview = path.join(liveDirPath, '2026-10-23-13.mp3');
    const fragment = path.join(inprog, '0-0.mp3');
    fs.writeFileSync(primary, 'real');
    fs.writeFileSync(preview, 'real');
    fs.writeFileSync(fragment, 'real');

    return { folderDir, liveDirPath, finalizeTemp, liveTmp, primary, preview, fragment };
}

test('sweepStaleTemps removes BOTH .finalize.* and .live-tmp.* and keeps real files', () => {
    const audioBase = tmpAudioBase();
    try {
        const p = seedFolder(audioBase, 'radio1');
        const removed = sweepStaleTemps(audioBase, [{ folder: 'radio1' }], { fs, path, log: { info() {}, error() {} } });

        assert.strictEqual(removed, 2, 'exactly the two temps are removed');
        assert.ok(!fs.existsSync(p.finalizeTemp), '.finalize.* must be gone');
        assert.ok(!fs.existsSync(p.liveTmp), '.live-tmp.* must be gone');

        // Real files untouched.
        assert.ok(fs.existsSync(p.primary), 'canonical primary must survive');
        assert.ok(fs.existsSync(p.preview), 'real .live preview must survive');
        assert.ok(fs.existsSync(p.fragment), 'real .inprogress fragment must survive');
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('sweepStaleTemps handles a folder with no .live dir (only .finalize.*)', () => {
    const audioBase = tmpAudioBase();
    try {
        const folderDir = path.join(audioBase, 'radio1');
        fs.mkdirSync(folderDir, { recursive: true });
        const finalizeTemp = path.join(folderDir, '.finalize.1.2.aac');
        fs.writeFileSync(finalizeTemp, 'half');

        const removed = sweepStaleTemps(audioBase, [{ folder: 'radio1' }], { fs, path, log: { info() {}, error() {} } });
        assert.strictEqual(removed, 1);
        assert.ok(!fs.existsSync(finalizeTemp));
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('sweepStaleTemps skips folders failing the containment/validity guards', () => {
    const audioBase = tmpAudioBase();
    try {
        const p = seedFolder(audioBase, 'radio1');
        // Reject every folder — nothing should be touched.
        const removed = sweepStaleTemps(audioBase, [{ folder: 'radio1' }], {
            fs,
            path,
            log: { info() {}, error() {} },
            isValidFolder: () => false,
            isContainedPath: () => false,
        });
        assert.strictEqual(removed, 0);
        assert.ok(fs.existsSync(p.finalizeTemp));
        assert.ok(fs.existsSync(p.liveTmp));
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('sweepStaleTemps returns 0 for a missing folder and never throws', () => {
    const audioBase = tmpAudioBase();
    try {
        const removed = sweepStaleTemps(audioBase, [{ folder: 'does-not-exist' }], { fs, path, log: { info() {}, error() {} } });
        assert.strictEqual(removed, 0);
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('sweepStaleTemps: non-array streams -> 0', () => {
    assert.strictEqual(sweepStaleTemps('/x', null, { fs, path, log: { info() {}, error() {} } }), 0);
});
