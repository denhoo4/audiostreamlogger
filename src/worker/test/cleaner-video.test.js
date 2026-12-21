const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

// Video logger: the cleaner also sweeps the video root, and a derived audio
// stream follows the retention of its video parent.
let tmpDir;
let audioDir;
let videoDir;
let db;
let cleaner;
const TEN_HOURS_AGO = new Date(Date.now() - 10 * 3600 * 1000);

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-cleaner-video-'));
    audioDir = path.join(tmpDir, 'audio');
    videoDir = path.join(tmpDir, 'video');
    process.env.AUDIO_DIR = audioDir;
    process.env.VIDEO_DIR = videoDir;
    cleaner = require('../handlers/cleaner');
    db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare("INSERT INTO app_config (key, value) VALUES ('log_retention', '1')").run();
    db.exec(`CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT NOT NULL UNIQUE, retention_hours INTEGER, derived_from INTEGER)`);
    db.exec(`CREATE TABLE recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL,
      file_path TEXT NOT NULL, status TEXT NOT NULL, duration_seconds REAL, size_bytes INTEGER,
      segment_count INTEGER NOT NULL DEFAULT 1, UNIQUE (stream_folder, date, hour))`);
});
after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.AUDIO_DIR;
    delete process.env.VIDEO_DIR;
});
beforeEach(() => {
    fs.rmSync(audioDir, { recursive: true, force: true });
    fs.rmSync(videoDir, { recursive: true, force: true });
    db.exec('DELETE FROM streams; DELETE FROM recordings;');
});

function old(root, folder, name) {
    const dir = path.join(root, folder);
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, name);
    fs.writeFileSync(p, 'x');
    fs.utimesSync(p, TEN_HOURS_AGO, TEN_HOURS_AGO);
    return p;
}

test('video and derived audio follow the parent retention override', () => {
    db.prepare("INSERT INTO streams (id, folder, retention_hours) VALUES (1, 'tv', 48)").run();
    db.prepare("INSERT INTO streams (id, folder, derived_from) VALUES (2, 'tv-audio', 1)").run();
    const v = old(videoDir, 'tv', 'tv-2020-01-01-00.mkv');
    const a = old(audioDir, 'tv-audio', 'tv-audio-2020-01-01-00.aac');
    const plain = old(audioDir, 'radio1', 'radio1-2020-01-01-00.mp3');
    const summary = cleaner.runCleaner(db);
    assert.ok(fs.existsSync(v), 'video kept (48 h)');
    assert.ok(fs.existsSync(a), 'derived audio kept with the parent retention');
    assert.ok(!fs.existsSync(plain), 'plain audio uses the global 1 h');
    assert.match(summary, /Retention override: tv-audio keeps 48 hour/);
});

test('without a parent override both files follow the global retention and rows go with them', () => {
    db.prepare("INSERT INTO streams (id, folder) VALUES (1, 'tv')").run();
    db.prepare("INSERT INTO streams (id, folder, derived_from) VALUES (2, 'tv-audio', 1)").run();
    const v = old(videoDir, 'tv', 'tv-2020-01-01-00.mkv');
    const a = old(audioDir, 'tv-audio', 'tv-audio-2020-01-01-00.aac');
    db.prepare(
        "INSERT INTO recordings (stream_folder, date, hour, file_path, status) VALUES ('tv','2020-01-01','00','tv/tv-2020-01-01-00.mkv','complete')"
    ).run();
    cleaner.runCleaner(db);
    assert.ok(!fs.existsSync(v));
    assert.ok(!fs.existsSync(a));
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM recordings').get().n, 0);
});

test('a missing video directory is tolerated', () => {
    old(audioDir, 'radio1', 'radio1-2020-01-01-00.mp3');
    assert.match(cleaner.runCleaner(db), /Cleaner done: 1 file/);
});

test('an old schema without derived_from still applies per-stream overrides', () => {
    const old2 = new DatabaseSync(':memory:');
    old2.exec('CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    old2.prepare("INSERT INTO app_config (key, value) VALUES ('log_retention', '1')").run();
    old2.exec('CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT, retention_hours INTEGER)');
    old2.exec("INSERT INTO streams VALUES (1, 'radio1', 48)");
    old2.exec(`CREATE TABLE recordings (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT, date TEXT, hour TEXT, file_path TEXT, status TEXT, segment_count INTEGER DEFAULT 1)`);
    const p = old(audioDir, 'radio1', 'radio1-2020-01-01-00.mp3');
    cleaner.runCleaner(old2);
    assert.ok(fs.existsSync(p));
});
