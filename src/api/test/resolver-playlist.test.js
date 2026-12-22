const { test } = require('node:test');
const assert = require('node:assert');
const pl = require('../lib/resolvers/playlist');

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
high/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"
audio/index.m3u8
#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=1000,RESOLUTION=320x180,URI="thumbs.m3u8"
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=2000,URI="iframe.m3u8"
`;
test('parseHls reads variants, ignores image and I-frame entries', () => {
    const p = pl.parseHls(MASTER, 'https://h.example/live/master.m3u8');
    assert.strictEqual(p.type, 'master');
    assert.strictEqual(p.variants.length, 3);
    assert.strictEqual(p.variants[1].url, 'https://h.example/live/high/index.m3u8');
    assert.strictEqual(p.variants[1].resolution, '1920x1080');
    assert.strictEqual(p.variants[2].audioOnly, true);
    assert.strictEqual(pl.bestVariant(p, 'video').resolution, '1920x1080');
    assert.strictEqual(pl.bestVariant(p, 'audio').audioOnly, true);
    assert.strictEqual(pl.masterSuits(p, 'video'), true);
});
test('media playlist and non-playlists', () => {
    const m = pl.parseHls('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg1.ts\n#EXTINF:2,\nseg2.ts\n', 'https://h.example/a/index.m3u8');
    assert.strictEqual(m.type, 'media');
    assert.deepStrictEqual(m.segments, ['https://h.example/a/seg1.ts', 'https://h.example/a/seg2.ts']);
    assert.strictEqual(pl.parseHls('<html>', 'https://h.example/').type, 'none');
    assert.strictEqual(pl.masterSuits(pl.parseHls('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\na.m3u8\n', 'https://h/'), 'video'), false);
});
test('HLS vs plain m3u by content', () => {
    assert.strictEqual(pl.looksLikeHls('#EXTM3U\n#EXT-X-VERSION:3\n'), true);
    assert.strictEqual(pl.looksLikeHls('#EXTM3U\nhttp://a/b.mp3\n'), false);
    assert.strictEqual(pl.looksLikePlainM3u('#EXTM3U\nhttp://a/b.mp3\n'), true);
    assert.strictEqual(pl.looksLikePlainM3u('http://a/b.mp3\n'), true);
    assert.strictEqual(pl.looksLikePlainM3u('#EXTM3U\n#EXT-X-VERSION:3\n'), false);
});
test('ad playlists are recognised and ranking prefers masters / audio files', () => {
    assert.strictEqual(pl.isAdUrl('https://h/ssai/index.m3u8'), true);
    assert.strictEqual(pl.isAdUrl('https://h/live/preroll_1.m3u8'), true);
    assert.strictEqual(pl.isAdUrl('https://h/live/ads/x.m3u8'), true);
    assert.strictEqual(pl.isAdUrl('https://h/broadcast/live.m3u8'), false);
    assert.strictEqual(pl.isAdUrl('https://h/22e9bbf9616547d7bc162c993009c533/index.m3u8'), false);
    const c = [{ url: 'https://h/x.js' }, { url: 'https://h/a.m3u8' }, { url: 'https://h/b.mp3' }, { url: 'https://h/m.m3u8' }];
    assert.deepStrictEqual(pl.rankCandidates(c, 'audio', { 'https://h/m.m3u8': 'master' }).map((x) => x.url),
        ['https://h/b.mp3', 'https://h/m.m3u8', 'https://h/a.m3u8', 'https://h/x.js']);
    assert.strictEqual(pl.rankCandidates(c, 'video')[0].url, 'https://h/a.m3u8');
});
test('playlist files: pls, m3u, asx, xspf', () => {
    const base = 'https://p.example/list';
    assert.deepStrictEqual(pl.parsePlaylistFile('[playlist]\nNumberOfEntries=2\nFile2=http://b.example/2\nFile1=https://a.example/1\nTitle1=x\n', base), ['https://a.example/1', 'http://b.example/2']);
    assert.deepStrictEqual(pl.parsePlaylistFile('#EXTM3U\n#EXTINF:-1,x\nhttp://a.example/s.mp3\n\n/rel/s.aac\nrtmp://a/b\n', base), ['http://a.example/s.mp3', 'https://p.example/rel/s.aac']);
    assert.deepStrictEqual(pl.parsePlaylistFile('<asx version="3"><entry><ref href="http://a.example/live?a=1&amp;b=2"/></entry></asx>', base), ['http://a.example/live?a=1&b=2']);
    assert.deepStrictEqual(pl.parsePlaylistFile('<playlist><trackList><track><location>https://a.example/x</location></track></trackList></playlist>', base), ['https://a.example/x']);
    assert.deepStrictEqual(pl.preferHttps(['http://a/', 'https://b/']), ['https://b/', 'http://a/']);
});
