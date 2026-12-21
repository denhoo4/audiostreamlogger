const { test } = require('node:test');
const assert = require('node:assert');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../db/schema');
const { seedJobConfig } = require('../db/seed-jobconfig');

function oldDb() {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`
CREATE TABLE jobs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  type           TEXT    NOT NULL CHECK (type IN ('cleaner','peakfilegenerator')),
  trigger_source TEXT    NOT NULL CHECK (trigger_source IN ('manual','schedule')),
  status         TEXT    NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','running','done','failed','skipped')),
  output         TEXT    NOT NULL DEFAULT '',
  created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  started_at     TEXT,
  finished_at    TEXT
);
CREATE TABLE schedules (
  type        TEXT    PRIMARY KEY CHECK (type IN ('cleaner','peakfilegenerator')),
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  frequency   TEXT    NOT NULL DEFAULT 'hourly'
                CHECK (frequency IN ('hourly','daily','weekly')),
  minute      INTEGER NOT NULL DEFAULT 0  CHECK (minute BETWEEN 0 AND 59),
  hour        INTEGER NOT NULL DEFAULT 0  CHECK (hour BETWEEN 0 AND 23),
  day_of_week INTEGER NOT NULL DEFAULT 0  CHECK (day_of_week BETWEEN 0 AND 6),
  last_run_at TEXT
);`);
    db.exec(
        "INSERT INTO jobs (type, trigger_source, status, output) VALUES ('cleaner','manual','done','a'),('peakfilegenerator','schedule','failed','b'),('cleaner','schedule','done','c')"
    );
    db.exec('DELETE FROM jobs WHERE id = 3'); // seq stays at 3
    db.exec(
        "INSERT INTO schedules (type, enabled, frequency, minute, hour, last_run_at) VALUES ('cleaner',0,'hourly',42,0,'2026-01-01 00:00:00')"
    );
    return db;
}

test('migrates old jobs/schedules CHECK and keeps data + ids', () => {
    const db = oldDb();
    applySchema(db);
    seedJobConfig(db);

    for (const t of ['jobs', 'schedules']) {
        const { sql } = db
            .prepare("SELECT sql FROM sqlite_master WHERE name = ?")
            .get(t);
        assert.ok(sql.includes('reconcile') && sql.includes('videofinalize'), `${t} DDL has reconcile and videofinalize`);
    }
    const rec = db
        .prepare("SELECT * FROM schedules WHERE type = 'reconcile'")
        .get();
    assert.ok(rec);
    assert.strictEqual(rec.frequency, 'daily');
    assert.strictEqual(rec.hour, 3);
    assert.strictEqual(rec.minute, 30);

    const cleaner = db
        .prepare("SELECT * FROM schedules WHERE type = 'cleaner'")
        .get();
    assert.strictEqual(cleaner.enabled, 0);
    assert.strictEqual(cleaner.minute, 42);
    assert.strictEqual(cleaner.last_run_at, '2026-01-01 00:00:00');

    const jobs = db.prepare('SELECT id, output FROM jobs ORDER BY id').all();
    assert.deepStrictEqual(
        jobs.map((j) => [j.id, j.output]),
        [
            [1, 'a'],
            [2, 'b'],
        ]
    );
    const r = db
        .prepare(
            "INSERT INTO jobs (type, trigger_source) VALUES ('reconcile','manual')"
        )
        .run();
    assert.strictEqual(Number(r.lastInsertRowid), 4); // continues after old seq

    const idx = db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='jobs'")
        .all()
        .map((i) => i.name);
    assert.ok(idx.includes('idx_jobs_status_created'));
    assert.ok(idx.includes('idx_jobs_created'));
});

test('second applySchema is a no-op', () => {
    const db = oldDb();
    applySchema(db);
    const before = db
        .prepare("SELECT name, sql FROM sqlite_master ORDER BY name")
        .all();
    applySchema(db);
    const after = db
        .prepare("SELECT name, sql FROM sqlite_master ORDER BY name")
        .all();
    assert.deepStrictEqual(after, before);
    assert.strictEqual(
        db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n,
        2
    );
});
test('a DB that has reconcile but not videofinalize is rebuilt once, rows and ids kept', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
CREATE TABLE jobs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  type           TEXT    NOT NULL CHECK (type IN ('cleaner','peakfilegenerator','reconcile')),
  trigger_source TEXT    NOT NULL CHECK (trigger_source IN ('manual','schedule')),
  status         TEXT    NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','running','done','failed','skipped')),
  output         TEXT    NOT NULL DEFAULT '',
  created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  started_at     TEXT,
  finished_at    TEXT
);
CREATE TABLE schedules (
  type        TEXT    PRIMARY KEY CHECK (type IN ('cleaner','peakfilegenerator','reconcile')),
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  frequency   TEXT    NOT NULL DEFAULT 'hourly'
                CHECK (frequency IN ('hourly','daily','weekly')),
  minute      INTEGER NOT NULL DEFAULT 0  CHECK (minute BETWEEN 0 AND 59),
  hour        INTEGER NOT NULL DEFAULT 0  CHECK (hour BETWEEN 0 AND 23),
  day_of_week INTEGER NOT NULL DEFAULT 0  CHECK (day_of_week BETWEEN 0 AND 6),
  last_run_at TEXT
);
INSERT INTO jobs (type, trigger_source, status, output) VALUES ('reconcile','manual','done','x'),('cleaner','schedule','done','y');
INSERT INTO schedules (type, minute) VALUES ('reconcile', 33);`);
    applySchema(db);
    seedJobConfig(db);
    assert.deepStrictEqual(
        db.prepare('SELECT id, type, output FROM jobs ORDER BY id').all().map((j) => ({ ...j })),
        [
            { id: 1, type: 'reconcile', output: 'x' },
            { id: 2, type: 'cleaner', output: 'y' },
        ]
    );
    assert.strictEqual(db.prepare("SELECT minute FROM schedules WHERE type='reconcile'").get().minute, 33);
    assert.strictEqual(db.prepare("SELECT minute FROM schedules WHERE type='videofinalize'").get().minute, 6);
    db.exec("INSERT INTO jobs (type, trigger_source) VALUES ('videofinalize','manual')");
    const before = db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all();
    applySchema(db);
    assert.deepStrictEqual(db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all(), before);
});
