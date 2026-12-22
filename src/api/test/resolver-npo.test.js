/**
 * NPO resolver (lib/resolvers/npo.js) with an injected fetch: happy path and
 * every failure branch, plus the rule that no token or URL leaks into errors.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { resolve, ResolveError } = require('../lib/resolvers/npo');
const { resolveStreamUrl, getResolver, safeUrlLabel } = require('../lib/resolvers');
const PAGE = 'https://www.npo3fm.nl/live';
const PLAY = 'https://play-api.nporadio.nl/play/abc.DEF_123-x';
const STREAM = 'https://stream.example.test/L1/x/index.m3u8?hdnts=SECRETSTREAMTOKEN';
function fakeFetch(handlers, calls = []) {
    return async (url, init = {}) => {
        calls.push({ url, init });
        const h = handlers[url];
        if (!h) throw new Error('unexpected ' + url);
        return h(init);
    };
}
const ok = (body) => ({ ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) });
const happy = (calls) =>
    fakeFetch(
        {
            [PAGE]: () => ok(`<html>... "${PLAY}" ...</html>`),
            [PLAY]: () => ok(JSON.stringify({ playerToken: 'SECRETPLAYERTOKEN' })),
            'https://prod.npoplayer.nl/stream-link': () => ok(JSON.stringify({ stream: { streamURL: STREAM } })),
        },
        calls
    );
test('happy path returns the fresh stream URL and sends the documented requests', async () => {
    const calls = [];
    const out = await resolve({ url: PAGE, resolver_config: null }, { fetch: happy(calls) });
    assert.deepStrictEqual(out, { url: STREAM });
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(calls[0].init.headers['User-Agent'], 'Mozilla/5.0');
    assert.strictEqual(calls[2].init.method, 'POST');
    assert.strictEqual(calls[2].init.headers.Authorization, 'SECRETPLAYERTOKEN');
    assert.strictEqual(calls[2].init.headers['Content-Type'], 'application/json');
    assert.deepStrictEqual(JSON.parse(calls[2].init.body), { profileName: 'hls', drmType: 'unencrypted' });
});
test('resolver_config overrides profileName and drmType', async () => {
    const calls = [];
    await resolve({ url: PAGE, resolver_config: { profileName: 'dash', drmType: 'widevine' } }, { fetch: happy(calls) });
    assert.deepStrictEqual(JSON.parse(calls[2].init.body), { profileName: 'dash', drmType: 'widevine' });
});
async function rejects(promise, message) {
    await assert.rejects(promise, (err) => {
        assert.ok(err instanceof ResolveError);
        assert.strictEqual(err.message, message);
        assert.ok(!/SECRET|play-api|npoplayer|https?:/i.test(err.message + String(err.stack).split('\n')[0]));
        return true;
    });
}
test('no play URL on the page', async () => {
    const f = fakeFetch({ [PAGE]: () => ok('<html>nothing</html>') });
    await rejects(resolve({ url: PAGE }, { fetch: f }), 'page: no play URL found');
});
test('player token missing', async () => {
    const f = fakeFetch({ [PAGE]: () => ok(PLAY), [PLAY]: () => ok(JSON.stringify({})) });
    await rejects(resolve({ url: PAGE }, { fetch: f }), 'play: no player token');
});
test('stream URL missing', async () => {
    const f = fakeFetch({
        [PAGE]: () => ok(PLAY),
        [PLAY]: () => ok(JSON.stringify({ playerToken: 't' })),
        'https://prod.npoplayer.nl/stream-link': () => ok(JSON.stringify({ stream: {} })),
    });
    await rejects(resolve({ url: PAGE }, { fetch: f }), 'stream-link: no stream URL');
});
test('HTTP error from the stream-link call', async () => {
    const f = fakeFetch({
        [PAGE]: () => ok(PLAY),
        [PLAY]: () => ok(JSON.stringify({ playerToken: 'SECRETPLAYERTOKEN' })),
        'https://prod.npoplayer.nl/stream-link': () => ({ ok: false, status: 500 }),
    });
    await rejects(resolve({ url: PAGE }, { fetch: f }), 'stream-link: HTTP 500');
});
test('invalid JSON from the play call', async () => {
    const f = fakeFetch({ [PAGE]: () => ok(PLAY), [PLAY]: () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } }) });
    await rejects(resolve({ url: PAGE }, { fetch: f }), 'play: invalid JSON');
});
test('timeout and network failure map to fixed messages', async () => {
    const timeout = async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); };
    await rejects(resolve({ url: PAGE }, { fetch: timeout }), 'page: timed out');
    const down = async () => { throw new TypeError('fetch failed: getaddrinfo ENOTFOUND www.npo3fm.nl'); };
    await rejects(resolve({ url: PAGE }, { fetch: down }), 'page: request failed');
});
test('registry: hls returns the url unchanged, unknown source_type is refused, labels carry no token', async () => {
    assert.deepStrictEqual(await resolveStreamUrl({ source_type: 'hls', url: 'https://h/x.m3u8' }), { url: 'https://h/x.m3u8' });
    assert.deepStrictEqual(await resolveStreamUrl({ url: 'https://h/y.m3u8' }), { url: 'https://h/y.m3u8' });
    assert.strictEqual(getResolver('nope'), null);
    await assert.rejects(resolveStreamUrl({ source_type: 'nope', url: 'x' }));
    assert.strictEqual(safeUrlLabel(STREAM), 'stream.example.test/L1/x/index.m3u8');
    assert.ok(!safeUrlLabel(STREAM).includes('SECRET'));
});
test('direct .m3u8 URL (e.g. a Radio 538 visual radio stream) is used as is, nothing is fetched', async () => {
    const url = 'https://radio538.prd1.talpatvcdn.nl/22e9bbf9616547d7bc162c993009c533/index.m3u8';
    let calls = 0;
    const out = await resolve({ url }, { fetch: async () => { calls += 1; throw new Error('must not fetch'); } });
    assert.deepStrictEqual(out, { url });
    assert.strictEqual(calls, 0);
});
