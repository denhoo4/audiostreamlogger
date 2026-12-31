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
let pings;
let pingAnswer;

before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-notifyroutes-'));
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    const dbModulePath = require.resolve('../db');
    require.cache[dbModulePath] = { id: dbModulePath, filename: dbModulePath, loaded: true, exports: db };
    applySchema(db);
    router = require('../routes/notifications');
    router.deps.httpClient = {
        async post(url, body) {
            calls.push({ url, body });
            return nextResult;
        },
    };
    router.deps.pingFetch = async (url) => {
        pings.push(url);
        return { ok: true, status: 200, text: async () => pingAnswer };
    };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = authenticated ? { userId: 1, username: 'admin' } : {};
        next();
    });
    app.use('/api/notifications', router);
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
    pings = [];
    pingAnswer = 'OK';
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

const N = '/api/notifications';
const channel = (id, body) => call('PUT', `${N}/channels/${id}`, body);
const testChannel = (id, body = {}) => call('POST', `${N}/channels/${id}/test`, body);
const KEY = 'u'.repeat(26) + 'KEY1';
const API = 'a'.repeat(26) + 'API1';
const URL_ = 'https://hc-ping.com/11111111-2222-3333-4444-555555555555';

test('all routes are 401 when anonymous', async () => {
    authenticated = false;
    assert.strictEqual((await call('GET', N)).status, 401);
    assert.strictEqual((await call('PUT', `${N}/rules`, {})).status, 401);
    assert.strictEqual((await channel('telegram', {})).status, 401);
    assert.strictEqual((await testChannel('telegram')).status, 401);
});

test('GET defaults: nothing set up, all events on, no quiet hours, reminders on', async () => {
    const r = await call('GET', N);
    assert.strictEqual(r.status, 200);
    const empty = { set: false, hint: '' };
    assert.deepStrictEqual(r.body, {
        channels: {
            pushover: { enabled: false, configured: false, fields: { user_key: empty, api_token: empty } },
            telegram: { enabled: false, configured: false, fields: { token: empty, chat_id: { set: false, value: '' } } },
            healthchecks: { enabled: false, configured: false, fields: { ping_url: empty }, last_ping: null },
        },
        rules: {
            events: { stream_down: true, source_failing: true, hour_missing: true, disk_high: true, job_failed: true, recorder_stale: true },
            quiet: { enabled: false, start: '23:00', end: '08:00' },
            reminders: true,
        },
        open: [],
        recent: [],
    });
});

test('secrets are stored but no response ever contains them', async () => {
    const texts = [
        await channel('telegram', { enabled: true, fields: { token: TOKEN, chat_id: '-100123' } }),
        await channel('pushover', { enabled: true, fields: { user_key: ` ${KEY} `, api_token: API } }),
        await channel('healthchecks', { enabled: true, fields: { ping_url: URL_ } }),
        await call('GET', N),
    ];
    for (const r of texts) {
        assert.strictEqual(r.status, 200);
        for (const secret of [TOKEN, KEY, API, URL_]) assert.ok(!r.text.includes(secret));
    }
    const { channels } = texts.at(-1).body;
    assert.deepStrictEqual(channels.pushover.fields, { user_key: { set: true, hint: 'KEY1' }, api_token: { set: true, hint: 'API1' } });
    assert.strictEqual(channels.telegram.fields.chat_id.value, '-100123');
    assert.ok(Object.values(channels).every((c) => c.enabled && c.configured));
});

test('a field left out keeps its value; clearing one needs the channel off', async () => {
    await channel('telegram', { enabled: true, fields: { token: TOKEN, chat_id: '42' } });
    const kept = await channel('telegram', { fields: { chat_id: '43' } });
    assert.strictEqual(kept.body.channels.telegram.fields.token.set, true);
    assert.strictEqual((await channel('telegram', { fields: { token: '' } })).status, 400);
    const off = await channel('telegram', { enabled: false, fields: { token: '' } });
    assert.strictEqual(off.status, 200);
    assert.strictEqual(off.body.channels.telegram.fields.token.set, false);
});

test('channel validation', async () => {
    const field = async (id, body) => (await channel(id, body)).body.field;
    assert.strictEqual(await field('telegram', { fields: { token: 'nope' } }), 'token');
    assert.strictEqual(await field('telegram', { fields: { chat_id: 'abc' } }), 'chat_id');
    assert.strictEqual(await field('pushover', { fields: { user_key: 'short' } }), 'user_key');
    assert.strictEqual(await field('pushover', { fields: { bogus: 'x' } }), 'fields');
    assert.strictEqual(await field('pushover', { enabled: 'yes' }), 'enabled');
    assert.strictEqual(await field('pushover', { enabled: true }), 'user_key');
    for (const url of ['hc-ping.com/x', 'ftp://hc-ping.com/x', 'https://hc-ping.com/', 'https://u:p@hc-ping.com/x', `${URL_}/fail`]) {
        assert.strictEqual(await field('healthchecks', { fields: { ping_url: url } }), 'ping_url', url);
    }
    for (const id of ['bogus', 'constructor']) assert.strictEqual((await channel(id, {})).status, 404);
});

test('rules: partial updates, validation, and the events of an older install', async () => {
    db.prepare("INSERT INTO app_config (key, value) VALUES ('telegram_events', ?)").run('{"job_failed":false}');
    assert.strictEqual((await call('GET', N)).body.rules.events.job_failed, false);
    const r = await call('PUT', `${N}/rules`, { events: { disk_high: false }, quiet: { start: '22:30' } });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.rules.quiet, { enabled: false, start: '22:30', end: '08:00' });
    assert.strictEqual(r.body.rules.events.disk_high, false);
    assert.strictEqual(r.body.rules.events.job_failed, false);
    assert.strictEqual(r.body.rules.events.stream_down, true);
    const field = async (body) => (await call('PUT', `${N}/rules`, body)).body.field;
    assert.strictEqual(await field({ events: { bogus: true } }), 'events');
    assert.strictEqual(await field({ quiet: { end: '25:00' } }), 'quiet_end');
    assert.strictEqual(await field({ reminders: 'no' }), 'reminders');
});

test('test message: typed values win, errors are 502 without the secret', async () => {
    assert.strictEqual((await testChannel('telegram')).status, 400);
    assert.strictEqual(calls.length, 0);
    await channel('telegram', { fields: { token: TOKEN, chat_id: '42' } });
    assert.deepStrictEqual((await testChannel('telegram', { fields: { chat_id: '7' } })).body, { ok: true });
    assert.ok(calls[0].url.endsWith('/sendMessage'));
    assert.strictEqual(calls[0].body.chat_id, '7');
    assert.match(calls[0].body.text, /^\[test\].*Telegram/);

    nextResult = { ok: false, status: 400, body: { status: 0, errors: ['application token is invalid'] } };
    const bad = await testChannel('pushover', { fields: { user_key: KEY, api_token: API } });
    assert.strictEqual(bad.status, 502);
    assert.strictEqual(bad.body.error, 'Pushover: application token is invalid');
    assert.strictEqual(calls[1].body.priority, undefined);
});

test('test ping: a saved URL shows its result, an unknown check is an error', async () => {
    assert.strictEqual((await testChannel('healthchecks', { fields: { ping_url: URL_ } })).status, 200);
    assert.deepStrictEqual(pings, [URL_]);
    assert.strictEqual((await call('GET', N)).body.channels.healthchecks.last_ping, null);
    await channel('healthchecks', { fields: { ping_url: URL_ } });
    pingAnswer = 'OK (not found)';
    assert.strictEqual((await testChannel('healthchecks')).status, 502);
    assert.strictEqual((await call('GET', N)).body.channels.healthchecks.last_ping.ok, false);
});
