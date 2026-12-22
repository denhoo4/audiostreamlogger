const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-recordings-video-'));
const TMP_DB = path.join(TMP_DIR, 'app.db');
process.env.DB_PATH = TMP_DB;
const { openDb, upsertRecordingStart, setVideoInfo } = require('./recordings-db');

function build(withVideoColumns) {
    fs.rmSync(TMP_DB, { force: true });
    const db = new DatabaseSync(TMP_DB);
    db.exec(`CREATE TABLE recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL,
      file_path TEXT NOT NULL, status TEXT NOT NULL, size_bytes INTEGER, segment_count INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      ${withVideoColumns ? ', width INTEGER, height INTEGER, video_codec TEXT, av_offset_ms INTEGER' : ''},
      UNIQUE (stream_folder, date, hour))`);
    db.close();
}

test.after(() => fs.rmSync(TMP_DIR, { recursive: true, force: true }));

test('setVideoInfo: stores codec and resolution on the hour row', () => {
    build(true);
    const db = openDb();
    upsertRecordingStart(db, { folder: '3fm', stamp: '2026-10-23-14', ext: 'mkv' });
    setVideoInfo(db, { folder: '3fm', stamp: '2026-10-23-14', videoCodec: 'h264', width: 1920, height: 1080 });
    const row = db.prepare('SELECT file_path, video_codec, width, height FROM recordings').get();
    db.close();
    assert.deepStrictEqual({ ...row }, { file_path: '3fm-2026-10-23-14.mkv', video_codec: 'h264', width: 1920, height: 1080 });
});

test('setVideoInfo: throws on an old schema (callers wrap it in dbWrite)', () => {
    build(false);
    const db = openDb();
    upsertRecordingStart(db, { folder: '3fm', stamp: '2026-10-23-14', ext: 'mkv' });
    assert.throws(() => setVideoInfo(db, { folder: '3fm', stamp: '2026-10-23-14', videoCodec: 'h264', width: 1, height: 1 }));
    db.close();
});
test('upsertRecordingStart stores media_type (explicit, derived from ext, absent column falls back)', () => {
    const { DatabaseSync } = require('node:sqlite');
    const { upsertRecordingStart } = require('./recordings-db');
    const ddl = (extra) => `CREATE TABLE recordings (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL, file_path TEXT NOT NULL, status TEXT NOT NULL, segment_count INTEGER NOT NULL DEFAULT 1${extra}, UNIQUE(stream_folder, date, hour))`;
    const withCol = new DatabaseSync(':memory:');
    withCol.exec(ddl(', media_type TEXT'));
    upsertRecordingStart(withCol, { folder: 'a', stamp: '2026-10-23-14', ext: 'mkv' });
    upsertRecordingStart(withCol, { folder: 'a', stamp: '2026-10-23-15', ext: 'aac' });
    upsertRecordingStart(withCol, { folder: 'a', stamp: '2026-10-23-16', ext: 'mp3', mediaType: 'video' });
    assert.deepStrictEqual(
        withCol.prepare('SELECT hour, media_type FROM recordings ORDER BY hour').all().map((r) => [r.hour, r.media_type]),
        [['14', 'video'], ['15', 'audio'], ['16', 'video']]
    );
    const old = new DatabaseSync(':memory:');
    old.exec(ddl(''));
    upsertRecordingStart(old, { folder: 'a', stamp: '2026-10-23-14', ext: 'mkv' });
    assert.strictEqual(old.prepare('SELECT COUNT(*) AS n FROM recordings').get().n, 1);
});
test('mp4 video hour: file_path ends .mp4 (media_type derived from ext on a schema with the column)', () => {
    const { DatabaseSync: Db } = require('node:sqlite');
    const ddl = 'CREATE TABLE recordings (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL, file_path TEXT NOT NULL, status TEXT NOT NULL, segment_count INTEGER NOT NULL DEFAULT 1, media_type TEXT, UNIQUE(stream_folder, date, hour))';
    const db = new Db(':memory:');
    db.exec(ddl);
    upsertRecordingStart(db, { folder: '3fm', stamp: '2026-10-23-14', ext: 'mp4' });
    const row = db.prepare('SELECT file_path, media_type FROM recordings').get();
    assert.deepStrictEqual({ ...row }, { file_path: '3fm-2026-10-23-14.mp4', media_type: 'video' });
});
