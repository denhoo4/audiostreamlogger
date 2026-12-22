const { test } = require('node:test');
const assert = require('node:assert');
const { DatabaseSync } = require('node:sqlite');
const rdb = require('../recordings-db');
const ddl = (extra) => `CREATE TABLE recordings (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL,
  file_path TEXT NOT NULL, status TEXT NOT NULL, duration_seconds REAL, size_bytes INTEGER, segment_count INTEGER NOT NULL DEFAULT 1,
  width INTEGER, height INTEGER, video_codec TEXT, av_offset_ms INTEGER, updated_at TEXT DEFAULT (datetime('now'))${extra}, UNIQUE (stream_folder, date, hour))`;
const media = (db) => db.prepare('SELECT hour, media_type FROM recordings ORDER BY hour').all().map((r) => [r.hour, r.media_type]);

test('mediaTypeOf: video containers are video, everything else audio', () => {
    for (const e of ['mkv', 'mp4', 'ts', 'MKV', 'x/y-2026-10-23-14.mp4']) assert.strictEqual(rdb.mediaTypeOf(e), 'video', e);
    for (const e of ['aac', 'mp3', 'opus', 'flac', '', undefined, 'a.part2.aac']) assert.strictEqual(rdb.mediaTypeOf(e), 'audio', String(e));
});
test('every write path stores media_type when the column exists', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(ddl(', media_type TEXT'));
    rdb.upsertRecordingMeta(db, { folder: 'a', stamp: '2026-10-23-01', durationSeconds: 1, sizeBytes: 1, ext: 'mp3' });
    rdb.updateRecordingAfterMerge(db, { folder: 'a', stamp: '2026-10-23-02', ext: 'aac', durationSeconds: 1, sizeBytes: 1 });
    rdb.upsertRecordingRow(db, { stream_folder: 'a', date: '2026-10-23', hour: '03', file_path: 'a/a-2026-10-23-03.mkv', status: 'complete', segment_count: 1 });
    rdb.updateVideoRecording(db, { folder: 'a', stamp: '2026-10-23-04', ext: 'mkv', durationSeconds: 1, sizeBytes: 1 });
    assert.deepStrictEqual(media(db), [['01', 'audio'], ['02', 'audio'], ['03', 'video'], ['04', 'video']]);
    // reconcile fixes a .ts -> .mp4 style update: the type follows the new file
    rdb.updateRecordingRow(db, { stream_folder: 'a', date: '2026-10-23', hour: '01', status: 'complete', segment_count: 1, file_path: 'a/a-2026-10-23-01.mkv' });
    assert.deepStrictEqual(media(db)[0], ['01', 'video']);
});
test('a schema without media_type keeps working (api not yet migrated)', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(ddl(''));
    rdb.upsertRecordingMeta(db, { folder: 'a', stamp: '2026-10-23-01', durationSeconds: 1, sizeBytes: 1, ext: 'mp3' });
    rdb.updateRecordingAfterMerge(db, { folder: 'a', stamp: '2026-10-23-02', ext: 'aac', durationSeconds: 1, sizeBytes: 1 });
    rdb.upsertRecordingRow(db, { stream_folder: 'a', date: '2026-10-23', hour: '03', file_path: 'a/x.mkv', status: 'complete' });
    rdb.updateVideoRecording(db, { folder: 'a', stamp: '2026-10-23-04', ext: 'mkv' });
    rdb.updateRecordingRow(db, { stream_folder: 'a', date: '2026-10-23', hour: '03', status: 'complete', file_path: 'a/y.mkv' });
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM recordings').get().n, 4);
});
