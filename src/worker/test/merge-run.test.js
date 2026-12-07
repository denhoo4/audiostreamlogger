// Integration test with REAL ffmpeg/ffprobe (the worker image provides them).
// Skipped automatically when ffmpeg is not installed.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const HAVE_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0;
const opts = { skip: HAVE_FFMPEG ? false : 'ffmpeg not installed' };

let tmpDir;
let audioDir;
let db;
let merge;
let peak;
const STAMP = '2020-01-01-08';

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-merge-'));
    audioDir = path.join(tmpDir, 'audio');
    fs.mkdirSync(path.join(audioDir, 'radio1'), { recursive: true });
    process.env.AUDIO_DIR = audioDir;
    merge = require('../handlers/merge-parts');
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
    // Peaks are stubbed: the merge test must not need audiowaveform.
    peak.generateAacPeak = (i, o) => fs.writeFileSync(o, '{}');
});

// Write a sine-wave file; codec/ext chosen by extension. Aged 10 minutes.
function sine(name, { seconds, freq = 440, rate = 44100, channels = 2 }) {
    const out = path.join(audioDir, 'radio1', name);
    const ext = path.extname(name);
    const enc = { '.mp3': ['-c:a', 'libmp3lame'], '.aac': ['-c:a', 'aac', '-f', 'adts'], '.opus': ['-c:a', 'libopus'], '.flac': ['-c:a', 'flac'] }[ext];
    const r = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}:sample_rate=${rate}`, '-ac', String(channels), '-ar', String(rate), ...enc, out]);
    assert.strictEqual(r.status, 0, String(r.stderr));
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(out, old, old);
    return out;
}

const files = () => fs.readdirSync(path.join(audioDir, 'radio1')).sort();
const row = () => db.prepare("SELECT * FROM recordings WHERE stream_folder='radio1'").get();

test('raw ADTS .aac parts are byte-concatenated and the frame count equals the sum', opts, async () => {
    const a = sine(`radio1-${STAMP}.aac`, { seconds: 5 });
    const b = sine(`radio1-${STAMP}.part2.aac`, { seconds: 3, freq: 660 });
    const c = sine(`radio1-${STAMP}.part3.aac`, { seconds: 2, freq: 880 });
    let sum = 0;
    for (const f of [a, b, c]) sum += await merge.aacFrameCount(f);
    fs.writeFileSync(path.join(audioDir, 'radio1', `radio1-${STAMP}.json`), '{"stale":true}');

    const log = [];
    const res = await merge.runMerges({
        db, audioDir, streamFolders: new Set(['radio1']), streamsByFolder: { radio1: { codec: 'aac' } },
        now: new Date(), log, probeDurationSeconds: peak.probeDurationSeconds,
    });

    assert.deepStrictEqual(res, { merged: 1, failed: 0 });
    assert.deepStrictEqual(files(), [`radio1-${STAMP}.aac`], 'only the merged file remains (parts + stale json gone)');
    assert.strictEqual(await merge.aacFrameCount(path.join(audioDir, 'radio1', `radio1-${STAMP}.aac`)), sum);
    assert.match(log.join('\n'), /Merged 1 hour\(s\): radio1 2020-01-01-08 \(3 files, copy\)/);
    const r = row();
    assert.strictEqual(r.segment_count, 1);
    assert.strictEqual(r.status, 'complete');
    assert.strictEqual(r.file_path, `radio1/radio1-${STAMP}.aac`);
    assert.ok(Math.abs(r.duration_seconds - 10) < 0.2, `duration ${r.duration_seconds}`);
});

test('mp3 parts with identical params are stream-copied via the concat demuxer', opts, async () => {
    sine(`radio1-${STAMP}.mp3`, { seconds: 4 });
    sine(`radio1-${STAMP}.part2.mp3`, { seconds: 6, freq: 660 });
    const log = [];
    const res = await merge.runMerges({
        db, audioDir, streamFolders: new Set(['radio1']), streamsByFolder: {},
        now: new Date(), log, probeDurationSeconds: peak.probeDurationSeconds,
    });
    assert.strictEqual(res.merged, 1);
    assert.deepStrictEqual(files(), [`radio1-${STAMP}.mp3`]);
    const d = await peak.probeDurationSeconds(path.join(audioDir, 'radio1', `radio1-${STAMP}.mp3`));
    assert.ok(Math.abs(d - 10) < 0.3, `duration ${d}`);
});

test('mixed codecs are re-encoded to the stream codec from the DB; ext changes, old primary + peak removed', opts, async () => {
    sine(`radio1-${STAMP}.mp3`, { seconds: 4 });
    sine(`radio1-${STAMP}.part2.aac`, { seconds: 6, freq: 660 });
    fs.writeFileSync(path.join(audioDir, 'radio1', `radio1-${STAMP}.json`), '{"stale":true}');
    const log = [];
    const res = await merge.runMerges({
        db, audioDir, streamFolders: new Set(['radio1']),
        streamsByFolder: { radio1: { codec: 'aac', bitrate_kbps: 128 } },
        now: new Date(), log, probeDurationSeconds: peak.probeDurationSeconds,
    });
    assert.strictEqual(res.merged, 1);
    assert.deepStrictEqual(files(), [`radio1-${STAMP}.aac`]);
    assert.match(log.join('\n'), /3 files|2 files, encode/);
    const d = await peak.probeDurationSeconds(path.join(audioDir, 'radio1', `radio1-${STAMP}.aac`), '.aac');
    assert.ok(Math.abs(d - 10) < 0.3, `duration ${d}`);
    assert.strictEqual(row().file_path, `radio1/radio1-${STAMP}.aac`);
});

test('failure keeps every part, removes the temp file and reports it', opts, async () => {
    sine(`radio1-${STAMP}.mp3`, { seconds: 3 });
    fs.writeFileSync(path.join(audioDir, 'radio1', `radio1-${STAMP}.part2.mp3`), 'this is not audio at all');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(path.join(audioDir, 'radio1', `radio1-${STAMP}.part2.mp3`), old, old);
    const log = [];
    const res = await merge.runMerges({
        db, audioDir, streamFolders: new Set(['radio1']), streamsByFolder: {},
        now: new Date(), log, probeDurationSeconds: peak.probeDurationSeconds,
    });
    assert.deepStrictEqual(res, { merged: 0, failed: 1 });
    assert.deepStrictEqual(files(), [`radio1-${STAMP}.mp3`, `radio1-${STAMP}.part2.mp3`]);
    assert.match(log.join('\n'), /Merge failed for radio1 2020-01-01-08 \(parts kept\)/);
});

test('a zero-byte part is ignored and removed after a successful merge', opts, async () => {
    sine(`radio1-${STAMP}.mp3`, { seconds: 3 });
    sine(`radio1-${STAMP}.part2.mp3`, { seconds: 3, freq: 660 });
    const empty = path.join(audioDir, 'radio1', `radio1-${STAMP}.part3.mp3`);
    fs.writeFileSync(empty, '');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(empty, old, old);
    const res = await merge.runMerges({
        db, audioDir, streamFolders: new Set(['radio1']), streamsByFolder: {},
        now: new Date(), log: [], probeDurationSeconds: peak.probeDurationSeconds,
    });
    assert.strictEqual(res.merged, 1);
    assert.deepStrictEqual(files(), [`radio1-${STAMP}.mp3`]);
});

test('runPeakfileGenerator merges first and generates the waveform from the final file only', opts, async () => {
    sine(`radio1-${STAMP}.aac`, { seconds: 4 });
    sine(`radio1-${STAMP}.part2.aac`, { seconds: 4, freq: 660 });
    const peaked = [];
    peak.generateAacPeak = (inPath, outPath) => {
        // At this moment the parts must already be merged away.
        peaked.push({ inPath: path.basename(inPath), others: files() });
        fs.writeFileSync(outPath, '{}');
    };
    const summary = await peak.runPeakfileGenerator(db);
    assert.strictEqual(peaked.length, 1, 'exactly one waveform');
    assert.strictEqual(peaked[0].inPath, `radio1-${STAMP}.aac`);
    assert.deepStrictEqual(peaked[0].others, [`radio1-${STAMP}.aac`], 'no part existed when the waveform ran');
    assert.deepStrictEqual(files(), [`radio1-${STAMP}.aac`, `radio1-${STAMP}.json`]);
    assert.match(summary, /Merged 1 hour\(s\)/);
});
// Cap: parts that sum to more than an hour (test uses a 10 s "hour").
async function capCase(ext, streamsByFolder = {}) {
    sine(`radio1-${STAMP}.${ext}`, { seconds: 6 });
    sine(`radio1-${STAMP}.part2.${ext}`, { seconds: 6, freq: 660 });
    const log = [];
    const res = await merge.runMerges({
        db, audioDir, streamFolders: new Set(['radio1']), streamsByFolder,
        now: new Date(), log, probeDurationSeconds: peak.probeDurationSeconds, hourSeconds: 10,
    });
    assert.strictEqual(res.merged, 1, log.join('\n'));
    assert.deepStrictEqual(files(), [`radio1-${STAMP}.${ext}`]);
    const d = await peak.probeDurationSeconds(path.join(audioDir, 'radio1', `radio1-${STAMP}.${ext}`), `.${ext}`);
    assert.ok(d <= 10.05 && d > 9, `duration ${d}`);
    assert.ok(log.some((l) => /capped 12s to 10s/.test(l)), log.join('\n'));
}
test('capped merge: raw ADTS .aac (copy) is trimmed to the hour', opts, () => capCase('aac'));
test('capped merge: mp3 stream copy is trimmed to the hour', opts, () => capCase('mp3'));
test('capped merge: re-encode path is trimmed to the hour', opts, async () => {
    sine(`radio1-${STAMP}.mp3`, { seconds: 6 });
    sine(`radio1-${STAMP}.part2.flac`, { seconds: 6, freq: 660 });
    const log = [];
    const res = await merge.runMerges({
        db, audioDir, streamFolders: new Set(['radio1']), streamsByFolder: { radio1: { codec: 'mp3', bitrate_kbps: 128 } },
        now: new Date(), log, probeDurationSeconds: peak.probeDurationSeconds, hourSeconds: 10,
    });
    assert.strictEqual(res.merged, 1, log.join('\n'));
    const d = await peak.probeDurationSeconds(path.join(audioDir, 'radio1', `radio1-${STAMP}.mp3`), '.mp3');
    assert.ok(d <= 10.1 && d > 9, `duration ${d}`);
});
test('uncapped merges below the hour are unchanged and default cap is 3600', opts, async () => {
    assert.strictEqual(merge.HOUR_SECONDS, 3600);
    sine(`radio1-${STAMP}.mp3`, { seconds: 4 });
    sine(`radio1-${STAMP}.part2.mp3`, { seconds: 4 });
    const log = [];
    await merge.runMerges({ db, audioDir, streamFolders: new Set(['radio1']), streamsByFolder: {}, now: new Date(), log, probeDurationSeconds: peak.probeDurationSeconds });
    assert.ok(!log.some((l) => /capped/.test(l)));
});
