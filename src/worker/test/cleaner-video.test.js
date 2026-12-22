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

function row(folder, date, hour, status = 'complete') {
    db.prepare(
        'INSERT INTO recordings (stream_folder, date, hour, file_path, status) VALUES (?, ?, ?, ?, ?)'
    ).run(folder, date, hour, `${folder}/${folder}-${date}-${hour}.mkv`, status);
}
const rowCount = (folder) =>
    db.prepare('SELECT COUNT(*) AS n FROM recordings WHERE stream_folder = ?').get(folder).n;
function fresh(root, folder, name) {
    const dir = path.join(root, folder);
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, name);
    fs.writeFileSync(p, 'x');
    return p;
}

test('expired .mkv, .partN.mkv, companion .aac/.json and both rows are removed together', () => {
    db.prepare("INSERT INTO streams (id, folder) VALUES (1, 'tv')").run();
    db.prepare("INSERT INTO streams (id, folder, derived_from) VALUES (2, 'tv-audio', 1)").run();
    const files = [
        old(videoDir, 'tv', 'tv-2020-01-01-00.mkv'),
        old(videoDir, 'tv', 'tv-2020-01-01-00.part2.mkv'),
        old(videoDir, 'tv', 'tv-2020-01-01-00.part3.mkv'),
        old(audioDir, 'tv-audio', 'tv-audio-2020-01-01-00.aac'),
        old(audioDir, 'tv-audio', 'tv-audio-2020-01-01-00.json'),
    ];
    row('tv', '2020-01-01', '00');
    row('tv-audio', '2020-01-01', '00');
    const out = cleaner.runCleaner(db);
    for (const f of files) assert.ok(!fs.existsSync(f), `${f} removed`);
    assert.strictEqual(rowCount('tv'), 0);
    assert.strictEqual(rowCount('tv-audio'), 0);
    assert.match(out, /audio: 2 file\(s\) deleted/);
    assert.match(out, /video: 3 file\(s\) deleted/);
});

test('current-hour files and rows survive, even next to expired hours', () => {
    db.prepare("INSERT INTO streams (id, folder) VALUES (1, 'tv')").run();
    db.prepare("INSERT INTO streams (id, folder, derived_from) VALUES (2, 'tv-audio', 1)").run();
    const liveV = fresh(videoDir, 'tv', 'tv-2099-01-01-10.mkv');
    const liveA = fresh(audioDir, 'tv-audio', 'tv-audio-2099-01-01-10.aac');
    const hidden = old(videoDir, 'tv', '.tv-2099-01-01-10.inprogress');
    const oldV = old(videoDir, 'tv', 'tv-2020-01-01-00.mkv');
    row('tv', '2099-01-01', '10', 'recording');
    row('tv-audio', '2099-01-01', '10', 'recording');
    row('tv', '2020-01-01', '00');
    cleaner.runCleaner(db);
    assert.ok(fs.existsSync(liveV) && fs.existsSync(liveA) && fs.existsSync(hidden));
    assert.ok(!fs.existsSync(oldV));
    assert.strictEqual(rowCount('tv'), 1);
    assert.strictEqual(rowCount('tv-audio'), 1);
});

test('row stays while a fresh .part2.mkv of the same hour remains, and goes with the last file', () => {
    db.prepare("INSERT INTO streams (id, folder) VALUES (1, 'tv')").run();
    fs.mkdirSync(audioDir, { recursive: true });
    const oldV = old(videoDir, 'tv', 'tv-2020-01-01-00.mkv');
    const part2 = fresh(videoDir, 'tv', 'tv-2020-01-01-00.part2.mkv');
    row('tv', '2020-01-01', '00');
    cleaner.runCleaner(db);
    assert.ok(!fs.existsSync(oldV));
    assert.ok(fs.existsSync(part2));
    assert.strictEqual(rowCount('tv'), 1, 'row kept: a segment is still on disk');
    fs.utimesSync(part2, TEN_HOURS_AGO, TEN_HOURS_AGO);
    cleaner.runCleaner(db);
    assert.ok(!fs.existsSync(part2));
    assert.strictEqual(rowCount('tv'), 0);
});

test('per-stream retention beats the global one for video and companion', () => {
    // global 1 h; tv keeps 48 h; tv2 has no override
    db.prepare("INSERT INTO streams (id, folder, retention_hours) VALUES (1, 'tv', 48)").run();
    db.prepare("INSERT INTO streams (id, folder, derived_from) VALUES (2, 'tv-audio', 1)").run();
    db.prepare("INSERT INTO streams (id, folder) VALUES (3, 'tv2')").run();
    const keepV = old(videoDir, 'tv', 'tv-2020-01-01-00.mkv');
    const keepA = old(audioDir, 'tv-audio', 'tv-audio-2020-01-01-00.json');
    const goV = old(videoDir, 'tv2', 'tv2-2020-01-01-00.part2.mkv');
    cleaner.runCleaner(db);
    assert.ok(fs.existsSync(keepV) && fs.existsSync(keepA));
    assert.ok(!fs.existsSync(goV));
});

test('retention shorter than the hour length (1 h) spares a file written 30 minutes ago', () => {
    db.prepare("INSERT INTO streams (id, folder, retention_hours) VALUES (1, 'tv', 1)").run();
    fs.mkdirSync(audioDir, { recursive: true });
    const live = fresh(videoDir, 'tv', 'tv-2099-01-01-10.mkv');
    const t = new Date(Date.now() - 30 * 60 * 1000);
    fs.utimesSync(live, t, t);
    row('tv', '2099-01-01', '10', 'recording');
    cleaner.runCleaner(db);
    assert.ok(fs.existsSync(live));
    assert.strictEqual(rowCount('tv'), 1);
});

test('expired .mp4 and .partN.mp4 hours are removed next to .mkv hours (mixed history), rows with them', () => {
    db.prepare("INSERT INTO streams (id, folder) VALUES (1, 'tv')").run();
    fs.mkdirSync(audioDir, { recursive: true });
    const mp4 = [old(videoDir, 'tv', 'tv-2020-01-01-00.mp4'), old(videoDir, 'tv', 'tv-2020-01-01-00.part2.mp4')];
    const mkv = old(videoDir, 'tv', 'tv-2020-01-01-01.mkv');
    const mixed = [old(videoDir, 'tv', 'tv-2020-01-01-02.mkv'), old(videoDir, 'tv', 'tv-2020-01-01-02.part2.mp4')];
    const live = fresh(videoDir, 'tv', 'tv-2099-01-01-10.mp4');
    for (const h of ['00', '01', '02']) row('tv', '2020-01-01', h);
    row('tv', '2099-01-01', '10', 'recording');
    const out = cleaner.runCleaner(db);
    for (const f of [...mp4, mkv, ...mixed]) assert.ok(!fs.existsSync(f), `${f} removed`);
    assert.ok(fs.existsSync(live));
    assert.strictEqual(rowCount('tv'), 1);
    assert.match(out, /video: 5 file\(s\) deleted/);
});
test('a stream retention override keeps .mp4 and .mkv hours alike', () => {
    db.prepare("INSERT INTO streams (id, folder, retention_hours) VALUES (1, 'tv', 48)").run();
    fs.mkdirSync(audioDir, { recursive: true });
    const a = old(videoDir, 'tv', 'tv-2020-01-01-00.mp4');
    const b = old(videoDir, 'tv', 'tv-2020-01-01-01.mkv');
    cleaner.runCleaner(db);
    assert.ok(fs.existsSync(a) && fs.existsSync(b));
});
