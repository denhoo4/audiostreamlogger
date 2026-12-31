/** The Pushover client, the Healthchecks ping and the quiet hours, without network. */
const { test } = require('node:test');
const assert = require('node:assert');
const { createTempDb } = require('./helpers/temp-db');
const { sendPushover } = require('../notify/pushover');
const { sendPing, pingIfDue } = require('../notify/healthchecks');
const { isQuiet } = require('../notify/config');

const MIN = 60 * 1000;
const keys = { userKey: 'u'.repeat(30), apiToken: 'a'.repeat(30) };

test('Pushover: low priority when silent, long texts are cut, errors carry no key', async () => {
    let body;
    const ok = { async post(url, b) { assert.strictEqual(url, 'https://api.pushover.net/1/messages.json'); body = b; return { ok: true, status: 200 }; } };
    assert.deepStrictEqual(await sendPushover({ ...keys, text: '🔴'.repeat(2000), silent: true, httpClient: ok }), { ok: true });
    assert.strictEqual(body.priority, -1);
    assert.strictEqual([...body.message].length, 1024);
    const thrown = await sendPushover({ ...keys, text: 'x', httpClient: { async post() { throw new Error(`bad ${keys.apiToken}`); } } });
    assert.deepStrictEqual(thrown, { ok: false, error: 'Pushover request failed: bad [token]', temporary: true });
    for (const [status, temporary] of [[400, false], [429, true], [500, true]]) {
        const res = await sendPushover({ ...keys, text: 'x', httpClient: { post: async () => ({ ok: false, status, body: null }) } });
        assert.deepStrictEqual(res, { ok: false, error: `Pushover: HTTP ${status}`, temporary });
    }
});

test('a ping error never contains the URL', async () => {
    const url = 'https://hc-ping.com/secret-uuid';
    const res = await sendPing(url, async () => { throw new Error(`connect failed ${url}`); });
    assert.deepStrictEqual(res, { ok: false, error: 'Healthchecks ping failed: request failed' });
    assert.match((await sendPing('http://127.0.0.1/ping/x')).error, /ALLOW_PRIVATE_SOURCE_HOSTS/);
});

test('pings every 5 minutes, retries a failed ping on the next tick, and only when on', async () => {
    const t = createTempDb();
    try {
        const put = (k, v) => t.db.prepare('INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)').run(k, v);
        let up = true;
        let pings = 0;
        const pingFetch = async () => { pings += 1; return { ok: up, status: up ? 200 : 500, text: async () => '' }; };
        const T0 = Date.UTC(2026, 0, 1);
        const at = (min) => pingIfDue({ db: t.db, now: () => T0 + min * MIN, pingFetch });
        put('healthchecks_ping_url', 'https://hc-ping.com/x');
        await at(0);
        assert.strictEqual(pings, 0);
        put('healthchecks_enabled', '1');
        for (let m = 0; m <= 10; m++) await at(m);
        assert.strictEqual(pings, 3); // 0, 5 and 10
        up = false;
        await at(15);
        await at(16);
        up = true;
        await at(17);
        await at(18);
        assert.strictEqual(pings, 6);
    } finally {
        t.cleanup();
    }
});

test('quiet hours: over midnight, within a day, off', () => {
    const at = (h, m = 0) => new Date(2026, 0, 1, h, m);
    const night = { enabled: true, start: '23:00', end: '08:00' };
    assert.deepStrictEqual([at(22, 59), at(23), at(3), at(7, 59), at(8)].map((d) => isQuiet(night, d)), [false, true, true, true, false]);
    const noon = { enabled: true, start: '12:00', end: '13:00' };
    assert.deepStrictEqual([at(11), at(12), at(13)].map((d) => isQuiet(noon, d)), [false, true, false]);
    assert.strictEqual(isQuiet({ ...night, enabled: false }, at(3)), false);
    assert.strictEqual(isQuiet({ ...night, end: '23:00' }, at(3)), false);
});
