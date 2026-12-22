/**
 * Video probe summary (lib/probe-video.js) and the video branch of
 * probeStreamUrl, driven by the sanitized real 3FM ffprobe fixtures.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { parseVideoProbe } = require('../lib/probe-video');
const { probeStreamUrl, DASH_DETAIL } = require('../lib/probe-stream-url');
const FIX = path.join(__dirname, '../../recorder/test-fixtures');
const master = require(path.join(FIX, 'ffprobe-3fm-hls-master.json'));
const recorded = require(path.join(FIX, 'ffprobe-3fm-recorded-mkv.json'));
test('3FM master playlist: picks 1080p h264 + aac, mp4 container, aac companion', () => {
    const v = parseVideoProbe(master);
    assert.strictEqual(v.videoCodec, 'h264');
    assert.deepStrictEqual([v.width, v.height, v.fps], [1920, 1080, 25]);
    assert.strictEqual(v.audioCodec, 'aac');
    assert.strictEqual(v.audioExt, 'aac');
    assert.strictEqual(v.sampleRate, 48000);
    assert.strictEqual(v.channels, 2);
    assert.strictEqual(v.container, 'mp4');
    assert.strictEqual(v.bitrate_kbps, 3093);
    assert.strictEqual(v.browserPlayable, true);
    assert.deepStrictEqual(v.warnings, []);
    assert.deepStrictEqual(v.otherStreams, []);
});
test('a recorded 3FM mkv summarises the same way', () => {
    const v = parseVideoProbe(recorded);
    assert.deepStrictEqual([v.videoCodec, v.width, v.height, v.audioCodec], ['h264', 1920, 1080, 'aac']);
});
test('no video stream -> null; no audio / unsupported audio -> warnings', () => {
    assert.strictEqual(parseVideoProbe({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] }), null);
    assert.strictEqual(parseVideoProbe(null), null);
    const noAudio = parseVideoProbe({ streams: [{ codec_type: 'video', codec_name: 'h264', width: 640, height: 360, r_frame_rate: '30000/1001' }] });
    assert.strictEqual(noAudio.audioExt, null);
    assert.strictEqual(noAudio.fps, 29.97);
    assert.match(noAudio.warnings[0], /No audio track/);
    const ac3 = parseVideoProbe({ streams: [
        { codec_type: 'video', codec_name: 'hevc', width: 640, height: 360 },
        { codec_type: 'audio', codec_name: 'ac3' },
        { codec_type: 'subtitle', codec_name: 'webvtt' },
    ] });
    assert.strictEqual(ac3.audioExt, null);
    assert.ok(ac3.warnings.some((w) => /ac3/.test(w)));
    assert.ok(ac3.warnings.includes('Video codec HEVC may not play in all browsers; download still works.'));
    assert.strictEqual(ac3.container, 'mkv');
    assert.strictEqual(ac3.browserPlayable, false);
    assert.deepStrictEqual(ac3.otherStreams, [{ type: 'subtitle', codec: 'webvtt' }]);
});
test('probeStreamUrl kind=video with the npo resolver: resolves, probes, never returns the tokenised URL', async () => {
    const SECRET = 'https://stream.example.test/x/index.m3u8?hdnts=SECRETTOKEN';
    const seen = {};
    const out = await probeStreamUrl('https://www.npo3fm.nl/live', {
        kind: 'video',
        source_type: 'npo',
        resolver_config: { profileName: 'hls' },
        resolve: async (item) => { seen.item = item; return { url: SECRET }; },
        runVideo: async (url) => { seen.probed = url; return parseVideoProbe(master); },
    });
    assert.strictEqual(seen.probed, SECRET);
    assert.deepStrictEqual(seen.item, { url: 'https://www.npo3fm.nl/live', kind: 'video', source_type: 'npo', resolver_config: { profileName: 'hls' } });
    assert.strictEqual(out.reachable, true);
    assert.strictEqual(out.video.height, 1080);
    assert.strictEqual(out.detectedCodec, 'aac');
    assert.match(out.detail, /1080p25 h264 \+ aac/);
    assert.ok(!JSON.stringify(out).includes('SECRET'));
});
test('probeStreamUrl kind=video failure branches', async () => {
    const base = { kind: 'video', source_type: 'npo' };
    const failing = await probeStreamUrl('https://www.npo3fm.nl/live', {
        ...base,
        resolve: async () => { const e = new Error('page: no play URL found'); e.name = 'ResolveError'; throw e; },
    });
    assert.deepStrictEqual([failing.reachable, failing.detail], [false, 'could not resolve the stream: page: no play URL found']);
    const odd = await probeStreamUrl('https://www.npo3fm.nl/live', { ...base, resolve: async () => { throw new Error('secret https://x?token=1'); } });
    assert.strictEqual(odd.detail, 'could not resolve the stream');
    const noVideo = await probeStreamUrl('https://h/live.m3u8', { kind: 'video', runVideo: async () => null });
    assert.strictEqual(noVideo.reachable, false);
    assert.match(noVideo.detail, /no video stream/);
});
test('video Test goes through the resolver chain and reports the resolution without the URL; DASH is refused', async () => {
    const SECRET = 'https://cdn.example.test/ftTOKENTOKENTOKENTOKENTOKEN/live/index.m3u8?hdnts=SECRET';
    const direct = await probeStreamUrl('https://page.example/live', {
        kind: 'video',
        resolve: async () => ({
            url: SECRET, strategy: 'scan', mode: 'dynamic', tokenised: true,
            tokenless: { works: false, tried: [{ label: 'without query string', ok: false, reason: 'playlist HTTP 403' }] },
            candidates: [{ label: 'cdn.example.test/ad.m3u8', source: 'regex', accepted: false, reason: 'ad/preroll playlist ignored' }],
            notes: [],
        }),
        runVideo: async (url) => { assert.strictEqual(url, SECRET); return parseVideoProbe(master); },
    });
    assert.strictEqual(direct.reachable, true);
    assert.deepStrictEqual(
        [direct.resolution.strategy, direct.resolution.mode, direct.resolution.tokenised, direct.resolution.tokenless.works, direct.resolution.streamUrl],
        ['scan', 'dynamic', true, false, 'cdn.example.test/.../live/index.m3u8']
    );
    assert.strictEqual(direct.resolution.candidates[0].reason, 'ad/preroll playlist ignored');
    assert.ok(!JSON.stringify(direct).includes('SECRET'));
    const failed = await probeStreamUrl('https://page.example/live', {
        kind: 'video',
        resolve: async () => { throw Object.assign(new Error('no stream found on page'), { name: 'ResolveError', candidates: [{ label: 'x', source: 'regex', accepted: false, reason: 'r' }], notes: ['n'] }); },
    });
    assert.deepStrictEqual([failed.reachable, failed.detail, failed.resolution.candidates.length, failed.resolution.notes], [false, 'could not resolve the stream: no stream found on page', 1, ['n']]);
    const dash = await probeStreamUrl('https://h/live.mpd', { kind: 'video', runVideo: async () => assert.fail('not probed') });
    assert.strictEqual(dash.reachable, false);
    assert.strictEqual(dash.detail, DASH_DETAIL);
});
test('Radio 538 master: audio of the chosen 1080p variant, data streams of that variant only', () => {
    const doc = require(path.join(FIX, 'ffprobe-538-hls-master.json'));
    const v = parseVideoProbe(doc);
    assert.strictEqual(v.height, 1080);
    assert.strictEqual(v.audioCodec, 'aac');
    assert.strictEqual(v.sampleRate, 48000);
    assert.deepStrictEqual(v.otherStreams, [{ type: 'data', codec: 'scte_35' }, { type: 'data', codec: 'timed_id3' }]);
});

test('container choice: mp4 for h264/hevc + aac/mp3, mkv otherwise', () => {
    const v = (vc, ac, extra = []) => parseVideoProbe({ streams: [
        { codec_type: 'video', codec_name: vc, width: 640, height: 360 },
        ...(ac ? [{ codec_type: 'audio', codec_name: ac }] : []),
        ...extra,
    ] }).container;
    assert.strictEqual(v('hevc', 'aac'), 'mp4');
    assert.strictEqual(v('h264', 'mp3'), 'mp4');
    assert.strictEqual(v('h264', null), 'mp4');
    assert.strictEqual(v('mpeg2video', 'aac'), 'mkv');
    assert.strictEqual(v('h264', 'eac3'), 'mkv');
    assert.strictEqual(v('h264', 'aac', [{ codec_type: 'subtitle', codec_name: 'webvtt' }]), 'mkv');
});
