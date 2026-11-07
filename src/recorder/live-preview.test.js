const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    writeLivePreview,
    liveDir,
    livePreviewName,
    includeOpenFragments,
    LIVE_DIR,
} = require('./live-preview');
const { inprogressDir, writeState } = require('./inprogress');

function tmpAudioBase() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'live-preview-'));
}

// A fixed "now" 30 minutes + 15 seconds into the hour -> elapsed = 1815s.
const NOW = new Date(2026, 9, 23, 14, 30, 15, 0); // 2026-10-23 14:30:15 local
const STAMP = '2026-10-23-14';
const ELAPSED = 30 * 60 + 15;

// --- pure name/path builders ------------------------------------------------

test('liveDir composes audio/<folder>/.live', () => {
    assert.strictEqual(liveDir('/app/audio', 'radio1'), path.join('/app/audio', 'radio1', LIVE_DIR));
    assert.strictEqual(LIVE_DIR, '.live');
});

test('livePreviewName is a bare <stamp>.<ext>, DISTINCT from the canonical primary', () => {
    const name = livePreviewName(STAMP, 'aac');
    assert.strictEqual(name, '2026-10-23-14.aac');
    // The canonical primary is `<folder>-<stamp>.<ext>`; the preview name must
    // never be able to equal it for any folder.
    assert.ok(!name.startsWith('radio1-'));
});

// --- writeLivePreview behaviour ---------------------------------------------

test('no sidecar -> no-op (no finalizeHour, no .live dir)', async () => {
    const audioBase = tmpAudioBase();
    try {
        let finalizeCalls = 0;
        const res = await writeLivePreview(audioBase, 'radio1', STAMP, { codec: 'mp3', ext: 'mp3' }, {
            readState: () => null,
            finalizeHour: async () => { finalizeCalls += 1; },
            now: NOW,
            log: { error() {} },
        });
        assert.strictEqual(res.written, false);
        assert.strictEqual(res.reason, 'no-sidecar');
        assert.strictEqual(finalizeCalls, 0);
        assert.ok(!fs.existsSync(liveDir(audioBase, 'radio1')));
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('empty fragments -> no-op', async () => {
    const audioBase = tmpAudioBase();
    try {
        let finalizeCalls = 0;
        const res = await writeLivePreview(audioBase, 'radio1', STAMP, { codec: 'mp3', ext: 'mp3' }, {
            readState: () => ({ folder: 'radio1', stamp: STAMP, ext: 'mp3', fragments: [] }),
            finalizeHour: async () => { finalizeCalls += 1; },
            now: NOW,
            log: { error() {} },
        });
        assert.strictEqual(res.written, false);
        assert.strictEqual(res.reason, 'no-sidecar');
        assert.strictEqual(finalizeCalls, 0);
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('2-fragment sidecar -> finalizeHour called with hourSeconds === elapsed and atomic temp+rename into .live/<stamp>.<ext>', async () => {
    const audioBase = tmpAudioBase();
    try {
        const state = {
            folder: 'radio1',
            stamp: STAMP,
            ext: 'mp3',
            copyEligible: false,
            fragments: [
                { file: '0-0.mp3', startOffset: 0, actualDuration: 900, status: 'closed' },
                { file: '900-1.mp3', startOffset: 900, actualDuration: 900, status: 'open' },
            ],
        };

        const finalizeArgs = [];
        let tmpSeenAtFinalize = null;
        const res = await writeLivePreview(audioBase, 'radio1', STAMP, { codec: 'mp3', ext: 'mp3' }, {
            readState: () => state,
            finalizeHour: async (workDir, outPath, enc, opts) => {
                finalizeArgs.push({ workDir, outPath, enc, opts });
                // Simulate ffmpeg producing the temp output so the rename works.
                tmpSeenAtFinalize = outPath;
                fs.writeFileSync(outPath, 'FAKE-AUDIO');
            },
            now: NOW,
            log: { error() {} },
        });

        assert.strictEqual(res.written, true);
        assert.strictEqual(finalizeArgs.length, 1);
        const call = finalizeArgs[0];
        // cwd is the current-hour .inprogress work dir so fragment paths resolve.
        assert.strictEqual(call.workDir, inprogressDir(audioBase, 'radio1', STAMP));
        // ELAPSED-length, NOT a 3600s pad.
        assert.strictEqual(call.opts.hourSeconds, ELAPSED);
        // The timeline covers exactly `elapsed` seconds (fragments + trailing
        // silence to the elapsed cursor), never 3600.
        const totalSegs = call.opts.segments.reduce((s, seg) => s + seg.durationSeconds, 0);
        assert.strictEqual(totalSegs, ELAPSED);

        // finalizeHour wrote to a TEMP name, not the final preview name.
        assert.ok(path.basename(tmpSeenAtFinalize).startsWith('.live-tmp.'));
        assert.notStrictEqual(path.basename(tmpSeenAtFinalize), livePreviewName(STAMP, 'mp3'));

        // After the atomic rename the stable preview exists and the temp is gone.
        const previewPath = path.join(liveDir(audioBase, 'radio1'), livePreviewName(STAMP, 'mp3'));
        assert.strictEqual(res.previewPath, previewPath);
        assert.ok(fs.existsSync(previewPath));
        assert.strictEqual(fs.readFileSync(previewPath, 'utf8'), 'FAKE-AUDIO');
        const leftovers = fs.readdirSync(liveDir(audioBase, 'radio1')).filter((n) => n.startsWith('.live-tmp.'));
        assert.deepStrictEqual(leftovers, []);
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('NEVER targets the canonical primary <folder>-<stamp>.<ext>', async () => {
    const audioBase = tmpAudioBase();
    try {
        const state = {
            folder: 'radio1',
            stamp: STAMP,
            ext: 'aac',
            fragments: [{ file: '0-0.aac', startOffset: 0, actualDuration: 1000, status: 'open' }],
        };
        const outPaths = [];
        await writeLivePreview(audioBase, 'radio1', STAMP, { codec: 'aac', ext: 'aac' }, {
            readState: () => state,
            finalizeHour: async (_workDir, outPath) => {
                outPaths.push(outPath);
                fs.writeFileSync(outPath, 'x');
            },
            now: NOW,
            log: { error() {} },
        });
        const canonicalPrimary = path.join(audioBase, 'radio1', 'radio1-' + STAMP + '.aac');
        // Neither the temp output nor the final preview is ever the canonical name,
        // and the canonical primary file is never created by the preview path.
        for (const p of outPaths) {
            assert.notStrictEqual(p, canonicalPrimary);
        }
        const previewPath = path.join(liveDir(audioBase, 'radio1'), livePreviewName(STAMP, 'aac'));
        assert.notStrictEqual(previewPath, canonicalPrimary);
        assert.ok(!fs.existsSync(canonicalPrimary));
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('a finalizeHour failure is swallowed (best-effort) and reported, no throw', async () => {
    const audioBase = tmpAudioBase();
    try {
        const state = {
            folder: 'radio1',
            stamp: STAMP,
            ext: 'mp3',
            fragments: [{ file: '0-0.mp3', startOffset: 0, actualDuration: 500, status: 'closed' }],
        };
        const errors = [];
        const res = await writeLivePreview(audioBase, 'radio1', STAMP, { codec: 'mp3', ext: 'mp3' }, {
            readState: () => state,
            finalizeHour: async () => { throw new Error('ffmpeg boom'); },
            now: NOW,
            log: { error: (...a) => errors.push(a.join(' ')) },
        });
        assert.strictEqual(res.written, false);
        assert.strictEqual(res.reason, 'error');
        assert.ok(errors.some((e) => e.includes('live preview failed')));
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('Defect 3a: a finalizeHour failure that created the temp leaves NO .live-tmp.* behind', async () => {
    const audioBase = tmpAudioBase();
    try {
        const state = {
            folder: 'radio1',
            stamp: STAMP,
            ext: 'mp3',
            fragments: [{ file: '0-0.mp3', startOffset: 0, actualDuration: 500, status: 'closed' }],
        };
        const res = await writeLivePreview(audioBase, 'radio1', STAMP, { codec: 'mp3', ext: 'mp3' }, {
            readState: () => state,
            // Simulate ffmpeg writing the half-finished temp THEN failing.
            finalizeHour: async (_workDir, outPath) => {
                fs.writeFileSync(outPath, 'HALF-WRITTEN');
                throw new Error('ffmpeg died mid-write');
            },
            now: NOW,
            log: { error() {} },
        });
        assert.strictEqual(res.written, false);
        assert.strictEqual(res.reason, 'error');
        // The half-written temp must be gone, and no stable preview published.
        const dir = liveDir(audioBase, 'radio1');
        const leftovers = fs.existsSync(dir)
            ? fs.readdirSync(dir).filter((n) => n.startsWith('.live-tmp.'))
            : [];
        assert.deepStrictEqual(leftovers, [], 'the failed temp must be removed');
        assert.ok(!fs.existsSync(path.join(dir, livePreviewName(STAMP, 'mp3'))));
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('live preview MEASURES-IN-PLACE-AND-INCLUDES a status:"open" fragment (not silence)', async () => {
    const audioBase = tmpAudioBase();
    try {
        // Lay down the open fragment file so includeOpenFragments' stat passes.
        const workDir = inprogressDir(audioBase, 'radio1', STAMP);
        fs.mkdirSync(workDir, { recursive: true });
        fs.writeFileSync(path.join(workDir, '0-0.mp3'), 'CLOSED-AUDIO');
        fs.writeFileSync(path.join(workDir, '900-1.mp3'), 'OPEN-AUDIO-STILL-GROWING');

        const state = {
            folder: 'radio1',
            stamp: STAMP,
            ext: 'mp3',
            fragments: [
                { file: '0-0.mp3', startOffset: 0, actualDuration: 900, status: 'closed' },
                // ffmpeg still appending — the preview must INCLUDE it, measured
                // in place to its current length, WITHOUT closing the sidecar.
                { file: '900-1.mp3', startOffset: 900, plannedDuration: 900, status: 'open' },
            ],
        };
        let segsSeen = null;
        // measure returns a realistic current encoded length for the open frag.
        const res = await writeLivePreview(audioBase, 'radio1', STAMP, { codec: 'mp3', ext: 'mp3' }, {
            readState: () => state,
            measure: (abs) => (abs.endsWith('900-1.mp3') ? 900 : null),
            finalizeHour: async (_workDir, outPath, _enc, opts) => {
                segsSeen = opts.segments;
                fs.writeFileSync(outPath, 'x');
            },
            now: NOW,
            log: { error() {} },
        });
        assert.strictEqual(res.written, true);
        // BOTH fragments now appear as fragment segments — the open one included.
        const fragFiles = segsSeen.filter((s) => s.kind === 'fragment').map((s) => s.file);
        assert.deepStrictEqual(fragFiles, ['0-0.mp3', '900-1.mp3']);
        // Timeline still spans exactly the elapsed window.
        const total = segsSeen.reduce((s, seg) => s + seg.durationSeconds, 0);
        assert.strictEqual(total, ELAPSED);
        // The on-disk/in-memory sidecar was NOT mutated: the open fragment is
        // still status:"open" afterward (only an in-memory clone was closed).
        assert.strictEqual(state.fragments[1].status, 'open');
        assert.strictEqual(state.fragments[1].actualDuration, undefined);
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('live preview EXCLUDES an unmeasurable open fragment (orphan fallback -> silence)', async () => {
    const audioBase = tmpAudioBase();
    try {
        const workDir = inprogressDir(audioBase, 'radio1', STAMP);
        fs.mkdirSync(workDir, { recursive: true });
        fs.writeFileSync(path.join(workDir, '0-0.mp3'), 'CLOSED-AUDIO');
        fs.writeFileSync(path.join(workDir, '900-1.mp3'), 'UNREADABLE');

        const state = {
            folder: 'radio1',
            stamp: STAMP,
            ext: 'mp3',
            fragments: [
                { file: '0-0.mp3', startOffset: 0, actualDuration: 900, status: 'closed' },
                { file: '900-1.mp3', startOffset: 900, plannedDuration: 900, status: 'open' },
            ],
        };
        let segsSeen = null;
        const res = await writeLivePreview(audioBase, 'radio1', STAMP, { codec: 'mp3', ext: 'mp3' }, {
            readState: () => state,
            // measure fails for the open fragment (returns null) -> left open.
            measure: () => null,
            finalizeHour: async (_workDir, outPath, _enc, opts) => {
                segsSeen = opts.segments;
                fs.writeFileSync(outPath, 'x');
            },
            now: NOW,
            log: { error() {} },
        });
        assert.strictEqual(res.written, true);
        const fragFiles = segsSeen.filter((s) => s.kind === 'fragment').map((s) => s.file);
        assert.deepStrictEqual(fragFiles, ['0-0.mp3']);
        const total = segsSeen.reduce((s, seg) => s + seg.durationSeconds, 0);
        assert.strictEqual(total, ELAPSED);
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('single-open-fragment healthy stream (real-data regression): open fragment is INCLUDED as real audio', async () => {
    const audioBase = tmpAudioBase();
    try {
        // Mirrors npo_radio_1's real state: ONE fragment, status:"open".
        const workDir = inprogressDir(audioBase, 'npo_radio_1', STAMP);
        fs.mkdirSync(workDir, { recursive: true });
        fs.writeFileSync(path.join(workDir, '181-0.mp3'), 'GROWING-REAL-AUDIO');

        const state = {
            folder: 'npo_radio_1',
            stamp: STAMP,
            ext: 'mp3',
            fragments: [
                { file: '181-0.mp3', startOffset: 181, plannedDuration: 3524, status: 'open' },
            ],
        };
        let segsSeen = null;
        const res = await writeLivePreview(audioBase, 'npo_radio_1', STAMP, { codec: 'mp3', ext: 'mp3' }, {
            readState: () => state,
            // realistic current encoded length of the growing fragment.
            measure: () => 2411,
            finalizeHour: async (_workDir, outPath, _enc, opts) => {
                segsSeen = opts.segments;
                fs.writeFileSync(outPath, 'x');
            },
            now: NOW,
            log: { error() {} },
        });
        assert.strictEqual(res.written, true);
        // The open fragment is INCLUDED (not silence-only).
        const fragFiles = segsSeen.filter((s) => s.kind === 'fragment').map((s) => s.file);
        assert.deepStrictEqual(fragFiles, ['181-0.mp3']);
        // Timeline spans exactly the elapsed window (leading silence 0..181,
        // the fragment, trailing silence to ELAPSED).
        const total = segsSeen.reduce((s, seg) => s + seg.durationSeconds, 0);
        assert.strictEqual(total, ELAPSED);
        // Input state left unmutated.
        assert.strictEqual(state.fragments[0].status, 'open');
        assert.strictEqual(state.fragments[0].actualDuration, undefined);
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('single-open-fragment, measure null -> all silence (orphan/unreadable fallback)', async () => {
    const audioBase = tmpAudioBase();
    try {
        const workDir = inprogressDir(audioBase, 'npo_radio_1', STAMP);
        fs.mkdirSync(workDir, { recursive: true });
        fs.writeFileSync(path.join(workDir, '181-0.mp3'), 'UNREADABLE');

        const state = {
            folder: 'npo_radio_1',
            stamp: STAMP,
            ext: 'mp3',
            fragments: [
                { file: '181-0.mp3', startOffset: 181, plannedDuration: 3524, status: 'open' },
            ],
        };
        let segsSeen = null;
        const res = await writeLivePreview(audioBase, 'npo_radio_1', STAMP, { codec: 'mp3', ext: 'mp3' }, {
            readState: () => state,
            measure: () => null,
            finalizeHour: async (_workDir, outPath, _enc, opts) => {
                segsSeen = opts.segments;
                fs.writeFileSync(outPath, 'x');
            },
            now: NOW,
            log: { error() {} },
        });
        assert.strictEqual(res.written, true);
        // No fragment included — the whole elapsed window is silence.
        const fragFiles = segsSeen.filter((s) => s.kind === 'fragment').map((s) => s.file);
        assert.deepStrictEqual(fragFiles, []);
        assert.ok(segsSeen.every((s) => s.kind === 'silence'));
        const total = segsSeen.reduce((s, seg) => s + seg.durationSeconds, 0);
        assert.strictEqual(total, ELAPSED);
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('includeOpenFragments does not mutate the input and skips zero-byte/missing open fragments', () => {
    const audioBase = tmpAudioBase();
    try {
        const workDir = inprogressDir(audioBase, 'radio1', STAMP);
        fs.mkdirSync(workDir, { recursive: true });
        fs.writeFileSync(path.join(workDir, 'good.mp3'), 'DATA');
        fs.writeFileSync(path.join(workDir, 'zero.mp3'), ''); // zero-byte

        const input = [
            { file: 'closed.mp3', startOffset: 0, actualDuration: 100, status: 'closed' },
            { file: 'good.mp3', startOffset: 100, plannedDuration: 900, status: 'open' },
            { file: 'zero.mp3', startOffset: 1000, plannedDuration: 900, status: 'open' },
            { file: 'missing.mp3', startOffset: 2000, plannedDuration: 900, status: 'open' },
        ];
        const frozenOpen = input[1];
        const out = includeOpenFragments(input, () => 555.5555, workDir, 'mp3', { fs });

        // Closed fragment passes through unchanged (same object reference).
        assert.strictEqual(out[0], input[0]);
        // Good open fragment -> a NEW closed clone with rounded actualDuration.
        assert.notStrictEqual(out[1], input[1]);
        assert.strictEqual(out[1].status, 'closed');
        assert.strictEqual(out[1].actualDuration, 555.556); // 3-decimal rounding
        // Zero-byte and missing open fragments pass through unchanged (open).
        assert.strictEqual(out[2], input[2]);
        assert.strictEqual(out[3], input[3]);
        // The input object was not mutated.
        assert.strictEqual(frozenOpen.status, 'open');
        assert.strictEqual(frozenOpen.actualDuration, undefined);
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});

test('uses a real on-disk sidecar via writeState + default readState', async () => {
    const audioBase = tmpAudioBase();
    try {
        const workDir = inprogressDir(audioBase, 'radio1', STAMP);
        fs.mkdirSync(workDir, { recursive: true });
        writeState(workDir, {
            folder: 'radio1',
            stamp: STAMP,
            ext: 'mp3',
            copyEligible: false,
            fragments: [{ file: '0-0.mp3', startOffset: 0, actualDuration: 600, status: 'open' }],
        });
        let called = false;
        const res = await writeLivePreview(audioBase, 'radio1', STAMP, { codec: 'mp3', ext: 'mp3' }, {
            // default readState reads the real sidecar we just wrote.
            finalizeHour: async (_workDir, outPath) => {
                called = true;
                fs.writeFileSync(outPath, 'x');
            },
            now: NOW,
            log: { error() {} },
        });
        assert.ok(called);
        assert.strictEqual(res.written, true);
    } finally {
        fs.rmSync(audioBase, { recursive: true, force: true });
    }
});
