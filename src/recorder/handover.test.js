const test = require('node:test');
const assert = require('node:assert');
const { DatabaseSync } = require('node:sqlite');
const { createHandover, KEY, STALE_MS, UNKNOWN_MS } = require('./handover');
const { selfCheck } = require('./self-check');

const HOUR = 3600 * 1000;

// Two recorders on one database and one clock, ten minutes before the hour.
function setup({ offer = true } = {}) {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT)');
    const clock = { t: HOUR - 10 * 60 * 1000 };
    const errors = [];
    const make = (me, getDb = () => db) => createHandover({
        getDb, me, now: () => clock.t, log: { error: (...a) => errors.push(a.join(' ')) },
    });
    const put = (row) => db.prepare('INSERT OR REPLACE INTO app_config VALUES (?, ?)').run(KEY, JSON.stringify(row));
    const row = () => {
        const r = db.prepare('SELECT value FROM app_config WHERE key = ?').get(KEY);
        return r && JSON.parse(r.value);
    };
    if (offer) put({ at: HOUR, from: 'old', to: null, beats: {} });
    // Both give a sign of life every 5 seconds until <t>, unless named in `except`.
    const run = (recorders, until) => {
        for (; clock.t < until; clock.t += 5000) recorders.forEach((r) => r.sync());
        clock.t = until;
    };
    return { db, clock, errors, make, put, row, run };
}

test('one recorder without a handover always records', () => {
    const { make, row } = setup({ offer: false });
    const only = make('only');
    only.sync();
    assert.equal(only.mine(), true);
    assert.equal(row(), undefined);
});

test('exactly one of the two records, and it changes on the hour', () => {
    const { make, clock, run } = setup();
    const old = make('old');
    old.sync();
    const next = make('new');
    next.sync();
    run([old, next], HOUR - 1);
    assert.deepEqual([old.mine(), next.mine()], [true, false]);
    // Without another look at the database.
    clock.t = HOUR;
    assert.deepEqual([old.mine(), next.mine()], [false, true]);
    run([old, next], HOUR + 10 * 60 * 1000);
    assert.deepEqual([old.mine(), next.mine()], [false, true]);
});

test('the old recorder goes on when the new one never gets ready', () => {
    const { make, run, row } = setup();
    const old = make('old');
    old.sync();
    const next = make('new');
    for (let i = 0; i < 3; i++) next.sync({ ready: false });
    run([old], HOUR + 60 * 1000);
    assert.equal(old.mine(), true);
    assert.equal(row().to, null);
});

test('the old recorder goes on when the new one is gone before the hour', () => {
    const { make, run } = setup();
    const old = make('old');
    const next = make('new');
    old.sync();
    run([old, next], HOUR - 5 * 60 * 1000);
    run([old], HOUR);
    old.sync();
    assert.equal(old.mine(), true);
});

test('the old recorder takes over again when the new one dies after the hour', () => {
    const { make, run } = setup();
    const old = make('old');
    const next = make('new');
    old.sync();
    run([old, next], HOUR + 20 * 1000);
    run([old], HOUR + 20 * 1000 + STALE_MS + 5000);
    assert.equal(old.mine(), true);
    // It comes back: it must not record next to the old one.
    next.sync();
    assert.equal(next.mine(), false);
});

test('removing the handover gives the hour back to the old recorder', () => {
    const { db, make, run } = setup();
    const old = make('old');
    const next = make('new');
    old.sync();
    run([old, next], HOUR + 60 * 1000);
    assert.equal(old.mine(), false);
    db.exec('DELETE FROM app_config');
    old.sync();
    assert.equal(old.mine(), true);
});

test('the new recorder starts early when the old one stops before the hour', () => {
    const { make, run, clock } = setup();
    const old = make('old');
    const next = make('new');
    old.sync();
    run([old, next], HOUR - 5 * 60 * 1000);
    old.leave();
    next.sync();
    assert.equal(next.mine(), true);
    clock.t += 5000;
    old.sync();
    assert.equal(old.mine(), false);
});

test('a container made later is not held up by a handover that was left behind', () => {
    const { make, put, clock } = setup();
    clock.t = 5 * HOUR;
    put({ at: HOUR, from: 'old', to: 'new', beats: { old: { t: HOUR, n: 0 }, new: { t: HOUR, n: 3 } } });
    const later = make('later');
    later.sync();
    assert.equal(later.mine(), true);
});

test('a database error keeps the last known state and is logged once', () => {
    const { db, make, run, errors } = setup();
    let broken = false;
    const next = make('new', () => {
        if (broken) throw new Error('database is locked');
        return db;
    });
    const old = make('old');
    old.sync();
    run([old, next], HOUR - 60 * 1000);
    broken = true;
    next.sync();
    next.sync();
    assert.equal(next.mine(), false);
    assert.equal(errors.length, 1);
});

test('a recorder that never saw the database waits a minute and then records', () => {
    const { make, clock } = setup();
    const next = make('new', () => { throw new Error('unable to open database file'); });
    next.sync();
    assert.equal(next.mine(), false);
    clock.t += UNKNOWN_MS;
    assert.equal(next.mine(), true);
});

test('the self check fails without ffmpeg or without a writable directory', async () => {
    await selfCheck([__dirname], async () => {});
    await assert.rejects(selfCheck([__dirname], async (c) => { if (c === 'ffmpeg') throw new Error('ENOENT'); }));
    await assert.rejects(selfCheck(['/does/not/exist'], async () => {}));
});
