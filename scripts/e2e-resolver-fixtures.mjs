#!/usr/bin/env node
// Fixture server for the isolated resolver e2e (docker-compose.convtest.yml). TEST ONLY.
//
//   node scripts/e2e-resolver-fixtures.mjs --dir /tmp/asl-videotest-conv/media --port 8199 --generate
//
// Serves locally generated HLS (h264+aac / audio-only) and an mp3, with every
// scenario the resolver has to handle: token variants, pages with the stream in
// inline JSON (escaped), an iframe + player page, a page that mints a new token
// per fetch, playlist files (.pls .m3u .asx .xspf, nested), a DASH page and
// redirects to private addresses. Absolute URLs in pages use the request's Host
// header, so the same server works from the host and from containers
// (http://host.docker.internal:PORT). No dependencies.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FIXED_TOKEN = 'FIXEDTOKENFIXEDTOKENFIXEDTOKEN0123';

/** ffmpeg argument lists that generate the media the server expects (`dir` is the media root). */
export function ffmpegJobs(dir, seconds = 60) {
    const lavfi = ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100'];
    const hls = (sub, extra) => ['-y', ...lavfi, '-t', String(seconds), ...extra, '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(dir, sub, 'seg%03d.ts'), path.join(dir, sub, 'stream.m3u8')];
    return [
        { mkdir: 'av', args: hls('av', ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '50', '-c:a', 'aac', '-b:a', '64k']) },
        { mkdir: 'aud', args: hls('aud', ['-vn', '-c:a', 'aac', '-b:a', '64k']) },
        { mkdir: '.', args: ['-y', '-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=44100', '-t', String(seconds), '-c:a', 'libmp3lame', '-b:a', '64k', path.join(dir, 'radio.mp3')] },
    ];
}
/** Generate the media with a local ffmpeg, or inside a docker image that has one (FIXTURE_FFMPEG_IMAGE). */
export function generateMedia(dir, { image = process.env.FIXTURE_FFMPEG_IMAGE, seconds = 60 } = {}) {
    for (const job of ffmpegJobs(dir, seconds)) {
        fs.mkdirSync(path.join(dir, job.mkdir), { recursive: true });
        if (image) {
            const rel = (a) => (typeof a === 'string' && a.startsWith(dir) ? a.replace(dir, '/media') : a);
            execFileSync('docker', ['run', '--rm', '-v', `${dir}:/media`, '--entrypoint', 'ffmpeg', image, '-loglevel', 'error', ...job.args.map(rel)], { stdio: 'inherit' });
        } else {
            execFileSync('ffmpeg', ['-loglevel', 'error', ...job.args], { stdio: 'inherit' });
        }
    }
}

const HLS = 'application/vnd.apple.mpegurl';
const MASTER = (variant, q) => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x240,CODECS="avc1.42c01e,mp4a.40.2"\n${variant}${q}\n`;
const AUDIO_MASTER = (q) => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"\nv.m3u8${q}\n`;

export function createFixtureServer({ dir }) {
    let minted = 0;
    const validTokens = new Set([FIXED_TOKEN]);
    const hits = {};

    const send = (res, status, type, body, extra = {}) => {
        res.writeHead(status, { 'Content-Type': type, ...extra });
        res.end(body);
    };
    const html = (res, body) => send(res, 200, 'text/html; charset=utf-8', body);
    const file = (res, p, type, status = 200) => {
        try {
            send(res, status, type, fs.readFileSync(p), { 'Accept-Ranges': 'bytes' });
        } catch {
            send(res, 404, 'text/plain', 'not found');
        }
    };
    // Rewrites a generated media playlist so segment URIs carry the request's token.
    const mediaPlaylist = (sub, q) => {
        const text = fs.readFileSync(path.join(dir, sub, 'stream.m3u8'), 'utf8');
        return text.replace(/^(seg\d+\.ts)$/gm, `$1${q}`);
    };
    const tokenOk = (url) => validTokens.has(url.searchParams.get('token') || '');

    function stream(req, res, url, mode, sub) {
        // mode: token (everything needs the token), soft (token optional), segtoken (only segments need it)
        const rest = url.pathname.replace(/^\/(ssai\/)?[^/]+\//, '');
        const q = url.searchParams.get('token') ? `?token=${encodeURIComponent(url.searchParams.get('token'))}` : '';
        const isSegment = rest.endsWith('.ts');
        const needs = mode === 'token' || (mode === 'segtoken' && isSegment);
        if (needs && !tokenOk(url)) return send(res, 403, 'text/plain', 'forbidden');
        if (rest === 'index.m3u8') return send(res, 200, HLS, sub === 'aud' ? AUDIO_MASTER(q) : MASTER('v.m3u8', q));
        if (rest === 'v.m3u8') return send(res, 200, HLS, mediaPlaylist(sub, q));
        if (isSegment) return file(res, path.join(dir, sub, path.basename(rest)), 'video/mp2t');
        return send(res, 404, 'text/plain', 'not found');
    }

    const server = http.createServer((req, res) => {
        const host = req.headers.host || 'localhost';
        const base = `http://${host}`;
        const url = new URL(req.url, base);
        const p = url.pathname;
        hits[p] = (hits[p] || 0) + 1;
        const m = /^\/(ssai\/)?(plain|token|soft|segtoken)\/(.*)$/.exec(p);
        if (m) {
            const mode = m[2] === 'token' ? 'token' : m[2] === 'segtoken' ? 'segtoken' : 'soft';
            return stream(req, res, url, mode, 'av');
        }
        if (p.startsWith('/audio-only/')) return stream(req, res, url, 'soft', 'aud');
        if (p === '/radio.mp3') {
            res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'icy-name': 'Fixture Radio', 'icy-br': '64' });
            return res.end(fs.existsSync(path.join(dir, 'radio.mp3')) ? fs.readFileSync(path.join(dir, 'radio.mp3')) : Buffer.alloc(2048, 0xff));
        }
        if (p === '/live.mp3') {
            // Endless mp3 at real time (64 kbit/s) so a recording really runs for a while.
            const src = fs.existsSync(path.join(dir, 'radio.mp3')) ? fs.readFileSync(path.join(dir, 'radio.mp3')) : Buffer.alloc(8000, 0xff);
            res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'icy-name': 'Fixture Live Radio', 'icy-br': '64' });
            let off = 0;
            const timer = setInterval(() => {
                const end = Math.min(off + 800, src.length);
                res.write(src.subarray(off, end));
                off = end >= src.length ? 0 : end;
            }, 100);
            req.on('close', () => clearInterval(timer));
            return;
        }
        if (p.startsWith('/static/')) {
            // Files under the media dir (live HLS written by a running ffmpeg), never cached.
            const rel = path.normalize(decodeURIComponent(p.slice('/static/'.length)));
            const abs = path.join(dir, rel);
            if (rel.startsWith('..') || !abs.startsWith(dir)) return send(res, 400, 'text/plain', 'bad path');
            return file(res, abs, rel.endsWith('.m3u8') ? HLS : 'video/mp2t');
        }
        if (p === '/live.mpd') return send(res, 200, 'application/dash+xml', '<MPD/>');
        if (p === '/__stats') return send(res, 200, 'application/json', JSON.stringify({ hits, minted }));
        if (p === '/__reset') { Object.keys(hits).forEach((k) => delete hits[k]); return send(res, 200, 'text/plain', 'ok'); }

        // Pages
        if (p === '/pages/inline-json') {
            return html(res, `<html><body><script>var cfg = {"hlsUrl":"${base.replace(/\//g, '\\/')}\\/plain\\/index.m3u8","title":"x"};</script></body></html>`);
        }
        if (p === '/pages/unicode-json') {
            const esc = `${base}/plain/index.m3u8`.replace(/\//g, '\\u002f');
            return html(res, `<html><script>window.__DATA__={"streamUrl":"${esc}"}</script></html>`);
        }
        if (p === '/pages/iframe') return html(res, '<html><body><h1>Live</h1><iframe src="/pages/player"></iframe></body></html>');
        if (p === '/pages/player') return html(res, `<html><script>player.load({"file":"${base}/plain/index.m3u8"})</script></html>`);
        if (p === '/pages/token-mint') {
            minted += 1;
            const t = `MINT${String(minted).padStart(4, '0')}${'x'.repeat(24)}`;
            validTokens.add(t);
            return html(res, `<html><video src="${base}/token/index.m3u8?token=${t}"></video></html>`);
        }
        if (p === '/pages/token-fixed') return html(res, `<html><video src="${base}/token/index.m3u8?token=${FIXED_TOKEN}"></video></html>`);
        if (p === '/pages/token-soft') return html(res, `<html><video src="${base}/soft/index.m3u8?token=${FIXED_TOKEN}"></video></html>`);
        if (p === '/pages/token-segments') return html(res, `<html><video src="${base}/segtoken/index.m3u8?token=${FIXED_TOKEN}"></video></html>`);
        if (p === '/pages/ad-and-clean') {
            return html(res, `<html><a href="${base}/ssai/plain/index.m3u8"></a><video src="${base}/plain/index.m3u8"></video></html>`);
        }
        if (p === '/pages/audio-hls') return html(res, `<html><script>{"src":"${base}/audio-only/index.m3u8"}</script></html>`);
        if (p === '/pages/data-stream') return html(res, `<html><div class="player" data-stream="${base}/radio.mp3"></div></html>`);
        if (p === '/pages/dash') return html(res, `<html><script>{"manifest":"${base}/live.mpd"}</script></html>`);
        if (p === '/pages/empty') return html(res, '<html><body>no stream here</body></html>');
        if (p === '/pages/redirect-private') return send(res, 302, 'text/plain', '', { Location: 'http://127.0.0.1:9/x' });
        if (p === '/pages/redirect-metadata') return send(res, 302, 'text/plain', '', { Location: 'http://169.254.169.254/latest/meta-data/' });
        if (p === '/pages/redirect-ok') return send(res, 302, 'text/plain', '', { Location: '/pages/inline-json' });
        // Playlist files
        if (p === '/lists/radio.pls') return send(res, 200, 'audio/x-scpls', `[playlist]\nNumberOfEntries=2\nFile1=${base}/missing.mp3\nTitle1=Dead\nFile2=${base}/radio.mp3\nTitle2=Fixture\nVersion=2\n`);
        if (p === '/lists/radio.m3u') return send(res, 200, 'audio/x-mpegurl', `#EXTM3U\n#EXTINF:-1,Fixture\n${base}/radio.mp3\n`);
        if (p === '/lists/radio.asx') return send(res, 200, 'video/x-ms-asf', `<asx version="3.0"><entry><ref href="${base}/radio.mp3"/></entry></asx>`);
        if (p === '/lists/radio.xspf') return send(res, 200, 'application/xspf+xml', `<playlist version="1" xmlns="http://xspf.org/ns/0/"><trackList><track><location>${base}/radio.mp3</location></track></trackList></playlist>`);
        if (p === '/lists/nested.m3u') return send(res, 200, 'audio/x-mpegurl', `${base}/lists/radio.pls\n`);
        if (p === '/lists/loop.m3u') return send(res, 200, 'audio/x-mpegurl', `${base}/lists/loop.m3u\n`);
        if (p === '/lists/hls.pls') return send(res, 200, 'audio/x-scpls', `[playlist]\nFile1=${base}/plain/index.m3u8\n`);
        if (p === '/lists/private.pls') return send(res, 200, 'audio/x-scpls', '[playlist]\nFile1=http://169.254.169.254/x.mp3\nFile2=rtmp://example.invalid/live\n');
        return send(res, 404, 'text/plain', 'not found');
    });
    return server;
}

export function listen(server, port = 0, host = '0.0.0.0') {
    return new Promise((resolve) => server.listen(port, host, () => resolve(server.address().port)));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
    const dir = path.resolve(arg('dir', '/tmp/asl-videotest-conv/media'));
    const port = Number(arg('port', '8199'));
    if (process.argv.includes('--generate')) generateMedia(dir);
    const server = createFixtureServer({ dir });
    const bound = await listen(server, port);
    console.log(`resolver fixtures on :${bound} (media in ${dir})`);
}
