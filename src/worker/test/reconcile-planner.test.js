/**
 * Worker copy of the shared two-way reconcile planner coverage (FEAT-002).
 *
 * src/worker/reconcile-planner.js is a byte-for-byte port of the api's
 * src/api/services/reconcile-planner.js, so these are the same pure cases as
 * src/api/test/reconcile-planner.test.js, importing the WORKER copy:
 *   - disk-only slot            -> inserts
 *   - db-only row               -> removes
 *   - db-only row guarded by    -> NOT removed  (current hour; a past-hour 'recording' row without a file is removed)
 *   - drifted status/count      -> updates
 *   - current-hour slot         -> never in updates
 *   - matching both sides       -> empty inserts/removes/updates (idempotent)
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { reconcilePlan } = require('../reconcile-planner');

function scanned(folder, date, hour, part) {
    return {
        folder,
        date,
        hour,
        part,
        file_path: `/audio/${folder}/${folder}-${date}-${hour}${
            part === 1 ? '' : `.part${part}`
        }.mp3`,
    };
}

function row(folder, date, hour, extra = {}) {
    return {
        stream_folder: folder,
        date,
        hour,
        status: 'complete',
        segment_count: 1,
        file_path: `/audio/${folder}/${folder}-${date}-${hour}.mp3`,
        ...extra,
    };
}

test('disk-only slot -> inserts', () => {
    const plan = reconcilePlan([], [scanned('radio1', '2026-10-23', '09', 1)]);
    assert.strictEqual(plan.inserts.length, 1);
    assert.strictEqual(plan.removes.length, 0);
    assert.strictEqual(plan.updates.length, 0);
    assert.deepStrictEqual(plan.inserts[0], {
        stream_folder: 'radio1',
        date: '2026-10-23',
        hour: '09',
        file_path: '/audio/radio1/radio1-2026-10-23-09.mp3',
        status: 'complete',
        segment_count: 1,
    });
});

test('db-only row -> removes (full-sync)', () => {
    const plan = reconcilePlan([row('radio1', '2026-10-23', '09')], []);
    assert.strictEqual(plan.inserts.length, 0);
    assert.strictEqual(plan.updates.length, 0);
    assert.deepStrictEqual(plan.removes, [
        { stream_folder: 'radio1', date: '2026-10-23', hour: '09' },
    ]);
});

test("db-only row that is the current-hour slot -> NOT removed", () => {
    const plan = reconcilePlan([row('radio1', '2026-10-23', '09')], [], {
        currentStamp: '2026-10-23-09',
    });
    assert.strictEqual(plan.removes.length, 0, 'current hour is guarded');
    assert.strictEqual(plan.inserts.length, 0);
    assert.strictEqual(plan.updates.length, 0);
});

test("db-only past-hour row with status 'recording' (no file) -> removed", () => {
    const plan = reconcilePlan(
        [row('radio1', '2026-10-23', '09', { status: 'recording' })],
        [],
        { currentStamp: '2026-10-23-10' }
    );
    assert.deepStrictEqual(plan.removes, [{ stream_folder: 'radio1', date: '2026-10-23', hour: '09' }]);
});
test("db-only current-hour row with status 'recording' (no file yet) -> kept", () => {
    const plan = reconcilePlan(
        [row('radio1', '2026-10-23', '09', { status: 'recording' })],
        [],
        { currentStamp: '2026-10-23-09' }
    );
    assert.strictEqual(plan.removes.length, 0);
});

test('segment_count drift on a folded legacy .partN hour -> update stays complete', () => {
    // DB thinks 'complete'/1; disk now has a primary + a legacy .part2. FEAT-004
    // folds a multi-part hour to ONE 'complete' slot (segment_count 2), never
    // 'partial'. Only segment_count drifts, so this is a complete->complete
    // update bumping the count.
    const existing = [row('radio1', '2026-10-23', '09')];
    const files = [
        scanned('radio1', '2026-10-23', '09', 1),
        scanned('radio1', '2026-10-23', '09', 2),
    ];
    const plan = reconcilePlan(existing, files);
    assert.strictEqual(plan.inserts.length, 0);
    assert.strictEqual(plan.removes.length, 0);
    assert.strictEqual(plan.updates.length, 1);
    assert.deepStrictEqual(plan.updates[0], {
        stream_folder: 'radio1',
        date: '2026-10-23',
        hour: '09',
        status: 'complete',
        segment_count: 2,
        file_path: '/audio/radio1/radio1-2026-10-23-09.mp3',
    });
});

test('a legacy multi-part hour with no DB row folds into one complete insert', () => {
    // Disk has a primary + a legacy .part2 for an hour with no row yet. It must
    // insert as a SINGLE 'complete' slot (segment_count 2), not 'partial'.
    const files = [
        scanned('radio1', '2026-10-23', '09', 1),
        scanned('radio1', '2026-10-23', '09', 2),
    ];
    const plan = reconcilePlan([], files);
    assert.strictEqual(plan.inserts.length, 1, 'one folded slot');
    assert.deepStrictEqual(plan.inserts[0], {
        stream_folder: 'radio1',
        date: '2026-10-23',
        hour: '09',
        file_path: '/audio/radio1/radio1-2026-10-23-09.mp3',
        status: 'complete',
        segment_count: 2,
    });
});

test('current-hour slot is never in updates even when drifted', () => {
    const existing = [row('radio1', '2026-10-23', '09')];
    const files = [
        scanned('radio1', '2026-10-23', '09', 1),
        scanned('radio1', '2026-10-23', '09', 2),
    ];
    const plan = reconcilePlan(existing, files, { currentStamp: '2026-10-23-09' });
    assert.strictEqual(plan.updates.length, 0, 'mid-write hour is never restatused');
    assert.strictEqual(plan.inserts.length, 0);
    assert.strictEqual(plan.removes.length, 0);
});

test("status 'recording' slot is never in updates when the current hour is unknown", () => {
    const existing = [row('radio1', '2026-10-23', '09', { status: 'recording' })];
    const files = [
        scanned('radio1', '2026-10-23', '09', 1),
        scanned('radio1', '2026-10-23', '09', 2),
    ];
    const plan = reconcilePlan(existing, files);
    assert.strictEqual(plan.updates.length, 0, "'recording' row is never restatused");
});

test("a stale 'recording' row with a file -> complete, but not during the overlap", () => {
    const existing = [
        row('radio1', '2026-12-31', '23', { status: 'recording' }),
        row('radio1', '2026-12-31', '22', { status: 'recording' }),
    ];
    const files = [scanned('radio1', '2026-12-31', '23', 1), scanned('radio1', '2026-12-31', '22', 1)];
    const plan = reconcilePlan(existing, files, { currentStamp: '2027-01-01-00' });
    assert.deepStrictEqual(plan.updates.map((u) => [u.hour, u.status]), [['22', 'complete']]);
    assert.strictEqual(plan.removes.length, 0);
});

test('matching both sides -> empty inserts/removes/updates (idempotent)', () => {
    const existing = [
        row('radio1', '2026-10-23', '09'),
        row('radio2', '2026-10-23', '00'),
    ];
    const files = [
        scanned('radio1', '2026-10-23', '09', 1),
        scanned('radio2', '2026-10-23', '00', 1),
    ];
    const plan = reconcilePlan(existing, files);
    assert.strictEqual(plan.inserts.length, 0);
    assert.strictEqual(plan.removes.length, 0);
    assert.strictEqual(plan.updates.length, 0);
});
