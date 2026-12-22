/** migrateRecordingsMediaType: adds recordings.media_type, backfills from the extension, idempotent. */
const { test } = require('node:test');
const assert = require('node:assert');
const { DatabaseSync } = require('node:sqlite');
const { applySchema, migrateRecordingsMediaType } = require('../db/schema');

const OLD_RECORDINGS = `CREATE TABLE recordings (
    id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL,
    file_path TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'complete', segment_count INTEGER NOT NULL DEFAULT 1,
    UNIQUE (stream_folder, date, hour))`;

test('an old-schema DB gets media_type, mixed rows are backfilled, a second run changes nothing', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(OLD_RECORDINGS);
    const ins = db.prepare('INSERT INTO recordings (stream_folder, date, hour, file_path) VALUES (?, ?, ?, ?)');
    ins.run('a', '2026-10-22', '01', '/x/a/a-2026-10-22-01.mp3');
    ins.run('a', '2026-10-22', '02', '/x/a/a-2026-10-22-02.MKV');
    ins.run('a', '2026-10-22', '03', 'a-2026-10-22-03.mp4');
    ins.run('a', '2026-10-22', '04', 'a-2026-10-22-04.ts');
    ins.run('a', '2026-10-22', '05', 'a-2026-10-22-05.part2.aac');
    migrateRecordingsMediaType(db);
    const read = () => db.prepare('SELECT hour, media_type FROM recordings ORDER BY hour').all().map((r) => [r.hour, r.media_type]);
    const expected = [['01', 'audio'], ['02', 'video'], ['03', 'video'], ['04', 'video'], ['05', 'audio']];
    assert.deepStrictEqual(read(), expected);
    // A value set after the migration (recorder writes) survives a re-run.
    db.prepare("UPDATE recordings SET media_type = 'audio' WHERE hour = '02'").run();
    migrateRecordingsMediaType(db);
    assert.deepStrictEqual(read()[1], ['02', 'audio']);
    assert.strictEqual(db.prepare('PRAGMA table_info(recordings)').all().filter((c) => c.name === 'media_type').length, 1);
});
test('applySchema twice on a fresh DB is idempotent and the column is nullable text', () => {
    const db = new DatabaseSync(':memory:');
    applySchema(db);
    applySchema(db);
    const col = db.prepare('PRAGMA table_info(recordings)').all().find((c) => c.name === 'media_type');
    assert.ok(col);
    assert.strictEqual(col.type, 'TEXT');
    assert.strictEqual(col.notnull, 0);
});
