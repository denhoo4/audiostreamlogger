/**
 * The real transport (node http + vetted lookup) against the local fixture
 * server: strategies, tokens and the default SSRF block. No docker, no ffmpeg.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveStreamUrl } = require('../lib/resolvers');
const { safeFetch, SsrfBlockedError } = require('../lib/resolvers/ssrf');

const FIXTURES = path.join(__dirname, '../../../scripts/e2e-resolver-fixtures.mjs');
let dir; let server; let B; let env; let denv;
before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-live-'));
    for (const sub of ['av', 'aud']) {
        fs.mkdirSync(path.join(dir, sub));
        fs.writeFileSync(path.join(dir, sub, 'stream.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg000.ts\n#EXT-X-ENDLIST\n');
        fs.writeFileSync(path.join(dir, sub, 'seg000.ts'), Buffer.alloc(1500, 7));
    }
    const m = await import(FIXTURES);
    server = m.createFixtureServer({ dir });
    const port = await m.listen(server, 0, '127.0.0.1');
    B = `http://127.0.0.1:${port}`;
    env = { ALLOW_PRIVATE_SOURCE_HOSTS: '127.0.0.1' };
    denv = {};
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const run = (item, extra = {}) => resolveStreamUrl({ kind: 'video', ...item }, { env, ...extra });

test('default config blocks the local server (loopback); the allowlist opens it', async () => {
    await assert.rejects(safeFetch(`${B}/pages/empty`, {}, { env: denv }), SsrfBlockedError);
    await assert.rejects(run({ url: `${B}/pages/inline-json` }, { env: denv }), /blocked: address not allowed/);
    assert.strictEqual((await safeFetch(`${B}/pages/empty`, {}, { env })).status, 200);
});
test('inline escaped JSON and unicode-escaped JSON pages resolve to the plain stream', async () => {
    for (const p of ['inline-json', 'unicode-json', 'iframe', 'redirect-ok']) {
        const r = await run({ url: `${B}/pages/${p}` });
        assert.deepStrictEqual([r.url, r.strategy, r.tokenised], [`${B}/plain/index.m3u8`, 'scan', false], p);
    }
});
test('tokens: soft stream works tokenless, strict stream stays dynamic with a fresh token per attempt', async () => {
    const soft = await run({ url: `${B}/pages/token-soft` });
    assert.deepStrictEqual([soft.mode, soft.tokenless.works, soft.url], ['tokenless', true, `${B}/soft/index.m3u8`]);
    const seg = await run({ url: `${B}/pages/token-segments` });
    assert.deepStrictEqual([seg.mode, seg.tokenless.works], ['dynamic', false]);
    assert.match(seg.tokenless.tried.at(-1).reason, /segment HTTP 403/);
    const a = await run({ url: `${B}/pages/token-mint` });
    const b = await run({ url: `${B}/pages/token-mint`, resolver_state: a.state }, { now: () => Date.now() + 3600e3 });
    assert.deepStrictEqual([a.mode, b.mode], ['dynamic', 'dynamic']);
    assert.notStrictEqual(a.url, b.url);
    assert.ok(!JSON.stringify(a.state).includes('MINT'));
});
test('ad master is ignored, DASH is reported, empty page has a clear error', async () => {
    assert.strictEqual((await run({ url: `${B}/pages/ad-and-clean` })).url, `${B}/plain/index.m3u8`);
    await assert.rejects(run({ url: `${B}/pages/dash` }), /DASH is not supported/);
    await assert.rejects(run({ url: `${B}/pages/empty` }), /no stream found on page/);
});
test('redirects to loopback/metadata addresses are blocked even with the allowlist for the fixture host', async () => {
    await assert.rejects(run({ url: `${B}/pages/redirect-metadata` }), /blocked: address not allowed/);
});
test('audio: data-stream page, and playlist files pointing at the mp3 (pls skips a dead entry)', async () => {
    const page = await run({ url: `${B}/pages/data-stream`, kind: 'audio' });
    assert.deepStrictEqual([page.url, page.strategy], [`${B}/radio.mp3`, 'scan']);
    for (const f of ['radio.pls', 'radio.m3u', 'radio.asx', 'radio.xspf', 'nested.m3u']) {
        const r = await run({ url: `${B}/lists/${f}`, kind: 'audio' });
        assert.deepStrictEqual([r.url, r.strategy, r.mode], [`${B}/radio.mp3`, 'playlist', 'dynamic'], f);
    }
    await assert.rejects(run({ url: `${B}/lists/loop.m3u`, kind: 'audio' }), /no working entry/);
    await assert.rejects(run({ url: `${B}/lists/private.pls`, kind: 'audio' }), /no working entry/);
    const hls = await run({ url: `${B}/lists/hls.pls` });
    assert.deepStrictEqual([hls.url, hls.strategy], [`${B}/plain/index.m3u8`, 'playlist']);
});
test('plain icecast-like URL without extension is direct without a body read', async () => {
    const r = await run({ url: `${B}/radio.mp3`, kind: 'audio' });
    assert.deepStrictEqual([r.url, r.strategy], [`${B}/radio.mp3`, 'direct']);
    const noext = await run({ url: `${B}/lists/../radio.mp3?x=1`, kind: 'audio' });
    assert.strictEqual(noext.strategy, 'direct');
});
