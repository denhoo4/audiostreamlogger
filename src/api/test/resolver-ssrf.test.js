/** SSRF guard: blocked ranges, DNS answers, rebinding, redirects, limits, allowlist. */
const { test } = require('node:test');
const assert = require('node:assert');
const { safeFetch, isBlockedAddress, SsrfBlockedError } = require('../lib/resolvers/ssrf');
const { safeUrlLabel } = require('../lib/resolvers');
const { fakeLookup, fakeTransport } = require('./helpers/fake-net');

test('blocked IPv4 ranges', () => {
    for (const ip of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1', '172.31.255.255',
        '192.0.0.1', '192.0.2.5', '192.168.1.1', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.1.1.1', '240.0.0.1', '255.255.255.255']) {
        assert.strictEqual(isBlockedAddress(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '193.0.0.1', '52.30.1.2']) {
        assert.strictEqual(isBlockedAddress(ip), false, ip);
    }
});
test('blocked IPv6 ranges, mapped and NAT64 forms', () => {
    for (const ip of ['::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
        '::ffff:169.254.169.254', '64:ff9b::7f00:1', '64:ff9b::10.0.0.1', '::127.0.0.1', '0:0:0:0:0:ffff:c0a8:101']) {
        assert.strictEqual(isBlockedAddress(ip), true, ip);
    }
    for (const ip of ['2606:4700:4700::1111', '2a00:1450:4001::200e', '::ffff:8.8.8.8', '64:ff9b::808:808']) {
        assert.strictEqual(isBlockedAddress(ip), false, ip);
    }
    assert.strictEqual(isBlockedAddress('not an ip'), true);
});

const PUBLIC = { 'radio.example': ['93.184.216.34'] };
const ok = (body = 'hi', headers = { 'content-type': 'text/html' }) => ({ status: 200, headers, body });

async function blocked(url, table, routes = {}, env = {}) {
    await assert.rejects(
        safeFetch(url, {}, { lookup: fakeLookup(table), request: fakeTransport(routes), env }),
        (e) => e instanceof SsrfBlockedError
    );
}
test('literal and spelled IPs, localhost, metadata and private hosts are blocked', async () => {
    for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://2130706433/', 'http://0x7f000001/',
        'http://0177.0.0.1/', 'http://10.0.0.5/x', 'http://[::ffff:127.0.0.1]/']) {
        await blocked(url, {});
    }
    await blocked('http://localhost/', { localhost: ['127.0.0.1'] });
    await blocked('http://intranet.example/', { 'intranet.example': ['192.168.1.20'] });
});
test('scheme and credentials are rejected', async () => {
    for (const url of ['ftp://radio.example/x', 'file:///etc/passwd', 'rtmp://radio.example/live', 'http://user:pw@radio.example/']) {
        await blocked(url, PUBLIC);
    }
});
test('one private address among public answers blocks the host', async () => {
    await blocked('http://mixed.example/', { 'mixed.example': ['93.184.216.34', '10.0.0.7'] });
});
test('DNS rebinding: the connection uses the vetted address, the second answer is never used', async () => {
    const calls = [];
    const lookupLog = [];
    const lookup = fakeLookup({ 'rebind.example': [['93.184.216.34'], ['127.0.0.1']] }, lookupLog);
    const res = await safeFetch('http://rebind.example/page', {}, { lookup, request: fakeTransport({ 'http://rebind.example/page': ok() }, calls) });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(calls[0].connectedTo, '93.184.216.34');
    assert.strictEqual(lookupLog.length, 1);
    // A second fetch sees the rebound answer and is refused.
    await assert.rejects(safeFetch('http://rebind.example/page', {}, { lookup, request: fakeTransport({}) }), (e) => e instanceof SsrfBlockedError);
});
test('redirect to a private address is blocked, each hop is re-validated', async () => {
    const table = { ...PUBLIC, 'evil.example': ['93.184.216.35'], 'inner.example': ['10.0.0.1'] };
    const routes = {
        'http://radio.example/a': { status: 302, headers: { location: 'http://evil.example/b' } },
        'http://evil.example/b': { status: 302, headers: { location: 'http://inner.example/c' } },
        'http://inner.example/c': ok('secret'),
    };
    await blocked('http://radio.example/a', table, routes);
    await blocked('http://radio.example/a', { ...table, 'evil.example': ['93.184.216.35'] }, {
        ...routes, 'http://evil.example/b': { status: 301, headers: { location: 'http://169.254.169.254/latest/' } },
    });
});
test('redirects are followed and capped at 5', async () => {
    const routes = {};
    for (let i = 0; i < 8; i++) routes[`http://radio.example/r${i}`] = { status: 302, headers: { location: `/r${i + 1}` } };
    routes['http://radio.example/r8'] = ok('end');
    await assert.rejects(safeFetch('http://radio.example/r0', {}, { lookup: fakeLookup(PUBLIC), request: fakeTransport(routes) }), /too many redirects/);
    const short = { 'http://radio.example/a': { status: 302, headers: { location: '/b' } }, 'http://radio.example/b': ok('done') };
    const res = await safeFetch('http://radio.example/a', {}, { lookup: fakeLookup(PUBLIC), request: fakeTransport(short) });
    assert.strictEqual(await res.text(), 'done');
    assert.strictEqual(res.url, 'http://radio.example/b');
});
test('body size cap, truncate mode and body type filter', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 97);
    const deps = (routes) => ({ lookup: fakeLookup(PUBLIC), request: fakeTransport(routes) });
    await assert.rejects(safeFetch('http://radio.example/big', {}, deps({ 'http://radio.example/big': ok(big) })), /too large/);
    const t = await safeFetch('http://radio.example/big', { maxBytes: 100, truncate: true }, deps({ 'http://radio.example/big': ok(big) }));
    assert.strictEqual(t.bytes.length, 100);
    assert.strictEqual(t.truncated, true);
    const s = await safeFetch('http://radio.example/s', { bodyTypes: ['text/'] }, deps({ 'http://radio.example/s': ok('xx', { 'content-type': 'audio/mpeg' }) }));
    assert.strictEqual(s.skipped, true);
    assert.strictEqual(await s.text(), '');
    assert.strictEqual(s.headers.get('Content-Type'), 'audio/mpeg');
});
test('timeouts surface as a fetch error', async () => {
    let t = 0;
    const slow = (u, options, cb) => {
        const { EventEmitter } = require('node:events');
        const req = new EventEmitter();
        req.end = () => setImmediate(() => req.emit('timeout'));
        req.destroy = () => {};
        req.write = () => {};
        return req;
    };
    await assert.rejects(safeFetch('http://radio.example/x', {}, { lookup: fakeLookup(PUBLIC), request: slow, now: () => (t += 1) }), /timed out/);
});
test('allowlist env permits listed hosts and CIDRs; the default blocks', async () => {
    const table = { 'lan.example': ['192.168.1.20'], 'other.example': ['10.9.9.9'] };
    const routes = { 'http://lan.example/': ok(), 'http://other.example/': ok() };
    const go = (u, env) => safeFetch(u, {}, { lookup: fakeLookup(table), request: fakeTransport(routes), env });
    await assert.rejects(go('http://lan.example/', {}), SsrfBlockedError);
    await assert.rejects(go('http://lan.example/', { ALLOW_PRIVATE_SOURCE_HOSTS: '' }), SsrfBlockedError);
    assert.strictEqual((await go('http://lan.example/', { ALLOW_PRIVATE_SOURCE_HOSTS: 'lan.example' })).status, 200);
    assert.strictEqual((await go('http://lan.example/', { ALLOW_PRIVATE_SOURCE_HOSTS: '192.168.1.0/24' })).status, 200);
    await assert.rejects(go('http://other.example/', { ALLOW_PRIVATE_SOURCE_HOSTS: 'lan.example,192.168.1.0/24' }), SsrfBlockedError);
});
test('safeUrlLabel hides query, userinfo and long path segments', () => {
    assert.strictEqual(safeUrlLabel('https://u:p@h.example/a/b/index.m3u8?hdnts=SECRET'), 'h.example/a/b/index.m3u8');
    assert.strictEqual(safeUrlLabel(`https://h.example/${'x'.repeat(30)}/live/index.m3u8?t=1`), 'h.example/.../live/index.m3u8');
    assert.strictEqual(safeUrlLabel('nope'), '(invalid url)');
});
