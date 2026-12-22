// A stream converted from video back to audio keeps video hours (recordings.media_type = 'video').
// videofinalize and reconcile must still treat it as owning a video folder.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-converted-'));
const audioDir = path.join(tmp, 'audio');
const videoDir = path.join(tmp, 'video');
fs.mkdirSync(audioDir, { recursive: true });
process.env.AUDIO_DIR = audioDir;
process.env.VIDEO_DIR = videoDir;
const reconcile = require('../handlers/reconcile');
const { runVideoFinalize } = require('../handlers/videofinalize');
const DDL = `
CREATE TABLE streams (id INTEGER PRIMARY KEY AUTOINCREMENT, folder TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'audio', derived_from INTEGER, video_container TEXT);
CREATE TABLE recordings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL,
  file_path TEXT NOT NULL, status TEXT NOT NULL, duration_seconds REAL, size_bytes INTEGER,
  segment_count INTEGER NOT NULL DEFAULT 1, width INTEGER, height INTEGER, video_codec TEXT, av_offset_ms INTEGER, media_type TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (stream_folder, date, hour));
`;
let db;
before(() => {
    db = new DatabaseSync(':memory:');
    db.exec(DDL);
    db.prepare("INSERT INTO streams (folder, kind) VALUES ('conv', 'audio')").run();
    db.prepare("INSERT INTO streams (folder, kind, derived_from) VALUES ('conv-audio', 'audio', 1)").run();
    db.prepare("INSERT INTO streams (folder, kind) VALUES ('plain', 'audio')").run();
    db.prepare(
        "INSERT INTO recordings (stream_folder,date,hour,file_path,status,media_type) VALUES ('conv','2020-01-01','00','conv/conv-2020-01-01-00.mkv','complete','video')"
    ).run();
    db.prepare(
        "INSERT INTO recordings (stream_folder,date,hour,file_path,status,media_type) VALUES ('plain','2020-01-01','00','plain/plain-2020-01-01-00.mp3','complete','audio')"
    ).run();
});
after(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
});
test('videofinalize counts an audio stream with video hours, not plain audio streams or companions', async () => {
    const out = await runVideoFinalize(db, { videoDir, audioDir, now: new Date(2026, 9, 23, 12, 0, 0), execFileAsync: async () => '' });
    assert.match(out, /1 video stream\(s\)/);
});
test('reconcile without a video dir keeps the video rows of a stream that is audio now, and does not shield plain audio rows', () => {
    reconcile.runReconcile(db);
    const rows = db.prepare('SELECT stream_folder FROM recordings ORDER BY id').all().map((r) => r.stream_folder);
    assert.deepStrictEqual(rows, ['conv'], 'the video row stays, the plain audio row without a file is removed');
});
