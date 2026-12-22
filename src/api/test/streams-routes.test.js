/**
 * Integration coverage for the /api router's stream CRUD (routes/api.js):
 * GET/POST/PUT/DELETE /api/streams, all behind requireAuth, plus the write-path
 * validation (folder/country/url) and duplicate/not-found paths.
 *
 * Reuses the FEAT-001 temp-DB injection + ephemeral-server pattern from
 * jobs-routes.test.js: a temp SQLite handle is injected via require.cache before
 * requiring the router/services, the router is mounted in a minimal Express app
 * whose fake session middleware can be toggled authenticated/anonymous, and the
 * suite drives it with fetch. (The pure validator itself is covered by
 * validate-stream.test.js; this suite proves the HTTP wiring + status codes.)
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');

const { applySchema } = require('../db/schema');

let tmpDir;
let db;
let server;
let baseUrl;
let authenticated = true;

before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-streamroutes-'));
    const dbPath = path.join(tmpDir, 'app.db');
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');

    const dbModulePath = require.resolve('../db');
    require.cache[dbModulePath] = {
        id: dbModulePath,
        filename: dbModulePath,
        loaded: true,
        exports: db,
    };

    applySchema(db);

    const apiRouter = require('../routes/api');

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = authenticated ? { userId: 1, username: 'admin' } : {};
        next();
    });
    app.use('/api', apiRouter);

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            baseUrl = `http://127.0.0.1:${port}`;
            resolve();
        });
    });
});

after(async () => {
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    try {
        db.close();
    } catch {
        /* already closed */
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
    authenticated = true;
    db.exec('DELETE FROM streams');
});

function reqJson(method, pathname, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
    }
    return fetch(`${baseUrl}${pathname}`, opts).then(async (res) => ({
        status: res.status,
        body: await res.json().catch(() => undefined),
    }));
}

const GOOD = {
    country: 'NL',
    name: 'Test Stream',
    folder: 'test_stream',
    url: 'https://example.com/stream',
};

test('GET /api/streams requires auth (401 anonymous)', async () => {
    authenticated = false;
    const res = await reqJson('GET', '/api/streams');
    assert.strictEqual(res.status, 401);
});

test('POST/PUT/DELETE /api/streams require auth (401 anonymous)', async () => {
    authenticated = false;
    assert.strictEqual((await reqJson('POST', '/api/streams', GOOD)).status, 401);
    assert.strictEqual((await reqJson('PUT', '/api/streams/1', GOOD)).status, 401);
    assert.strictEqual((await reqJson('DELETE', '/api/streams/1')).status, 401);
});

test('authenticated create returns 201 with the created row', async () => {
    const res = await reqJson('POST', '/api/streams', GOOD);
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.folder, 'test_stream');
    assert.ok(Number.isInteger(res.body.id));
    assert.ok(res.body.created_at);

    const list = await reqJson('GET', '/api/streams');
    assert.strictEqual(list.status, 200);
    assert.strictEqual(list.body.length, 1);
});

test('create rejects a bad folder (uppercase) with 400 {field:folder}', async () => {
    const res = await reqJson('POST', '/api/streams', { ...GOOD, folder: 'BAD CAPS' });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.field, 'folder');
});

test('create rejects a non-ISO country with 400 {field:country}', async () => {
    const res = await reqJson('POST', '/api/streams', { ...GOOD, country: 'xx' });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.field, 'country');
});

test('create rejects a non-url with 400 {field:url}', async () => {
    const res = await reqJson('POST', '/api/streams', { ...GOOD, url: 'not-a-url' });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.field, 'url');
});

test('create rejects a duplicate folder with 409', async () => {
    const first = await reqJson('POST', '/api/streams', GOOD);
    assert.strictEqual(first.status, 201);
    const dup = await reqJson('POST', '/api/streams', {
        ...GOOD,
        name: 'Another',
    });
    assert.strictEqual(dup.status, 409);
});

test('PUT updates an existing stream', async () => {
    const created = (await reqJson('POST', '/api/streams', GOOD)).body;
    const res = await reqJson('PUT', `/api/streams/${created.id}`, {
        ...GOOD,
        name: 'Renamed',
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.name, 'Renamed');
});

test('PUT an unknown id returns 404', async () => {
    const res = await reqJson('PUT', '/api/streams/999999', GOOD);
    assert.strictEqual(res.status, 404);
});

// --- per-stream recording quality (FEAT-001) ------------------------------

test('create with no quality fields persists the mp3 default (AC-12)', async () => {
    const res = await reqJson('POST', '/api/streams', GOOD);
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.codec, 'mp3');
    assert.strictEqual(res.body.bitrate_kbps, 160);
    assert.strictEqual(res.body.bit_depth, null);
});

test('create persists an explicit valid quality combo', async () => {
    const res = await reqJson('POST', '/api/streams', {
        ...GOOD,
        codec: 'opus',
        bitrate_kbps: 128,
    });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.codec, 'opus');
    assert.strictEqual(res.body.bitrate_kbps, 128);
    assert.strictEqual(res.body.bit_depth, null);
});

test('create rejects an unknown codec with 400 {field:codec} (AC-5)', async () => {
    const res = await reqJson('POST', '/api/streams', { ...GOOD, codec: 'xyz' });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.field, 'codec');
});

test('create rejects flac+bitrate and mp3+bit_depth with 400 (AC-6)', async () => {
    const flac = await reqJson('POST', '/api/streams', {
        ...GOOD,
        codec: 'flac',
        bit_depth: 16,
        bitrate_kbps: 128,
    });
    assert.strictEqual(flac.status, 400);
    assert.strictEqual(flac.body.field, 'bitrate_kbps');

    const mp3 = await reqJson('POST', '/api/streams', {
        ...GOOD,
        folder: 'other_folder',
        codec: 'mp3',
        bitrate_kbps: 160,
        bit_depth: 24,
    });
    assert.strictEqual(mp3.status, 400);
    assert.strictEqual(mp3.body.field, 'bit_depth');
});

test('create rejects an out-of-set bitrate with 400 {field:bitrate_kbps} (AC-7)', async () => {
    const res = await reqJson('POST', '/api/streams', {
        ...GOOD,
        codec: 'mp3',
        bitrate_kbps: 999,
    });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.field, 'bitrate_kbps');
});

test('PUT updates the quality combo and the row reflects it', async () => {
    const created = (await reqJson('POST', '/api/streams', GOOD)).body;
    const res = await reqJson('PUT', `/api/streams/${created.id}`, {
        ...GOOD,
        codec: 'flac',
        bit_depth: 24,
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.codec, 'flac');
    assert.strictEqual(res.body.bit_depth, 24);
    assert.strictEqual(res.body.bitrate_kbps, null);
});

test('DELETE removes a stream; deleting an unknown id returns 404', async () => {
    const created = (await reqJson('POST', '/api/streams', GOOD)).body;
    const del = await reqJson('DELETE', `/api/streams/${created.id}`);
    assert.strictEqual(del.status, 200);
    assert.strictEqual(del.body.ok, true);

    const missing = await reqJson('DELETE', `/api/streams/${created.id}`);
    assert.strictEqual(missing.status, 404);
});

// --- PUT /api/streams/reorder --------------------------------------------

function makeStream(suffix) {
    return reqJson('POST', '/api/streams', {
        country: 'NL',
        name: `Stream ${suffix}`,
        folder: `stream_${suffix}`,
        url: `https://example.com/${suffix}`,
    }).then((res) => res.body);
}

test('PUT /api/streams/reorder requires auth (401 anonymous)', async () => {
    authenticated = false;
    const res = await reqJson('PUT', '/api/streams/reorder', { order: [1] });
    assert.strictEqual(res.status, 401);
});

test('PUT /api/streams/reorder rejects an id-set mismatch with 400 {field:order}', async () => {
    const a = await makeStream('a');
    await makeStream('b');

    const res = await reqJson('PUT', '/api/streams/reorder', { order: [a.id] });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.field, 'order');
});

test('PUT /api/streams/reorder rejects a non-array order with 400 {field:order}', async () => {
    const res = await reqJson('PUT', '/api/streams/reorder', { order: 'nope' });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.field, 'order');
});

test('PUT /api/streams/reorder persists the new order (subsequent GET reflects it)', async () => {
    const a = await makeStream('a');
    const b = await makeStream('b');
    const c = await makeStream('c');

    const res = await reqJson('PUT', '/api/streams/reorder', {
        order: [c.id, a.id, b.id],
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);

    const list = await reqJson('GET', '/api/streams');
    assert.deepStrictEqual(
        list.body.map((s) => s.id),
        [c.id, a.id, b.id]
    );
});

// --- PUT /api/app-config/default-stream + GET /api/app-config/public ------

test('PUT /api/app-config/default-stream requires auth (401 anonymous)', async () => {
    authenticated = false;
    const res = await reqJson('PUT', '/api/app-config/default-stream', {
        folder: 'stream_a',
    });
    assert.strictEqual(res.status, 401);
});

test('PUT /api/app-config/default-stream 400s on an unknown folder {field:folder}', async () => {
    const res = await reqJson('PUT', '/api/app-config/default-stream', {
        folder: 'does_not_exist',
    });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.field, 'folder');
});

test('PUT /api/app-config/default-stream sets a valid folder; public config reflects it; empty clears it', async () => {
    await makeStream('a');

    const set = await reqJson('PUT', '/api/app-config/default-stream', {
        folder: 'stream_a',
    });
    assert.strictEqual(set.status, 200);
    assert.strictEqual(set.body.default_stream_folder, 'stream_a');

    const pub = await reqJson('GET', '/api/app-config/public');
    assert.strictEqual(pub.status, 200);
    assert.strictEqual(pub.body.default_stream_folder, 'stream_a');

    const clear = await reqJson('PUT', '/api/app-config/default-stream', {
        folder: '',
    });
    assert.strictEqual(clear.status, 200);
    assert.strictEqual(clear.body.default_stream_folder, '');

    const pubAfter = await reqJson('GET', '/api/app-config/public');
    assert.strictEqual(pubAfter.body.default_stream_folder, '');
});
// --- per-stream retention override ----------------------------------------
test('create/update persist retention_hours; null clears; invalid is 400', async () => {
    const created = await reqJson('POST', '/api/streams', { ...GOOD, retention_hours: 72 });
    assert.strictEqual(created.status, 201);
    assert.strictEqual(created.body.retention_hours, 72);
    const id = created.body.id;
    const cleared = await reqJson('PUT', `/api/streams/${id}`, { ...GOOD, retention_hours: null });
    assert.strictEqual(cleared.status, 200);
    assert.strictEqual(cleared.body.retention_hours, null);
    const bad = await reqJson('PUT', `/api/streams/${id}`, { ...GOOD, retention_hours: 0 });
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.body.field, 'retention_hours');
    const plain = await reqJson('POST', '/api/streams', { ...GOOD, folder: 'ret_plain' });
    assert.strictEqual(plain.body.retention_hours, null);
});
// ── video streams (FEAT-001 T1.2) ───────────────────────────────────────────
const VIDEO = {
    country: 'NL',
    name: 'NPO 3FM visual',
    folder: 'npo3fm-video',
    url: 'https://www.npo3fm.nl/live',
    kind: 'video',
    source_type: 'npo',
    resolver_config: { profileName: 'hls', drmType: 'unencrypted' },
};
test('POST kind=video creates the video row and the derived audio row', async () => {
    const res = await reqJson('POST', '/api/streams', VIDEO);
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.kind, 'video');
    assert.strictEqual(res.body.source_type, 'npo');
    assert.deepStrictEqual(res.body.resolver_config, { profileName: 'hls', drmType: 'unencrypted' });
    assert.strictEqual(res.body.derived.folder, 'npo3fm-video-audio');
    const list = (await reqJson('GET', '/api/streams')).body;
    assert.strictEqual(list.length, 2);
    const derived = list.find((s) => s.folder === 'npo3fm-video-audio');
    assert.strictEqual(derived.kind, 'audio');
    assert.strictEqual(derived.derived_from, res.body.id);
    assert.strictEqual(derived.url, VIDEO.url);
    assert.strictEqual(derived.retention_hours, null);
    assert.ok(derived.sort_order > res.body.sort_order);
});
test('POST kind=video rejects codec/bitrate/bit_depth and npo without video', async () => {
    const q = await reqJson('POST', '/api/streams', { ...VIDEO, codec: 'mp3', bitrate_kbps: 160 });
    assert.strictEqual(q.status, 400);
    assert.strictEqual(q.body.field, 'codec');
    const npo = await reqJson('POST', '/api/streams', { ...GOOD, source_type: 'npo' });
    assert.strictEqual(npo.status, 400);
    assert.strictEqual(npo.body.field, 'source_type');
    assert.strictEqual((await reqJson('POST', '/api/streams', { ...VIDEO, kind: 'tv' })).body.field, 'kind');
    assert.strictEqual(
        (await reqJson('POST', '/api/streams', { ...VIDEO, resolver_config: { evil: 'x' } })).body.field,
        'resolver_config'
    );
    assert.strictEqual((await reqJson('GET', '/api/streams')).body.length, 0);
});
test('POST kind=video is refused when <folder>-audio is taken, and rolls nothing half-done', async () => {
    await reqJson('POST', '/api/streams', { ...GOOD, folder: 'npo3fm-video-audio' });
    const res = await reqJson('POST', '/api/streams', VIDEO);
    assert.strictEqual(res.status, 409);
    assert.strictEqual((await reqJson('GET', '/api/streams')).body.length, 1);
});
test('video update: an npo stream cannot become audio, derived follows, derived row is read-only', async () => {
    const created = (await reqJson('POST', '/api/streams', VIDEO)).body;
    const derivedId = created.derived.id;
    const changeKind = await reqJson('PUT', `/api/streams/${created.id}`, { ...VIDEO, kind: 'audio' });
    assert.strictEqual(changeKind.status, 400);
    assert.strictEqual(changeKind.body.field, 'source_type');
    assert.strictEqual((await reqJson('GET', '/api/streams')).body.find((s) => s.id === created.id).kind, 'video');
    const { kind, ...rest } = VIDEO;
    const upd = await reqJson('PUT', `/api/streams/${created.id}`, {
        ...rest,
        name: 'NPO 3FM',
        retention_hours: 48,
        resolver_config: { profileName: 'hls' },
    });
    assert.strictEqual(upd.status, 200);
    assert.strictEqual(upd.body.kind, 'video');
    assert.strictEqual(upd.body.retention_hours, 48);
    assert.strictEqual(upd.body.codec, 'aac');
    const derived = (await reqJson('GET', '/api/streams')).body.find((s) => s.id === derivedId);
    assert.strictEqual(derived.name, 'NPO 3FM (audio)');
    assert.strictEqual(derived.retention_hours, null);
    const putDerived = await reqJson('PUT', `/api/streams/${derivedId}`, { ...GOOD, folder: 'npo3fm-video-audio' });
    assert.strictEqual(putDerived.status, 409);
    assert.strictEqual((await reqJson('DELETE', `/api/streams/${derivedId}`)).status, 409);
    assert.strictEqual((await reqJson('GET', '/api/streams')).body.length, 2);
});
test('an audio stream cannot become npo and audio behaviour is unchanged', async () => {
    const created = (await reqJson('POST', '/api/streams', GOOD)).body;
    assert.strictEqual(created.kind, 'audio');
    assert.strictEqual(created.source_type, 'hls');
    assert.strictEqual(created.codec, 'mp3');
    const bad = await reqJson('PUT', `/api/streams/${created.id}`, { ...GOOD, source_type: 'npo' });
    assert.strictEqual(bad.status, 400);
});
test('GET /api/settings lists non-derived streams with kind and audio_folder', async () => {
    await reqJson('POST', '/api/streams', GOOD);
    await reqJson('POST', '/api/streams', VIDEO);
    const res = await reqJson('GET', '/api/settings');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(
        res.body.map((s) => [s.folder, s.kind, s.audio_folder]),
        [
            ['test_stream', 'audio', 'test_stream'],
            ['npo3fm-video', 'video', 'npo3fm-video-audio'],
        ]
    );
});
