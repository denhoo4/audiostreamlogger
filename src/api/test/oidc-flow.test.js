/**
 * OIDC code flow against the in-test mock IdP (helpers/mock-oidc.js): happy
 * paths for Google and Microsoft plus the negative matrix of design §10.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { bootApp } = require('./helpers/auth-app');
const { createMockIdp } = require('./helpers/mock-oidc');
const { isPinnedEndpoint, GOOGLE_HOSTS } = require('../auth/oidc');

const CONSUMER = '9188040d-6c67-4c5b-b112-36a304b66dad';
const WORK = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';

let h, idp, n = 0;
const logs = [];
const orig = { log: console.log, warn: console.warn, error: console.error };

before(async () => {
    for (const k of ['log', 'warn', 'error']) console[k] = (...a) => logs.push(a.join(' '));
    idp = await createMockIdp();
    h = await bootApp({ env: { AUTH_ALLOW_DISCOVERY_OVERRIDE: '1' } });
    h.app.locals.authConfig.update({
        publicBaseUrl: h.base,
        allowedDomains: ['corp.example'],
        google: { enabled: true, clientId: 'google-client', clientSecret: idp.state.clientSecret, discoveryOverride: idp.discoveryUrl('google') },
        microsoft: {
            enabled: true, clientId: 'ms-client', clientSecret: idp.state.clientSecret, tenant: 'common',
            allowedTenantIds: [WORK], discoveryOverride: idp.discoveryUrl('microsoft'),
        },
    });
});
after(async () => {
    Object.assign(console, orig);
    await idp.close();
    await h.close();
});

const uniq = (p = 'u') => `${p}${++n}`;
const users = () => h.app.locals.users;

/** Drive start -> mock authorize -> callback; knobs inject faults. */
async function flow(provider, { claims = {}, options = {}, next, binder = 'keep', state = 'keep', callbackProvider } = {}) {
    idp.setClaims(claims, options);
    const start = await h.req(`/auth/app/oidc/${provider}/start${next !== undefined ? `?next=${encodeURIComponent(next)}` : ''}`);
    assert.strictEqual(start.status, 302, 'start redirects');
    const loc = start.res.headers.get('location');
    if (!loc.startsWith(idp.base())) return { start, location: loc, early: true };
    const binderCookie = h.cookieOf(start.setCookie, 'als_oidc');
    const authz = await fetch(loc, { redirect: 'manual' });
    const cb = new URL(authz.headers.get('location'));
    if (state === 'wrong') cb.searchParams.set('state', 'A'.repeat(43));
    let cookie;
    if (binder === 'keep') cookie = binderCookie;
    else if (binder === 'other') cookie = 'als_oidc=' + 'B'.repeat(43);
    const path = cb.pathname.replace(/\/(google|microsoft)\//, `/${callbackProvider || provider}/`) + cb.search;
    const res = await h.req(path, { cookie });
    return { start, binderCookie, callbackPath: path, res, location: res.res.headers.get('location'), setCookie: res.setCookie };
}

const sessionOf = (r) => h.cookieOf(r.setCookie, 'als_user');
const meOf = async (r) => (await h.req('/auth/app/me', { cookie: sessionOf(r) })).body;

test('start: PKCE S256, state, nonce, scope, redirect_uri from the base URL, binder cookie', async () => {
    const before = idp.state.authorizeRequests.length;
    const r = await flow('google', { claims: { email: `${uniq()}@x.com` }, next: '/play?x=1' });
    const q = idp.state.authorizeRequests[before];
    assert.strictEqual(q.response_type, 'code');
    assert.strictEqual(q.code_challenge_method, 'S256');
    assert.ok(q.code_challenge.length >= 43 && q.state.length >= 43 && q.nonce.length >= 43);
    assert.strictEqual(q.scope, 'openid email profile');
    assert.strictEqual(q.redirect_uri, `${h.base}/auth/app/oidc/google/callback`);
    assert.strictEqual(q.client_id, 'google-client');
    const sc = r.start.setCookie.find((c) => c.startsWith('als_oidc='));
    assert.match(sc, /HttpOnly/i);
    assert.match(sc, /SameSite=Lax/i);
    assert.match(sc, /Path=\/auth\/app\/oidc\//);
    assert.ok(!sc.includes(q.state), 'binder is independent of state');
});

test('google happy path: pre-added email links, session cookie, redirect to next', async () => {
    const email = `${uniq('g')}@example.org`;
    const u = await users().addUser({ email });
    const r = await flow('google', { claims: { email: email.toUpperCase(), sub: uniq('sub') }, next: '/play?x=1' });
    assert.strictEqual(r.location, '/play?x=1');
    assert.ok(sessionOf(r));
    const me = await meOf(r);
    assert.strictEqual(me.authenticated, true);
    assert.strictEqual(me.user.email, email);
    assert.strictEqual(users().getUser(u.id).identities[0].provider, 'google');
    // als_oidc is cleared on the callback
    assert.ok(r.setCookie.some((c) => c.startsWith('als_oidc=;') || /als_oidc=;/.test(c) || /Expires=Thu, 01 Jan 1970/.test(c)));
});

test('unknown verified email -> pending; allowed domain -> active', async () => {
    const pend = await flow('google', { claims: { email: `${uniq('p')}@gmail.example`, sub: uniq('sub') } });
    assert.strictEqual(pend.location, '/login?status=pending');
    assert.strictEqual(sessionOf(pend), null);
    const dom = await flow('google', { claims: { email: `${uniq('d')}@corp.example`, sub: uniq('sub') } });
    assert.strictEqual(dom.location, '/');
    assert.ok(sessionOf(dom));
});

test('next is sanitised at start', async () => {
    const email = `${uniq('n')}@example.org`;
    await users().addUser({ email });
    const r = await flow('google', { claims: { email, sub: uniq('sub') }, next: '//evil.example/x' });
    assert.strictEqual(r.location, '/');
});

test('microsoft consumer account happy path', async () => {
    const email = `${uniq('m')}@outlook.example`;
    await users().addUser({ email });
    const r = await flow('microsoft', { claims: { tid: CONSUMER, email, sub: uniq('sub') } });
    assert.strictEqual(r.location, '/');
    assert.ok(sessionOf(r));
    const ident = users().listUsers().find((x) => x.email === email).identities[0];
    assert.strictEqual(ident.tid, CONSUMER);
});

test('microsoft work account: allowed tenant needs xms_edov or an allowed domain', async () => {
    const mk = () => `${uniq('w')}@somecorp.example`;
    const noEdov = await flow('microsoft', { claims: { tid: WORK, email: mk(), sub: uniq('s') } });
    assert.strictEqual(noEdov.location, '/login?status=not_allowed');
    const edovFalse = await flow('microsoft', { claims: { tid: WORK, email: mk(), sub: uniq('s'), xms_edov: false } });
    assert.strictEqual(edovFalse.location, '/login?status=not_allowed');
    const e1 = mk();
    const edov = await flow('microsoft', { claims: { tid: WORK, email: e1, sub: uniq('s'), xms_edov: true } });
    assert.strictEqual(edov.location, '/login?status=pending');
    const byDomain = await flow('microsoft', { claims: { tid: WORK, email: `${uniq('c')}@corp.example`, sub: uniq('s') } });
    assert.strictEqual(byDomain.location, '/');
});

test('microsoft unlisted tenant is rejected and creates no row', async () => {
    const before = users().listUsers().length;
    const r = await flow('microsoft', { claims: { tid: OTHER, email: `${uniq('x')}@evil.example`, sub: uniq('s'), xms_edov: true } });
    assert.strictEqual(r.location, '/login?status=not_allowed');
    assert.strictEqual(users().listUsers().length, before);
});

test('microsoft: identity is authoritative, later email claim ignored', async () => {
    const email = `${uniq('a')}@outlook.example`;
    const u = await users().addUser({ email });
    const sub = uniq('sub');
    await flow('microsoft', { claims: { tid: CONSUMER, email, sub } });
    const again = await flow('microsoft', { claims: { tid: CONSUMER, email: `changed-${n}@outlook.example`, sub } });
    assert.strictEqual(again.location, '/');
    assert.strictEqual((await meOf(again)).user.email, email);
    assert.strictEqual(users().getUser(u.id).identities.length, 1);
});

test('blocked and pending users never get a session', async () => {
    const email = `${uniq('b')}@example.org`;
    const u = await users().addUser({ email });
    users().block(u.id);
    const r = await flow('google', { claims: { email, sub: uniq('s') } });
    assert.strictEqual(r.location, '/login?status=blocked');
    assert.strictEqual(sessionOf(r), null);
    assert.strictEqual(users().getUser(u.id).identities.length, 0);
});

test('a user blocked after login is rejected on the next request', async () => {
    const email = `${uniq('k')}@example.org`;
    const u = await users().addUser({ email });
    const r = await flow('google', { claims: { email, sub: uniq('s') } });
    const cookie = sessionOf(r);
    assert.strictEqual((await h.req('/auth/app/me', { cookie })).body.authenticated, true);
    users().block(u.id);
    assert.strictEqual((await h.req('/auth/app/me', { cookie })).body.authenticated, false);
});

const bad = (name, opts) =>
    test(`negative: ${name}`, async () => {
        const email = `${uniq('neg')}@example.org`;
        await users().addUser({ email });
        const claims = typeof opts.claims === 'function' ? opts.claims(email) : { email, sub: uniq('s'), ...(opts.claims || {}) };
        const r = await flow(opts.provider || 'google', { ...opts, claims });
        assert.strictEqual(r.location, opts.expect || '/login?status=error', name);
        assert.strictEqual(sessionOf(r), null, `${name}: no session`);
    });

bad('wrong state', { state: 'wrong' });
bad('missing binder cookie', { binder: 'none' });
bad('mismatching binder cookie', { binder: 'other' });
bad('flow started for another provider', { callbackProvider: 'microsoft' });
bad('wrong nonce', { claims: { nonce: 'not-the-nonce' } });
bad('missing nonce', { claims: { nonce: null } });
bad('wrong audience', { claims: { aud: 'someone-else' } });
bad('wrong issuer', { claims: { iss: 'https://evil.example' } });
bad('expired token', { claims: { exp: Math.floor(Date.now() / 1000) - 3600, iat: Math.floor(Date.now() / 1000) - 7200 } });
bad('token without an exp claim', { claims: { exp: null } });
bad('microsoft: token without an exp claim', { provider: 'microsoft', claims: (email) => ({ email, sub: uniq('s'), tid: CONSUMER, exp: null }) });
bad('tampered signature', { options: { tamperSignature: true } });
bad('signed with another key', { options: { signWithOtherKey: true } });
bad('unknown kid', { options: { kid: 'does-not-exist' } });
bad('alg none', { options: { alg: 'none' } });
bad('HS256 key confusion', { options: { alg: 'HS256' } });
bad('token endpoint failure', { options: { status: 500 } });
bad('email_verified false', { claims: { email_verified: false }, expect: '/login?status=not_allowed' });
bad('email_verified "false" string', { claims: { email_verified: 'false' }, expect: '/login?status=not_allowed' });
bad('email_verified missing', { claims: { email_verified: null }, expect: '/login?status=not_allowed' });
bad('microsoft: wrong tid claim vs issuer', { provider: 'microsoft', claims: (email) => ({ email, sub: uniq('s'), tid: CONSUMER, iss: `${idp.base()}/microsoft/${WORK}/v2.0` }) });
bad('microsoft: missing email on a consumer account', { provider: 'microsoft', claims: { tid: CONSUMER, email: null, sub: uniq('s') }, expect: '/login?status=not_allowed' });

test('replaying a used state fails (single use)', async () => {
    const email = `${uniq('r')}@example.org`;
    await users().addUser({ email });
    const r = await flow('google', { claims: { email, sub: uniq('s') } });
    assert.strictEqual(r.location, '/');
    const replay = await h.req(r.callbackPath, { cookie: r.binderCookie });
    assert.strictEqual(replay.res.headers.get('location'), '/login?status=error');
    assert.strictEqual(sessionOf(replay), null);
});

test('IdP error callback and malformed callbacks go to /login?status=error', async () => {
    for (const q of ['error=access_denied&error_description=secret+text', 'code=x', 'state=y', '', 'code=x&state=' + 'z'.repeat(300)]) {
        const r = await h.req(`/auth/app/oidc/google/callback?${q}`);
        assert.strictEqual(r.status, 302);
        assert.strictEqual(r.res.headers.get('location'), '/login?status=error', q);
    }
    assert.ok(!logs.join('\n').includes('secret text'), 'idp error_description is not logged');
});

test('unknown provider and disabled provider redirect to the error page', async () => {
    assert.strictEqual((await h.req('/auth/app/oidc/github/start')).res.headers.get('location'), '/login?status=error');
    h.app.locals.authConfig.update({ microsoft: { enabled: false } });
    assert.strictEqual((await h.req('/auth/app/oidc/microsoft/start')).res.headers.get('location'), '/login?status=error');
    h.app.locals.authConfig.update({ microsoft: { enabled: true } });
});

test('no token, code or secret in logs', () => {
    const joined = logs.join('\n');
    assert.ok(!/eyJ[A-Za-z0-9_-]{10,}/.test(joined), 'a JWT was logged');
    assert.ok(!joined.includes(idp.state.clientSecret));
});

test('discovery endpoint pinning (exact host or subdomain, https, no userinfo, default port)', () => {
    const ok = ['https://accounts.google.com/o/oauth2/v2/auth', 'https://oauth2.googleapis.com/token', 'https://www.googleapis.com/oauth2/v3/certs', 'https://googleapis.com/x'];
    const no = [
        'https://evilgoogleapis.com/token', 'https://googleapis.com.evil.io/token', 'http://accounts.google.com/x',
        'https://user@accounts.google.com/x', 'https://accounts.google.com:8443/x', 'https://accounts.google.com.evil.io/x', 'not a url', 'https://evil.example/accounts.google.com',
    ];
    for (const u of ok) assert.ok(isPinnedEndpoint(u, GOOGLE_HOSTS), u);
    for (const u of no) assert.ok(!isPinnedEndpoint(u, GOOGLE_HOSTS), u);
});

test('a discovery document pointing at a foreign host is rejected before anything is sent', async () => {
    const { createOidc } = require('../auth/oidc');
    const sent = [];
    const fakeFetch = async (url, init) => {
        sent.push(url);
        const doc = {
            issuer: 'https://accounts.google.com',
            authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
            token_endpoint: 'https://evilgoogleapis.com/token',
            jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
        };
        return new Response(JSON.stringify(doc), { status: 200 });
    };
    const cfgNoOverride = require('../services/auth-config').createAuthConfig({ db: h.db, env: {} });
    const oidc = createOidc({ db: h.db, authConfig: cfgNoOverride, users: users(), fetchImpl: fakeFetch });
    await assert.rejects(oidc.discover('google', { discoveryOverride: null }), /discovery_endpoint_rejected/);
    assert.deepStrictEqual(sent, ['https://accounts.google.com/.well-known/openid-configuration']);
});

test('without the env flag a stored override is ignored: the mock is never asked', async () => {
    const off = await bootApp({ env: {}, fetchImpl: async () => { throw new Error('network disabled in test'); } });
    try {
        off.db.prepare("INSERT INTO app_config (key,value) VALUES ('auth_google_discovery_override', ?)").run(idp.discoveryUrl('google'));
        off.app.locals.authConfig.update({
            publicBaseUrl: off.base,
            google: { enabled: true, clientId: 'g', clientSecret: 's3cret-value' },
        });
        const before = idp.state.discoveryRequests;
        const r = await off.req('/auth/app/oidc/google/start');
        assert.strictEqual(r.res.headers.get('location'), '/login?status=error');
        assert.strictEqual(idp.state.discoveryRequests, before);
    } finally {
        await off.close();
    }
});

test('start is rate limited per IP', async () => {
    const hdr = { 'X-Forwarded-For': '198.51.100.9' };
    let last;
    for (let i = 0; i < 62; i++) {
        last = await h.req('/auth/app/oidc/github/start', { headers: hdr });
    }
    assert.strictEqual(last.res.headers.get('location'), '/login?status=error');
    // the 61st+ call never reaches the provider check; assert the limiter state
    assert.strictEqual(h.app.locals.limiter.check('oidcstart', '198.51.100.9', 60).allowed, false);
});
