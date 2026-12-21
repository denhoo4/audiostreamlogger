const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

// Keep-63 fallback of the video logger: derived audio folders skip the trim when
// the next hour has no file; plain audio folders are always trimmed.
let tmpDir;
let audioDir;
let db;
let peak;

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-peak-derived-'));
    audioDir = path.join(tmpDir, 'audio');
    process.env.AUDIO_DIR = audioDir;
    peak = require('../handlers/peakfilegenerator');
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    db.exec('CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT NOT NULL UNIQUE, derived_from INTEGER)');
    db.exec(`CREATE TABLE recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL,
      file_path TEXT NOT NULL, status TEXT NOT NULL, duration_seconds REAL, size_bytes INTEGER,
      segment_count INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (stream_folder, date, hour))`);
    db.prepare("INSERT INTO streams (id, folder) VALUES (1, 'tv')").run();
    db.prepare("INSERT INTO streams (id, folder, derived_from) VALUES (2, 'tv-audio', 1)").run();
    db.prepare("INSERT INTO streams (id, folder) VALUES (3, 'radio1')").run();
});
after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.AUDIO_DIR;
});
beforeEach(() => {
    fs.rmSync(audioDir, { recursive: true, force: true });
    db.exec('DELETE FROM recordings');
});

function put(folder, hour) {
    const dir = path.join(audioDir, folder);
    fs.mkdirSync(dir, { recursive: true });
    const base = path.join(dir, `${folder}-2020-01-01-${hour}`);
    fs.writeFileSync(`${base}.mp3`, 'x');
    fs.writeFileSync(`${base}.json`, '{}');
}

async function runWith() {
    const trimmed = [];
    peak.probeDurationSeconds = async () => 3780;
    peak.trimToHour = async (file) => {
        trimmed.push(path.basename(file));
    };
    await peak.runPeakfileGenerator(db);
    return trimmed.sort();
}

test('derived audio: next hour without a file keeps the full recording', async () => {
    put('tv-audio', '00');
    assert.deepStrictEqual(await runWith(), []);
});

test('derived audio: with a file for the next hour the recording is cut (the last hour keeps full)', async () => {
    put('tv-audio', '00');
    put('tv-audio', '01');
    assert.deepStrictEqual(await runWith(), ['tv-audio-2020-01-01-00.mp3']);
});

test('plain audio folders are always cut, with or without a next hour file', async () => {
    put('radio1', '00');
    assert.deepStrictEqual(await runWith(), ['radio1-2020-01-01-00.mp3']);
});
