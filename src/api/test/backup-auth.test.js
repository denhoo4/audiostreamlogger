/**
 * Backup safety for the login feature (design §7.4): the allowlisted JSON
 * export/import never carries auth_* keys, and the raw DB download is a
 * scrubbed copy: a byte-scan finds none of the sentinel secrets.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { bootApp } = require('./helpers/auth-app');

let h, admin, sentinels, userPass, scrubTmp;

before(async () => {
    h = await bootApp();
    scrubTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scrubtmp-'));
    require('../routes/backup').configure({ dbPath: h.t.file, db: h.db, tmpDir: scrubTmp });
    admin = await h.adminLogin();
    userPass = 'USERPASS-sentinel-password-1';
    const u = await h.app.locals.users.addUser({ email: 'listener@example.org', password: userPass });
    const sess = h.app.locals.sessions.createSession(u.id);
    h.app.locals.authConfig.update({
        publicBaseUrl: 'https://logger.example',
        allowedDomains: ['sentinel-domain.example'],
        google: { enabled: true, clientId: 'google-client-id', clientSecret: 'GSECRET-sentinel-aaaa' },
        microsoft: { clientId: 'ms-client-id', clientSecret: 'MSECRET-sentinel-bbbb' },
    });
    h.db.prepare("INSERT INTO app_config (key,value) VALUES ('telegram_bot_token','123456:TGTOKEN-sentinel-cccc')").run();
    const secret = h.db.prepare('INSERT INTO app_config (key,value) VALUES (?,?)');
    secret.run('pushover_user_key', 'POUSER-sentinel-ffff');
    secret.run('pushover_api_token', 'POTOKEN-sentinel-gggg');
    secret.run('healthchecks_ping_url', 'https://hc-ping.com/HCURL-sentinel-hhhh');
    h.db.prepare("INSERT INTO app_oidc_flows VALUES ('statehash','google','NONCE-sentinel-dddd','VERIFIER-sentinel-eeee','binderhash','/',?)").run(Date.now() + 1e6);
    const tokenHash = h.db.prepare('SELECT token_hash FROM app_user_sessions').get().token_hash;
    const userHash = h.db.prepare('SELECT password_hash FROM app_users').get().password_hash;
    sentinels = [
        'GSECRET-sentinel-aaaa', 'MSECRET-sentinel-bbbb', 'TGTOKEN-sentinel-cccc', 'NONCE-sentinel-dddd',
        'VERIFIER-sentinel-eeee', userPass, tokenHash, sess.token, userHash, 'sentinel-domain.example',
        'google-client-id', 'ms-client-id', 'POUSER-sentinel-ffff', 'POTOKEN-sentinel-gggg', 'HCURL-sentinel-hhhh',
    ];
});
after(async () => {
    await h.close();
    fs.rmSync(scrubTmp, { recursive: true, force: true });
});

const bufOf = async (p) => Buffer.from(await (await fetch(`${h.base}${p}`, { headers: { Cookie: admin } })).arrayBuffer());

test('negative control: an unscrubbed VACUUM INTO copy contains the sentinels', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctl-'));
    const f = path.join(dir, 'raw.db');
    h.db.exec(`VACUUM INTO '${f}'`);
    const buf = fs.readFileSync(f);
    const found = sentinels.filter((s) => buf.includes(s));
    assert.ok(found.length >= 6, `scan is vacuous (found ${found.length})`);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('/api/backup/db is scrubbed: no sentinel bytes anywhere in the download', async () => {
    const res = await fetch(`${h.base}/api/backup/db`, { headers: { Cookie: admin } });
    assert.strictEqual(res.status, 200);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.ok(buf.subarray(0, 15).toString() === 'SQLite format 3');
    for (const s of sentinels) {
        assert.strictEqual(buf.indexOf(s), -1, `sentinel leaked: ${s.slice(0, 12)}...`);
    }
    // only the admin hash (kept on purpose) carries the argon2id prefix
    const count = buf.toString('latin1').split('$argon2id$').length - 1;
    const admins = h.db.prepare('SELECT COUNT(*) n FROM users').get().n;
    assert.strictEqual(count, admins);
    // and the scrubbed file is still a usable database with the users kept
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chk-'));
    fs.writeFileSync(path.join(dir, 'b.db'), buf);
    const copy = new DatabaseSync(path.join(dir, 'b.db'));
    assert.strictEqual(copy.prepare('SELECT COUNT(*) n FROM app_users').get().n, 1);
    assert.strictEqual(copy.prepare('SELECT password_hash p FROM app_users').get().p, null);
    assert.strictEqual(copy.prepare("SELECT COUNT(*) n FROM app_config WHERE key LIKE 'auth%'").get().n, 0);
    copy.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('the live database is untouched by the scrub', () => {
    assert.strictEqual(h.app.locals.authConfig.getProvider('google').clientSecret, 'GSECRET-sentinel-aaaa');
    assert.strictEqual(h.db.prepare('SELECT COUNT(*) n FROM app_user_sessions').get().n, 1);
});

test('the temp scrub directory is removed after the download', async () => {
    await bufOf('/api/backup/db');
    for (let i = 0; i < 50 && fs.readdirSync(scrubTmp).length; i++) {
        await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepStrictEqual(fs.readdirSync(scrubTmp), []);
});

test('JSON export carries no auth_* key or value; import cannot write them', async () => {
    const exp = await (await fetch(`${h.base}/api/backup/export`, { headers: { Cookie: admin } })).text();
    for (const s of sentinels) assert.ok(!exp.includes(s), s);
    assert.ok(!/auth_|telegram|pushover|healthchecks/.test(exp));
    const res = await fetch(`${h.base}/api/backup/import`, {
        method: 'POST',
        headers: { Cookie: admin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            version: 1, streams: [],
            app_config: { auth_require_login: 'true', auth_google_client_secret: 'HACKED', app_title: 'Imported' },
        }),
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(h.app.locals.authConfig.isLoginRequired(), false);
    assert.strictEqual(h.app.locals.authConfig.getProvider('google').clientSecret, 'GSECRET-sentinel-aaaa');
});
