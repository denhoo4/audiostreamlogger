const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { bootApp } = require('./helpers/auth-app');

let h, port;
before(async () => {
    h = await bootApp();
    port = new URL(h.base).port;
});
after(() => h.close());

/** Raw request so Host / X-Forwarded-Host / Origin can be set freely. */
function raw({ path = '/auth/app/logout', method = 'POST', headers = {}, body }) {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
            let d = '';
            res.on('data', (c) => (d += c));
            res.on('end', () => resolve({ status: res.statusCode, body: d }));
        });
        r.on('error', reject);
        if (body) r.write(body);
        r.end();
    });
}

test('Host with port + matching Origin is accepted; Host without the port is rejected', async () => {
    assert.strictEqual((await raw({ headers: { Host: 'localhost:9703', Origin: 'http://localhost:9703' } })).status, 200);
    assert.strictEqual((await raw({ headers: { Host: 'localhost', Origin: 'http://localhost:9703' } })).status, 403);
});

test('missing Origin and Referer is rejected; Referer is a fallback', async () => {
    assert.strictEqual((await raw({ headers: { Host: 'localhost:9703' } })).status, 403);
    assert.strictEqual((await raw({ headers: { Host: 'localhost:9703', Referer: 'http://localhost:9703/login?x=1' } })).status, 200);
    assert.strictEqual((await raw({ headers: { Host: 'localhost:9703', Referer: 'http://evil.example/login' } })).status, 403);
    assert.strictEqual((await raw({ headers: { Host: 'localhost:9703', Origin: 'null' } })).status, 403);
});

test('foreign Origin is rejected, also for body-less POSTs', async () => {
    assert.strictEqual((await raw({ headers: { Host: 'localhost:9703', Origin: 'https://evil.example' } })).status, 403);
});

test('X-Forwarded-Host fallback when no base URL is configured', async () => {
    const ok = await raw({ headers: { Host: 'internal', 'X-Forwarded-Host': 'logger.example', 'X-Forwarded-Proto': 'https', Origin: 'https://logger.example' } });
    assert.strictEqual(ok.status, 200);
    const bad = await raw({ headers: { Host: 'internal', 'X-Forwarded-Host': 'logger.example', 'X-Forwarded-Proto': 'https', Origin: 'https://evil.example' } });
    assert.strictEqual(bad.status, 403);
});

test('a configured base URL origin is accepted regardless of Host', async () => {
    h.app.locals.authConfig.update({ publicBaseUrl: 'https://logger.example' });
    assert.strictEqual((await raw({ headers: { Host: 'internal', Origin: 'https://logger.example' } })).status, 200);
    assert.strictEqual((await raw({ headers: { Host: 'internal', Origin: 'https://other.example' } })).status, 403);
    h.app.locals.authConfig.update({ publicBaseUrl: null });
});

test('a body must be JSON (415); body-less requests need no content type', async () => {
    const body = JSON.stringify({ email: 'a@b.nl', password: 'x' });
    const base = { Host: `127.0.0.1:${port}`, Origin: h.base, 'Content-Length': String(Buffer.byteLength(body)) };
    const r = await raw({ path: '/auth/app/login', headers: { ...base, 'Content-Type': 'text/plain' }, body });
    assert.strictEqual(r.status, 415);
    const ok = await raw({ path: '/auth/app/login', headers: { ...base, 'Content-Type': 'application/json' }, body });
    assert.strictEqual(ok.status, 401);
    assert.strictEqual((await raw({ headers: { Host: `127.0.0.1:${port}`, Origin: h.base } })).status, 200);
});

test('GET is not guarded', async () => {
    assert.strictEqual((await raw({ method: 'GET', path: '/auth/app/me', headers: { Host: 'localhost' } })).status, 200);
});
