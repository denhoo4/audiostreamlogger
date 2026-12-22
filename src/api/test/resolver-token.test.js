const { test } = require('node:test');
const assert = require('node:assert');
const { analyzeUrl, verifyHls, verifyAudioStream } = require('../lib/resolvers/token');
const { fakeFetch } = require('./helpers/fake-net');

test('plain URLs are not tokenised (538 style hex path segment)', () => {
    for (const url of ['https://radio538.prd1.talpatvcdn.nl/22e9bbf9616547d7bc162c993009c533/index.m3u8', 'https://h.example/live/index.m3u8', 'https://h.example/a.m3u8?lang=nl']) {
        assert.strictEqual(analyzeUrl(url).tokenised, false, url);
    }
});
test('query tokens: keys and opaque values, variants strip params then the whole query', () => {
    const a = analyzeUrl('https://h.example/live/index.m3u8?hdnts=exp%3D1~hmac%3Dabc&lang=nl');
    assert.strictEqual(a.tokenised, true);
    assert.deepStrictEqual(a.variants.map((v) => v.url), ['https://h.example/live/index.m3u8?lang=nl', 'https://h.example/live/index.m3u8']);
    assert.strictEqual(analyzeUrl('https://h.example/x.m3u8?x=ABCDEFGHIJKLMNOPQRSTUVWXYZ012345').tokenised, true);
    assert.strictEqual(analyzeUrl('https://h.example/x.m3u8?sig=1').variants.length, 2 - 1);
});
test('path tokens: JWT-like and long segments (NPO shaped)', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const a = analyzeUrl(`https://ft.example/${jwt}/live/index.m3u8`);
    assert.strictEqual(a.tokenised, true);
    assert.ok(a.reasons.includes('JWT-like path segment'));
    assert.strictEqual(a.variants[0].url, 'https://ft.example//live/index.m3u8'.replace('//live', '/live'));
    const cwt = 'A'.repeat(45);
    assert.strictEqual(analyzeUrl(`https://ft.example/${cwt}/x/index.m3u8?hdnts=1`).tokenised, true);
    assert.strictEqual(analyzeUrl('https://ft.example/live/index.m3u8?hdnts=1').variants.every((v) => v.url !== 'https://ft.example/live/index.m3u8?hdnts=1'), true);
});

const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\nv.m3u8\n';
const MEDIA = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n';
const site = (over = {}) => ({
    'https://h.example/index.m3u8': { type: 'application/vnd.apple.mpegurl', body: MASTER },
    'https://h.example/v.m3u8': { type: 'application/vnd.apple.mpegurl', body: MEDIA },
    'https://h.example/seg.ts': { type: 'video/mp2t', status: 206, body: 'TSDATA' },
    ...over,
});
test('verifyHls: master, variant and segment reachable', async () => {
    const calls = [];
    const r = await verifyHls('https://h.example/index.m3u8', fakeFetch(site(), calls));
    assert.deepStrictEqual({ ok: r.ok, hasVideo: r.hasVideo }, { ok: true, hasVideo: true });
    assert.strictEqual(calls[2].init.headers.Range, 'bytes=0-1023');
});
test('verifyHls failure reasons: 403 playlist, not HLS, segment 403, empty segment, no segments, blocked', async () => {
    assert.match((await verifyHls('https://h.example/index.m3u8', fakeFetch(site({ 'https://h.example/index.m3u8': { status: 403 } })))).reason, /HTTP 403/);
    assert.match((await verifyHls('https://h.example/index.m3u8', fakeFetch(site({ 'https://h.example/index.m3u8': { body: '<html>' } })))).reason, /not an HLS/);
    assert.match((await verifyHls('https://h.example/index.m3u8', fakeFetch(site({ 'https://h.example/seg.ts': { status: 403 } })))).reason, /segment HTTP 403/);
    assert.match((await verifyHls('https://h.example/index.m3u8', fakeFetch(site({ 'https://h.example/seg.ts': { status: 200, body: '' } })))).reason, /empty/);
    assert.match((await verifyHls('https://h.example/index.m3u8', fakeFetch(site({ 'https://h.example/v.m3u8': { body: '#EXTM3U\n#EXT-X-TARGETDURATION:2\n' } })))).reason, /no segments/);
    const blocked = async () => { throw Object.assign(new Error('address not allowed'), { name: 'SsrfBlockedError' }); };
    assert.match((await verifyHls('https://h.example/index.m3u8', blocked)).reason, /blocked/);
});
test('verifyAudioStream: audio content type or ICY header', async () => {
    assert.strictEqual((await verifyAudioStream('https://h.example/r.mp3', fakeFetch({ 'https://h.example/r.mp3': { type: 'audio/mpeg' } }))).ok, true);
    assert.strictEqual((await verifyAudioStream('https://h.example/r', fakeFetch({ 'https://h.example/r': { type: 'application/octet-stream', headers: { 'icy-name': 'x' } } }))).ok, true);
    assert.strictEqual((await verifyAudioStream('https://h.example/r', fakeFetch({ 'https://h.example/r': { type: 'text/html' } }))).ok, false);
    assert.strictEqual((await verifyAudioStream('https://h.example/r', fakeFetch({ 'https://h.example/r': { status: 404 } }))).ok, false);
});
