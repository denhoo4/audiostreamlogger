const { test } = require('node:test');
const assert = require('node:assert');
const { extractCandidates, followTargets, scanPage, normalizeText } = require('../lib/resolvers/scan');
const { DASH_DETAIL } = require('../lib/resolvers/playlist');
const { fakeFetch } = require('./helpers/fake-net');

const B = 'https://www.example.test/live';
const urls = (list) => list.map((c) => c.url);

test('video tag, source tag, og:video, JSON-LD and data attributes', () => {
    const html = `<video src="/v/a.m3u8"></video><source src="https://cdn.example.test/b.m3u8?x=1&amp;y=2">
      <meta property="og:video:url" content="https://cdn.example.test/og.m3u8">
      <script type="application/ld+json">{"contentUrl":"https://cdn.example.test/ld.m3u8"}</script>
      <div data-hls="https://cdn.example.test/d.m3u8" data-title="x"></div>`;
    const c = extractCandidates(html, B, 'video');
    assert.deepStrictEqual(c.map((x) => [x.url, x.source]), [
        ['https://www.example.test/v/a.m3u8', 'video-tag'],
        ['https://cdn.example.test/b.m3u8?x=1&y=2', 'video-tag'],
        ['https://cdn.example.test/d.m3u8', 'data-attr'],
        ['https://cdn.example.test/og.m3u8', 'og-video'],
        ['https://cdn.example.test/ld.m3u8', 'json-ld'],
    ]);
});
test('escaped URLs in inline JSON: \\/ \\u002f %2F &amp;', () => {
    const html = String.raw`<script>var c={"hlsUrl":"https:\/\/cdn.example.test\/a\/index.m3u8","streamUrl":"https:\u002f\u002fcdn.example.test\u002fb.m3u8?t=1\u0026u=2"};
      var enc="https%3A%2F%2Fcdn.example.test%2Fc.m3u8%3Fk%3D1";</script>`;
    assert.deepStrictEqual(urls(extractCandidates(html, B, 'video')).sort(), [
        'https://cdn.example.test/a/index.m3u8',
        'https://cdn.example.test/b.m3u8?t=1&u=2',
        'https://cdn.example.test/c.m3u8?k=1',
    ]);
    assert.strictEqual(normalizeText('a\\/b&amp;c'), 'a/b&c');
});
test('audio kind also collects mp3/aac/ogg/opus (radio1.hu data-stream style); video does not', () => {
    const html = '<div data-stream="https://icast.example.hu/radio1.mp3"></div><a href="https://x.example.hu/s.aac">x</a><script>{"file":"/s/live.opus"}</script>';
    assert.deepStrictEqual(urls(extractCandidates(html, 'https://www.radio1.hu/', 'audio')).sort(), [
        'https://icast.example.hu/radio1.mp3', 'https://www.radio1.hu/s/live.opus', 'https://x.example.hu/s.aac',
    ]);
    assert.deepStrictEqual(extractCandidates(html, 'https://www.radio1.hu/', 'video'), []);
});
test('follow targets: same-origin and known player iframes, matching same-origin scripts only', () => {
    const html = `<iframe src="/embed/player"></iframe><iframe src="https://player.mediaklikk.hu/x"></iframe><iframe src="https://evil.example/x"></iframe>
      <script src="/js/player.min.js"></script><script src="/js/analytics.js"></script><script src="https://cdn.other/player.js"></script>`;
    assert.deepStrictEqual(followTargets(html, B).map((t) => t.url), [
        'https://www.example.test/embed/player', 'https://player.mediaklikk.hu/x', 'https://www.example.test/js/player.min.js',
    ]);
});
test('scanPage follows an iframe one level, budget of 5 extra fetches, DASH and ads rejected with reasons', async () => {
    const calls = [];
    const f = fakeFetch({
        [B]: { body: '<iframe src="https://player.mediaklikk.hu/p"></iframe><a href="https://cdn.example.test/ssai/x.m3u8"></a><a href="https://cdn.example.test/m.mpd"></a>' },
        'https://player.mediaklikk.hu/p': { body: '{"file":"https://cdn.example.test/ok/index.m3u8"}' },
    }, calls);
    const r = await scanPage(B, { fetch: f, kind: 'video' });
    const by = Object.fromEntries(r.candidates.map((c) => [c.url, c]));
    assert.strictEqual(by['https://cdn.example.test/ok/index.m3u8'].source, 'iframe:player.mediaklikk.hu');
    assert.strictEqual(by['https://cdn.example.test/ok/index.m3u8'].accepted, true);
    assert.match(by['https://cdn.example.test/ssai/x.m3u8'].reason, /ad/);
    assert.strictEqual(by['https://cdn.example.test/m.mpd'].reason, DASH_DETAIL);
    const many = '<iframe src="/1"></iframe>'.repeat(0) + [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `<iframe src="/e${i}"></iframe>`).join('');
    const calls2 = [];
    await scanPage(B, { fetch: fakeFetch({ [B]: { body: many } }, calls2), kind: 'video' });
    assert.strictEqual(calls2.length, 1 + 5);
});
test('scanPage: HTTP error', async () => {
    await assert.rejects(scanPage(B, { fetch: fakeFetch({ [B]: { status: 404 } }), kind: 'video' }), /HTTP 404/);
});
