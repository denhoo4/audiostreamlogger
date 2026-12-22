const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

// Video logger: reconcile also scans the video root, prefers the final file over
// a .ts of the same slot and treats .ts -> .mp4 as an update of file_path.
let tmpDir;
let audioDir;
let videoDir;
let db;
let reconcile;

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-reconcile-video-'));
    audioDir = path.join(tmpDir, 'audio');
    videoDir = path.join(tmpDir, 'video');
    fs.mkdirSync(audioDir, { recursive: true });
    process.env.AUDIO_DIR = audioDir;
    process.env.VIDEO_DIR = videoDir;
    reconcile = require('../handlers/reconcile');
    db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'audio')`);
    db.exec(`CREATE TABLE recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL,
      file_path TEXT NOT NULL, status TEXT NOT NULL, duration_seconds REAL, size_bytes INTEGER,
      segment_count INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (stream_folder, date, hour))`);
});
after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.AUDIO_DIR;
    delete process.env.VIDEO_DIR;
});
beforeEach(() => {
    fs.rmSync(videoDir, { recursive: true, force: true });
    db.exec('DELETE FROM streams; DELETE FROM recordings;');
    db.prepare("INSERT INTO streams (id, folder, kind) VALUES (1, 'tv', 'video')").run();
});

const put = (name) => {
    fs.mkdirSync(path.join(videoDir, 'tv'), { recursive: true });
    fs.writeFileSync(path.join(videoDir, 'tv', name), 'x');
};
const rows = () => db.prepare("SELECT * FROM recordings WHERE stream_folder='tv'").all();

test('video files are inserted, one row per slot', () => {
    put('tv-2020-01-01-00.mkv');
    put('tv-2020-01-01-01.mp4');
    const out = reconcile.runReconcile(db);
    assert.strictEqual(rows().length, 2);
    assert.match(out, /2 added/);
});

test('.ts -> .mp4 is an update of file_path, not a second row', () => {
    put('tv-2020-01-01-00.ts');
    reconcile.runReconcile(db);
    const first = rows();
    assert.strictEqual(first.length, 1);
    assert.match(first[0].file_path, /\.ts$/);
    fs.rmSync(path.join(videoDir, 'tv', 'tv-2020-01-01-00.ts'));
    put('tv-2020-01-01-00.mp4');
    const out = reconcile.runReconcile(db);
    const after = rows();
    assert.strictEqual(after.length, 1);
    assert.strictEqual(after[0].id, first[0].id);
    assert.match(after[0].file_path, /\.mp4$/);
    assert.match(out, /1 fixed/);
});

test('a .ts next to its final file counts once and the final file wins', () => {
    put('tv-2020-01-01-00.ts');
    put('tv-2020-01-01-00.mkv');
    reconcile.runReconcile(db);
    const r = rows();
    assert.strictEqual(r.length, 1);
    assert.strictEqual(r[0].segment_count, 1);
    assert.match(r[0].file_path, /\.mkv$/);
});

test('without a video directory the rows of video streams are left alone', () => {
    db.prepare(
        "INSERT INTO recordings (stream_folder,date,hour,file_path,status) VALUES ('tv','2020-01-01','00','tv/tv-2020-01-01-00.mkv','complete')"
    ).run();
    reconcile.runReconcile(db);
    assert.strictEqual(rows().length, 1);
});

test('a video row whose file is gone from an existing video dir is removed', () => {
    fs.mkdirSync(videoDir, { recursive: true });
    db.prepare(
        "INSERT INTO recordings (stream_folder,date,hour,file_path,status) VALUES ('tv','2020-01-01','00','tv/tv-2020-01-01-00.mkv','complete')"
    ).run();
    reconcile.runReconcile(db);
    assert.strictEqual(rows().length, 0);
});

test('a mixed .mkv / .mp4 folder: one row per slot, .partN.mp4 counts as a part, file_path keeps the real ext', () => {
    put('tv-2020-01-01-00.mkv');
    put('tv-2020-01-01-01.mp4');
    put('tv-2020-01-01-02.mkv');
    put('tv-2020-01-01-02.part2.mp4');
    const out = reconcile.runReconcile(db);
    const r = rows();
    assert.strictEqual(r.length, 3);
    assert.match(out, /3 added/);
    assert.ok(r.some((x) => x.hour === '01' && x.file_path.endsWith('.mp4')));
    assert.ok(r.some((x) => x.hour === '00' && x.file_path.endsWith('.mkv')));
    assert.strictEqual(r.find((x) => x.hour === '02').segment_count, 2);
});
