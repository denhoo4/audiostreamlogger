const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { detectVideo, parseVideoDoc } = require('./detect-video');

const master = fs.readFileSync(path.join(__dirname, 'test-fixtures/ffprobe-3fm-hls-master.json'), 'utf8');

test('parseVideoDoc: real 3FM master playlist -> best rendition + first audio', () => {
    const d = parseVideoDoc(JSON.parse(master));
    assert.strictEqual(d.videoCodec, 'h264');
    assert.strictEqual(d.width, 1920);
    assert.strictEqual(d.height, 1080);
    assert.strictEqual(d.audioCodec, 'aac');
    assert.strictEqual(d.audioExt, 'aac');
    assert.ok(d.bitrate_kbps > 3000);
});

test('parseVideoDoc: picks max width*height, first audio, lists other streams', () => {
    const d = parseVideoDoc({ streams: [
        { codec_type: 'video', codec_name: 'h264', width: 640, height: 360 },
        { codec_type: 'audio', codec_name: 'mp3' },
        { codec_type: 'video', codec_name: 'hevc', width: 1280, height: 720, bit_rate: '2000000' },
        { codec_type: 'audio', codec_name: 'aac' },
        { codec_type: 'subtitle', codec_name: 'webvtt' },
    ] });
    assert.strictEqual(d.videoCodec, 'hevc');
    assert.strictEqual(d.audioCodec, 'mp3');
    assert.strictEqual(d.audioExt, 'mp3');
    assert.strictEqual(d.bitrate_kbps, 2000);
    assert.deepStrictEqual(d.otherStreams, [{ type: 'subtitle', codec: 'webvtt' }]);
});

test('parseVideoDoc: no audio / unsupported audio -> audioExt null; no video -> null', () => {
    assert.strictEqual(parseVideoDoc({ streams: [{ codec_type: 'video', codec_name: 'h264' }] }).audioExt, null);
    assert.strictEqual(parseVideoDoc({ streams: [{ codec_type: 'video' }, { codec_type: 'audio', codec_name: 'opus' }] }).audioExt, null);
    assert.strictEqual(parseVideoDoc({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] }), null);
    assert.strictEqual(parseVideoDoc(null), null);
});

test('detectVideo: accepts raw JSON or parsed doc, never rejects', async () => {
    assert.strictEqual((await detectVideo('https://x/y', { runFfprobe: async () => master })).videoCodec, 'h264');
    assert.strictEqual((await detectVideo('https://x/y', { runFfprobe: async () => JSON.parse(master) })).width, 1920);
    assert.strictEqual(await detectVideo('https://x/y', { runFfprobe: async () => null }), null);
    assert.strictEqual(await detectVideo('https://x/y', { runFfprobe: async () => 'not json' }), null);
    assert.strictEqual(await detectVideo('https://x/y', { runFfprobe: async () => { throw new Error('boom'); } }), null);
});
const master538 = JSON.parse(fs.readFileSync(path.join(__dirname, 'test-fixtures/ffprobe-538-hls-master.json'), 'utf8'));
test('parseVideoDoc: Radio 538 master (5 variants, each with audio + SCTE-35 + ID3) -> 1080p video and the audio of the SAME variant', () => {
    const d = parseVideoDoc(master538);
    assert.strictEqual(d.height, 1080);
    assert.strictEqual(d.videoIndex, 16);
    assert.strictEqual(d.audioIndex, 17);
    assert.strictEqual(d.programCount, 5);
    assert.strictEqual(d.audioExt, 'aac');
    assert.deepStrictEqual(d.otherStreams, [{ type: 'data', codec: 'scte_35' }, { type: 'data', codec: 'timed_id3' }]);
});
