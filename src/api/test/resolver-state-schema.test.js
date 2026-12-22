/** streams.resolver_state: additive migration, read-only for the API, not exported. */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../db/schema');

const OLD_STREAMS = `CREATE TABLE streams (id INTEGER PRIMARY KEY AUTOINCREMENT, country TEXT NOT NULL CHECK (length(country) = 2), name TEXT NOT NULL,
  folder TEXT NOT NULL UNIQUE, url TEXT NOT NULL, sort_order INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')), codec TEXT NOT NULL DEFAULT 'mp3', bitrate_kbps INTEGER, bit_depth INTEGER, retention_hours INTEGER)`;
const cols = (db) => db.prepare('PRAGMA table_info(streams)').all().map((c) => c.name);

test('migration adds resolver_state to an old-schema DB, keeps rows, and is idempotent', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(OLD_STREAMS);
    db.exec("INSERT INTO streams (country,name,folder,url) VALUES ('NL','Radio 2','radio2','https://x/a.m3u8')");
    applySchema(db);
    assert.ok(cols(db).includes('resolver_state'));
    const row = db.prepare('SELECT * FROM streams').get();
    assert.deepStrictEqual([row.folder, row.url, row.kind, row.resolver_state], ['radio2', 'https://x/a.m3u8', 'audio', null]);
    const before = db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all().map((r) => ({ ...r }));
    applySchema(db);
    assert.deepStrictEqual(db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all().map((r) => ({ ...r })), before);
    db.close();
});

let tmpDir; let db; let server; let baseUrl;
before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-rstate-'));
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    db.exec('PRAGMA journal_mode = DELETE');
    const dbModulePath = require.resolve('../db');
    require.cache[dbModulePath] = { id: dbModulePath, filename: dbModulePath, loaded: true, exports: db };
    applySchema(db);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.session = { userId: 1, username: 'admin' }; next(); });
    app.use('/api', require('../routes/api'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', () => { baseUrl = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
});
after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});
const call = (method, url, body) => fetch(baseUrl + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

test('PUT and POST ignore a client-supplied resolver_state; GET returns the recorder-written one parsed', async () => {
    const created = await (await call('POST', '/api/streams', { country: 'NL', name: 'A', folder: 'a', url: 'https://x/a.m3u8', codec: 'mp3', bitrate_kbps: 160, resolver_state: { v: 1, failures: 99 } })).json();
    assert.strictEqual(created.resolver_state, null);
    db.prepare('UPDATE streams SET resolver_state = ? WHERE id = ?').run(JSON.stringify({ v: 1, mode: 'dynamic', failures: 2 }), created.id);
    const put = await (await call('PUT', `/api/streams/${created.id}`, { country: 'NL', name: 'A2', folder: 'a', url: 'https://x/a.m3u8', codec: 'mp3', bitrate_kbps: 160, resolver_state: { v: 1, failures: 0 } })).json();
    assert.deepStrictEqual(put.resolver_state, { v: 1, mode: 'dynamic', failures: 2 });
    const list = await (await call('GET', '/api/streams')).json();
    assert.deepStrictEqual(list.find((s) => s.id === created.id).resolver_state, { v: 1, mode: 'dynamic', failures: 2 });
});
test('backup export does not carry resolver_state', () => {
    const { buildBackup } = require('../lib/backup');
    const src = fs.readFileSync(require.resolve('../lib/backup'), 'utf8');
    assert.ok(!src.includes('resolver_state'));
    assert.strictEqual(typeof buildBackup, 'function');
});
