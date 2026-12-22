const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../db/schema');

const TOKEN = '123456789:AAFakeTokenForTestsOnly_0123456789abc';
let tmpDir;
let db;
let server;
let baseUrl;
let authenticated = true;
let router;
let calls;
let nextResult;

before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-tgroutes-'));
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    const dbModulePath = require.resolve('../db');
    require.cache[dbModulePath] = { id: dbModulePath, filename: dbModulePath, loaded: true, exports: db };
    applySchema(db);
    router = require('../routes/telegram');
    router.deps.httpClient = {
        async post(url, body) {
            calls.push({ url, body });
            return nextResult;
        },
    };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = authenticated ? { userId: 1, username: 'admin' } : {};
        next();
    });
    app.use('/api/telegram', router);
    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
            baseUrl = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });
});
after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});
beforeEach(() => {
    authenticated = true;
    calls = [];
    nextResult = { ok: true, status: 200, body: { ok: true } };
    db.exec('DELETE FROM app_config');
});

async function call(method, p, body) {
    const res = await fetch(`${baseUrl}${p}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : undefined };
}

test('all routes are 401 when anonymous', async () => {
    authenticated = false;
    assert.strictEqual((await call('GET', '/api/telegram')).status, 401);
    assert.strictEqual((await call('PUT', '/api/telegram', {})).status, 401);
    assert.strictEqual((await call('POST', '/api/telegram/test', {})).status, 401);
});

test('GET defaults: not configured, all events on', async () => {
    const r = await call('GET', '/api/telegram');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, {
        enabled: false,
        chat_id: '',
        token_set: false,
        token_hint: '',
        events: { stream_down: true, source_failing: true, hour_missing: true, disk_high: true, job_failed: true, recorder_stale: true },
    });
});

test('PUT stores the token but no response ever contains it', async () => {
    const put = await call('PUT', '/api/telegram', { token: TOKEN, chat_id: '-100123', enabled: true });
    assert.strictEqual(put.status, 200);
    assert.strictEqual(put.body.token_set, true);
    assert.strictEqual(put.body.token_hint, TOKEN.slice(-4));
    assert.ok(!put.text.includes(TOKEN));
    const get = await call('GET', '/api/telegram');
    assert.ok(!get.text.includes(TOKEN));
    assert.strictEqual(get.body.chat_id, '-100123');
    assert.strictEqual(get.body.enabled, true);
});

test('PUT without token keeps it; empty token clears it and disables', async () => {
    await call('PUT', '/api/telegram', { token: TOKEN, chat_id: '42' });
    await call('PUT', '/api/telegram', { events: { disk_high: false } });
    let get = await call('GET', '/api/telegram');
    assert.strictEqual(get.body.token_set, true);
    assert.strictEqual(get.body.events.disk_high, false);
    assert.strictEqual(get.body.events.stream_down, true);
    const off = await call('PUT', '/api/telegram', { enabled: false, token: '' });
    assert.strictEqual(off.status, 200);
    assert.strictEqual(off.body.token_set, false);
});

test('PUT validation', async () => {
    assert.strictEqual((await call('PUT', '/api/telegram', { token: 'nope' })).body.field, 'token');
    assert.strictEqual((await call('PUT', '/api/telegram', { chat_id: 'abc' })).body.field, 'chat_id');
    assert.strictEqual((await call('PUT', '/api/telegram', { events: { bogus: true } })).body.field, 'events');
    assert.strictEqual((await call('PUT', '/api/telegram', { enabled: 'yes' })).body.field, 'enabled');
    const noCreds = await call('PUT', '/api/telegram', { enabled: true });
    assert.strictEqual(noCreds.status, 400);
});

test('test message: sendMessage only, token never echoed, errors are 502', async () => {
    await call('PUT', '/api/telegram', { token: TOKEN, chat_id: '42' });
    const ok = await call('POST', '/api/telegram/test', {});
    assert.deepStrictEqual(ok.body, { ok: true });
    assert.strictEqual(calls.length, 1);
    assert.ok(calls[0].url.endsWith('/sendMessage'));
    assert.match(calls[0].body.text, /^\[test\]/);
    nextResult = { ok: false, status: 400, body: { description: 'Bad Request: chat not found' } };
    const bad = await call('POST', '/api/telegram/test', {});
    assert.strictEqual(bad.status, 502);
    assert.match(bad.body.error, /chat not found/);
    assert.ok(!bad.text.includes(TOKEN));
});

test('test message can use unsaved values from the body; missing config is a 400', async () => {
    const none = await call('POST', '/api/telegram/test', {});
    assert.strictEqual(none.status, 400);
    assert.strictEqual(calls.length, 0);
    const r = await call('POST', '/api/telegram/test', { token: TOKEN, chat_id: '7' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(calls[0].body.chat_id, '7');
});
