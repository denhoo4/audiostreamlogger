/**
 * Monitor integration with a real temp DB, a fake HTTP client and a fake
 * filesystem: one alert per incident, a recovery message, no re-spam after a
 * "restart" (a fresh runOnce over the same DB), nothing when disabled.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../db/schema');
const { runOnce } = require('../notify/monitor');

const TOKEN = '123456789:AAFakeTokenForTestsOnly_0123456789abc';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 9, 23, 12, 0, 0);

let tmpDir;
let db;
let sent;
let files; // folder -> [{name, mtimeMs}]
let disk;

const client = {
    async post(url, body) {
        sent.push({ url, text: body.text, chat: body.chat_id });
        return { ok: true, status: 200, body: { ok: true } };
    },
};

function deps(nowMs, httpClient = client) {
    return {
        db,
        httpClient,
        now: () => nowMs,
        statfs: () => disk,
        readdir: (dir) => {
            const folder = path.basename(dir);
            if (!files[folder]) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
            return files[folder].map((f) => f.name);
        },
        stat: (p) => files[path.basename(path.dirname(p))].find((f) => f.name === path.basename(p)),
        audioDir: '/audio',
    };
}

function setConfig(k, v) {
    db.prepare('INSERT INTO app_config (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
}

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-notify-'));
    db = new DatabaseSync(path.join(tmpDir, 'app.db'));
    applySchema(db);
});
after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});
beforeEach(() => {
    for (const t of ['streams', 'app_config', 'jobs', 'recordings', 'notification_incidents']) {
        db.exec(`DELETE FROM ${t}`);
    }
    sent = [];
    disk = { blocks: 1000, bavail: 500 };
    files = {
        alpha: [
            { name: 'alpha-2026-10-23-11.aac', mtimeMs: T0 - 1 },
            { name: 'alpha-2026-10-23-12.aac', mtimeMs: T0 + 29 * MIN },
        ],
    };
    db.prepare("INSERT INTO streams (country,name,folder,url,created_at) VALUES ('NL','Alpha','alpha','http://x','2026-01-01 00:00:00')").run();
    setConfig('telegram_enabled', '1');
    setConfig('telegram_bot_token', TOKEN);
    setConfig('telegram_chat_id', '42');
});

test('does nothing when disabled or unconfigured', async () => {
    files.alpha[1].mtimeMs = T0;
    setConfig('telegram_enabled', '0');
    assert.strictEqual(await runOnce(deps(T0 + 40 * MIN)), 0);
    setConfig('telegram_enabled', '1');
    db.exec("DELETE FROM app_config WHERE key = 'telegram_bot_token'");
    assert.strictEqual(await runOnce(deps(T0 + 40 * MIN)), 0);
    assert.strictEqual(sent.length, 0);
});

test('stream down: one alert, no repeat (also after a restart), one recovery', async () => {
    files.alpha[1].mtimeMs = T0 + 5 * MIN;
    assert.strictEqual(await runOnce(deps(T0 + 20 * MIN)), 1);
    assert.match(sent[0].text, /^🔴 Stream Alpha ligt al 10\+ minuten uit$/);
    assert.ok(sent[0].url.endsWith('/sendMessage'));
    assert.strictEqual(sent[0].chat, '42');
    // later ticks / "restart" (new deps over the same DB): silent
    assert.strictEqual(await runOnce(deps(T0 + 21 * MIN)), 0);
    assert.strictEqual(await runOnce(deps(T0 + 22 * MIN)), 0);
    // recording again
    files.alpha[1].mtimeMs = T0 + 22 * MIN + 30 * 1000;
    assert.strictEqual(await runOnce(deps(T0 + 23 * MIN)), 1);
    assert.match(sent[1].text, /^🟢 Stream Alpha neemt weer op$/);
    assert.strictEqual(await runOnce(deps(T0 + 24 * MIN)), 0);
    assert.strictEqual(sent.length, 2);
});

test('many streams down are grouped into one message', async () => {
    for (const f of ['b', 'c', 'd', 'e']) {
        db.prepare("INSERT INTO streams (country,name,folder,url,created_at) VALUES ('NL',?,?,'http://x','2026-01-01 00:00:00')").run(f.toUpperCase(), f);
        files[f] = [{ name: `${f}-2026-10-23-11.aac`, mtimeMs: T0 - 1 }];
    }
    files.alpha[1].mtimeMs = T0;
    assert.strictEqual(await runOnce(deps(T0 + 20 * MIN)), 1);
    assert.match(sent[0].text, /^🔴 5 streams liggen al 10\+ minuten uit:/);
});

test('failed send is retried on the next tick, not recorded', async () => {
    files.alpha[1].mtimeMs = T0;
    const failing = { async post() { return { ok: false, status: 500, body: { description: 'oops' } }; } };
    assert.strictEqual(await runOnce(deps(T0 + 20 * MIN, failing)), 0);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM notification_incidents').get().n, 0);
    assert.strictEqual(await runOnce(deps(T0 + 21 * MIN)), 1);
});

test('disk, failed job and stale recorder heartbeat each alert once', async () => {
    disk = { blocks: 1000, bavail: 130 }; // 87 %
    db.prepare("INSERT INTO jobs (type, trigger_source, status, output, finished_at) VALUES ('cleaner','schedule','failed','boom', ?)")
        .run(new Date(T0 + 25 * MIN).toISOString().slice(0, 19).replace('T', ' '));
    setConfig('recorder_last_heartbeat', new Date(T0 + 20 * MIN).toISOString());
    const now = T0 + 29 * MIN;
    assert.strictEqual(await runOnce(deps(now)), 3);
    const texts = sent.map((s) => s.text).join('\n');
    assert.match(texts, /💾 Schijf is voor 87% vol/);
    assert.match(texts, /❌ Worker-job cleaner mislukt/);
    assert.match(texts, /🫀 Recorder reageert niet meer sinds/);
    assert.strictEqual(await runOnce(deps(now + MIN)), 0);
    disk = { blocks: 1000, bavail: 400 };
    setConfig('recorder_last_heartbeat', new Date(now + MIN).toISOString());
    assert.strictEqual(await runOnce(deps(now + 2 * MIN)), 2); // disk + recorder recovery
});

test('missing previous hour is reported once after :15, never when a file or row exists', async () => {
    const now = T0 + 20 * MIN;
    files.alpha.shift(); // drop the hour-11 file
    files.alpha[0].mtimeMs = now;
    assert.strictEqual(await runOnce(deps(now)), 1);
    assert.match(sent[0].text, /^⚠️ Uur ontbreekt \(2026-10-23 11:00\):\n• Alpha$/);
    assert.strictEqual(await runOnce(deps(now + MIN)), 0);
    db.exec('DELETE FROM notification_incidents');
    sent = [];
    files.alpha.push({ name: 'alpha-2026-10-23-11.part2.aac', mtimeMs: T0 - 1 });
    assert.strictEqual(await runOnce(deps(now + 2 * MIN)), 0);
});

test('events switched off are not reported', async () => {
    setConfig('telegram_events', JSON.stringify({ stream_down: false }));
    files.alpha[1].mtimeMs = T0;
    assert.strictEqual(await runOnce(deps(T0 + 20 * MIN)), 0);
});

test('a video stream is judged by its companion audio folder, a dormant companion raises nothing', async () => {
    db.exec('DELETE FROM streams');
    db.prepare("INSERT INTO streams (id,country,name,folder,url,kind,created_at) VALUES (1,'NL','Vid','vid','http://x','video','2026-01-01 00:00:00')").run();
    db.prepare("INSERT INTO streams (id,country,name,folder,url,kind,derived_from,created_at) VALUES (2,'NL','Vid (audio)','vid-audio','http://x','audio',1,'2026-01-01 00:00:00')").run();
    // A converted-back stream: audio now, its companion is dormant and has no fresh files.
    db.prepare("INSERT INTO streams (id,country,name,folder,url,kind,created_at) VALUES (3,'NL','Conv','conv','http://x','audio','2026-01-01 00:00:00')").run();
    db.prepare("INSERT INTO streams (id,country,name,folder,url,kind,derived_from,created_at) VALUES (4,'NL','Conv (audio)','conv-audio','http://x','audio',3,'2026-01-01 00:00:00')").run();
    files = {
        'vid-audio': [
            { name: 'vid-audio-2026-10-23-11.aac', mtimeMs: T0 - 1 },
            { name: 'vid-audio-2026-10-23-12.aac', mtimeMs: T0 + 19 * MIN },
        ],
        conv: [
            { name: 'conv-2026-10-23-11.aac', mtimeMs: T0 - 1 },
            { name: 'conv-2026-10-23-12.aac', mtimeMs: T0 + 19 * MIN },
        ],
        'conv-audio': [{ name: 'conv-audio-2026-10-23-11.aac', mtimeMs: T0 - 1 }],
    };
    assert.strictEqual(await runOnce(deps(T0 + 20 * MIN)), 0);
    assert.strictEqual(sent.length, 0, 'no stream_down for the video row or the dormant companion');
    // The video stream really stops: ONE alert, named after the stream (not "(audio)").
    files['vid-audio'][1].mtimeMs = T0 + 5 * MIN;
    assert.strictEqual(await runOnce(deps(T0 + 20 * MIN)), 1);
    assert.match(sent[0].text, /Vid ligt al/);
    assert.ok(!/\(audio\)/.test(sent[0].text));
});

test('source_failing: exactly one alert after 3 failures, no repeat, one recovery (audio and video)', async () => {
    const { srcKey } = require('../lib/resolvers/state');
    const setFailures = (folder, url, kind, failures, lastError) => {
        const st = { v: 1, src: srcKey(url, kind), failures, ...(lastError ? { lastError } : {}) };
        db.prepare('UPDATE streams SET resolver_state = ? WHERE folder = ?').run(JSON.stringify(st), folder);
    };
    db.prepare("INSERT INTO streams (country,name,folder,url,kind,created_at) VALUES ('NL','Vid','vid','http://v','video','2026-01-01 00:00:00')").run();
    db.prepare("INSERT INTO streams (country,name,folder,url,kind,derived_from,created_at) VALUES ('NL','Vid (audio)','vid-audio','http://v','audio',(SELECT id FROM streams WHERE folder='vid'),'2026-01-01 00:00:00')").run();
    files['vid-audio'] = [{ name: 'vid-audio-2026-10-23-11.aac', mtimeMs: T0 - 1 }, { name: 'vid-audio-2026-10-23-12.aac', mtimeMs: T0 + 29 * MIN }];
    const now = T0 + 30 * MIN;
    setFailures('alpha', 'http://x', 'audio', 2);
    assert.strictEqual(await runOnce(deps(now)), 0);
    setFailures('alpha', 'http://x', 'audio', 3, 'no stream found on page');
    setFailures('vid', 'http://v', 'video', 4);
    assert.strictEqual(await runOnce(deps(now)), 2);
    assert.ok(sent.some((m) => m.text === '🔴 Bron van Alpha mislukt (3x achter elkaar): no stream found on page'));
    assert.ok(sent.some((m) => m.text.startsWith('🔴 Bron van Vid mislukt (4x achter elkaar)')));
    sent.length = 0;
    assert.strictEqual(await runOnce(deps(now + MIN)), 0); // no spam while it keeps failing
    assert.strictEqual(await runOnce(deps(now + 2 * MIN)), 0);
    setFailures('alpha', 'http://x', 'audio', 5);
    assert.strictEqual(await runOnce(deps(now + 3 * MIN)), 0);
    setFailures('alpha', 'http://x', 'audio', 0);
    assert.strictEqual(await runOnce(deps(now + 4 * MIN)), 1);
    assert.strictEqual(sent[0].text, '🟢 Bron van Alpha werkt weer');
    assert.strictEqual(await runOnce(deps(now + 5 * MIN)), 0);
});
test('source_failing ignores failures recorded for an old URL', async () => {
    const { srcKey } = require('../lib/resolvers/state');
    db.prepare('UPDATE streams SET resolver_state = ? WHERE folder = ?').run(JSON.stringify({ v: 1, src: srcKey('http://old', 'audio'), failures: 9 }), 'alpha');
    assert.strictEqual(await runOnce(deps(T0 + 30 * MIN)), 0);
});
