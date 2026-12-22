// node --test scripts/e2e-resolver-fixtures.test.mjs   (no docker, no ffmpeg)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFixtureServer, listen, ffmpegJobs } from './e2e-resolver-fixtures.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-fixtures-'));
for (const sub of ['av', 'aud']) {
    fs.mkdirSync(path.join(dir, sub));
    fs.writeFileSync(path.join(dir, sub, 'stream.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg000.ts\n#EXT-X-ENDLIST\n');
    fs.writeFileSync(path.join(dir, sub, 'seg000.ts'), Buffer.alloc(1500, 7));
}
fs.writeFileSync(path.join(dir, 'radio.mp3'), Buffer.alloc(4096, 1));
const server = createFixtureServer({ dir });
const port = await listen(server, 0, '127.0.0.1');
const B = `http://127.0.0.1:${port}`;
const get = (p, init) => fetch(B + p, { redirect: 'manual', ...init });
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('plain HLS: master, media and segment need no token', async () => {
    assert.match(await (await get('/plain/index.m3u8')).text(), /RESOLUTION=320x240/);
    assert.match(await (await get('/plain/v.m3u8')).text(), /seg000\.ts/);
    assert.equal((await get('/plain/seg000.ts')).status, 200);
});
test('token variant: 403 without the token, tokens are carried into variants and segments', async () => {
    assert.equal((await get('/token/index.m3u8')).status, 403);
    assert.equal((await get('/token/index.m3u8?token=nope')).status, 403);
    const master = await (await get('/token/index.m3u8?token=FIXEDTOKENFIXEDTOKENFIXEDTOKEN0123')).text();
    assert.match(master, /v\.m3u8\?token=FIXEDTOKEN/);
    const media = await (await get('/token/v.m3u8?token=FIXEDTOKENFIXEDTOKENFIXEDTOKEN0123')).text();
    assert.match(media, /seg000\.ts\?token=/);
    assert.equal((await get('/token/seg000.ts?token=FIXEDTOKENFIXEDTOKENFIXEDTOKEN0123')).status, 200);
});
test('soft variant works without a token; segtoken variant rejects only segments', async () => {
    assert.equal((await get('/soft/index.m3u8')).status, 200);
    assert.equal((await get('/soft/seg000.ts')).status, 200);
    assert.equal((await get('/segtoken/index.m3u8')).status, 200);
    assert.equal((await get('/segtoken/v.m3u8')).status, 200);
    assert.equal((await get('/segtoken/seg000.ts')).status, 403);
});
test('audio-only HLS and the mp3 stream', async () => {
    assert.doesNotMatch(await (await get('/audio-only/index.m3u8')).text(), /RESOLUTION/);
    const r = await get('/radio.mp3');
    assert.equal(r.headers.get('content-type'), 'audio/mpeg');
    assert.equal(r.headers.get('icy-name'), 'Fixture Radio');
});
test('pages carry the stream in the escaped forms the scan must handle', async () => {
    assert.match(await (await get('/pages/inline-json')).text(), /http:\\\/\\\/127\.0\.0\.1:\d+\\\/plain\\\/index\.m3u8/);
    assert.match(await (await get('/pages/unicode-json')).text(), /\\u002f/);
    assert.match(await (await get('/pages/iframe')).text(), /<iframe src="\/pages\/player">/);
    assert.match(await (await get('/pages/player')).text(), /"file":"http:\/\/127\.0\.0\.1:\d+\/plain\/index\.m3u8"/);
    assert.match(await (await get('/pages/data-stream')).text(), /data-stream="http:\/\/127\.0\.0\.1:\d+\/radio\.mp3"/);
    assert.match(await (await get('/pages/dash')).text(), /live\.mpd/);
    assert.equal((await get('/live.mpd')).headers.get('content-type'), 'application/dash+xml');
});
test('token-mint page issues a new valid token on every fetch', async () => {
    const t = async () => /token=(MINT\w+)/.exec(await (await get('/pages/token-mint')).text())[1];
    const a = await t();
    const b = await t();
    assert.notEqual(a, b);
    assert.equal((await get(`/token/index.m3u8?token=${a}`)).status, 200);
    assert.equal((await get(`/token/index.m3u8?token=${b}`)).status, 200);
    const stats = await (await get('/__stats')).json();
    assert.equal(stats.minted, 2);
});
test('redirects to loopback and the metadata address', async () => {
    assert.equal((await get('/pages/redirect-private')).headers.get('location'), 'http://127.0.0.1:9/x');
    assert.equal((await get('/pages/redirect-metadata')).headers.get('location'), 'http://169.254.169.254/latest/meta-data/');
});
test('playlist files: pls, m3u, asx, xspf, nested and loop', async () => {
    assert.match(await (await get('/lists/radio.pls')).text(), /File2=http:\/\/127\.0\.0\.1:\d+\/radio\.mp3/);
    assert.equal((await get('/lists/radio.m3u')).headers.get('content-type'), 'audio/x-mpegurl');
    assert.match(await (await get('/lists/radio.asx')).text(), /<ref href=/);
    assert.match(await (await get('/lists/radio.xspf')).text(), /<location>/);
    assert.match(await (await get('/lists/nested.m3u')).text(), /radio\.pls/);
    assert.match(await (await get('/lists/loop.m3u')).text(), /loop\.m3u/);
    assert.match(await (await get('/lists/private.pls')).text(), /169\.254\.169\.254/);
});
test('ad page lists an ssai master next to the clean one', async () => {
    const html = await (await get('/pages/ad-and-clean')).text();
    assert.match(html, /\/ssai\/plain\/index\.m3u8/);
    assert.equal((await get('/ssai/plain/index.m3u8')).status, 200);
});
test('ffmpeg jobs cover video+audio HLS, audio HLS and the mp3', () => {
    const jobs = ffmpegJobs('/m');
    assert.deepEqual(jobs.map((j) => j.mkdir), ['av', 'aud', '.']);
    assert.ok(jobs[0].args.includes('libx264') && jobs[1].args.includes('-vn') && jobs[2].args.includes('libmp3lame'));
});
