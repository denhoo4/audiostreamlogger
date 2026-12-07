// No ffmpeg needed: the hour with parts is too recent to merge (mtime < 2 min),
// so it stays unmerged and must receive NO waveform and NO metadata.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

let tmpDir;
let audioDir;
let db;
let peak;

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-peak-order-'));
    audioDir = path.join(tmpDir, 'audio');
    fs.mkdirSync(path.join(audioDir, 'radio1'), { recursive: true });
    process.env.AUDIO_DIR = audioDir;
    peak = require('../handlers/peakfilegenerator');
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    db.exec('CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT NOT NULL UNIQUE)');
    db.prepare("INSERT INTO streams (folder) VALUES ('radio1')").run();
    db.exec(`CREATE TABLE recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL,
      hour TEXT NOT NULL, file_path TEXT NOT NULL, status TEXT NOT NULL,
      duration_seconds REAL, size_bytes INTEGER, segment_count INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (stream_folder, date, hour))`);
});

after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.AUDIO_DIR;
});

beforeEach(() => {
    db.exec('DELETE FROM recordings');
    for (const f of fs.readdirSync(path.join(audioDir, 'radio1'))) {
        fs.rmSync(path.join(audioDir, 'radio1', f), { force: true });
    }
    peak.probeDurationSeconds = () => 3600;
});

test('an hour that still has parts gets no waveform, other hours still do', async () => {
    const dir = path.join(audioDir, 'radio1');
    // Hour 00: primary + part2 written just now (too fresh to merge).
    fs.writeFileSync(path.join(dir, 'radio1-2020-01-01-00.aac'), 'a');
    fs.writeFileSync(path.join(dir, 'radio1-2020-01-01-00.part2.aac'), 'b');
    // Hour 01: complete single file.
    const old = new Date(Date.now() - 3600 * 1000);
    fs.writeFileSync(path.join(dir, 'radio1-2020-01-01-01.aac'), 'c');
    fs.utimesSync(path.join(dir, 'radio1-2020-01-01-01.aac'), old, old);
    const peaked = [];
    peak.generateAacPeak = (inPath, outPath) => {
        peaked.push(path.basename(inPath));
        fs.writeFileSync(outPath, '{}');
    };

    const summary = await peak.runPeakfileGenerator(db);

    assert.deepStrictEqual(peaked, ['radio1-2020-01-01-01.aac']);
    const hour0 = db.prepare("SELECT * FROM recordings WHERE hour='00'").get();
    assert.strictEqual(hour0, undefined, 'unmerged hour gets no metadata row');
    assert.match(summary, /2 skipped \(unmerged parts\)|2 skipped \(unmerged parts\),/);
    assert.ok(!fs.existsSync(path.join(dir, 'radio1-2020-01-01-00.json')));
});

test('an unmerged hour with a leftover json never triggers peak generation', async () => {
    const dir = path.join(audioDir, 'radio1');
    fs.writeFileSync(path.join(dir, 'radio1-2020-01-01-00.aac'), 'a');
    fs.writeFileSync(path.join(dir, 'radio1-2020-01-01-00.part2.aac'), 'b');
    fs.writeFileSync(path.join(dir, 'radio1-2020-01-01-00.json'), '{"stale":true}');
    peak.generateAacPeak = () => {
        throw new Error('must not be called');
    };
    const summary = await peak.runPeakfileGenerator(db);
    assert.doesNotMatch(summary, /must not be called/);
});
