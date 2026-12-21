// Integration test with REAL ffmpeg/ffprobe/audiowaveform (the worker image has
// them). Skipped automatically when ffmpeg is missing. keepSeconds is injected
// (10 s) so no hour-long fixtures are needed.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const HAVE_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0;
const HAVE_WAVEFORM = spawnSync('audiowaveform', ['--version']).status === 0;
const opts = { skip: HAVE_FFMPEG ? false : 'ffmpeg not installed' };
const optsAll = { skip: HAVE_FFMPEG && HAVE_WAVEFORM ? false : 'ffmpeg/audiowaveform not installed' };

let tmpDir;
let audioDir;
let db;
let peak;
const KEEP = 10;
const STAMP = '2020-01-01-08';
const SLOT = '2020-01-01';

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-trim-'));
    audioDir = path.join(tmpDir, 'audio');
    fs.mkdirSync(path.join(audioDir, 'radio1'), { recursive: true });
    process.env.AUDIO_DIR = audioDir;
    peak = require('../handlers/peakfilegenerator');
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(`CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT NOT NULL UNIQUE,
             codec TEXT, bitrate_kbps INTEGER, bit_depth INTEGER)`);
    db.exec(`CREATE TABLE recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL,
      hour TEXT NOT NULL, file_path TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('recording','complete','partial','missing')),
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
    db.exec('DELETE FROM streams');
    db.exec('DELETE FROM recordings');
    db.prepare("INSERT INTO streams (folder, codec, bitrate_kbps) VALUES ('radio1','aac',128)").run();
    for (const f of fs.readdirSync(path.join(audioDir, 'radio1'))) {
        fs.rmSync(path.join(audioDir, 'radio1', f), { force: true });
    }
    delete peak.generateAacPeak; // restored below by the real one
    peak.generateAacPeak = realAacPeak;
});
const realAacPeak = require('../handlers/peakfilegenerator').generateAacPeak;

function sine(ext, seconds, hour = '08') {
    const out = path.join(audioDir, 'radio1', `radio1-2020-01-01-${hour}${ext}`);
    const enc = { '.mp3': ['-c:a', 'libmp3lame'], '.aac': ['-c:a', 'aac', '-f', 'adts'], '.opus': ['-c:a', 'libopus'], '.flac': ['-c:a', 'flac'] }[ext];
    const r = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}:sample_rate=44100`, '-ac', '2', '-ar', ext === '.opus' ? '48000' : '44100', ...enc, out]);
    assert.strictEqual(r.status, 0, String(r.stderr));
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(out, old, old);
    return out;
}
const run = (extra = {}) => peak.runPeakfileGenerator(db, { keepSeconds: KEEP, overlapSeconds: 0, ...extra });
const row = (hour = '08') => db.prepare("SELECT * FROM recordings WHERE stream_folder='radio1' AND hour=?").get(hour);
const jsonOf = (file) => file.replace(/\.[a-z0-9]+$/, '.json');

for (const ext of ['.aac', '.mp3', '.opus', '.flac']) {
    test(`${ext}: a 14 s file is cut to ~${KEEP} s, peaks regenerated, row updated`, optsAll, async () => {
        const file = sine(ext, 14);
        fs.writeFileSync(jsonOf(file), '{"stale":true}');
        const sizeBefore = fs.statSync(file).size;
        const summary = await run();
        assert.match(summary, /1 trimmed to 10s/);
        const d = await peak.probeDurationSeconds(file, ext);
        assert.ok(Math.abs(d - KEEP) < 0.6, `duration ${d}`);
        assert.ok(fs.statSync(file).size < sizeBefore);
        assert.notStrictEqual(fs.readFileSync(jsonOf(file), 'utf8'), '{"stale":true}', 'peaks regenerated');
        const r = row();
        assert.ok(Math.abs(r.duration_seconds - KEEP) < 0.6, `row duration ${r.duration_seconds}`);
        assert.strictEqual(r.size_bytes, fs.statSync(file).size);
        assert.deepStrictEqual(fs.readdirSync(path.join(audioDir, 'radio1')).filter((f) => f.startsWith('.')), []);
    });
}

test('a file shorter than keep is never touched or padded', opts, async () => {
    peak.generateAacPeak = (i, o) => fs.writeFileSync(o, '{}');
    const file = sine('.aac', 8);
    const before = fs.readFileSync(file);
    const mtime = fs.statSync(file).mtimeMs;
    const summary = await run();
    assert.match(summary, /0 trimmed/);
    assert.ok(before.equals(fs.readFileSync(file)));
    assert.strictEqual(fs.statSync(file).mtimeMs, mtime);
    assert.ok(Math.abs(row().duration_seconds - 8) < 0.3);
});

test('a file within the 2 s tolerance is untouched', opts, async () => {
    peak.generateAacPeak = (i, o) => fs.writeFileSync(o, '{}');
    const file = sine('.aac', 11);
    const before = fs.readFileSync(file);
    const summary = await run();
    assert.match(summary, /0 trimmed/);
    assert.ok(before.equals(fs.readFileSync(file)));
});

test('legacy file (row has duration and size, peaks present) is not probed or touched', opts, async () => {
    const file = sine('.aac', 14);
    fs.writeFileSync(jsonOf(file), '{}');
    // Row claims a normal hour length; the size matches, so it is trusted.
    db.prepare(`INSERT INTO recordings (stream_folder,date,hour,file_path,status,duration_seconds,size_bytes)
                VALUES ('radio1',?,'08','radio1/x.aac','complete',?,?)`).run(SLOT, KEEP, fs.statSync(file).size);
    let probes = 0;
    const realProbe = peak.probeDurationSeconds;
    peak.probeDurationSeconds = async (...a) => { probes += 1; return realProbe(...a); };
    try {
        const before = fs.readFileSync(file);
        await run();
        assert.strictEqual(probes, 0);
        assert.ok(before.equals(fs.readFileSync(file)));
    } finally {
        peak.probeDurationSeconds = realProbe;
    }
});

test('row duration above keep (earlier trim failed) is trimmed on the next run', opts, async () => {
    peak.generateAacPeak = (i, o) => fs.writeFileSync(o, '{}');
    const file = sine('.aac', 14);
    db.prepare(`INSERT INTO recordings (stream_folder,date,hour,file_path,status,duration_seconds,size_bytes)
                VALUES ('radio1',?,'08','radio1/x.aac','complete',14,?)`).run(SLOT, fs.statSync(file).size);
    const summary = await run();
    assert.match(summary, /1 trimmed/);
    assert.ok(Math.abs(row().duration_seconds - KEEP) < 0.6);
});

test('ffmpeg failure keeps the original, removes the tmp file and does not fail the job', opts, async () => {
    peak.generateAacPeak = (i, o) => fs.writeFileSync(o, '{}');
    const file = sine('.aac', 14);
    const before = fs.readFileSync(file);
    const realTrim = peak.trimToHour;
    peak.trimToHour = async () => {
        fs.writeFileSync(path.join(path.dirname(file), '.trim-tmp-x.aac'), 'partial');
        throw new Error('boom');
    };
    try {
        const summary = await run();
        assert.match(summary, /0 trimmed/);
        assert.match(summary, /1 metadata error/);
        assert.ok(before.equals(fs.readFileSync(file)));
    } finally {
        peak.trimToHour = realTrim;
    }
});

test('trimToHour removes its tmp file when ffmpeg fails', opts, async () => {
    const { trimToHour } = require('../handlers/trim-hour');
    const bad = path.join(audioDir, 'radio1', 'radio1-2020-01-01-09.aac');
    fs.writeFileSync(bad, 'not audio');
    await assert.rejects(() => trimToHour(bad, '.aac', KEEP), /trim failed/);
    assert.deepStrictEqual(fs.readdirSync(path.join(audioDir, 'radio1')), ['radio1-2020-01-01-09.aac']);
    assert.strictEqual(fs.readFileSync(bad, 'utf8'), 'not audio');
});

test('hour not yet closed (inside the overlap window): no peaks, no trim; closed: processed', opts, async () => {
    peak.generateAacPeak = (i, o) => fs.writeFileSync(o, '{}');
    const file = sine('.aac', 14);
    // 2020-01-01 08:xx local; 09:02 is inside the 3 min overlap, 09:05 is past it + grace.
    const early = await run({ overlapSeconds: 180, now: new Date(2020, 0, 1, 9, 2, 0) });
    assert.match(early, /0 generated/);
    assert.match(early, /0 trimmed/);
    assert.ok(!fs.existsSync(jsonOf(file)));
    const late = await run({ overlapSeconds: 180, now: new Date(2020, 0, 1, 9, 5, 0) });
    assert.match(late, /1 generated/);
    assert.match(late, /1 trimmed/);
});

test('a multi-part hour goes through the merge cap and is not trimmed again', opts, async () => {
    peak.generateAacPeak = (i, o) => fs.writeFileSync(o, '{}');
    sine('.aac', 7);
    const part = path.join(audioDir, 'radio1', `radio1-${STAMP}.part2.aac`);
    fs.copyFileSync(path.join(audioDir, 'radio1', `radio1-${STAMP}.aac`), part);
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(part, old, old);
    const summary = await run();
    assert.match(summary, /Merged 1 hour/);
    assert.match(summary, /capped/);
    assert.match(summary, /0 trimmed/);
    const d = await peak.probeDurationSeconds(path.join(audioDir, 'radio1', `radio1-${STAMP}.aac`), '.aac');
    assert.ok(Math.abs(d - KEEP) < 0.6, `duration ${d}`);
});
