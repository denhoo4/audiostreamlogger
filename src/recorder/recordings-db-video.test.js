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
