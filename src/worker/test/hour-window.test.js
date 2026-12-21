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
