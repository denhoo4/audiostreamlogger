const { test } = require('node:test');
const assert = require('node:assert');
const { evaluate } = require('../notify/evaluate');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const HOUR_START = Date.UTC(2026, 9, 23, 12, 0, 0);
const ALL_ON = {
    stream_down: true,
    source_failing: true,
    hour_missing: true,
    disk_high: true,
    job_failed: true,
    recorder_stale: true,
};

function base(over = {}) {
    return {
        nowMs: HOUR_START + 30 * MIN,
        events: ALL_ON,
        streams: [{ folder: 'a', name: 'Alpha', createdAtMs: HOUR_START - 5 * HOUR }],
        lastActivityMs: { a: HOUR_START + 29 * MIN },
        hourStartMs: HOUR_START,
        prev: null,
        disk: { pct: 50 },
        failedJobs: [],
        heartbeatMs: null,
        incidents: new Map(),
        ...over,
    };
}

test('a recording stream raises nothing', () => {
    assert.deepStrictEqual(evaluate(base()), []);
});

test('stream down for >10 min opens once; repeated ticks stay quiet; recovery resolves once', () => {
    const down = base({ lastActivityMs: { a: HOUR_START + 10 * MIN } }); // 20 min stale
    const first = evaluate(down);
    assert.deepStrictEqual(first.map((a) => [a.op, a.kind, a.key]), [['open', 'stream_down', 'stream_down:a']]);
    const incidents = new Map([['stream_down:a', { kind: 'stream_down', resolved_at: null }]]);
    assert.deepStrictEqual(evaluate({ ...down, incidents }), []);
    const back = evaluate({ ...down, incidents, lastActivityMs: { a: HOUR_START + 29.5 * MIN } });
    assert.deepStrictEqual(back.map((a) => [a.op, a.kind]), [['resolve', 'stream_down']]);
});

test('stream down: 9 minutes is not yet an incident and hysteresis holds between 2 and 10 min', () => {
    assert.deepStrictEqual(evaluate(base({ lastActivityMs: { a: HOUR_START + 21 * MIN } })), []);
    const incidents = new Map([['stream_down:a', { kind: 'stream_down', resolved_at: null }]]);
    assert.deepStrictEqual(evaluate(base({ incidents, lastActivityMs: { a: HOUR_START + 24 * MIN } })), []);
});

test('activity is floored at the hour start so a fresh hour is not instantly "down"', () => {
    const s = base({ nowMs: HOUR_START + 5 * MIN, lastActivityMs: { a: null } });
    assert.deepStrictEqual(evaluate(s), []);
});

test('a stream without any file in the hour opens after 10 minutes', () => {
    const s = base({ nowMs: HOUR_START + 11 * MIN, lastActivityMs: { a: null } });
    assert.strictEqual(evaluate(s).length, 1);
});

test('stream_down is suppressed while the recorder itself is stale', () => {
    const s = base({
        lastActivityMs: { a: null },
        heartbeatMs: HOUR_START + 30 * MIN - 6 * MIN,
    });
    const kinds = evaluate(s).map((a) => a.kind);
    assert.deepStrictEqual(kinds, ['recorder_stale']);
});

test('recorder stale opens once (>5 min) and resolves when the heartbeat is fresh; unknown heartbeat is ignored', () => {
    const stale = base({ heartbeatMs: HOUR_START + 30 * MIN - 6 * MIN, lastActivityMs: { a: HOUR_START + 29 * MIN } });
    assert.deepStrictEqual(evaluate(stale).map((a) => a.op), ['open']);
    const incidents = new Map([['recorder_stale', { kind: 'recorder_stale', resolved_at: null }]]);
    assert.deepStrictEqual(evaluate({ ...stale, incidents }), []);
    assert.deepStrictEqual(
        evaluate({ ...stale, incidents, heartbeatMs: HOUR_START + 30 * MIN - MIN }).map((a) => a.op),
        ['resolve']
    );
    assert.deepStrictEqual(evaluate(base({ heartbeatMs: null })), []);
});

test('missing previous hour is one-shot per stream+hour; present hours and brand-new streams are skipped', () => {
    const prev = { date: '2026-10-23', hour: '11', startMs: HOUR_START - HOUR, present: new Set() };
    const acts = evaluate(base({ prev }));
    assert.deepStrictEqual(acts.map((a) => a.key), ['hour_missing:a:2026-10-23-11']);
    const incidents = new Map([[acts[0].key, { kind: 'hour_missing', resolved_at: 'x' }]]);
    assert.deepStrictEqual(evaluate(base({ prev, incidents })), []);
    assert.deepStrictEqual(evaluate(base({ prev: { ...prev, present: new Set(['a']) } })), []);
    const fresh = base({ prev, streams: [{ folder: 'a', name: 'Alpha', createdAtMs: HOUR_START - 30 * MIN }] });
    assert.deepStrictEqual(evaluate(fresh), []);
});

test('disk opens at 85 %, holds until below 80 %, then resolves', () => {
    assert.deepStrictEqual(evaluate(base({ disk: { pct: 84 } })), []);
    assert.deepStrictEqual(evaluate(base({ disk: { pct: 87 } })).map((a) => [a.op, a.pct]), [['open', 87]]);
    const incidents = new Map([['disk_high', { kind: 'disk_high', resolved_at: null }]]);
    assert.deepStrictEqual(evaluate(base({ disk: { pct: 82 }, incidents })), []);
    assert.deepStrictEqual(evaluate(base({ disk: { pct: 79 }, incidents })).map((a) => a.op), ['resolve']);
});

test('failed jobs alert once per job id', () => {
    const failedJobs = [{ id: 7, type: 'cleaner', output: 'boom' }];
    const acts = evaluate(base({ failedJobs }));
    assert.deepStrictEqual(acts.map((a) => a.key), ['job_failed:7']);
    const incidents = new Map([['job_failed:7', { kind: 'job_failed', resolved_at: 'x' }]]);
    assert.deepStrictEqual(evaluate(base({ failedJobs, incidents })), []);
});

test('disabled events never open, and their open incidents close silently', () => {
    const incidents = new Map([['disk_high', { kind: 'disk_high', resolved_at: null }]]);
    const events = { ...ALL_ON, disk_high: false, stream_down: false };
    const acts = evaluate(base({ events, incidents, disk: { pct: 99 }, lastActivityMs: { a: null } }));
    assert.deepStrictEqual(acts.map((a) => [a.op, a.kind, Boolean(a.silent)]), [['resolve', 'disk_high', true]]);
});

test('open incident of a deleted stream closes silently', () => {
    const incidents = new Map([['stream_down:gone', { kind: 'stream_down', resolved_at: null }]]);
    const acts = evaluate(base({ incidents }));
    assert.deepStrictEqual(acts.map((a) => [a.op, a.key, Boolean(a.silent)]), [['resolve', 'stream_down:gone', true]]);
});

test('source_failing opens once at 3 failures, stays quiet, resolves at 0', () => {
    const st = (failures) => [{ folder: 'a', name: 'Alpha', createdAtMs: HOUR_START - 5 * HOUR, failures, lastError: 'no stream found on page' }];
    assert.deepStrictEqual(evaluate(base({ streams: st(2) })), []);
    const opened = evaluate(base({ streams: st(3) }));
    assert.deepStrictEqual(opened.map((a) => [a.op, a.kind, a.key, a.failures, a.reason]), [['open', 'source_failing', 'source_failing:a', 3, 'no stream found on page']]);
    const incidents = new Map([['source_failing:a', { kind: 'source_failing', resolved_at: null }]]);
    assert.deepStrictEqual(evaluate(base({ streams: st(7), incidents })), []);
    assert.deepStrictEqual(evaluate(base({ streams: st(1), incidents })), []);
    assert.deepStrictEqual(evaluate(base({ streams: st(0), incidents })).map((a) => [a.op, a.kind]), [['resolve', 'source_failing']]);
});
test('source_failing closes silently when the event is off or the stream is gone', () => {
    const incidents = new Map([['source_failing:a', { kind: 'source_failing', resolved_at: null }]]);
    const off = evaluate(base({ events: { ...ALL_ON, source_failing: false }, incidents }));
    assert.deepStrictEqual(off.map((a) => [a.op, a.silent]), [['resolve', true]]);
    const gone = evaluate(base({ streams: [], incidents }));
    assert.deepStrictEqual(gone.map((a) => [a.op, a.silent]), [['resolve', true]]);
});

test('one problem, one alert: a failing source is not also down, and its hours are not also missing', () => {
    const streams = [{ folder: 'a', name: 'Alpha', createdAtMs: HOUR_START - 5 * HOUR, failures: 4 }];
    const prev = { date: '2026-10-23', hour: '11', startMs: HOUR_START - HOUR, present: new Set() };
    const down = base({ streams, lastActivityMs: { a: null } });
    assert.deepStrictEqual(evaluate(down).map((a) => a.kind), ['source_failing']);
    const failing = new Map([['source_failing:a', { kind: 'source_failing', resolved_at: null }]]);
    assert.deepStrictEqual(evaluate({ ...down, prev, incidents: failing }), []);
    // Reported as down first: the failing source adds nothing new.
    const isDown = new Map([['stream_down:a', { kind: 'stream_down', resolved_at: null }]]);
    assert.deepStrictEqual(evaluate({ ...down, prev, incidents: isDown }), []);
    // The source event is off: the stream is reported as down.
    const off = evaluate({ ...down, events: { ...ALL_ON, source_failing: false } });
    assert.deepStrictEqual(off.map((a) => a.kind), ['stream_down']);
});
