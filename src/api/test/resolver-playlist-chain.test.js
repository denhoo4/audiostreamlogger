/** 'playlist' strategy: .pls .m3u .asx .xspf, nesting, loops, SSRF, dynamic mode. */
const { test } = require('node:test');
const assert = require('node:assert');
const { resolveStreamUrl } = require('../lib/resolvers');
const { fakeFetch } = require('./helpers/fake-net');

const NOW = Date.parse('2026-10-23T10:00:00Z');
const run = (item, routes, extra = {}) => resolveStreamUrl({ kind: 'audio', ...item }, { fetch: fakeFetch(routes), now: () => NOW, ...extra });
const MP3 = { type: 'audio/mpeg' };

test('.pls: first working entry wins, https preferred, mode dynamic, strategy playlist', async () => {
    const r = await run({ url: 'https://p.example/radio.pls' }, {
        'https://p.example/radio.pls': { type: 'audio/x-scpls', body: '[playlist]\nFile1=http://a.example/dead.mp3\nFile2=https://b.example/live.mp3\nFile3=http://c.example/x.mp3\n' },
        'https://b.example/live.mp3': MP3, 'http://a.example/dead.mp3': { status: 404 },
    });
    assert.deepStrictEqual([r.url, r.strategy, r.mode], ['https://b.example/live.mp3', 'playlist', 'dynamic']);
    assert.strictEqual(r.state.strategy, 'playlist');
    assert.strictEqual(r.state.tokenlessUrl, undefined);
});
test('.pls entry that fails is skipped and listed as rejected', async () => {
    const r = await run({ url: 'http://p.example/radio.pls' }, {
        'http://p.example/radio.pls': { type: 'audio/x-scpls', body: '[playlist]\nFile1=http://a.example/dead.mp3\nFile2=http://b.example/live.mp3\n' },
        'http://a.example/dead.mp3': { status: 503 }, 'http://b.example/live.mp3': MP3,
    });
    assert.strictEqual(r.url, 'http://b.example/live.mp3');
    assert.strictEqual(r.candidates.filter((c) => !c.accepted).length, 1);
});
test('plain .m3u, .asx, .xspf', async () => {
    const cases = [
        ['https://p.example/r.m3u', { type: 'audio/x-mpegurl', body: '#EXTM3U\n#EXTINF:-1,Radio\nhttps://s.example/live.mp3\n' }],
        ['https://p.example/r.asx', { type: 'video/x-ms-asf', body: '<asx version="3.0"><entry><ref href="https://s.example/live.mp3"/></entry></asx>' }],
        ['https://p.example/r.xspf', { type: 'application/xspf+xml', body: '<playlist><trackList><track><location>https://s.example/live.mp3</location></track></trackList></playlist>' }],
    ];
    for (const [url, route] of cases) {
        const r = await run({ url }, { [url]: route, 'https://s.example/live.mp3': MP3 });
        assert.deepStrictEqual([r.url, r.strategy], ['https://s.example/live.mp3', 'playlist'], url);
    }
});
test('playlist detected by content type or body when the path says nothing', async () => {
    const r = await run({ url: 'https://p.example/listen' }, {
        'https://p.example/listen': { type: 'audio/x-mpegurl', body: 'https://s.example/live.mp3\n' }, 'https://s.example/live.mp3': MP3,
    });
    assert.strictEqual(r.strategy, 'playlist');
    const r2 = await run({ url: 'https://p.example/listen2' }, {
        'https://p.example/listen2': { type: 'text/plain', body: '[playlist]\nFile1=https://s.example/live.mp3\n' }, 'https://s.example/live.mp3': MP3,
    });
    assert.strictEqual(r2.strategy, 'playlist');
});
test('.m3u that is really HLS is direct, not a playlist file', async () => {
    const r = await run({ url: 'https://p.example/live.m3u', kind: 'video' }, {
        'https://p.example/live.m3u': { type: 'audio/x-mpegurl', body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1x1\nv.m3u8\n' },
    });
    assert.deepStrictEqual([r.url, r.strategy], ['https://p.example/live.m3u', 'direct']);
});
test('playlist pointing to an HLS .m3u8 (video) and to another playlist (depth 2) works; deeper is cut', async () => {
    const HLS = { type: 'application/vnd.apple.mpegurl', body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\nv.m3u8\n' };
    const MEDIA = { type: 'application/vnd.apple.mpegurl', body: '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n' };
    const hls = { 'https://s.example/a/index.m3u8': HLS, 'https://s.example/a/v.m3u8': MEDIA, 'https://s.example/a/seg.ts': { status: 206, type: 'video/mp2t', body: 'x' } };
    const r = await run({ url: 'https://p.example/a.pls', kind: 'video' }, { 'https://p.example/a.pls': { type: 'audio/x-scpls', body: '[playlist]\nFile1=https://s.example/a/index.m3u8\n' }, ...hls });
    assert.deepStrictEqual([r.url, r.strategy], ['https://s.example/a/index.m3u8', 'playlist']);
    const nested = await run({ url: 'https://p.example/outer.m3u' }, {
        'https://p.example/outer.m3u': { type: 'audio/x-mpegurl', body: 'https://p.example/inner.pls\n' },
        'https://p.example/inner.pls': { type: 'audio/x-scpls', body: '[playlist]\nFile1=https://s.example/live.mp3\n' },
        'https://s.example/live.mp3': MP3,
    });
    assert.strictEqual(nested.url, 'https://s.example/live.mp3');
    await assert.rejects(run({ url: 'https://p.example/l1.m3u' }, {
        'https://p.example/l1.m3u': { type: 'audio/x-mpegurl', body: 'https://p.example/l2.m3u\n' },
        'https://p.example/l2.m3u': { type: 'audio/x-mpegurl', body: 'https://p.example/l3.m3u\n' },
        'https://p.example/l3.m3u': { type: 'audio/x-mpegurl', body: 'https://s.example/live.mp3\n' },
        'https://s.example/live.mp3': MP3,
    }), /no working entry/);
});
test('loops are cut', async () => {
    await assert.rejects(run({ url: 'https://p.example/a.m3u' }, {
        'https://p.example/a.m3u': { type: 'audio/x-mpegurl', body: 'https://p.example/b.m3u\n' },
        'https://p.example/b.m3u': { type: 'audio/x-mpegurl', body: 'https://p.example/a.m3u\n' },
    }), /no working entry/);
});
test('entries failing the SSRF guard are skipped; rtmp/mms entries are never candidates', async () => {
    const blocked = (url, init) => {
        if (url.startsWith('http://10.0.0.1')) throw Object.assign(new Error('address not allowed'), { name: 'SsrfBlockedError' });
        return fakeFetch({
            'https://p.example/r.pls': { type: 'audio/x-scpls', body: '[playlist]\nFile1=http://10.0.0.1/x.mp3\nFile2=rtmp://s.example/x\nFile3=mms://s.example/y\nFile4=http://s.example/live.mp3\n' },
            'http://s.example/live.mp3': MP3,
        })(url, init);
    };
    const r = await resolveStreamUrl({ url: 'https://p.example/r.pls', kind: 'audio' }, { fetch: blocked, now: () => NOW });
    assert.strictEqual(r.url, 'http://s.example/live.mp3');
    assert.ok(r.candidates.some((c) => !c.accepted));
    await assert.rejects(resolveStreamUrl({ url: 'https://p.example/r2.pls', kind: 'audio' }, {
        fetch: async (url) => { if (url.includes('10.0.0.1')) throw Object.assign(new Error('address not allowed'), { name: 'SsrfBlockedError' }); return fakeFetch({ 'https://p.example/r2.pls': { type: 'audio/x-scpls', body: '[playlist]\nFile1=http://10.0.0.1/x.mp3\n' } })(url, {}); }, now: () => NOW,
    }), /no working entry/);
});
test('oversized playlist and empty playlist', async () => {
    await assert.rejects(run({ url: 'https://p.example/big.pls' }, { 'https://p.example/big.pls': { type: 'audio/x-scpls', body: '[playlist]\n' + 'x'.repeat(300 * 1024) } }), /too large/);
    await assert.rejects(run({ url: 'https://p.example/e.pls' }, { 'https://p.example/e.pls': { type: 'audio/x-scpls', body: '[playlist]\nNumberOfEntries=0\n' } }), /no stream entries/);
});
