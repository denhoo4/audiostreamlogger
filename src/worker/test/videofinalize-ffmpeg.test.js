// ffmpeg-backed videofinalize tests. They need real ffmpeg/ffprobe (the worker
// image has them, the dev host may not) and are skipped when ffmpeg is absent.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync, execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { runVideoFinalize } = require('../handlers/videofinalize');

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const skip = HAS_FFMPEG ? false : 'ffmpeg/ffprobe not installed';
const NOW = new Date(2026, 9, 23, 12, 0, 0);
const STAMP = '2026-10-23-10';
let tmp, videoDir, audioDir, db;

function gen(out, seconds, extra = []) {
    execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', `testsrc=size=320x180:rate=25:duration=${seconds}`,
        '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', ...extra, out,
    ]);
}
const probe = (f, entries) =>
    JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'json', f]).toString());

before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-vfin-ff-'));
    videoDir = path.join(tmp, 'video');
    audioDir = path.join(tmp, 'audio');
    fs.mkdirSync(path.join(videoDir, 'tv'), { recursive: true });
    db = new DatabaseSync(':memory:');
    db.exec(`
CREATE TABLE streams (id INTEGER PRIMARY KEY AUTOINCREMENT, folder TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'audio', derived_from INTEGER, video_container TEXT);
CREATE TABLE recordings (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL,
  file_path TEXT NOT NULL, status TEXT NOT NULL, duration_seconds REAL, size_bytes INTEGER, segment_count INTEGER NOT NULL DEFAULT 1,
  width INTEGER, height INTEGER, video_codec TEXT, av_offset_ms INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (stream_folder, date, hour));
INSERT INTO streams (folder, kind) VALUES ('tv', 'video');
INSERT INTO streams (folder, kind, derived_from) VALUES ('tv-audio', 'audio', 1);`);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const run = () =>
    runVideoFinalize(db, { videoDir, audioDir, now: NOW, keepSeconds: 60, overlapSeconds: 180 });

test('a 3 minute h264+aac .ts becomes a ~60 s faststart .mp4 with row, audio and no .ts', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    gen(path.join(dir, `tv-${STAMP}.ts`), 180, ['-f', 'mpegts']);
    fs.writeFileSync(path.join(dir, 'tv-2026-10-23-11.mkv'), 'next hour exists');
    const out = await run();
    const mp4 = path.join(dir, `tv-${STAMP}.mp4`);
    assert.ok(fs.existsSync(mp4), out);
    assert.ok(!fs.existsSync(path.join(dir, `tv-${STAMP}.ts`)));
    const dur = Number(probe(mp4, 'format=duration').format.duration);
    assert.ok(Math.abs(dur - 60) <= 2.5, `duration ${dur}`);
    // faststart: the moov atom sits before mdat
    const head = fs.readFileSync(mp4).subarray(0, 64 * 1024).toString('latin1');
    assert.ok(head.indexOf('moov') !== -1 && head.indexOf('moov') < (head.indexOf('mdat') === -1 ? Infinity : head.indexOf('mdat')));
    const r = db.prepare("SELECT * FROM recordings WHERE stream_folder='tv'").get();
    assert.strictEqual(r.file_path, `tv/tv-${STAMP}.mp4`);
    assert.strictEqual(r.width, 320);
    assert.strictEqual(r.height, 180);
    assert.strictEqual(r.video_codec, 'h264');
    assert.ok(r.av_offset_ms >= 0);
    assert.ok(Math.abs(r.duration_seconds - dur) < 0.01);
    assert.strictEqual(r.size_bytes, fs.statSync(mp4).size);
    assert.ok(fs.existsSync(path.join(audioDir, 'tv-audio', `tv-audio-${STAMP}.aac`)));
    assert.strictEqual(db.prepare("SELECT video_container FROM streams WHERE id=1").get().video_container, 'mp4');
});

test('an .mkv keeps its source stream tags through the cut and two parts are joined', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    fs.rmSync(path.join(audioDir, 'tv-audio'), { recursive: true, force: true });
    const stamp = '2026-10-23-09';
    gen(path.join(dir, `tv-${stamp}.mkv`), 40, ['-metadata:s:a:0', 'language=dut', '-metadata:s:v:0', 'comment=src']);
    gen(path.join(dir, `tv-${stamp}.part2.mkv`), 40, ['-metadata:s:a:0', 'language=dut', '-metadata:s:v:0', 'comment=src']);
    const out = await run();
    const f = path.join(dir, `tv-${stamp}.mkv`);
    assert.ok(!fs.existsSync(path.join(dir, `tv-${stamp}.part2.mkv`)), out);
    const dur = Number(probe(f, 'format=duration').format.duration);
    assert.ok(Math.abs(dur - 60) <= 2.5, `duration ${dur}`);
    const tags = probe(f, 'stream=codec_type:stream_tags').streams;
    assert.ok(tags.some((s) => s.codec_type === 'audio' && s.tags && s.tags.language === 'dut'));
    assert.ok(tags.some((s) => s.codec_type === 'video' && s.tags && (s.tags.COMMENT || s.tags.comment) === 'src'));
    assert.strictEqual(db.prepare("SELECT segment_count FROM recordings WHERE hour='09'").get().segment_count, 1);
    assert.ok(fs.readdirSync(dir).every((n) => !n.startsWith('.trim-tmp-')));
});
