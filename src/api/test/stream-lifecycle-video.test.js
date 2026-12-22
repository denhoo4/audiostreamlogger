/**
 * Video stream lifecycle (FEAT-001 T1.3): rename/delete handle video/<folder>
 * AND audio/<folder>-audio plus the derived row. Temp dirs only: AUDIO_DIR and
 * VIDEO_DIR point at a throwaway root.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../db/schema');
const { amsterdamSlot } = require('../lib/amsterdam-slot');
let root;
let audioDir;
let videoDir;
let db;
let lifecycle;
let streams;
before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-lifecycle-video-'));
    audioDir = path.join(root, 'audio');
    videoDir = path.join(root, 'video');
    process.env.AUDIO_DIR = audioDir;
    process.env.VIDEO_DIR = videoDir;
    db = new DatabaseSync(path.join(root, 'app.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    const dbModulePath = require.resolve('../db');
    require.cache[dbModulePath] = { id: dbModulePath, filename: dbModulePath, loaded: true, exports: db };
    applySchema(db);
    lifecycle = require('../services/stream-lifecycle');
    streams = require('../services/streams');
});
after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.AUDIO_DIR;
    delete process.env.VIDEO_DIR;
});
let video;
beforeEach(() => {
    db.exec('DELETE FROM streams; DELETE FROM recordings;');
    fs.rmSync(audioDir, { recursive: true, force: true });
    fs.rmSync(videoDir, { recursive: true, force: true });
    video = streams.createStream({ country: 'NL', name: 'Vis', folder: 'vis', url: 'https://x/live', kind: 'video' });
    fs.mkdirSync(path.join(videoDir, 'vis'), { recursive: true });
    fs.mkdirSync(path.join(audioDir, 'vis-audio'), { recursive: true });
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-22-10.mkv'), 'v'.repeat(100));
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-22-10.part2.mkv'), 'v'.repeat(50));
    fs.writeFileSync(path.join(audioDir, 'vis-audio', 'vis-audio-2026-10-22-10.aac'), 'a'.repeat(10));
    fs.writeFileSync(path.join(audioDir, 'vis-audio', 'vis-audio-2026-10-22-10.json'), '{}');
    const ins = db.prepare("INSERT INTO recordings (stream_folder,date,hour,file_path,status) VALUES (?,?,?,?,'complete')");
    ins.run('vis', '2026-10-22', '10', path.join(videoDir, 'vis', 'vis-2026-10-22-10.mkv'));
    ins.run('vis-audio', '2026-10-22', '10', path.join(audioDir, 'vis-audio', 'vis-audio-2026-10-22-10.aac'));
});
test('deletionImpact counts both directories of a video stream', () => {
    const impact = lifecycle.deletionImpact('vis', { kind: 'video' });
    assert.deepStrictEqual(impact, { folder: 'vis', fileCount: 4, totalBytes: 100 + 50 + 10 + 2, recordingNow: false });
    assert.strictEqual(lifecycle.deletionImpact('vis').fileCount, 4, 'the footprint follows the rows, not the kind argument');
});
test('delete removes both dirs, both rows sets and the derived stream', () => {
    const res = lifecycle.deleteStreamWithFolder(video.id);
    assert.strictEqual(res.fsError, null);
    assert.ok(!fs.existsSync(path.join(videoDir, 'vis')));
    assert.ok(!fs.existsSync(path.join(audioDir, 'vis-audio')));
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM streams').get().n, 0);
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM recordings').get().n, 0);
});
test('delete succeeds while the derived audio folder records the current hour', () => {
    const slot = amsterdamSlot(new Date());
    db.prepare("INSERT OR REPLACE INTO recordings (stream_folder,date,hour,file_path,status) VALUES ('vis-audio',?,?,'/x.aac','recording')").run(slot.date, slot.hour);
    assert.strictEqual(lifecycle.deletionImpact('vis', { kind: 'video' }).recordingNow, true);
    const res = lifecycle.deleteStreamWithFolder(video.id, { sweepDelayMs: null });
    assert.strictEqual(res.wasRecording, true);
    assert.ok(!fs.existsSync(path.join(videoDir, 'vis')));
    assert.ok(!fs.existsSync(path.join(audioDir, 'vis-audio')));
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM streams').get().n, 0);
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM recordings').get().n, 0);
});
test('rename moves video and audio folders, files and rows', () => {
    const res = lifecycle.renameStreamFolder('vis', 'vis2', { kind: 'video' });
    assert.strictEqual(res.rowsRepointed, 2);
    assert.deepStrictEqual(fs.readdirSync(path.join(videoDir, 'vis2')).sort(), ['vis2-2026-10-22-10.mkv', 'vis2-2026-10-22-10.part2.mkv']);
    assert.deepStrictEqual(fs.readdirSync(path.join(audioDir, 'vis2-audio')).sort(), ['vis2-audio-2026-10-22-10.aac', 'vis2-audio-2026-10-22-10.json']);
    const rows = db.prepare('SELECT stream_folder, file_path FROM recordings ORDER BY stream_folder').all();
    assert.deepStrictEqual(rows.map((r) => ({ ...r })), [
        { stream_folder: 'vis2', file_path: path.join(videoDir, 'vis2', 'vis2-2026-10-22-10.mkv') },
        { stream_folder: 'vis2-audio', file_path: path.join(audioDir, 'vis2-audio', 'vis2-audio-2026-10-22-10.aac') },
    ]);
});
test('rename is refused up front when the derived target exists, nothing moved', () => {
    fs.mkdirSync(path.join(audioDir, 'vis2-audio'), { recursive: true });
    assert.throws(() => lifecycle.renameStreamFolder('vis', 'vis2', { kind: 'video' }), lifecycle.RenameValidationError);
    assert.ok(fs.existsSync(path.join(videoDir, 'vis', 'vis-2026-10-22-10.mkv')));
    assert.ok(!fs.existsSync(path.join(videoDir, 'vis2')));
});
test('path traversal in a video folder is refused', () => {
    assert.throws(() => lifecycle.renameStreamFolder('vis', '../evil', { kind: 'video' }), lifecycle.RenameValidationError);
});

const seedMp4Hour = () => {
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-22-11.mp4'), 'v'.repeat(20));
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-22-11.part2.mp4'), 'v'.repeat(5));
    db.prepare("INSERT INTO recordings (stream_folder,date,hour,file_path,status) VALUES ('vis','2026-10-22','11',?,'complete')")
        .run(path.join(videoDir, 'vis', 'vis-2026-10-22-11.mp4'));
};
test('mixed mkv/mp4 history: rename moves both extensions', () => {
    seedMp4Hour();
    lifecycle.renameStreamFolder('vis', 'vis2', { kind: 'video' });
    assert.deepStrictEqual(fs.readdirSync(path.join(videoDir, 'vis2')).sort(), [
        'vis2-2026-10-22-10.mkv', 'vis2-2026-10-22-10.part2.mkv', 'vis2-2026-10-22-11.mp4', 'vis2-2026-10-22-11.part2.mp4',
    ]);
});
test('mixed mkv/mp4 history: deletion counts and removes both extensions', () => {
    seedMp4Hour();
    assert.strictEqual(lifecycle.deletionImpact('vis', { kind: 'video' }).fileCount, 6);
    assert.strictEqual(lifecycle.deleteStreamWithFolder(video.id).fsError, null);
    assert.ok(!fs.existsSync(path.join(videoDir, 'vis')));
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM recordings').get().n, 0);
});
