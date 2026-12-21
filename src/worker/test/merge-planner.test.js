const { test } = require('node:test');
const assert = require('node:assert');
const { planMerges, decideMerge } = require('../handlers/merge-parts');

// "now" = 2020-01-01 10:30 local; the current hour stamp is 2020-01-01-10.
const NOW = new Date(2020, 0, 1, 10, 30, 0);
const OLD = NOW.getTime() - 10 * 60 * 1000;

const e = (name, mtimeMs = OLD, folder = 'radio1') => ({ folder, name, mtimeMs });

test('orders primary first then parts numerically (part10 after part2)', () => {
    const plans = planMerges(
        [
            e('radio1-2020-01-01-08.part10.mp3'),
            e('radio1-2020-01-01-08.part2.mp3'),
            e('radio1-2020-01-01-08.mp3'),
            e('radio1-2020-01-01-08.part3.mp3'),
        ],
        NOW
    );
    assert.strictEqual(plans.length, 1);
    assert.deepStrictEqual(plans[0].files, [
        'radio1-2020-01-01-08.mp3',
        'radio1-2020-01-01-08.part2.mp3',
        'radio1-2020-01-01-08.part3.mp3',
        'radio1-2020-01-01-08.part10.mp3',
    ]);
});

test('never plans the current hour', () => {
    const plans = planMerges(
        [e('radio1-2020-01-01-10.mp3'), e('radio1-2020-01-01-10.part2.mp3')],
        NOW
    );
    assert.deepStrictEqual(plans, []);
});

test('TEST_TREAT_HOURS_CLOSED=1 plans the current hour (test-only knob)', () => {
    process.env.TEST_TREAT_HOURS_CLOSED = '1';
    try {
        const plans = planMerges(
            [e('radio1-2020-01-01-10.mp3'), e('radio1-2020-01-01-10.part2.mp3')],
            NOW
        );
        assert.strictEqual(plans.length, 1);
    } finally {
        delete process.env.TEST_TREAT_HOURS_CLOSED;
    }
});
test('waits until every file is at least 2 minutes old', () => {
    const fresh = NOW.getTime() - 30 * 1000;
    const plans = planMerges(
        [e('radio1-2020-01-01-08.mp3'), e('radio1-2020-01-01-08.part2.mp3', fresh)],
        NOW
    );
    assert.deepStrictEqual(plans, []);
});

test('an hour without parts is not planned', () => {
    assert.deepStrictEqual(planMerges([e('radio1-2020-01-01-08.mp3')], NOW), []);
});

test('hours and folders are grouped separately and carry the stream row', () => {
    const streams = { radio1: { folder: 'radio1', codec: 'aac' } };
    const plans = planMerges(
        [
            e('radio1-2020-01-01-07.mp3'),
            e('radio1-2020-01-01-07.part2.mp3'),
            e('radio1-2020-01-01-08.part2.aac'),
            e('other-2020-01-01-07.mp3', OLD, 'other'),
            e('other-2020-01-01-07.part2.mp3', OLD, 'other'),
            e('.merge-tmp-2020-01-01-06.mp3'),
            e('notes.txt'),
        ],
        NOW,
        streams
    );
    assert.deepStrictEqual(
        plans.map((p) => `${p.folder}:${p.stamp}`),
        ['other:2020-01-01-07', 'radio1:2020-01-01-07', 'radio1:2020-01-01-08']
    );
    assert.strictEqual(plans[1].stream, streams.radio1);
    assert.strictEqual(plans[0].stream, null);
});

const P = (over = {}) => ({ codec: 'mp3', sampleRate: 44100, channels: 2, sampleFmt: 'fltp', ...over });

test('identical codec parameters are stream-copied', () => {
    assert.deepStrictEqual(decideMerge([P(), P(), P()], { codec: 'aac' }), {
        mode: 'copy',
        ext: 'mp3',
    });
});

test('a different codec re-encodes with the stream codec from the DB (ext follows)', () => {
    const d = decideMerge([P(), P({ codec: 'aac' })], { codec: 'opus', bitrate_kbps: 128 });
    assert.strictEqual(d.mode, 'encode');
    assert.strictEqual(d.ext, 'opus');
    assert.strictEqual(d.enc.bitrate_kbps, 128);
    assert.strictEqual(d.fallback, false);
});

test('a different sample rate or channel count also re-encodes', () => {
    assert.strictEqual(decideMerge([P(), P({ sampleRate: 48000 })], { codec: 'mp3' }).mode, 'encode');
    assert.strictEqual(decideMerge([P(), P({ channels: 1 })], { codec: 'mp3' }).mode, 'encode');
});

test('mixed codecs with no stream row fall back to the first part\'s codec', () => {
    const d = decideMerge([P({ codec: 'aac' }), P()], null);
    assert.strictEqual(d.mode, 'encode');
    assert.strictEqual(d.ext, 'aac');
    assert.strictEqual(d.fallback, true);
});

test('an unsupported codec is never stream-copied', () => {
    const d = decideMerge([P({ codec: 'vorbis' }), P({ codec: 'vorbis' })], { codec: 'mp3' });
    assert.strictEqual(d.mode, 'encode');
    assert.strictEqual(d.ext, 'mp3');
});

test('planMerges: with a recording overlap the previous hour is not merged until its file is done', () => {
    const { planMerges: plan } = require('../handlers/merge-parts');
    const entries = [
        { folder: 'a', name: 'a-2020-01-01-08.aac', mtimeMs: 0 },
        { folder: 'a', name: 'a-2020-01-01-08.part2.aac', mtimeMs: 0 },
    ];
    assert.strictEqual(plan(entries, new Date(2020, 0, 1, 9, 2, 0), {}, 180).length, 0);
    assert.strictEqual(plan(entries, new Date(2020, 0, 1, 9, 3, 0), {}, 180).length, 1);
    assert.strictEqual(plan(entries, new Date(2020, 0, 1, 9, 2, 0), {}, 0).length, 1);
});
