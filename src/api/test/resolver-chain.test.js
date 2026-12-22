/** Resolver chain with fake fetch: strategies, token handling, state, errors. */
const { test } = require('node:test');
const assert = require('node:assert');
const { resolveStreamUrl, ResolveError } = require('../lib/resolvers');
const state = require('../lib/resolvers/state');
const { DASH_DETAIL } = require('../lib/resolvers/playlist');
const { fakeFetch } = require('./helpers/fake-net');

const HLS = 'application/vnd.apple.mpegurl';
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nv.m3u8\n';
const MEDIA = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n';
const NOW = Date.parse('2026-10-23T10:00:00Z');
const deps = (fetch, extra = {}) => ({ fetch, now: () => NOW, ...extra });
// A site whose stream lives at BASE/index.m3u8; a token query may be required.
function stream(base, { needToken = null } = {}) {
    // Playlists carry the request's token on to variants and segments, like real CDNs.
    const route = (type, body, extra = {}) => (init, url) => {
        const t = new URL(url).searchParams.get('token');
        if (needToken && !t) return { status: 403 };
        return { type, status: extra.status, body: body(t ? `?token=${t}` : '') };
    };
    return {
        [`${base}/index.m3u8`]: route(HLS, (q) => MASTER.replace('v.m3u8', `v.m3u8${q}`)),
        [`${base}/v.m3u8`]: route(HLS, (q) => MEDIA.replace('seg.ts', `seg.ts${q}`)),
        [`${base}/seg.ts`]: route('video/mp2t', () => 'TS', { status: 206 }),
    };
}
// fakeFetch keys by full URL; tokens vary, so route by prefix through a wrapper.
function routed(table, calls = []) {
    return async (url, init) => {
        const u = new URL(url);
        const key = `${u.origin}${u.pathname}`;
        const route = table[url] || table[key];
        const f = fakeFetch({ [url]: route }, calls);
        if (!route) throw Object.assign(new Error('x'), { name: 'FetchError' });
        return f(url, init);
    };
}

test('direct .m3u8 path: used as typed, nothing fetched, state recorded', async () => {
    let n = 0;
    const url = 'https://radio538.prd1.talpatvcdn.nl/22e9bbf9616547d7bc162c993009c533/index.m3u8';
    const r = await resolveStreamUrl({ url, kind: 'video' }, deps(async () => { n += 1; throw new Error('no'); }));
    assert.deepStrictEqual([r.url, r.strategy, r.mode, r.tokenised, n], [url, 'direct', 'direct', false, 0]);
    assert.strictEqual(r.state.strategy, 'direct');
    assert.strictEqual(r.state.src, state.srcKey(url, 'video'));
    assert.ok(!JSON.stringify(r.state).includes('talpatvcdn') );
});
test('sniffed HLS playlist behind a non-.m3u8 URL is direct', async () => {
    const f = fakeFetch({ 'https://h.example/live': { type: HLS, body: MASTER } });
    const r = await resolveStreamUrl({ url: 'https://h.example/live', kind: 'video' }, deps(f));
    assert.deepStrictEqual([r.url, r.strategy], ['https://h.example/live', 'direct']);
});
test('audio icecast: stream content type is direct without reading the body; sniff failure fails open', async () => {
    const calls = [];
    const f = fakeFetch({ 'https://h.example/radio': { type: 'audio/mpeg', body: 'x'.repeat(1000) } }, calls);
    const r = await resolveStreamUrl({ url: 'https://h.example/radio', kind: 'audio' }, deps(f));
    assert.strictEqual(r.url, 'https://h.example/radio');
    assert.strictEqual(r.strategy, 'direct');
    const down = fakeFetch({ 'https://h.example/radio': new Error('ICY 200 OK') });
    const r2 = await resolveStreamUrl({ url: 'https://h.example/radio', kind: 'audio' }, deps(down));
    assert.deepStrictEqual([r2.url, r2.strategy], ['https://h.example/radio', 'direct']);
    assert.match(r2.notes[0], /as typed/);
    await assert.rejects(resolveStreamUrl({ url: 'https://h.example/radio', kind: 'video' }, deps(down)), /page: request failed/);
});
test('plain audio URL sniffed within 24 h is not fetched again', async () => {
    const item = { url: 'https://h.example/radio', kind: 'audio' };
    const f1 = fakeFetch({ 'https://h.example/radio': { type: 'audio/mpeg' } });
    const r1 = await resolveStreamUrl(item, deps(f1));
    const calls = [];
    const r2 = await resolveStreamUrl({ ...item, resolver_state: r1.state }, deps(fakeFetch({}, calls), { now: () => NOW + 3600e3 }));
    assert.strictEqual(r2.url, item.url);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(r2.cached, true);
    const calls3 = [];
    await resolveStreamUrl({ ...item, resolver_state: r1.state }, deps(fakeFetch({ 'https://h.example/radio': { type: 'audio/mpeg' } }, calls3), { now: () => NOW + 25 * 3600e3 }));
    assert.strictEqual(calls3.length, 1);
});
test('state of another URL is ignored (URL edited)', async () => {
    const r1 = await resolveStreamUrl({ url: 'https://h.example/radio', kind: 'audio' }, deps(fakeFetch({ 'https://h.example/radio': { type: 'audio/mpeg' } })));
    const calls = [];
    await resolveStreamUrl({ url: 'https://h.example/other', kind: 'audio', resolver_state: r1.state }, deps(fakeFetch({ 'https://h.example/other': { type: 'audio/mpeg' } }, calls)));
    assert.strictEqual(calls.length, 1);
});
test('unsupported schemes and DASH', async () => {
    for (const url of ['rtmp://h.example/live', 'rtsp://h.example/x', 'mms://h.example/x']) {
        await assert.rejects(resolveStreamUrl({ url, kind: 'audio' }, deps(fakeFetch({}))), /only http and https/);
    }
    await assert.rejects(resolveStreamUrl({ url: 'https://h.example/live.mpd', kind: 'video' }, deps(fakeFetch({}))), (e) => e.message === DASH_DETAIL);
    const f = fakeFetch({ 'https://h.example/p': { type: 'application/dash+xml', body: '<MPD/>' } });
    await assert.rejects(resolveStreamUrl({ url: 'https://h.example/p', kind: 'video' }, deps(f)), (e) => e.message === DASH_DETAIL);
});
test('legacy source_type npo goes to the npo resolver (strategy npo, tokenised -> dynamic)', async () => {
    const PAGE = 'https://www.npo3fm.nl/live';
    const PLAY = 'https://play-api.nporadio.nl/play/abc';
    const SECRET = 'https://ft.example/' + 'A'.repeat(45) + '/live/index.m3u8';
    const f = fakeFetch({
        [PAGE]: { body: PLAY },
        [PLAY]: { type: 'application/json', body: '{"playerToken":"t"}' },
        'https://prod.npoplayer.nl/stream-link': { type: 'application/json', body: JSON.stringify({ stream: { streamURL: SECRET } }) },
        // every tokenless variant is rejected
    });
    const r = await resolveStreamUrl({ url: PAGE, kind: 'video', source_type: 'npo' }, deps(f));
    assert.deepStrictEqual([r.url, r.strategy, r.mode, r.tokenised, r.tokenless.works], [SECRET, 'npo', 'dynamic', true, false]);
    assert.ok(r.tokenless.tried.length >= 1);
    assert.ok(!JSON.stringify(r.state).includes('AAAA'));
    assert.ok(!JSON.stringify(r.candidates).includes('AAAA'));
});
test('registry matches npo hostnames without source_type', async () => {
    const calls = [];
    const f = fakeFetch({ 'https://www.npo3fm.nl/live': { body: 'nothing' } }, calls);
    await assert.rejects(resolveStreamUrl({ url: 'https://www.npo3fm.nl/live', kind: 'video' }, deps(f)), /page: no play URL found/);
    assert.strictEqual(calls.length, 1);
});
test('page scan: finds the stream in inline JSON, strategy scan, stable URL cached', async () => {
    const PAGE = 'https://www.example.test/live';
    const table = { [PAGE]: { body: String.raw`<script>{"hlsUrl":"https:\/\/cdn.example.test\/s\/index.m3u8"}</script>` }, ...stream('https://cdn.example.test/s') };
    const calls = [];
    const r = await resolveStreamUrl({ url: PAGE, kind: 'video' }, deps(routed(table, calls)));
    assert.deepStrictEqual([r.url, r.strategy, r.mode, r.tokenised], ['https://cdn.example.test/s/index.m3u8', 'scan', 'direct', false]);
    assert.strictEqual(r.state.tokenlessUrl, 'https://cdn.example.test/s/index.m3u8');
    assert.deepStrictEqual(r.state.selector, { type: 'json-key', hint: 'script-json' });
    // next attempt uses the cache and does not fetch the page
    const calls2 = [];
    const r2 = await resolveStreamUrl({ url: PAGE, kind: 'video', resolver_state: r.state }, deps(routed(table, calls2), { now: () => NOW + 3600e3 }));
    assert.strictEqual(r2.url, r.url);
    assert.strictEqual(r2.cached, true);
    assert.strictEqual(calls2.length, 0);
});
test('page scan: ad master loses against the clean one; mp3 candidates rejected for video; nothing found', async () => {
    const PAGE = 'https://www.example.test/live';
    const html = '<a href="https://cdn.example.test/ssai/index.m3u8"></a><a href="https://cdn.example.test/clean/index.m3u8"></a><a href="https://cdn.example.test/r.mp3"></a>';
    const table = { [PAGE]: { body: html }, ...stream('https://cdn.example.test/clean'), ...stream('https://cdn.example.test/ssai') };
    const r = await resolveStreamUrl({ url: PAGE, kind: 'video' }, deps(routed(table)));
    assert.strictEqual(r.url, 'https://cdn.example.test/clean/index.m3u8');
    const reasons = r.candidates.filter((c) => !c.accepted).map((c) => c.reason);
    assert.ok(reasons.some((x) => /ad\/preroll/.test(x)));
    await assert.rejects(resolveStreamUrl({ url: PAGE, kind: 'video' }, deps(fakeFetch({ [PAGE]: { body: '<p>nothing</p>' } }))), (e) => e instanceof ResolveError && e.message === 'no stream found on page');
    await assert.rejects(resolveStreamUrl({ url: PAGE, kind: 'video' }, deps(fakeFetch({ [PAGE]: { body: '<a href="https://c.example/x.mpd">' } }))), (e) => e.message === DASH_DETAIL);
});
test('audio page scan: data-stream mp3 is chosen', async () => {
    const PAGE = 'https://www.radio1.hu/';
    const f = fakeFetch({ [PAGE]: { body: '<div data-stream="https://icast.example.hu/radio1.mp3"></div>' }, 'https://icast.example.hu/radio1.mp3': { type: 'audio/mpeg' } });
    const r = await resolveStreamUrl({ url: PAGE, kind: 'audio' }, deps(f));
    assert.deepStrictEqual([r.url, r.strategy], ['https://icast.example.hu/radio1.mp3', 'scan']);
});

const PAGE = 'https://www.example.test/live';
function tokenSite({ tokenless, mint }) {
    // tokenless: whether the CDN accepts requests without the token; mint(): new token per page fetch
    let n = 0;
    const base = 'https://cdn.example.test/s';
    const table = {
        [PAGE]: () => ({ body: `<video src="${base}/index.m3u8?token=${mint ? `T${++n}`.padEnd(30, 'x') : 'FIXEDFIXEDFIXEDFIXEDFIXEDFIXED'}"></video>` }),
        ...stream(base, { needToken: !tokenless }),
    };
    return (calls) => async (url, init) => {
        const u = new URL(url);
        const route = table[url] || table[`${u.origin}${u.pathname}`];
        if (!route) throw Object.assign(new Error('x'), { name: 'FetchError' });
        return fakeFetch({ [url]: route }, calls)(url, init);
    };
}
test('tokenised URL that works without a token: tokenless mode, cached, page not fetched again', async () => {
    const mk = tokenSite({ tokenless: true });
    const calls = [];
    const r = await resolveStreamUrl({ url: PAGE, kind: 'video' }, deps(mk(calls)));
    assert.deepStrictEqual([r.mode, r.tokenised, r.tokenless.works, r.url], ['tokenless', true, true, 'https://cdn.example.test/s/index.m3u8']);
    assert.strictEqual(r.state.tokenlessUrl, 'https://cdn.example.test/s/index.m3u8');
    assert.ok(!JSON.stringify(r.state).includes('token='));
    const calls2 = [];
    const r2 = await resolveStreamUrl({ url: PAGE, kind: 'video', resolver_state: r.state }, deps(mk(calls2), { now: () => NOW + 2 * 3600e3 }));
    assert.deepStrictEqual([r2.url, r2.mode, calls2.length], [r.url, 'tokenless', 0]);
});
test('daily re-verification of the tokenless cache; failure drops it and the chain runs again', async () => {
    const mk = tokenSite({ tokenless: true });
    const r = await resolveStreamUrl({ url: PAGE, kind: 'video' }, deps(mk([])));
    const calls = [];
    const later = NOW + 25 * 3600e3;
    const r2 = await resolveStreamUrl({ url: PAGE, kind: 'video', resolver_state: r.state }, deps(mk(calls), { now: () => later }));
    assert.strictEqual(r2.mode, 'tokenless');
    assert.ok(calls.length >= 1 && calls.every((c) => !c.url.includes('/live')));
    assert.strictEqual(r2.state.tokenlessCheckedAt, new Date(later).toISOString());
    // CDN now rejects tokenless: cache invalid, page fetched, dynamic
    const strict = tokenSite({ tokenless: false });
    const r3 = await resolveStreamUrl({ url: PAGE, kind: 'video', resolver_state: r.state }, deps(strict([]), { now: () => later }));
    assert.deepStrictEqual([r3.mode, r3.tokenless.works, r3.cached], ['dynamic', false, false]);
    assert.strictEqual(r3.state.tokenlessUrl, undefined);
});
test('tokenised URL that needs its token: dynamic, re-resolved with a fresh token on every attempt, probe once a day', async () => {
    const mk = tokenSite({ tokenless: false, mint: true });
    const r1 = await resolveStreamUrl({ url: PAGE, kind: 'video' }, deps(mk([])));
    assert.deepStrictEqual([r1.mode, r1.tokenised, r1.tokenless.works], ['dynamic', true, false]);
    assert.ok(r1.tokenless.tried.length >= 1 && r1.tokenless.tried.every((t) => !t.ok));
    const calls = [];
    const r2 = await resolveStreamUrl({ url: PAGE, kind: 'video', resolver_state: r1.state }, deps(mk(calls), { now: () => NOW + 3600e3 }));
    const r3 = await resolveStreamUrl({ url: PAGE, kind: 'video', resolver_state: r2.state }, deps(mk(calls), { now: () => NOW + 2 * 3600e3 }));
    assert.notStrictEqual(r2.url, r1.url);
    assert.notStrictEqual(r3.url, r2.url);
    assert.ok(r2.url.includes('token=T') && r3.url.includes('token=T'));
    assert.strictEqual(r2.mode, 'dynamic');
    // no tokenless variants were tried again within the day: only page + a few verification fetches
    assert.ok(!calls.some((c) => !c.url.includes('token=') && c.url.endsWith('index.m3u8')));
    // a day later the probe runs again
    const calls4 = [];
    await resolveStreamUrl({ url: PAGE, kind: 'video', resolver_state: r3.state }, deps(mk(calls4), { now: () => NOW + 26 * 3600e3 }));
    assert.ok(calls4.some((c) => !c.url.includes('token=') && c.url.endsWith('index.m3u8')));
});
test('forceProbe (Test button) ignores the cache and probes variants', async () => {
    const mk = tokenSite({ tokenless: false });
    const r1 = await resolveStreamUrl({ url: PAGE, kind: 'video' }, deps(mk([])));
    const calls = [];
    const r2 = await resolveStreamUrl({ url: PAGE, kind: 'video', resolver_state: r1.state }, deps(mk(calls), { forceProbe: true, now: () => NOW + 60e3 }));
    assert.ok(r2.tokenless.tried.length >= 1);
});
test('SSRF block surfaces as blocked: address not allowed', async () => {
    const blocked = async () => { throw Object.assign(new Error('address not allowed'), { name: 'SsrfBlockedError' }); };
    await assert.rejects(resolveStreamUrl({ url: 'http://127.0.0.1/page', kind: 'video' }, deps(blocked)), (e) => e instanceof ResolveError && e.message === 'page: blocked: address not allowed');
});
test('state helpers: failures, healthy run, cache drop never keep URLs', () => {
    const item = { url: 'https://h.example/p', kind: 'video' };
    const base = { v: 1, src: state.srcKey(item.url, 'video'), strategy: 'scan', mode: 'tokenless', tokenlessUrl: 'https://c/x.m3u8', failures: 2 };
    const f = state.withFailure(base, item, 'no stream found on page', NOW);
    assert.deepStrictEqual([f.failures, f.tokenlessUrl, f.lastError], [3, undefined, 'no stream found on page']);
    const h = state.withHealthy(f);
    assert.deepStrictEqual([h.failures, h.lastError], [0, undefined]);
    assert.strictEqual(state.withHealthy(h), null);
    assert.strictEqual(state.withoutCache(base).tokenlessUrl, undefined);
    assert.strictEqual(state.withoutCache(h), null);
    assert.strictEqual(state.parseState('garbage'), null);
});
test('registry also matches 3fm.nl (it redirects to www.npo3fm.nl)', async () => {
    const f = fakeFetch({ 'https://3fm.nl/live': { body: 'nothing' } });
    await assert.rejects(resolveStreamUrl({ url: 'https://3fm.nl/live', kind: 'video' }, deps(f)), /page: no play URL found/);
});
