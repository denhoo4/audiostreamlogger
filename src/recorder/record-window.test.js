const test = require('node:test');
const assert = require('node:assert');
const { parseRecordMinutes, overlapSeconds, tailDeadlineMs, isTailExpired } = require('./record-window');

test('parseRecordMinutes: default 63 when unset or empty', () => {
    assert.strictEqual(parseRecordMinutes({}), 63);
    assert.strictEqual(parseRecordMinutes({ RECORD_MINUTES: '' }), 63);
});
test('parseRecordMinutes: valid values pass through', () => {
    assert.strictEqual(parseRecordMinutes({ RECORD_MINUTES: '60' }), 60);
    assert.strictEqual(parseRecordMinutes({ RECORD_MINUTES: '65' }), 65);
    assert.strictEqual(parseRecordMinutes({ RECORD_MINUTES: '70' }), 70);
});
test('parseRecordMinutes: invalid values fall back to 63', () => {
    for (const v of ['59', '71', 'abc', '62.5', '-3', '0']) {
        assert.strictEqual(parseRecordMinutes({ RECORD_MINUTES: v }), 63, v);
    }
});
test('overlapSeconds: 63 -> 180, 60 -> 0', () => {
    assert.strictEqual(overlapSeconds({}), 180);
    assert.strictEqual(overlapSeconds({ RECORD_MINUTES: '60' }), 0);
});
test('tailDeadlineMs: hour end plus overlap, local time', () => {
    const d = tailDeadlineMs('2026-10-23-14', 180);
    assert.strictEqual(d, new Date(2026, 9, 23, 15, 3, 0).getTime());
});
test('tailDeadlineMs: hour 23 rolls into the next day; bad stamp is NaN', () => {
    assert.strictEqual(tailDeadlineMs('2026-12-31-23', 0), new Date(2027, 0, 1, 0, 0, 0).getTime());
    assert.ok(Number.isNaN(tailDeadlineMs('garbage', 180)));
});
test('tailDeadlineMs: follows local time across DST days (23 h / 25 h)', () => {
    // Whatever the host TZ, the deadline must equal the local-time construction.
    for (const [y, m, d] of [[2026, 2, 29], [2026, 9, 25]]) {
        const stamp = `${y}-${String(m + 1).padStart(2, '0')}-${d}-01`;
        assert.strictEqual(tailDeadlineMs(stamp, 180), new Date(y, m, d, 2, 3, 0).getTime());
    }
});
test('isTailExpired: false inside overlap+grace, true after', () => {
    const entry = { stamp: '2026-10-23-14' };
    const end = new Date(2026, 9, 23, 15, 3, 0).getTime();
    assert.strictEqual(isTailExpired(entry, end + 29000, 180), false);
    assert.strictEqual(isTailExpired(entry, end + 30000, 180), true);
});
test('isTailExpired: missing entry or stamp is never expired', () => {
    assert.strictEqual(isTailExpired(undefined, Date.now(), 180), false);
    assert.strictEqual(isTailExpired({}, Date.now(), 180), false);
});
