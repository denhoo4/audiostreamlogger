const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { createTempDb } = require('./helpers/temp-db');
const { createUserSessions, hashToken, SLIDE_THROTTLE_MS, ABSOLUTE_CAP_MS } = require('../auth/user-sessions');

const DAY = 86400000;
let t, now, days, sessions, uid;
beforeEach(() => {
    t = createTempDb();
    now = 1_700_000_000_000;
    days = 30;
    sessions = createUserSessions({ db: t.db, clock: () => now, getSessionDays: () => days });
    uid = Number(t.db.prepare("INSERT INTO app_users (email,status,source) VALUES ('a@b.nl','active','admin')").run().lastInsertRowid);
});
afterEach(() => t.cleanup());

test('create/lookup; token is stored hashed only', () => {
    const { token } = sessions.createSession(uid, { ip: '1.2.3.4', userAgent: 'x'.repeat(500) });
    const row = t.db.prepare('SELECT * FROM app_user_sessions').get();
    assert.strictEqual(row.token_hash, hashToken(token));
    assert.ok(!JSON.stringify(row).includes(token));
    assert.strictEqual(row.user_agent.length, 200);
    const s = sessions.lookup(token);
    assert.strictEqual(s.email, 'a@b.nl');
    assert.strictEqual(s.extended, false);
});

test('every login gets a new random token', () => {
    const a = sessions.createSession(uid).token;
    const b = sessions.createSession(uid).token;
    assert.notStrictEqual(a, b);
});

test('sliding is throttled to once per 5 minutes', () => {
    const { token } = sessions.createSession(uid);
    now += SLIDE_THROTTLE_MS - 1000;
    assert.strictEqual(sessions.lookup(token).extended, false);
    now += 2000;
    assert.strictEqual(sessions.lookup(token).extended, true);
    const row = t.db.prepare('SELECT * FROM app_user_sessions').get();
    assert.strictEqual(row.expires_at, now + 30 * DAY);
});

test('absolute cap of 90 days applies to sliding', () => {
    days = 90;
    const { token } = sessions.createSession(uid);
    for (let i = 0; i < 20; i++) {
        now += 10 * DAY;
        if (!sessions.lookup(token)) break;
    }
    assert.strictEqual(sessions.lookup(token), null);
    assert.ok(now - 1 >= 0 && ABSOLUTE_CAP_MS === 90 * DAY);
});

test('expiry rejects; sweep removes expired rows and flows', () => {
    const { token } = sessions.createSession(uid);
    now += 31 * DAY;
    assert.strictEqual(sessions.lookup(token), null);
    t.db.prepare("INSERT INTO app_oidc_flows VALUES ('h','google','n','v','b','/',?)").run(now - 1);
    const r = sessions.sweep();
    assert.strictEqual(r.sessions, 1);
    assert.strictEqual(r.flows, 1);
});

test('logout/revoke, revokeUser (with exception), blocked user rejected', () => {
    const a = sessions.createSession(uid).token;
    const b = sessions.createSession(uid).token;
    sessions.revoke(a);
    assert.strictEqual(sessions.lookup(a), null);
    sessions.revoke(a); // idempotent
    const keep = hashToken(b);
    const c = sessions.createSession(uid).token;
    assert.strictEqual(sessions.revokeUser(uid, keep), 1);
    assert.ok(sessions.lookup(b));
    assert.strictEqual(sessions.lookup(c), null);
    t.db.prepare("UPDATE app_users SET status='blocked' WHERE id=?").run(uid);
    assert.strictEqual(sessions.lookup(b), null);
    assert.strictEqual(t.db.prepare('SELECT COUNT(*) n FROM app_user_sessions').get().n, 0);
});

test('malformed tokens are rejected without a query error', () => {
    for (const bad of [undefined, null, '', 'short', 'x'.repeat(500), 5]) {
        assert.strictEqual(sessions.lookup(bad), null);
    }
});
