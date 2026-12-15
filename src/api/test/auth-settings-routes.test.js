const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { bootApp } = require('./helpers/auth-app');

let h, admin;
const logs = [];
const orig = { log: console.log, warn: console.warn, error: console.error };
const SECRET_G = 'G-SECRET-sentinel-0001';
const SECRET_M = 'M-SECRET-sentinel-0002';

before(async () => {
    for (const k of ['log', 'warn', 'error']) console[k] = (...a) => logs.push(a.join(' '));
    h = await bootApp();
    admin = await h.adminLogin();
});
after(async () => {
    Object.assign(console, orig);
    await h.close();
});

const A = (path, opts = {}) => h.req(`/api/admin/auth${path}`, { cookie: admin, ...opts });
const seen = [];
const track = (r) => {
    seen.push(JSON.stringify(r.body));
    return r;
};

test('every route needs the admin session; a user cookie is not enough', async () => {
    const u = await h.app.locals.users.addUser({ email: 'someone@example.org', password: 'long-enough-1' });
    const userCookie = `als_user=${h.app.locals.sessions.createSession(u.id).token}`;
    for (const [m, p] of [['GET', '/settings'], ['PUT', '/settings'], ['GET', '/users'], ['POST', '/users'], ['DELETE', `/users/${u.id}`]]) {
        assert.strictEqual((await h.req(`/api/admin/auth${p}`, { method: m, json: m === 'GET' ? undefined : {} })).status, 401, `${m} ${p}`);
        assert.strictEqual((await h.req(`/api/admin/auth${p}`, { method: m, json: m === 'GET' ? undefined : {}, cookie: userCookie })).status, 401);
    }
    h.app.locals.users.deleteUser(u.id);
});

test('state-changing calls need a matching Origin', async () => {
    const r = await A('/settings', { method: 'PUT', json: { sessionDays: 10 }, origin: 'https://evil.example' });
    assert.strictEqual(r.status, 403);
    const r2 = await A('/settings', { method: 'PUT', json: { sessionDays: 10 }, headers: { Origin: '' } });
    assert.strictEqual(r2.status, 403);
});

test('GET settings defaults', async () => {
    const r = track(await A('/settings'));
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.requireLogin, false);
    assert.strictEqual(r.body.sessionDays, 30);
    assert.deepStrictEqual(r.body.counts, { active: 0, pending: 0, blocked: 0, pendingCap: 200, pendingFull: false });
    assert.strictEqual(r.res.headers.get('cache-control'), 'no-store');
});

test('PUT validation matrix returns 400 {error, field}', async () => {
    const bad = [
        [{ publicBaseUrl: 'http://example.com' }, 'publicBaseUrl'],
        [{ publicBaseUrl: 'https://x.nl/path' }, 'publicBaseUrl'],
        [{ allowedDomains: ['nodot'] }, 'allowedDomains'],
        [{ sessionDays: 0 }, 'sessionDays'],
        [{ sessionDays: 91 }, 'sessionDays'],
        [{ requireLogin: 'true' }, 'requireLogin'],
        [{ unknown: 1 }, 'unknown'],
        [{ google: { enabled: true } }, 'google.clientId'],
        [{ google: { clientId: 'bad id' } }, 'google.clientId'],
        [{ microsoft: { tenant: 'nope/x' } }, 'microsoft.tenant'],
        [{ microsoft: { allowedTenantIds: ['x'] } }, 'microsoft.allowedTenantIds'],
        [{ google: { discoveryOverride: 'http://mock/' } }, 'google.discoveryOverride'],
    ];
    for (const [body, field] of bad) {
        const r = track(await A('/settings', { method: 'PUT', json: body }));
        assert.strictEqual(r.status, 400, JSON.stringify(body));
        assert.strictEqual(r.body.field, field, JSON.stringify(body));
    }
});

test('secrets are write-only: stored, masked, never echoed, cleared on request', async () => {
    const put = track(await A('/settings', {
        method: 'PUT',
        json: {
            publicBaseUrl: 'https://logger.dennisflix.nl',
            allowedDomains: ['example.org'],
            sessionDays: 14,
            google: { enabled: true, clientId: 'id.apps.googleusercontent.com', clientSecret: SECRET_G },
            microsoft: { clientId: 'ms-client-id', clientSecret: SECRET_M, tenant: 'common' },
        },
    }));
    assert.strictEqual(put.status, 200);
    assert.strictEqual(put.body.google.secretConfigured, true);
    assert.strictEqual(put.body.google.redirectUri, 'https://logger.dennisflix.nl/auth/app/oidc/google/callback');
    assert.strictEqual(put.body.microsoft.secretConfigured, true);
    assert.strictEqual(put.body.microsoft.enabled, false);
    const get = track(await A('/settings'));
    assert.strictEqual(get.body.sessionDays, 14);
    // Keep on empty
    track(await A('/settings', { method: 'PUT', json: { google: { clientSecret: '' } } }));
    assert.strictEqual(h.app.locals.authConfig.getProvider('google').clientSecret, SECRET_G);
    // Error never echoes
    const err = track(await A('/settings', { method: 'PUT', json: { google: { clientSecret: 'bad secret value SECRET-ECHO' } } }));
    assert.strictEqual(err.status, 400);
    assert.ok(!JSON.stringify(err.body).includes('SECRET-ECHO'));
    const cleared = track(await A('/settings', { method: 'PUT', json: { microsoft: { clearClientSecret: true } } }));
    assert.strictEqual(cleared.body.microsoft.secretConfigured, false);
    // The public config only lists fully configured providers.
    const cfg = await h.req('/auth/app/config');
    assert.deepStrictEqual(cfg.body.providers, [{ id: 'google', label: 'Google' }]);
});

test('users: add, duplicate, list (no hashes), edit, approve, block, password, delete', async () => {
    const add = track(await A('/users', { method: 'POST', json: { email: 'New.User@Example.org', name: 'New', password: 'pw-for-new-user' } }));
    assert.strictEqual(add.status, 201);
    assert.strictEqual(add.body.email, 'new.user@example.org');
    assert.deepStrictEqual(add.body.methods, ['local']);
    assert.strictEqual(add.body.hasPassword, true);
    assert.ok(!('password_hash' in add.body));
    const id = add.body.id;
    assert.strictEqual((await A('/users', { method: 'POST', json: { email: 'new.user@example.org' } })).status, 409);
    assert.strictEqual((await A('/users', { method: 'POST', json: { email: 'nope' } })).status, 400);
    assert.strictEqual((await A('/users', { method: 'POST', json: { email: 'x@y.nl', password: 'short' } })).body.field, 'password');
    assert.strictEqual((await A('/users', { method: 'POST', json: { email: 5 } })).status, 400);

    // pre-added email without password
    const pre = track(await A('/users', { method: 'POST', json: { email: 'pre@example.org' } }));
    assert.strictEqual(pre.body.hasPassword, false);

    const patch = track(await A(`/users/${id}`, { method: 'PATCH', json: { name: 'Renamed' } }));
    assert.strictEqual(patch.body.name, 'Renamed');
    assert.strictEqual((await A(`/users/${id}`, { method: 'PATCH', json: { email: 'pre@example.org' } })).status, 409);

    // session exists, block revokes it
    const tok = h.app.locals.sessions.createSession(id).token;
    const blocked = track(await A(`/users/${id}/block`, { method: 'POST' }));
    assert.strictEqual(blocked.body.status, 'blocked');
    assert.strictEqual(h.app.locals.sessions.lookup(tok), null);
    assert.strictEqual(track(await A(`/users/${id}/approve`, { method: 'POST' })).body.status, 'active');

    assert.strictEqual((await A(`/users/${id}/password`, { method: 'PUT', json: { password: 'short' } })).status, 400);
    assert.strictEqual((await A(`/users/${id}/password`, { method: 'PUT', json: { password: 'a-brand-new-pass' } })).status, 204);
    assert.strictEqual((await A(`/users/${id}/password`, { method: 'DELETE' })).status, 204);

    // identity unlink
    h.app.locals.users.signInWithIdentity({ provider: 'google', subject: 's1', email: 'pre@example.org' });
    const list = track(await A('/users'));
    const preRow = list.body.find((u) => u.email === 'pre@example.org');
    assert.deepStrictEqual(preRow.methods, ['google']);
    assert.strictEqual((await A(`/users/${preRow.id}/identities/${preRow.identities[0].id}`, { method: 'DELETE' })).status, 204);
    assert.strictEqual((await A(`/users/${preRow.id}/identities/${preRow.identities[0].id}`, { method: 'DELETE' })).status, 404);

    assert.strictEqual((await A('/users/abc/approve', { method: 'POST' })).status, 400);
    assert.strictEqual((await A('/users/0', { method: 'DELETE' })).status, 400);
    assert.strictEqual((await A('/users/99999/approve', { method: 'POST' })).status, 404);
    assert.strictEqual((await A(`/users/${id}`, { method: 'DELETE' })).status, 204);
    assert.strictEqual((await A(`/users/${id}`, { method: 'DELETE' })).status, 404);
});

test('pending first in the list; pendingFull flag at the cap', async () => {
    for (let i = 0; i < 200; i++) {
        h.app.locals.users.signInWithIdentity({ provider: 'google', subject: `p${i}`, email: `p${i}@example.com` });
    }
    const list = track(await A('/users'));
    assert.strictEqual(list.body[0].status, 'pending');
    const s = track(await A('/settings'));
    assert.strictEqual(s.body.counts.pending, 200);
    assert.strictEqual(s.body.counts.pendingFull, true);
});

test('no secret, hash or token appears in any response or log line', () => {
    const all = seen.join('\n') + '\n' + logs.join('\n');
    for (const bad of [SECRET_G, SECRET_M, 'argon2id', 'password_hash', 'pw-for-new-user', 'a-brand-new-pass']) {
        assert.ok(!all.includes(bad), `leak: ${bad}`);
    }
});

test('discovery override fields only exist when the env flag is on', async () => {
    const on = await bootApp({ env: { AUTH_ALLOW_DISCOVERY_OVERRIDE: '1' } });
    try {
        const cookie = await on.adminLogin();
        const r = await on.req('/api/admin/auth/settings', {
            method: 'PUT', cookie,
            json: { google: { discoveryOverride: 'http://mock-idp:9810/.well-known/openid-configuration' } },
        });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.discoveryOverrideAllowed, true);
        assert.ok(r.body.google.discoveryOverride.startsWith('http://mock-idp'));
    } finally {
        await on.close();
    }
    assert.ok(!('discoveryOverride' in (await A('/settings')).body.google));
});
