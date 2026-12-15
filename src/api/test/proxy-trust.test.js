const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { bootApp } = require('./helpers/auth-app');

let h;
before(async () => {
    h = await bootApp();
    await h.app.locals.users.addUser({ email: 'a@example.org', password: 'correct-horse-9' });
});
after(() => h.close());

const loginCookieLine = async (headers = {}, origin) => {
    const r = await h.req('/auth/app/login', {
        method: 'POST',
        json: { email: 'a@example.org', password: 'correct-horse-9' },
        headers: { 'X-Forwarded-For': `10.9.${Math.floor(Math.random() * 250)}.1`, ...headers },
        origin,
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return r.setCookie.find((c) => c.startsWith('als_user='));
};

test('no base URL: Secure follows the proxied scheme (X-Forwarded-Proto)', async () => {
    assert.ok(!/Secure/i.test(await loginCookieLine()));
    const sc = await loginCookieLine({ 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'logger.example' }, 'https://logger.example');
    assert.match(sc, /Secure/i);
});

test('https base URL: Secure regardless of what the request claims', async () => {
    h.app.locals.authConfig.update({ publicBaseUrl: 'https://logger.example' });
    assert.match(await loginCookieLine({}, 'https://logger.example'), /Secure/i);
});

test('http localhost base URL: no Secure even if a client sends X-Forwarded-Proto: https', async () => {
    h.app.locals.authConfig.update({ publicBaseUrl: 'http://localhost:9703' });
    assert.ok(!/Secure/i.test(await loginCookieLine({ 'X-Forwarded-Proto': 'https' }, 'http://localhost:9703')));
});

test('redirect URIs come from the configured base URL, never from Host', () => {
    h.app.locals.authConfig.update({ publicBaseUrl: 'https://logger.example' });
    assert.strictEqual(h.app.locals.authConfig.getRedirectUri('google'), 'https://logger.example/auth/app/oidc/google/callback');
    h.app.locals.authConfig.update({ publicBaseUrl: null });
    assert.strictEqual(h.app.locals.authConfig.getRedirectUri('google'), null);
});

test('req.ip is the client address taken from X-Forwarded-For (one trusted hop)', async () => {
    const seen = [];
    const lim = h.app.locals.limiter;
    const orig = lim.checkLogin;
    lim.checkLogin = (a) => { seen.push(a.ip); return orig(a); };
    await h.req('/auth/app/login', { method: 'POST', json: { email: 'a@example.org', password: 'x' }, headers: { 'X-Forwarded-For': '203.0.113.7' } });
    lim.checkLogin = orig;
    assert.deepStrictEqual(seen, ['203.0.113.7']);
});
