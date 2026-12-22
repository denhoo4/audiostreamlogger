/**
 * PUT /api/streams/:id with a changed `kind` (audio <-> video conversion).
 * Temp DB + temp AUDIO_DIR/VIDEO_DIR; the probe is a fake in require.cache so no
 * network is touched. Covers: refusal for an audio-only source, acceptance for a
 * video source, companion create/reuse, history intact, effective kind
 * validation, footprint delete/rename of a converted stream.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../db/schema');
const { ProbeInputError } = require('../lib/probe-stream-url');
let tmpDir;
let audioDir;
let videoDir;
let db;
let server;
let baseUrl;
let probeImpl;
let probeCalls;
before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-convert-'));
    audioDir = path.join(tmpDir, 'audio');
    videoDir = path.join(tmpDir, 'video');
    process.env.AUDIO_DIR = audioDir;
    process.env.VIDEO_DIR = videoDir;
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    const dbModulePath = require.resolve('../db');
    require.cache[dbModulePath] = { id: dbModulePath, filename: dbModulePath, loaded: true, exports: db };
    const probeModulePath = require.resolve('../lib/probe-stream-url');
    require.cache[probeModulePath] = {
        id: probeModulePath,
        filename: probeModulePath,
        loaded: true,
        exports: { probeStreamUrl: (url, opts) => { probeCalls.push([url, opts]); return probeImpl(url, opts); }, ProbeInputError },
    };
    applySchema(db);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.session = { userId: 1, username: 'admin' }; next(); });
    app.use('/api', require('../routes/api'));
    app.use('/api/analysis', require('../routes/analysis'));
    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', () => { baseUrl = `http://127.0.0.1:${server.address().port}`; resolve(); });
    });
});
after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.AUDIO_DIR;
    delete process.env.VIDEO_DIR;
});
beforeEach(() => {
    db.exec('DELETE FROM streams; DELETE FROM recordings;');
    fs.rmSync(audioDir, { recursive: true, force: true });
    fs.rmSync(videoDir, { recursive: true, force: true });
    probeCalls = [];
    probeImpl = async () => ({ reachable: true, detail: 'ok', video: { height: 1080, videoCodec: 'h264' } });
});
function reqJson(method, pathname, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
    }
    return fetch(`${baseUrl}${pathname}`, opts).then(async (res) => ({ status: res.status, body: await res.json().catch(() => undefined) }));
}
const AUDIO = { country: 'NL', name: 'Conv', folder: 'conv', url: 'https://example.com/live.m3u8', codec: 'mp3', bitrate_kbps: 160 };
const VIDEO = { country: 'NL', name: 'Conv', folder: 'conv', url: 'https://example.com/live.m3u8', kind: 'video' };
const rows = () => db.prepare('SELECT folder, kind, derived_from, name FROM streams ORDER BY id').all().map((r) => ({ ...r }));
function seedHour(base, folder, stamp, ext, mediaType) {
    fs.mkdirSync(path.join(base, folder), { recursive: true });
    const file = path.join(base, folder, `${folder}-${stamp}.${ext}`);
    fs.writeFileSync(file, 'x');
    const [date, hour] = [stamp.slice(0, 10), stamp.slice(11)];
    db.prepare("INSERT INTO recordings (stream_folder,date,hour,file_path,status,media_type) VALUES (?,?,?,?,'complete',?)").run(folder, date, hour, file, mediaType);
    return file;
}
const recordingRows = () => db.prepare('SELECT stream_folder, date, hour, file_path, media_type FROM recordings ORDER BY id').all().map((r) => ({ ...r }));
const TO_AUDIO = { ...AUDIO, kind: 'audio' };

test('audio -> video is refused (422, nothing changes) when the probe finds no video', async () => {
    const created = (await reqJson('POST', '/api/streams', AUDIO)).body;
    probeImpl = async () => ({ reachable: true, detail: 'reachable audio stream', video: undefined });
    const res = await reqJson('PUT', `/api/streams/${created.id}`, { ...VIDEO, codec: undefined });
    assert.strictEqual(res.status, 422);
    assert.strictEqual(res.body.field, 'kind');
    assert.match(res.body.error, /^source has no video stream: /);
    assert.deepStrictEqual(rows(), [{ folder: 'conv', kind: 'audio', derived_from: null, name: 'Conv' }]);
    assert.strictEqual(probeCalls.length, 1);
    assert.strictEqual(probeCalls[0][0], VIDEO.url);
    assert.strictEqual(probeCalls[0][1].kind, 'video');
});
test('audio -> video is refused when the source is unreachable or the probe throws', async () => {
    const created = (await reqJson('POST', '/api/streams', AUDIO)).body;
    probeImpl = async () => ({ reachable: false, detail: 'HTTP 404' });
    assert.strictEqual((await reqJson('PUT', `/api/streams/${created.id}`, VIDEO)).status, 422);
    probeImpl = async () => { throw new Error('boom'); };
    assert.strictEqual((await reqJson('PUT', `/api/streams/${created.id}`, VIDEO)).status, 422);
    probeImpl = async () => { throw new ProbeInputError('bad url'); };
    const bad = await reqJson('PUT', `/api/streams/${created.id}`, VIDEO);
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.body.field, 'url');
    assert.strictEqual(rows()[0].kind, 'audio');
});
test('audio -> video with a video source: companion created, quality nulled, history untouched', async () => {
    const created = (await reqJson('POST', '/api/streams', AUDIO)).body;
    const oldFile = seedHour(audioDir, 'conv', '2026-10-22-10', 'mp3', 'audio');
    const res = await reqJson('PUT', `/api/streams/${created.id}`, VIDEO);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.kind, 'video');
    assert.strictEqual(res.body.codec, 'aac');
    assert.strictEqual(res.body.bitrate_kbps, null);
    assert.deepStrictEqual(res.body.conversion, { from: 'audio', to: 'video', effective: 'next_hour' });
    assert.strictEqual(res.body.derived.folder, 'conv-audio');
    assert.deepStrictEqual(rows().map((r) => [r.folder, r.kind, r.derived_from === null ? null : 'x']), [['conv', 'video', null], ['conv-audio', 'audio', 'x']]);
    assert.deepStrictEqual(recordingRows(), [{ stream_folder: 'conv', date: '2026-10-22', hour: '10', file_path: oldFile, media_type: 'audio' }]);
    assert.ok(fs.existsSync(oldFile));
});
test('video -> audio keeps the companion row (dormant) and every recording row', async () => {
    const created = (await reqJson('POST', '/api/streams', VIDEO)).body;
    const vf = seedHour(videoDir, 'conv', '2026-10-22-10', 'mkv', 'video');
    const af = seedHour(audioDir, 'conv-audio', '2026-10-22-10', 'aac', 'audio');
    const res = await reqJson('PUT', `/api/streams/${created.id}`, TO_AUDIO);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.kind, 'audio');
    assert.strictEqual(res.body.codec, 'mp3');
    assert.strictEqual(res.body.bitrate_kbps, 160);
    assert.deepStrictEqual(res.body.conversion, { from: 'video', to: 'audio', effective: 'next_hour' });
    assert.strictEqual(probeCalls.length, 0, 'no probe for video -> audio');
    assert.deepStrictEqual(rows().map((r) => [r.folder, r.kind]), [['conv', 'audio'], ['conv-audio', 'audio']]);
    assert.strictEqual(recordingRows().length, 2);
    assert.ok(fs.existsSync(vf) && fs.existsSync(af));
});
test('round trip audio -> video -> audio -> video reuses the one companion row', async () => {
    const created = (await reqJson('POST', '/api/streams', AUDIO)).body;
    assert.strictEqual((await reqJson('PUT', `/api/streams/${created.id}`, VIDEO)).status, 200);
    const companionId = rows().length === 2 && db.prepare('SELECT id FROM streams WHERE derived_from IS NOT NULL').get().id;
    assert.strictEqual((await reqJson('PUT', `/api/streams/${created.id}`, TO_AUDIO)).status, 200);
    const back = await reqJson('PUT', `/api/streams/${created.id}`, { ...VIDEO, name: 'Renamed' });
    assert.strictEqual(back.status, 200);
    assert.strictEqual(back.body.derived.id, companionId);
    assert.deepStrictEqual(rows().map((r) => r.name), ['Renamed', 'Renamed (audio)']);
    assert.strictEqual(rows().length, 2);
});
test('a foreign stream on <folder>-audio blocks audio -> video with 409 and changes nothing', async () => {
    const created = (await reqJson('POST', '/api/streams', AUDIO)).body;
    await reqJson('POST', '/api/streams', { ...AUDIO, name: 'Other', folder: 'conv-audio' });
    const res = await reqJson('PUT', `/api/streams/${created.id}`, VIDEO);
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.error, 'folder conv-audio already in use');
    assert.deepStrictEqual(rows().map((r) => r.kind), ['audio', 'audio']);
});
test('validation uses the effective kind: video body with quality fields is rejected, audio body without quality is fine', async () => {
    const created = (await reqJson('POST', '/api/streams', AUDIO)).body;
    const bad = await reqJson('PUT', `/api/streams/${created.id}`, { ...VIDEO, codec: 'mp3' });
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.body.field, 'codec');
    assert.strictEqual(probeCalls.length, 0, 'validation runs before the probe');
    const same = await reqJson('PUT', `/api/streams/${created.id}`, { ...AUDIO, kind: 'audio', name: 'Same' });
    assert.strictEqual(same.status, 200);
    assert.strictEqual(same.body.conversion, undefined);
});
test('a converted stream can be renamed: video/, audio/ history and companion move, rows re-point per base', async () => {
    const created = (await reqJson('POST', '/api/streams', AUDIO)).body;
    seedHour(audioDir, 'conv', '2026-10-22-10', 'mp3', 'audio');
    assert.strictEqual((await reqJson('PUT', `/api/streams/${created.id}`, VIDEO)).status, 200);
    seedHour(videoDir, 'conv', '2026-10-22-11', 'mkv', 'video');
    seedHour(videoDir, 'conv', '2026-10-22-12', 'mp4', 'video');
    seedHour(audioDir, 'conv-audio', '2026-10-22-11', 'aac', 'audio');
    const res = await reqJson('PUT', `/api/streams/${created.id}`, { ...VIDEO, folder: 'moved' });
    assert.ok(fs.existsSync(path.join(videoDir, 'moved', 'moved-2026-10-22-12.mp4')));
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(fs.existsSync(path.join(audioDir, 'moved', 'moved-2026-10-22-10.mp3')));
    assert.ok(fs.existsSync(path.join(videoDir, 'moved', 'moved-2026-10-22-11.mkv')));
    assert.ok(fs.existsSync(path.join(audioDir, 'moved-audio', 'moved-audio-2026-10-22-11.aac')));
    assert.ok(!fs.existsSync(path.join(audioDir, 'conv')) && !fs.existsSync(path.join(videoDir, 'conv')) && !fs.existsSync(path.join(audioDir, 'conv-audio')));
    const rr = recordingRows();
    assert.deepStrictEqual(rr.map((r) => [r.stream_folder, r.hour, r.media_type]).sort(), [['moved', '10', 'audio'], ['moved', '11', 'video'], ['moved', '12', 'video'], ['moved-audio', '11', 'audio']]);
    for (const r of rr) {
        assert.ok(fs.existsSync(r.file_path), `row points at an existing file: ${r.file_path}`);
    }
    assert.deepStrictEqual(rows().map((r) => r.folder), ['moved', 'moved-audio']);
});
test('deleting a converted stream removes audio/, video/ and companion dirs and every row', async () => {
    const created = (await reqJson('POST', '/api/streams', AUDIO)).body;
    seedHour(audioDir, 'conv', '2026-10-22-10', 'mp3', 'audio');
    assert.strictEqual((await reqJson('PUT', `/api/streams/${created.id}`, VIDEO)).status, 200);
    seedHour(videoDir, 'conv', '2026-10-22-11', 'mkv', 'video');
    seedHour(videoDir, 'conv', '2026-10-22-12', 'mp4', 'video');
    seedHour(audioDir, 'conv-audio', '2026-10-22-11', 'aac', 'audio');
    const impact = await reqJson('GET', `/api/streams/${created.id}/deletion-impact`);
    assert.strictEqual(impact.body.fileCount, 4);
    const del = await reqJson('DELETE', `/api/streams/${created.id}`);
    assert.strictEqual(del.status, 200);
    assert.ok(!fs.existsSync(path.join(audioDir, 'conv')) && !fs.existsSync(path.join(videoDir, 'conv')) && !fs.existsSync(path.join(audioDir, 'conv-audio')));
    assert.strictEqual(rows().length, 0);
    assert.strictEqual(recordingRows().length, 0);
});
test('the derived row stays read-only', async () => {
    const created = (await reqJson('POST', '/api/streams', VIDEO)).body;
    assert.strictEqual((await reqJson('PUT', `/api/streams/${created.derived.id}`, { ...AUDIO, kind: 'video' })).status, 409);
    assert.strictEqual((await reqJson('DELETE', `/api/streams/${created.derived.id}`)).status, 409);
});
test('storage estimate: a dormant companion is not projected, a live one is', async () => {
    const created = (await reqJson('POST', '/api/streams', VIDEO)).body;
    const folders = async () => (await reqJson('GET', '/api/analysis/storage-estimate')).body.projection.perStream.map((p) => p.folder);
    assert.deepStrictEqual((await folders()).sort(), ['conv', 'conv-audio']);
    assert.strictEqual((await reqJson('PUT', `/api/streams/${created.id}`, TO_AUDIO)).status, 200);
    assert.deepStrictEqual(await folders(), ['conv']);
});
