/**
 * GET /api/video/hour: availability of the video file of one hour. Temp DB and
 * a throwaway VIDEO_DIR; the file name always comes from the recordings row.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../db/schema');
let root;
let videoDir;
let audioDir;
let db;
let server;
let base;
before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-videohour-'));
    videoDir = path.join(root, 'video');
    audioDir = path.join(root, 'audio');
    process.env.VIDEO_DIR = videoDir;
    process.env.AUDIO_DIR = audioDir;
    db = new DatabaseSync(path.join(root, 'app.db'));
    const dbModulePath = require.resolve('../db');
    require.cache[dbModulePath] = { id: dbModulePath, filename: dbModulePath, loaded: true, exports: db };
    applySchema(db);
    const app = express();
    app.use('/api/video', require('../routes/video'));
    await new Promise((r) => {
        server = app.listen(0, '127.0.0.1', r);
    });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    await new Promise((r) => server.close(r));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.VIDEO_DIR;
    delete process.env.AUDIO_DIR;
});
beforeEach(() => {
    db.exec('DELETE FROM streams; DELETE FROM recordings;');
    fs.rmSync(audioDir, { recursive: true, force: true });
    fs.rmSync(videoDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(videoDir, 'vis'), { recursive: true });
    db.exec("INSERT INTO streams (country,name,folder,url,kind) VALUES ('NL','Vis','vis','https://x/l','video'),('NL','Radio','radio','https://x/a','audio')");
});
const get = async (qs) => {
    const res = await fetch(`${base}/api/video/hour?${qs}`);
    return { status: res.status, body: await res.json() };
};
function addRow(file, extra = {}) {
    const r = { status: 'complete', segment_count: 1, duration_seconds: 3601.5, size_bytes: 1, width: 1920, height: 1080, video_codec: 'h264', av_offset_ms: 0, ...extra };
    db.prepare(
        'INSERT INTO recordings (stream_folder,date,hour,file_path,status,duration_seconds,size_bytes,segment_count,width,height,video_codec,av_offset_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run('vis', '2026-10-23', '14', path.join(videoDir, 'vis', file), r.status, r.duration_seconds, r.size_bytes, r.segment_count, r.width, r.height, r.video_codec, r.av_offset_ms);
}
const Q = 'folder=vis&date=2026-10-23&hour=14';
test('final mkv hour: available, final, details from the row, size from disk', async () => {
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-23-14.mkv'), 'x'.repeat(1234));
    addRow('vis-2026-10-23-14.mkv');
    const { status, body } = await get(Q);
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body, {
        available: true, final: true, url: '/video/vis/vis-2026-10-23-14.mkv', file: 'vis-2026-10-23-14.mkv',
        ext: 'mkv', container: 'matroska', duration_seconds: 3601.5, size_bytes: 1234, width: 1920, height: 1080,
        video_codec: 'h264', av_offset_ms: 0, status: 'complete', audio: null,
    });
});
test('final mp4 hour: url, file and ext follow the real file', async () => {
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-23-14.mp4'), 'x'.repeat(99));
    addRow('vis-2026-10-23-14.mp4');
    const { body } = await get(Q);
    assert.deepStrictEqual(
        [body.available, body.final, body.url, body.file, body.ext, body.container, body.size_bytes],
        [true, true, '/video/vis/vis-2026-10-23-14.mp4', 'vis-2026-10-23-14.mp4', 'mp4', 'mp4', 99]
    );
});
test('mixed history: an .mkv hour and an .mp4 hour of one folder each return their own file', async () => {
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-23-13.mkv'), 'x');
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-23-14.mp4'), 'x');
    const ins = db.prepare("INSERT INTO recordings (stream_folder,date,hour,file_path,status,segment_count,duration_seconds,media_type) VALUES ('vis','2026-10-23',?,?,'complete',1,3600,'video')");
    ins.run('13', path.join(videoDir, 'vis', 'vis-2026-10-23-13.mkv'));
    ins.run('14', path.join(videoDir, 'vis', 'vis-2026-10-23-14.mp4'));
    const a = (await get('folder=vis&date=2026-10-23&hour=13')).body;
    const b = (await get(Q)).body;
    assert.deepStrictEqual([a.ext, a.container, a.final, b.ext, b.container, b.final], ['mkv', 'matroska', true, 'mp4', 'mp4', true]);
});
test('row names a .mkv but the worker finalised it as .mp4: the .mp4 is found', async () => {
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-23-14.mp4'), 'x');
    addRow('vis-2026-10-23-14.mkv');
    const { body } = await get(Q);
    assert.deepStrictEqual([body.file, body.final], ['vis-2026-10-23-14.mp4', true]);
});
test('an mp4 hour that is still recording or has unmerged parts is not final', async () => {
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-23-14.mp4'), 'x');
    addRow('vis-2026-10-23-14.mp4', { status: 'recording' });
    assert.strictEqual((await get(Q)).body.final, false);
    db.exec('DELETE FROM recordings');
    addRow('vis-2026-10-23-14.mp4', { status: 'partial', segment_count: 2 });
    assert.strictEqual((await get(Q)).body.final, false);
});
test('a complete hour the worker has not processed yet is available but not final', async () => {
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-23-14.mp4'), 'x');
    addRow('vis-2026-10-23-14.mp4', { duration_seconds: null, av_offset_ms: null });
    const waiting = (await get(Q)).body;
    assert.deepStrictEqual([waiting.available, waiting.final, waiting.status], [true, false, 'complete']);
    db.exec('UPDATE recordings SET duration_seconds = 3600.08, av_offset_ms = 0');
    assert.strictEqual((await get(Q)).body.final, true);
});
test('a .ts file, a recording hour, and unmerged parts are available but not final', async () => {
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-23-14.ts'), 'x');
    addRow('vis-2026-10-23-14.ts');
    assert.deepStrictEqual([(await get(Q)).body.available, (await get(Q)).body.final], [true, false]);
    db.exec('DELETE FROM recordings');
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-23-14.mkv'), 'x');
    addRow('vis-2026-10-23-14.mkv', { status: 'recording' });
    assert.strictEqual((await get(Q)).body.final, false);
    db.exec('DELETE FROM recordings');
    addRow('vis-2026-10-23-14.mkv', { status: 'partial', segment_count: 2 });
    assert.strictEqual((await get(Q)).body.final, false);
});
test('row names a .ts that was remuxed to .mkv: the final file is found', async () => {
    fs.writeFileSync(path.join(videoDir, 'vis', 'vis-2026-10-23-14.mkv'), 'x');
    addRow('vis-2026-10-23-14.ts');
    const { body } = await get(Q);
    assert.deepStrictEqual([body.available, body.file, body.final], [true, 'vis-2026-10-23-14.mkv', true]);
});
test('no row, no file, audio folder or unknown folder: available=false', async () => {
    assert.deepStrictEqual((await get(Q)).body, { available: false, final: false, audio: null });
    addRow('vis-2026-10-23-14.mkv'); // row but no file on disk
    assert.strictEqual((await get(Q)).body.available, false);
    assert.strictEqual((await get('folder=radio&date=2026-10-23&hour=14')).body.available, false);
    assert.strictEqual((await get('folder=nope&date=2026-10-23&hour=14')).body.available, false);
});
test('strict parameter validation and traversal are rejected with 400', async () => {
    for (const [qs, field] of [
        ['date=2026-10-23&hour=14', 'folder'],
        ['folder=..%2F..%2Fetc&date=2026-10-23&hour=14', 'folder'],
        ['folder=vis%2F..&date=2026-10-23&hour=14', 'folder'],
        ['folder=VIS&date=2026-10-23&hour=14', 'folder'],
        ['folder=vis&date=2026-1-23&hour=14', 'date'],
        ['folder=vis&date=2026-10-23&hour=24', 'hour'],
        ['folder=vis&date=2026-10-23&hour=7', 'hour'],
        ['folder=vis&folder=vis2&date=2026-10-23&hour=14', 'folder'],
    ]) {
        const r = await get(qs);
        assert.strictEqual(r.status, 400, qs);
        assert.strictEqual(r.body.field, field, qs);
    }
});
test('a hostile file_path in the row cannot escape the video folder', async () => {
    fs.writeFileSync(path.join(root, 'secret.mkv'), 'x');
    db.prepare("INSERT INTO recordings (stream_folder,date,hour,file_path,status) VALUES ('vis','2026-10-23','14',?, 'complete')").run('../../secret.mkv');
    assert.strictEqual((await get(Q)).body.available, false);
});

// --- mixed history of a stream converted between audio and video ------------
const put = (file, content = 'x') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
};
test('video stream: the audio of the hour comes from the companion folder', async () => {
    put(path.join(videoDir, 'vis', 'vis-2026-10-23-14.mkv'));
    put(path.join(audioDir, 'vis-audio', 'vis-audio-2026-10-23-14.aac'));
    addRow('vis-2026-10-23-14.mkv');
    const { body } = await get(Q);
    assert.strictEqual(body.available, true);
    assert.deepStrictEqual(body.audio, { folder: 'vis-audio', ext: 'aac' });
});
test('video stream, old audio-only hour (from before the conversion): no video, audio from the plain folder', async () => {
    put(path.join(audioDir, 'vis', 'vis-2026-10-23-14.mp3'));
    db.prepare("INSERT INTO recordings (stream_folder,date,hour,file_path,status,media_type) VALUES ('vis','2026-10-23','14',?, 'complete','audio')")
        .run(path.join(audioDir, 'vis', 'vis-2026-10-23-14.mp3'));
    const { body } = await get(Q);
    assert.deepStrictEqual(body, { available: false, final: false, audio: { folder: 'vis', ext: 'mp3' } });
});
test('audio stream with an old video hour: video offered, audio from the dormant companion', async () => {
    db.exec("INSERT INTO streams (country,name,folder,url,kind,derived_from) SELECT 'NL','Radio (audio)','radio-audio','https://x/a','audio',id FROM streams WHERE folder = 'radio'");
    put(path.join(videoDir, 'radio', 'radio-2026-10-23-14.mkv'));
    put(path.join(audioDir, 'radio-audio', 'radio-audio-2026-10-23-14.aac'));
    db.prepare("INSERT INTO recordings (stream_folder,date,hour,file_path,status,media_type) VALUES ('radio','2026-10-23','14',?, 'complete','video')")
        .run(path.join(videoDir, 'radio', 'radio-2026-10-23-14.mkv'));
    const { body } = await get('folder=radio&date=2026-10-23&hour=14');
    assert.strictEqual(body.available, true);
    assert.strictEqual(body.url, '/video/radio/radio-2026-10-23-14.mkv');
    assert.deepStrictEqual(body.audio, { folder: 'radio-audio', ext: 'aac' });
});
test('audio stream, plain audio hour (no video row): not available, audio in its own folder', async () => {
    put(path.join(audioDir, 'radio', 'radio-2026-10-23-14.mp3'));
    db.prepare("INSERT INTO recordings (stream_folder,date,hour,file_path,status,media_type) VALUES ('radio','2026-10-23','14','radio-2026-10-23-14.mp3','complete','audio')").run();
    assert.deepStrictEqual((await get('folder=radio&date=2026-10-23&hour=14')).body, { available: false, final: false, audio: { folder: 'radio', ext: 'mp3' } });
});
test('a derived companion folder is never answered as a stream', async () => {
    db.exec("INSERT INTO streams (country,name,folder,url,kind,derived_from) SELECT 'NL','Vis (audio)','vis-audio','https://x/l','audio',id FROM streams WHERE folder = 'vis'");
    assert.deepStrictEqual((await get('folder=vis-audio&date=2026-10-23&hour=14')).body, { available: false, final: false });
});
