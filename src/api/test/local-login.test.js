const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { bootApp } = require('./helpers/auth-app');

let h, now;
const origLog = { log: console.log, warn: console.warn, error: console.error };
const captured = [];
before(async () => {
    for (const k of ['log', 'warn', 'error']) {
        console[k] = (...a) => {
            captured.push(a.join(' '));
        };
    }
    now = 1_800_000_000_000;
    h = await bootApp({ clock: () => now });
    await h.app.locals.users.addUser({ email: 'Dennis@Example.org', name: 'Dennis', password: 'correct-horse-9' });
    await h.app.locals.users.addUser({ email: 'nopass@example.org' });
});
after(async () => {
    Object.assign(console, origLog);
    await h.close();
});

const login = (json, extra = {}) => h.req('/auth/app/login', { method: 'POST', json, ...extra });

test('config lists no providers and reports the switch', async () => {
    const r = await h.req('/auth/app/config');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.providers, []);
    assert.strictEqual(r.body.loginRequired, false);
    assert.strictEqual(r.body.localEnabled, true);
    assert.strictEqual(r.res.headers.get('cache-control'), 'no-store');
});

test('successful login (case-insensitive email) sets an HttpOnly Lax cookie and /me works', async () => {
    const r = await login({ email: 'dennis@EXAMPLE.org', password: 'correct-horse-9', next: '/play?x=1' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, { ok: true, next: '/play?x=1' });
    const sc = r.setCookie.find((c) => c.startsWith('als_user='));
    assert.match(sc, /HttpOnly/i);
    assert.match(sc, /SameSite=Lax/i);
    assert.match(sc, /Path=\//);
    assert.ok(!/Secure/i.test(sc), 'http base: no Secure');
    const cookie = h.cookieOf(r.setCookie, 'als_user');
    const me = await h.req('/auth/app/me', { cookie });
    assert.deepStrictEqual(me.body, {
        authenticated: true,
        loginRequired: false,
        user: { email: 'dennis@example.org', name: 'Dennis', hasPassword: true },
    });
    const out = await h.req('/auth/app/logout', { method: 'POST', cookie });
    assert.strictEqual(out.status, 200);
    assert.strictEqual((await h.req('/auth/app/me', { cookie })).body.authenticated, false);
    assert.strictEqual((await h.req('/auth/app/logout', { method: 'POST' })).status, 200);
});

test('next is sanitised', async () => {
    const r = await login({ email: 'dennis@example.org', password: 'correct-horse-9', next: 'https://evil.example' });
    assert.strictEqual(r.body.next, '/');
});

test('a new session id is issued on every login (fixation)', async () => {
    const a = await login({ email: 'dennis@example.org', password: 'correct-horse-9' });
    const ca = h.cookieOf(a.setCookie, 'als_user');
    const b = await login({ email: 'dennis@example.org', password: 'correct-horse-9' }, { cookie: ca });
    const cb = h.cookieOf(b.setCookie, 'als_user');
    assert.notStrictEqual(ca, cb);
    assert.strictEqual((await h.req('/auth/app/me', { cookie: ca })).body.authenticated, false);
    assert.strictEqual((await h.req('/auth/app/me', { cookie: cb })).body.authenticated, true);
});

test('unknown email, no password and wrong password return the identical 401', async () => {
    const a = await login({ email: 'ghost@example.org', password: 'whatever-long' }, { headers: { 'X-Forwarded-For': '10.0.0.1' } });
    const b = await login({ email: 'nopass@example.org', password: 'whatever-long' }, { headers: { 'X-Forwarded-For': '10.0.0.1' } });
    const c = await login({ email: 'dennis@example.org', password: 'wrong-wrong-1' }, { headers: { 'X-Forwarded-For': '10.0.0.1' } });
    for (const r of [a, b, c]) {
        assert.strictEqual(r.status, 401);
        assert.deepStrictEqual(r.body, { error: 'invalid_credentials' });
    }
});

test('input validation', async () => {
    for (const bad of [{}, { email: 'a@b.nl' }, { email: 5, password: 'x' }, { email: 'a@b.nl', password: '' }, { email: 'a@b.nl', password: 'x'.repeat(129) }, { email: 'x'.repeat(255), password: 'p' }]) {
        assert.strictEqual((await login(bad)).status, 400, JSON.stringify(bad).slice(0, 40));
    }
});

test('blocked/pending accounts: account_disabled only after the correct password', async () => {
    const u = h.app.locals.users.listUsers().find((x) => x.email === 'dennis@example.org');
    h.app.locals.users.block(u.id);
    const ip = { headers: { 'X-Forwarded-For': '10.0.0.2' } };
    assert.deepStrictEqual((await login({ email: 'dennis@example.org', password: 'wrong-wrong-1' }, ip)).body, { error: 'invalid_credentials' });
    const r = await login({ email: 'dennis@example.org', password: 'correct-horse-9' }, ip);
    assert.strictEqual(r.status, 403);
    assert.deepStrictEqual(r.body, { error: 'account_disabled' });
    h.app.locals.users.approve(u.id);
});

test('pair lock after 5 failures (even for the right password), other IP unaffected, window expiry', async () => {
    const ipA = { headers: { 'X-Forwarded-For': '10.1.1.1' } };
    const ipB = { headers: { 'X-Forwarded-For': '10.2.2.2' } };
    for (let i = 0; i < 5; i++) {
        assert.strictEqual((await login({ email: 'dennis@example.org', password: 'wrong-wrong-1' }, ipA)).status, 401);
    }
    const locked = await login({ email: 'dennis@example.org', password: 'correct-horse-9' }, ipA);
    assert.strictEqual(locked.status, 429);
    assert.strictEqual(locked.body.error, 'too_many_attempts');
    assert.ok(locked.res.headers.get('retry-after'));
    assert.strictEqual((await login({ email: 'dennis@example.org', password: 'correct-horse-9' }, ipB)).status, 200);
    now += 16 * 60 * 1000;
    assert.strictEqual((await login({ email: 'dennis@example.org', password: 'correct-horse-9' }, ipA)).status, 200);
});

test('admin cookie does not log a user in; user cookie is not an admin session', async () => {
    const adminCookie = await h.adminLogin();
    assert.strictEqual((await h.req('/auth/app/me', { cookie: adminCookie })).body.authenticated, false);
    const r = await login({ email: 'dennis@example.org', password: 'correct-horse-9' }, { headers: { 'X-Forwarded-For': '10.3.3.3' } });
    const cookie = h.cookieOf(r.setCookie, 'als_user');
    assert.strictEqual((await h.req('/auth/me', { cookie })).body.authenticated, false);
});

test('change-password: needs a session, verifies current, enforces min length, keeps only the current session', async () => {
    const ip = { headers: { 'X-Forwarded-For': '10.4.4.4' } };
    const a = h.cookieOf((await login({ email: 'dennis@example.org', password: 'correct-horse-9' }, ip)).setCookie, 'als_user');
    const b = h.cookieOf((await login({ email: 'dennis@example.org', password: 'correct-horse-9' }, ip)).setCookie, 'als_user');
    const post = (json, cookie) => h.req('/auth/app/change-password', { method: 'POST', json, cookie });
    assert.strictEqual((await post({ current: 'x', new: 'y' })).status, 401);
    assert.strictEqual((await post({ current: 'nope-nope-1', new: 'new-password-1' }, a)).status, 400);
    assert.deepStrictEqual((await post({ current: 'correct-horse-9', new: 'short' }, a)).body, { error: 'password_too_short' });
    assert.strictEqual((await post({ current: 'correct-horse-9', new: 'new-password-1' }, a)).status, 200);
    assert.strictEqual((await h.req('/auth/app/me', { cookie: a })).body.authenticated, true);
    assert.strictEqual((await h.req('/auth/app/me', { cookie: b })).body.authenticated, false);
    assert.strictEqual((await login({ email: 'dennis@example.org', password: 'new-password-1' }, ip)).status, 200);
});

test('no password, token or email text reaches the logs', async () => {
    const joined = captured.join('\n');
    for (const secret of ['correct-horse-9', 'wrong-wrong-1', 'new-password-1', 'whatever-long', 'dennis@example.org', 'ghost@example.org']) {
        assert.ok(!joined.includes(secret), `log leaks ${secret}`);
    }
    assert.ok(joined.includes('method=local'));
});
