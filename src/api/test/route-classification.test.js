/**
 * Enforcement proof for the login wall (design §2.3): walks the ASSEMBLED app
 * (createApp, so /healthz and the docs mounts are included), requires the
 * manifest in auth/route-classes.js to match exactly, then exercises every
 * class with and without the admin / user cookies.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createTempDb, stubDbModule } = require('./helpers/temp-db');
const { walkApp } = require('./helpers/walk-routes');
const { seedAdmin } = require('../db/seed');

let t, app, server, base, userCookie, adminCookie;
const manifest = require('../auth/route-classes');

before(async () => {
    t = createTempDb('asl-routeclass-');
    stubDbModule(t.db);
    await seedAdmin(t.db, 'test-password');
    const { createApp } = require('../app');
    app = createApp({ db: t.db, sessionSecret: 'test-secret' });
    await new Promise((r) => {
        server = app.listen(0, '127.0.0.1', r);
    });
    base = `http://127.0.0.1:${server.address().port}`;
    const u = await app.locals.users.addUser({ email: 'listener@example.org', password: 'listener-pass-1' });
    userCookie = `als_user=${app.locals.sessions.createSession(u.id).token}`;
    const res = await fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'test-password' }),
    });
    adminCookie = res.headers.get('set-cookie').split(';')[0];
});
after(async () => {
    await new Promise((r) => server.close(r));
    t.cleanup();
});

const concrete = (key) => {
    const [method, path] = [key.split(' ')[0], key.split(' ')[1]];
    return {
        method: method === 'ALL' ? 'GET' : method,
        path: path.replace('/**', '/swagger-ui.css').replace(/:[a-z_]+/g, '1'),
    };
};

async function call(key, cookie) {
    const { method, path } = concrete(key);
    const headers = { 'Content-Type': 'application/json', Origin: base };
    if (cookie) headers.Cookie = cookie;
    const init = { method, headers, redirect: 'manual', signal: AbortSignal.timeout(5000) };
    if (method !== 'GET' && method !== 'DELETE') init.body = '{}';
    const res = await fetch(`${base}${path}`, init);
    const status = res.status;
    let body = null;
    if (status === 401) body = await res.json().catch(() => null);
    else await res.body?.cancel().catch(() => {});
    return { status, body };
}

const keysOf = (cls) => Object.keys(manifest).filter((k) => manifest[k] === cls);

test('walker output equals the manifest exactly (incl. /healthz and docs)', () => {
    const walked = [...walkApp(app)].sort();
    assert.deepStrictEqual(walked, Object.keys(manifest).sort());
    assert.ok(walked.includes('GET /healthz'));
    assert.ok(walked.includes('ALL /api/docs/**'));
});

test('a raw app.get added later is caught', () => {
    const { createApp } = require('../app');
    const other = createApp({ db: t.db, sessionSecret: 'test-secret' });
    other.get('/sneaky', (q, s) => s.end());
    assert.throws(() => walkApp(other), /raw app/);
});

test('switch ON: user routes need a user session; an admin cookie alone is not enough', async () => {
    app.locals.authConfig.update({ requireLogin: true });
    for (const key of keysOf('user')) {
        const anon = await call(key);
        assert.strictEqual(anon.status, 401, key);
        assert.deepStrictEqual(anon.body, { error: 'login_required' }, key);
        assert.strictEqual((await call(key, adminCookie)).status, 401, `${key} with admin cookie`);
        const ok = await call(key, userCookie);
        assert.ok(![401, 403].includes(ok.status), `${key} with user cookie -> ${ok.status}`);
    }
});

test('admin routes: 401 without cookie and with only a user cookie', async () => {
    for (const key of keysOf('admin')) {
        assert.strictEqual((await call(key)).status, 401, key);
        assert.strictEqual((await call(key, userCookie)).status, 401, `${key} with user cookie`);
    }
});

test('session routes need a user session even when the switch is off', async () => {
    for (const on of [true, false]) {
        app.locals.authConfig.update({ requireLogin: on });
        for (const key of keysOf('session')) {
            assert.strictEqual((await call(key)).status, 401, key);
            assert.strictEqual((await call(key, adminCookie)).status, 401, key);
            const ok = await call(key, userCookie);
            assert.ok(![401, 403].includes(ok.status), `${key} -> ${ok.status}`);
        }
    }
    app.locals.authConfig.update({ requireLogin: true });
});

test('docs assets are admin-only', async () => {
    for (const cookie of [undefined, userCookie]) {
        const res = await fetch(`${base}/api/docs/swagger-ui.css`, { headers: cookie ? { Cookie: cookie } : {} });
        assert.strictEqual(res.status, 401);
    }
    const res = await fetch(`${base}/api/docs/swagger-ui.css`, { headers: { Cookie: adminCookie } });
    assert.strictEqual(res.status, 200);
});

test('public routes never answer 401', async () => {
    for (const key of keysOf('public')) {
        assert.notStrictEqual((await call(key)).status, 401, key);
    }
});

test('internal check: 401 without cookie, 204 with, no-store on both', async () => {
    const a = await fetch(`${base}/internal/auth/check`);
    assert.strictEqual(a.status, 401);
    assert.strictEqual(a.headers.get('cache-control'), 'no-store');
    const b = await fetch(`${base}/internal/auth/check`, { headers: { Cookie: userCookie } });
    assert.strictEqual(b.status, 204);
    assert.strictEqual(b.headers.get('cache-control'), 'no-store');
    const c = await fetch(`${base}/internal/auth/check`, { headers: { Cookie: adminCookie } });
    assert.strictEqual(c.status, 401);
});

test('switch OFF: user routes are open and the check always allows', async () => {
    app.locals.authConfig.update({ requireLogin: false });
    for (const key of keysOf('user')) {
        const r = await call(key);
        assert.notStrictEqual(r.status, 401, key);
    }
    assert.strictEqual((await fetch(`${base}/internal/auth/check`)).status, 204);
});

test('blocked user is rejected on the next request', async () => {
    app.locals.authConfig.update({ requireLogin: true });
    const id = app.locals.users.listUsers()[0].id;
    app.locals.users.block(id);
    assert.strictEqual((await call('GET /api/settings', userCookie)).status, 401);
    assert.strictEqual((await fetch(`${base}/internal/auth/check`, { headers: { Cookie: userCookie } })).status, 401);
    app.locals.users.approve(id);
});
