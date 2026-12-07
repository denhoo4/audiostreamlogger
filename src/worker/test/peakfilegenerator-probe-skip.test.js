const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

// Item 3: the hourly peakfilegenerator must not re-probe every row on every run
// (AAC probes are a full decode) and must run probes with bounded concurrency.
let tmpDir;
let audioDir;
let db;
let peak;
const DDL = `
CREATE TABLE recordings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL,
  hour TEXT NOT NULL, file_path TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('recording','complete','partial','missing')),
  duration_seconds REAL, size_bytes INTEGER, segment_count INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (stream_folder, date, hour));
`;

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-peak-skip-'));
    audioDir = path.join(tmpDir, 'audio');
    fs.mkdirSync(path.join(audioDir, 'radio1'), { recursive: true });
    process.env.AUDIO_DIR = audioDir;
    peak = require('../handlers/peakfilegenerator');
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    db.exec('CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT NOT NULL UNIQUE)');
    db.prepare("INSERT INTO streams (folder) VALUES ('radio1')").run();
});
after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.AUDIO_DIR;
});
beforeEach(() => {
    db.exec('DROP TABLE IF EXISTS recordings');
    db.exec(DDL);
    for (const f of fs.readdirSync(path.join(audioDir, 'radio1'))) {
        fs.rmSync(path.join(audioDir, 'radio1', f));
    }
});

function writeFile(hour, bytes = 'fake-audio') {
    const base = `radio1-2020-01-01-${hour}`;
    const file = path.join(audioDir, 'radio1', `${base}.mp3`);
    fs.writeFileSync(file, bytes);
    fs.writeFileSync(path.join(audioDir, 'radio1', `${base}.json`), '{}');
    // An old mtime so only a size change / NULL duration can trigger a probe.
    const old = new Date('2020-01-01T10:00:00Z');
    fs.utimesSync(file, old, old);
    return file;
}
function insertRow(hour, { duration, size }) {
    db.prepare(
        `INSERT INTO recordings (stream_folder, date, hour, file_path, status, duration_seconds, size_bytes)
         VALUES ('radio1','2020-01-01',?,?,'complete',?,?)`
    ).run(hour, `radio1/radio1-2020-01-01-${hour}.mp3`, duration, size);
}

test('an unchanged row (duration set, same size, older mtime) is NOT re-probed', async () => {
    const file = writeFile('00');
    insertRow('00', { duration: 3600, size: fs.statSync(file).size });
    let calls = 0;
    peak.probeDurationSeconds = async () => { calls += 1; return 1; };
    const summary = await peak.runPeakfileGenerator(db);
    assert.strictEqual(calls, 0);
    assert.match(summary, /1 probes skipped \(row unchanged\)/);
});

test('NULL duration, a changed size and a missing row ARE probed', async () => {
    const f0 = writeFile('00');
    insertRow('00', { duration: null, size: fs.statSync(f0).size });
    writeFile('01');
    insertRow('01', { duration: 3600, size: 1 }); // size differs from disk
    writeFile('02'); // no row at all
    const probed = [];
    peak.probeDurationSeconds = async (file) => { probed.push(path.basename(file)); return 3599; };
    await peak.runPeakfileGenerator(db);
    assert.deepStrictEqual(probed.sort(), [
        'radio1-2020-01-01-00.mp3', 'radio1-2020-01-01-01.mp3', 'radio1-2020-01-01-02.mp3',
    ]);
    const row = db.prepare("SELECT duration_seconds FROM recordings WHERE hour='01'").get();
    assert.strictEqual(row.duration_seconds, 3599);
    // A second run now finds everything unchanged.
    probed.length = 0;
    await peak.runPeakfileGenerator(db);
    assert.deepStrictEqual(probed, []);
});

test('a file modified after the row was written is re-probed', async () => {
    const file = writeFile('00');
    insertRow('00', { duration: 3600, size: fs.statSync(file).size });
    db.prepare("UPDATE recordings SET updated_at = '2020-01-01 00:00:00'").run();
    const now = new Date();
    fs.utimesSync(file, now, now);
    let calls = 0;
    peak.probeDurationSeconds = async () => { calls += 1; return 3600; };
    await peak.runPeakfileGenerator(db);
    assert.strictEqual(calls, 1);
});

test('probes never run more than 2 at a time', async () => {
    for (let h = 0; h < 8; h += 1) writeFile(String(h).padStart(2, '0'));
    let active = 0;
    let max = 0;
    peak.probeDurationSeconds = async () => {
        active += 1;
        max = Math.max(max, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return 3600;
    };
    await peak.runPeakfileGenerator(db);
    assert.strictEqual(max, 2);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM recordings').get().n, 8);
});

test('the event loop stays free while probes are pending', async () => {
    writeFile('00');
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 5);
    peak.probeDurationSeconds = async () => {
        await new Promise((r) => setTimeout(r, 60));
        return 3600;
    };
    await peak.runPeakfileGenerator(db);
    clearInterval(timer);
    assert.ok(ticks >= 3, `timer fired ${ticks}x during the run`);
});

test('upsertRecordingMetaBatch rolls back the whole batch on error', () => {
    const { upsertRecordingMetaBatch } = require('../recordings-db');
    const good = { folder: 'radio1', stamp: '2020-01-01-05', durationSeconds: 1, sizeBytes: 1, part: 1, ext: 'mp3' };
    const bad = { ...good, stamp: '2020-01-01-06', ext: 'mp3', durationSeconds: {} }; // not bindable
    assert.throws(() => upsertRecordingMetaBatch(db, [good, bad]));
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM recordings').get().n, 0);
    assert.strictEqual(db.isTransaction, false);
    assert.strictEqual(upsertRecordingMetaBatch(db, [good]), 1);
});
