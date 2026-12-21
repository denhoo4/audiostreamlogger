const { test } = require('node:test');
const assert = require('node:assert');
const { parseWindow, isHourClosed } = require('../hour-window');

test('parseWindow: defaults 63/60', () => {
    assert.deepStrictEqual(parseWindow({}), { recordSeconds: 3780, keepSeconds: 3600, overlapSeconds: 180 });
});
test('parseWindow: RECORD_MINUTES=60 means no overlap', () => {
    assert.strictEqual(parseWindow({ RECORD_MINUTES: '60' }).overlapSeconds, 0);
});
test('parseWindow: invalid values fall back to the defaults', () => {
    for (const v of ['59', '71', 'x', '61.5']) {
        assert.strictEqual(parseWindow({ RECORD_MINUTES: v }).recordSeconds, 3780, v);
    }
    for (const v of ['0', '64', 'x']) {
        assert.strictEqual(parseWindow({ KEEP_MINUTES: v }).keepSeconds, 3600, v);
    }
});
test('parseWindow: KEEP_MINUTES may be lower than 60 but not above RECORD_MINUTES', () => {
    assert.strictEqual(parseWindow({ KEEP_MINUTES: '30' }).keepSeconds, 1800);
    assert.strictEqual(parseWindow({ RECORD_MINUTES: '65', KEEP_MINUTES: '65' }).keepSeconds, 3900);
});
test('isHourClosed with 63 min: false at H+1:02, true after H+1:04', () => {
    const stamp = '2026-10-23-14';
    assert.strictEqual(isHourClosed(stamp, new Date(2026, 9, 23, 15, 2, 0), 180), false);
    assert.strictEqual(isHourClosed(stamp, new Date(2026, 9, 23, 15, 3, 30), 180), false);
    assert.strictEqual(isHourClosed(stamp, new Date(2026, 9, 23, 15, 4, 1), 180), true);
});
test('isHourClosed without overlap: closed from the top of the next hour, no grace', () => {
    const stamp = '2026-10-23-14';
    assert.strictEqual(isHourClosed(stamp, new Date(2026, 9, 23, 14, 59, 59), 0), false);
    assert.strictEqual(isHourClosed(stamp, new Date(2026, 9, 23, 15, 0, 0), 0), true);
});
test('isHourClosed: unparsable stamp is never closed', () => {
    assert.strictEqual(isHourClosed('nope', new Date(), 180), false);
});

const { shouldKeepFull, nextStamp, treatHoursClosed } = require('../hour-window');

test('nextStamp: next local hour, rolls over the day and rejects bad stamps', () => {
    assert.strictEqual(nextStamp('2026-10-23-14'), '2026-10-23-15');
    assert.strictEqual(nextStamp('2026-10-23-23'), '2026-10-24-00');
    assert.strictEqual(nextStamp('2026-12-31-23'), '2027-01-01-00');
    assert.strictEqual(nextStamp('nope'), null);
});

test('shouldKeepFull: only when the next hour started and has no file', () => {
    const stamp = '2026-10-23-14';
    const at = (h, m = 0) => new Date(2026, 9, 23, h, m, 0);
    assert.strictEqual(shouldKeepFull({ stamp, now: at(15, 6), nextHourFileExists: false }), true);
    assert.strictEqual(shouldKeepFull({ stamp, now: at(15, 6), nextHourFileExists: true }), false);
    // the next hour has not started yet: the trim is not decided on a gap
    assert.strictEqual(shouldKeepFull({ stamp, now: at(14, 59), nextHourFileExists: false }), false);
    assert.strictEqual(shouldKeepFull({ stamp: 'bad', now: at(15), nextHourFileExists: false }), false);
});

test('isHourClosed: TEST_TREAT_HOURS_CLOSED is off by default and closes a current hour when set', () => {
    const now = new Date(2026, 9, 23, 14, 30, 0);
    assert.strictEqual(treatHoursClosed({}), false);
    assert.strictEqual(isHourClosed('2026-10-23-14', now, 180), false);
    process.env.TEST_TREAT_HOURS_CLOSED = '1';
    try {
        assert.strictEqual(isHourClosed('2026-10-23-14', now, 180), true);
        assert.strictEqual(isHourClosed('bad', now, 180), false);
    } finally {
        delete process.env.TEST_TREAT_HOURS_CLOSED;
    }
});
