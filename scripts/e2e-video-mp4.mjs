#!/usr/bin/env node
// End-to-end proof of the MP4 video change in the isolated stack asl-videotest-mp4.
// TEST ONLY: started by scripts/e2e-video-mp4.sh (exports BASE and the ASL_* variables).
// Never logs a tokenised stream URL. Node 22, no dependencies (the browser steps run
// scripts/e2e-video-mp4-browser.mjs and e2e-video-browser.mjs with playwright-core).
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE;
const ROOT = process.env.ASL_ROOT;
const PROJECT = process.env.ASL_PROJECT;
const ENV_FILE = process.env.ASL_ENV_FILE;
const FILES = (process.env.ASL_COMPOSE_FILES || '').split(':').filter(Boolean);
const EVIDENCE = process.env.ASL_EVIDENCE_DIR;
const REPO = process.env.ASL_REPO;
if (!BASE || ROOT !== '/tmp/asl-videotest-mp4' || PROJECT !== 'asl-videotest-mp4') {
    console.error('refusing to run outside the isolated stack asl-videotest-mp4 (use scripts/e2e-video-mp4.sh)');
    process.exit(2);
}
const IMAGE = `${PROJECT}-worker`;
const HLS_PORT = 18099;
const TEST_SECS = 180;
const KEEP = 180; // KEEP_MINUTES=3
const NPO_PAGE = 'https://www.npo3fm.nl/live';
const R538 = 'https://radio538.prd1.talpatvcdn.nl/22e9bbf9616547d7bc162c993009c533/index.m3u8';

let passes = 0;
const failures = [];
const notVerified = [];
const evidence = {};
const pass = (m) => { passes += 1; console.log(`PASS: ${m}`); };
const check = (cond, m) => { if (cond) pass(m); else { failures.push(m); console.log(`FAIL: ${m}`); } return !!cond; };
const info = (m) => console.log(`INFO: ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const section = (m) => console.log(`\n== ${m}`);
const pad = (n) => String(n).padStart(2, '0');

// ---------- helpers
let cookie = '';
async function http(method, url, body, extra = {}, retry = 2) {
    try {
        return await http1(method, url, body, extra);
    } catch (e) {
        // undici reuses a keep-alive socket that nginx already closed: retry once on a new one
        if (retry > 0 && /UND_ERR_SOCKET|other side closed/.test(String(e.cause?.code || e.cause?.message || e.message))) return http(method, url, body, extra, retry - 1);
        throw e;
    }
}
async function http1(method, url, body, extra = {}) {
    const headers = { Origin: BASE, ...(cookie ? { Cookie: cookie } : {}), ...extra };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(`${BASE}${url}`, { method, headers, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body) });
}
async function json(method, url, body) {
    const res = await http(method, url, body);
    let data = null;
    try { data = await res.json(); } catch { /* no body */ }
    return { status: res.status, data, res };
}
const compose = (...args) => execFileSync('docker', ['compose', '-p', PROJECT, '--env-file', ENV_FILE,
    ...FILES.flatMap((f) => ['-f', f]), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const dbQuery = (sql) => JSON.parse(compose('exec', '-T', 'api', 'node', '-e',
    "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/usr/src/app/data/app.db',{readOnly:true});console.log(JSON.stringify(d.prepare(process.argv[1]).all()))", sql).trim() || '[]');
const listDir = (d) => { try { return fs.readdirSync(d).filter((f) => !f.startsWith('.')).sort(); } catch { return []; } };
const sizeOf = (p) => { try { return fs.statSync(p).size; } catch { return 0; } };
// ffmpeg/ffprobe from the worker image (same Debian build as production), ROOT mounted read-only at /data
function tool(bin, args, { rw = false, ok = false } = {}) {
    try {
        return execFileSync('docker', ['run', '--rm', '-v', `${ROOT}:/data${rw ? '' : ':ro'}`, '--entrypoint', bin, IMAGE, ...args],
            { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
        if (ok) return `${e.stdout || ''}${e.stderr || ''}`;
        throw e;
    }
}
const probe = (rel, args = ['-show_format', '-show_streams']) => JSON.parse(tool('ffprobe', ['-v', 'error', '-of', 'json', ...args, `/data/${rel}`]));
const decodeErrors = (rel) => tool('ffmpeg', ['-v', 'error', '-i', `/data/${rel}`, '-f', 'null', '-'], { ok: true }).trim();
function boxes(abs) {
    const fd = fs.openSync(abs, 'r');
    const size = fs.fstatSync(fd).size;
    const out = [];
    const hdr = Buffer.alloc(16);
    for (let pos = 0; pos + 8 <= size;) {
        fs.readSync(fd, hdr, 0, 16, pos);
        let len = hdr.readUInt32BE(0);
        if (len === 1) len = Number(hdr.readBigUInt64BE(8)); else if (len === 0) len = size - pos;
        out.push(`${hdr.toString('latin1', 4, 8)}@${pos}`);
        if (len < 8) break;
        pos += len;
    }
    fs.closeSync(fd);
    return out;
}
// every packet: [stream, pts, dts, flags]
function packets(rel) {
    const out = tool('ffprobe', ['-v', 'error', '-show_entries', 'packet=stream_index,codec_type,pts_time,dts_time,duration_time,flags', '-of', 'csv=p=0', `/data/${rel}`]);
    return out.trim().split('\n').filter(Boolean).map((l) => { const [type, si, pts, dts, dur, flags] = l.split(','); return { type, si: Number(si), pts: Number(pts), dts: Number(dts), dur: Number(dur), flags }; });
}
function timestampReport(rel) {
    const ps = packets(rel);
    const rep = {};
    for (const type of ['video', 'audio']) {
        const s = ps.filter((p) => p.type === type);
        let nonMono = 0; let maxGap = 0; let maxAt = 0;
        for (let i = 1; i < s.length; i += 1) {
            const d = s[i].dts - s[i - 1].dts;
            if (d < 0) nonMono += 1;
            if (d > maxGap) { maxGap = d; maxAt = s[i - 1].dts; }
        }
        const last = s[s.length - 1];
        rep[type] = {
            packets: s.length, first: s[0]?.dts, last: last?.dts, end: last ? last.pts + (last.dur || 0) : null,
            nonMonotonic: nonMono, maxGap: Number(maxGap.toFixed(3)), maxGapAt: Number(maxAt.toFixed(2)),
        };
    }
    return rep;
}
function copyOut(rel, name) {
    const dst = path.join(EVIDENCE, 'copies');
    fs.mkdirSync(dst, { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), path.join(dst, name));
}
function dockerRunBg(name, args) {
    execFileSync('docker', ['run', '-d', '--rm', '--name', `${PROJECT}-prod-${name}`, '--network', 'host',
        '-v', `${ROOT}/hls:/hls`, '--entrypoint', 'ffmpeg', IMAGE, ...args], { encoding: 'utf8' });
}
const dockerKill = (name, sig = 'KILL') => { try { execFileSync('docker', ['kill', '-s', sig, `${PROJECT}-prod-${name}`], { stdio: 'ignore' }); } catch { /* gone */ } };

// ---------- local HLS producers (testsrc + sine, realtime)
const VIDEO_ENC = {
    h264: ['-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'high', '-level', '4.0', '-pix_fmt', 'yuv420p', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0'],
    hevc: ['-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-x265-params', 'keyint=50:min-keyint=50:scenecut=0:log-level=error'],
    mpeg2: ['-c:v', 'mpeg2video', '-b:v', '1500k', '-g', '12', '-pix_fmt', 'yuv420p'],
};
const AUDIO_ENC = { aac: ['-c:a', 'aac', '-b:a', '96k'], ac3: ['-c:a', 'ac3', '-b:a', '128k'] };
function startProducer(name, vc, ac, discont = false) {
    fs.mkdirSync(path.join(ROOT, 'hls', name), { recursive: true });
    fs.chmodSync(path.join(ROOT, 'hls', name), 0o777);
    dockerRunBg(name, ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
        ...VIDEO_ENC[vc], ...AUDIO_ENC[ac], '-f', 'hls', '-hls_time', '4', '-hls_list_size', '6',
        '-hls_flags', `delete_segments+append_list+omit_endlist${discont ? '+discont_start' : ''}`,
        '-hls_segment_filename', `/hls/${name}/seg%05d.ts`, `/hls/${name}/live.m3u8`]);
}

// ---------- 0. start: clock guard, login, local HLS server
section('setup');
{
    const now = new Date();
    const left = 3600 - now.getMinutes() * 60 - now.getSeconds();
    if (left < 16 * 60) { info(`only ${Math.round(left / 60)} min left in this hour: waiting for the next hour`); await sleep((left + 20) * 1000); }
}
info(`date ${new Date().toString()}`);
const httpServer = spawn('python3', ['-m', 'http.server', String(HLS_PORT), '--bind', '0.0.0.0', '--directory', path.join(ROOT, 'hls')], { stdio: 'ignore' });
process.on('exit', () => { try { httpServer.kill(); } catch { /* done */ } for (const n of ['h264', 'hevc', 'mpeg2']) dockerKill(n); });
{
    const res = await http('POST', '/auth/login', { username: process.env.ASL_ADMIN_USER || 'admin', password: process.env.ASL_ADMIN_PASSWORD || 'test-admin-password' });
    check(res.status === 200, `admin login (${res.status})`);
    cookie = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
}
// ffmpeg, x264 and x265 are in the worker image?
info(tool('ffmpeg', ['-hide_banner', '-version']).split('\n')[0]);
startProducer('h264', 'h264', 'aac');
startProducer('hevc', 'hevc', 'aac');
startProducer('mpeg2', 'mpeg2', 'ac3');
for (let i = 0; i < 40 && !['h264', 'hevc', 'mpeg2'].every((n) => listDir(path.join(ROOT, 'hls', n)).some((f) => f.endsWith('.ts'))); i += 1) await sleep(1000);
await sleep(8000);
check(['h264', 'hevc', 'mpeg2'].every((n) => fs.existsSync(path.join(ROOT, 'hls', n, 'live.m3u8'))), 'three local HLS producers are running');
const localUrl = (n) => `http://host.docker.internal:${HLS_PORT}/${n}/live.m3u8`;

// ---------- 6 (metadata) runs in the background while the recordings run
async function metadataPhase() {
    const dir = 'meta';
    fs.mkdirSync(path.join(ROOT, dir), { recursive: true });
    fs.chmodSync(path.join(ROOT, dir), 0o777);
    // Source carrying the tags of the real 3FM fixture (see metadata-diff.md).
    tool('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '6',
        '-c:v', 'libx264', '-g', '50', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
        '-metadata', 'title=3FM Live', '-metadata:s:v:0', 'VARIANT_BITRATE=3093000', '-metadata:s:v:0', 'title=Video 1080p',
        '-metadata:s:a:0', 'VARIANT_BITRATE=178000', '-metadata:s:a:0', 'COMMENT=Dutch; Flemish', '-metadata:s:a:0', 'language=nl',
        `/data/${dir}/src.mkv`], { rw: true });
    const common = ['-v', 'error', '-y', '-i', `/data/${dir}/src.mkv`, '-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact'];
    tool('ffmpeg', [...common, `/data/${dir}/out.mkv`], { rw: true });
    tool('ffmpeg', [...common, '-bsf:a', 'aac_adtstoasc', '-movflags', '+frag_keyframe+empty_moov+delay_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4', `/data/${dir}/frag.mp4`], { rw: true });
    tool('ffmpeg', ['-v', 'error', '-y', '-i', `/data/${dir}/frag.mp4`, '-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-movflags', '+faststart', '-avoid_negative_ts', 'make_zero', `/data/${dir}/final.mp4`], { rw: true });
    const tags = (f) => probe(`${dir}/${f}`, ['-show_entries', 'format_tags:stream=index,codec_type:stream_tags']);
    const t = { src: tags('src.mkv'), mkv: tags('out.mkv'), mp4: tags('final.mp4') };
    const st = (j, type) => j.streams.find((s) => s.codec_type === type)?.tags || {};
    const lc = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const has = (o, k) => k.toLowerCase() in lc(o);
    evidence.metadata = t;
    check(has(st(t.mkv, 'video'), 'VARIANT_BITRATE') && has(st(t.mkv, 'audio'), 'VARIANT_BITRATE') && has(st(t.mkv, 'audio'), 'COMMENT') && has(st(t.mkv, 'video'), 'title'), 'metadata: MKV keeps VARIANT_BITRATE (v+a), audio COMMENT and video title');
    check(!has(st(t.mp4, 'video'), 'VARIANT_BITRATE') && !has(st(t.mp4, 'audio'), 'VARIANT_BITRATE') && !has(st(t.mp4, 'audio'), 'COMMENT') && !has(st(t.mp4, 'video'), 'title'), 'metadata: MP4 loses VARIANT_BITRATE, audio COMMENT and the video stream title (as in metadata-diff.md)');
    check(['nld', 'dut', 'und'].includes(lc(st(t.mp4, 'audio')).language) && lc(t.mp4.format.tags).title === '3FM Live', `metadata: MP4 keeps format title; audio language 'nl' becomes '${lc(st(t.mp4, 'audio')).language}' (2-letter code not storable; metadata-diff.md says und)`);
    check(has(t.mp4.format.tags, 'major_brand') && has(t.mp4.format.tags, 'compatible_brands') && !has(t.mkv.format.tags, 'major_brand'), `metadata: MP4 adds major_brand/compatible_brands (${lc(t.mp4.format.tags).major_brand}/${lc(t.mp4.format.tags).compatible_brands}), MKV does not`);
    check(has(st(t.mkv, 'video'), 'DURATION') || has(st(t.mkv, 'audio'), 'DURATION'), 'metadata: MKV adds per-stream DURATION; MP4 does not: ' + String(!has(st(t.mp4, 'video'), 'DURATION')));
    check(has(st(t.mp4, 'video'), 'handler_name') && has(st(t.mp4, 'video'), 'vendor_id') && !has(st(t.mkv, 'video'), 'handler_name'), 'metadata: MP4 adds handler_name and vendor_id per stream');
    check(!has(t.mp4.format.tags, 'encoder') && has(t.mkv.format.tags, 'encoder'), `metadata: with +bitexact MP4 has no format encoder tag; MKV has encoder=${lc(t.mkv.format.tags).encoder}`);
    info(`format tags mkv ${JSON.stringify(t.mkv.format.tags)} | mp4 ${JSON.stringify(t.mp4.format.tags)}`);
    info(`video tags mkv ${JSON.stringify(st(t.mkv, 'video'))} | mp4 ${JSON.stringify(st(t.mp4, 'video'))}`);
    info(`audio tags mkv ${JSON.stringify(st(t.mkv, 'audio'))} | mp4 ${JSON.stringify(st(t.mp4, 'audio'))}`);
}
const metadataDone = metadataPhase().catch((e) => { check(false, `metadata phase crashed: ${e.message}`); });

// ---------- test-url probing: container decision + HEVC warning
section('test-url (container decision, warnings)');
const specs = {
    h264: { name: 'Local h264', folder: 'loc-h264', url: localUrl('h264') },
    hevc: { name: 'Local hevc', folder: 'loc-hevc', url: localUrl('hevc') },
    mpeg2: { name: 'Local mpeg2 ac3', folder: 'loc-mpeg2', url: localUrl('mpeg2') },
};
evidence.testUrl = {};
for (const [k, s] of Object.entries(specs)) {
    const r = (await json('POST', '/api/streams/test-url', { url: s.url, kind: 'video', source_type: 'hls' })).data;
    evidence.testUrl[k] = r;
    info(`${k}: ${JSON.stringify({ reachable: r?.reachable, container: r?.video?.container ?? r?.container, v: r?.video?.videoCodec, a: r?.video?.audioCodec, warnings: r?.warnings ?? r?.video?.warnings })}`);
    check(r?.reachable === true, `${k} test-url reachable`);
}
{
    const c = (k) => evidence.testUrl[k]?.video?.container ?? evidence.testUrl[k]?.container;
    const w = (k) => JSON.stringify(evidence.testUrl[k]?.warnings ?? evidence.testUrl[k]?.video?.warnings ?? []);
    check(c('h264') === 'mp4', `test-url h264+aac -> container ${c('h264')}`);
    check(c('hevc') === 'mp4' && /HEVC/.test(w('hevc')), `test-url hevc -> container ${c('hevc')} with HEVC warning ${w('hevc')}`);
    check(c('mpeg2') === 'mkv', `test-url mpeg2+ac3 -> container ${c('mpeg2')} (MKV fallback), warnings ${w('mpeg2')}`);
    check(!/HEVC/.test(w('h264')), `test-url h264 has no HEVC warning ${w('h264')}`);
}

// ---------- create the streams
section('streams');
const streams = [
    { ...specs.h264, source_type: 'hls' },
    { ...specs.hevc, source_type: 'hls' },
    { ...specs.mpeg2, source_type: 'hls' },
    { name: 'NPO 3FM mp4', folder: 'npo3fm-mp4', source_type: 'npo', url: NPO_PAGE },
    { name: 'Radio 538 mp4', folder: 'radio538-mp4', source_type: 'hls', url: R538 },
];
const realTest = {};
for (const s of streams.slice(3)) {
    realTest[s.folder] = (await json('POST', '/api/streams/test-url', { url: s.url, kind: 'video', source_type: s.source_type })).data;
    const v = realTest[s.folder]?.video;
    info(`${s.name} test-url: reachable=${realTest[s.folder]?.reachable} container=${v?.container ?? realTest[s.folder]?.container} ${v ? `${v.videoCodec} ${v.width}x${v.height} + ${v.audioCodec}` : ''} warnings=${JSON.stringify(realTest[s.folder]?.warnings ?? [])}`);
}
evidence.realTestUrl = Object.fromEntries(Object.entries(realTest).map(([k, v]) => [k, { reachable: v?.reachable, video: v?.video, warnings: v?.warnings }]));
const tStreams = Date.now();
for (const s of streams) {
    const r = await json('POST', '/api/streams', { name: s.name, country: 'NL', folder: s.folder, kind: 'video', source_type: s.source_type, url: s.url });
    check(r.status === 201, `create video stream ${s.folder} (${r.status})`);
}
const vdir = (f) => path.join(ROOT, 'video', f);
const adir = (f) => path.join(ROOT, 'audio', `${f}-audio`);
const ext = (f) => /\.(mkv|mp4)$/;

// ---------- 1. local HLS: discontinuity, SIGKILL, part2
section('1. local HLS: discontinuity and SIGKILL of the recording ffmpeg');
const A = 'loc-h264';
const tStart = Date.now();
while (!listDir(vdir(A)).some((f) => /\.mp4$/.test(f)) && Date.now() - tStart < 240000) await sleep(2000);
const aFile1 = listDir(vdir(A)).find((f) => /\.mp4$/.test(f));
check(!!aFile1, `recorder wrote ${aFile1} (fragmented .mp4 for h264+aac)`);
const aStartedAt = Date.now();
check(/^loc-h264-\d{4}-\d{2}-\d{2}-\d{2}\.mp4$/.test(aFile1 || ''), 'file name is <folder>-<date>-<hour>.mp4');
await sleep(2000);
{
    const b = boxes(path.join(vdir(A), aFile1));
    info(`while recording, top-level boxes: ${b.slice(0, 6).join(',')} (${b.length} boxes, ${sizeOf(path.join(vdir(A), aFile1))} bytes)`);
    check(b[0].startsWith('ftyp') && b.some((x) => x.startsWith('moof')), 'recording file is a fragmented MP4 (ftyp, moov, moof+mdat fragments)');
}
await sleep(28000);
info('producer: kill the HLS writer for 12 s (segment gap), restart with discont_start (timestamps restart at 0)');
dockerKill('h264');
await sleep(12000);
startProducer('h264', 'h264', 'aac', true);
const m3u8 = () => fs.readFileSync(path.join(ROOT, 'hls', 'h264', 'live.m3u8'), 'utf8');
for (let i = 0; i < 30 && !/DISCONTINUITY/.test(m3u8()); i += 1) await sleep(1000);
check(/EXT-X-DISCONTINUITY/.test(m3u8()), 'playlist carries EXT-X-DISCONTINUITY after the restart');
info(`playlist (${m3u8().split('\n').filter((l) => /SEQUENCE|DISCONT|\.ts/.test(l)).join(' | ')})`);
// let the recorder cross the discontinuity, then SIGKILL its ffmpeg at ~85 s
const killAt = aStartedAt + 85000;
if (killAt > Date.now()) await sleep(killAt - Date.now());
const sizeBefore = sizeOf(path.join(vdir(A), aFile1));
const ps = compose('exec', '-T', 'recorder', 'ps', '-eo', 'pid,etimes,args').split('\n').filter((l) => /ffmpeg/.test(l)).map((l) => l.replace(/https?:\/\/\S+/g, '<url>'));
info(`ffmpeg processes in the isolated recorder:\n${ps.join('\n')}`);
compose('exec', '-T', 'recorder', 'pkill', '-9', '-f', `${HLS_PORT}/h264/live.m3u8`);
info(`SIGKILL sent to the recording ffmpeg of ${A} at +${((Date.now() - aStartedAt) / 1000).toFixed(0)} s (file ${sizeBefore} bytes before)`);
await sleep(3000);
const killedRel = `video/${A}/${aFile1}`;
copyOut(killedRel, 'killed-part1.mp4');
const kProbe = probe(killedRel);
const kDur = Number(kProbe.format.duration);
info(`killed file: ${sizeOf(path.join(vdir(A), aFile1))} bytes, duration ${kDur}, streams ${kProbe.streams.map((s) => s.codec_name).join('+')}`);
check(kDur > 60 && kDur < 95, `killed file is readable by ffprobe, duration ${kDur.toFixed(2)} s (expected about 80 s)`);
const kErr = decodeErrors(killedRel);
check(kErr === '', `killed file decodes (ffmpeg -v error -f null): ${kErr ? kErr.slice(0, 300) : 'no errors'}`);
const kTs = timestampReport(killedRel);
evidence.killedTimestamps = kTs;
info(`killed file timestamps: ${JSON.stringify(kTs)}`);
check(kTs.video.nonMonotonic === 0 && kTs.audio.nonMonotonic === 0, 'killed file: DTS monotonic in video and audio (across the HLS discontinuity)');
check(kTs.video.maxGap < 1 && kTs.audio.maxGap < 1, `killed file: no timestamp jump at the discontinuity (max DTS gap video ${kTs.video.maxGap} s, audio ${kTs.audio.maxGap} s)`);
evidence.killedFile = { name: aFile1, bytes: sizeOf(path.join(vdir(A), aFile1)), duration: kDur, boxes: boxes(path.join(vdir(A), aFile1)).length };
// part2
const t2 = Date.now();
while (!listDir(vdir(A)).some((f) => /\.part2\.mp4$/.test(f)) && Date.now() - t2 < 240000) await sleep(2000);
check(listDir(vdir(A)).some((f) => /\.part2\.mp4$/.test(f)), `recorder started ${listDir(vdir(A)).find((f) => /\.part2\./.test(f))} after the kill (+${((Date.now() - t2) / 1000).toFixed(0)} s)`);
check(listDir(adir(A)).some((f) => /\.part2\./.test(f)), 'audio companion also has .part2');
// ---- browser: the killed file plays up to the cut (Chromium, mobile emulation)
section('browser: killed part1 (served by nginx)');
function runBrowser(script, env, label) {
    try {
        const out = execFileSync('node', [path.join(REPO, 'scripts', script)], { encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
        console.log(out.trimEnd());
        return { ok: true, out };
    } catch (e) {
        console.log(`${e.stdout || ''}${e.stderr || ''}`.trimEnd());
        check(false, `${label} exited non-zero`);
        return { ok: false, out: `${e.stdout || ''}` };
    }
}
const parseBrowser = (out) => out.split('\n').filter((l) => l.startsWith('RESULT ')).map((l) => JSON.parse(l.slice(7)));
{
    const r = runBrowser('e2e-video-mp4-browser.mjs', { ASL_BROWSER_JOBS: JSON.stringify([{ name: 'killed part1 (mp4, SIGKILL)', url: `/video/${A}/${aFile1}`, expect: 'play', endAt: kDur }]), ASL_BROWSER_MOBILE: '1' }, 'browser killed file');
    const res = parseBrowser(r.out)[0];
    if (res) check(res.ok, `Chromium (mobile emulation) plays the SIGKILLed file: ${JSON.stringify({ rs: res.readyState, t: res.currentTime, err: res.error, dur: res.duration })}`);
}

// wait for part2 of A to end: its row is no longer 'recording'
section('wait for part2 and the real streams');
// The row is 'partial' as soon as part2 starts, so wait on the clock: part2 runs VIDEO_TEST_SECS
// (180 s) from the moment it was seen, then the recorder's own post-exit handling must have
// completed the row ('complete' / 'partial' with no running ffmpeg for loc-h264).
const part2Seen = t2;
const part2End = part2Seen + (TEST_SECS + 10) * 1000;
if (part2End > Date.now()) await sleep(part2End - Date.now());
for (let i = 0; i < 20; i += 1) {
    const procs = compose('exec', '-T', 'recorder', 'ps', '-eo', 'args').split('\n').filter((l) => l.includes(`${HLS_PORT}/h264/live.m3u8`));
    if (!procs.length) break;
    await sleep(3000);
}
{
    const procs = compose('exec', '-T', 'recorder', 'ps', '-eo', 'args').split('\n').filter((l) => l.includes(`${HLS_PORT}/h264/live.m3u8`));
    check(procs.length === 0, `part2 ffmpeg of ${A} ended on its own after ${TEST_SECS} s (no ffmpeg left for it)`);
}
{
    const f = listDir(vdir(A));
    check(f.filter((n) => /\.part\d+\.mp4$/.test(n)).length === 1, `exactly one part file besides the primary: ${f.join(', ')}`);
}
compose('stop', 'recorder');
info('isolated recorder stopped (the other streams keep their part1 and a partial part2)');
await sleep(4000);
for (const f of ['loc-h264', 'loc-hevc', 'loc-mpeg2', 'npo3fm-mp4', 'radio538-mp4']) {
    info(`${f}: video ${listDir(vdir(f)).join(', ')} | audio ${listDir(adir(f)).join(', ')}`);
}
evidence.recorderLogTail = compose('logs', '--no-log-prefix', '--tail', '400', 'recorder').split('\n').filter((l) => /video recording|failed|attempt left|stopped|started|Started/.test(l)).map((l) => l.replace(/https?:\/\/\S+/g, '<url>')).slice(-30);
// the killed part1 survived the recorder's own post-exit handling
check(listDir(vdir(A)).includes(aFile1) && sizeOf(path.join(vdir(A), aFile1)) >= sizeBefore, 'killed part1 was kept by the recorder (cleanup-attempt did not remove it)');
const preFinal = Object.fromEntries(['loc-h264', 'loc-hevc', 'loc-mpeg2', 'npo3fm-mp4', 'radio538-mp4'].map((f) => [f, listDir(vdir(f))]));
evidence.partsBeforeFinalise = preFinal;
dockerKill('h264'); dockerKill('hevc'); dockerKill('mpeg2');

// ---------- jobs
section('worker jobs');
async function runJob(type) {
    const c = await json('POST', '/api/jobs', { type });
    check(c.status === 201, `${type} enqueued (${c.status})`);
    for (let i = 0; i < 160; i += 1) {
        const l = await json('GET', '/api/jobs?limit=50');
        const job = (l.data || []).find((j) => j.id === c.data.id);
        if (job && (job.status === 'done' || job.status === 'failed')) {
            check(job.status === 'done', `${type} finished: ${job.status}`);
            info(`${type} output: ${String(job.output || '').slice(0, 600).replace(/\n/g, ' | ')}`);
            return job;
        }
        await sleep(3000);
    }
    check(false, `${type} did not finish`);
    return null;
}
evidence.finaliseJob = (await runJob('videofinalize'))?.output || null;
{
    const newest = Math.max(0, ...['loc-h264', 'loc-hevc', 'loc-mpeg2', 'npo3fm-mp4', 'radio538-mp4'].flatMap((f) => listDir(adir(f)).map((n) => fs.statSync(path.join(adir(f), n)).mtimeMs)));
    const wait = newest + 135000 - Date.now();
    if (wait > 0) { info(`waiting ${Math.ceil(wait / 1000)} s so merge-parts accepts the audio parts`); await sleep(wait); }
}
for (let attempt = 0; attempt < 3; attempt += 1) {
    await runJob('peakfilegenerator');
    if (!['loc-h264', 'loc-hevc', 'loc-mpeg2', 'npo3fm-mp4', 'radio538-mp4'].some((f) => listDir(adir(f)).some((n) => /\.part\d+\./.test(n)))) break;
    await sleep(20000);
}
await metadataDone;

// ---------- verification per stream
const report = {};
function moov(abs) { const b = boxes(abs); return { boxes: b, faststart: b.findIndex((x) => x.startsWith('moov')) >= 0 && b.findIndex((x) => x.startsWith('moov')) < b.findIndex((x) => x.startsWith('mdat')), fragmented: b.some((x) => x.startsWith('moof')) }; }
async function verifyStream(folder, { expectExt, label, keepCut }) {
    section(`verify ${folder} (${label})`);
    const vfiles = listDir(vdir(folder));
    info(`video folder: ${vfiles.join(', ')}`);
    check(vfiles.length === 1 && vfiles[0].endsWith(`.${expectExt}`), `${folder}: ONE final .${expectExt} file after finalise (${vfiles.join(', ')})`);
    const file = vfiles.find((f) => f.endsWith(`.${expectExt}`));
    if (!file) return null;
    const rel = `video/${folder}/${file}`;
    const j = probe(rel);
    const v = j.streams.find((s) => s.codec_type === 'video');
    const a = j.streams.find((s) => s.codec_type === 'audio');
    const dur = Number(j.format.duration);
    const r = { file, format: j.format.format_name, duration: dur, bytes: sizeOf(path.join(vdir(folder), file)),
        video: v && { codec: v.codec_name, profile: v.profile, level: v.level, pix_fmt: v.pix_fmt, w: v.width, h: v.height, fps: v.avg_frame_rate, tag: v.codec_tag_string },
        audio: a && { codec: a.codec_name, profile: a.profile, rate: a.sample_rate, ch: a.channels } };
    info(`${JSON.stringify(r)}`);
    if (expectExt === 'mp4') {
        const m = moov(path.join(vdir(folder), file));
        r.boxes = m.boxes;
        info(`top-level boxes: ${m.boxes.join(', ')}`);
        check(m.faststart && !m.fragmented, `${folder}: final MP4 is faststart (moov before mdat) and not fragmented`);
    }
    const errs = decodeErrors(rel);
    check(errs === '', `${folder}: ffmpeg -v error -i file -f null - : ${errs ? errs.slice(0, 300) : 'no errors'}`);
    const ts = timestampReport(rel);
    r.timestamps = ts;
    info(`timestamps ${JSON.stringify(ts)}`);
    check(ts.video.nonMonotonic === 0 && ts.audio.nonMonotonic === 0, `${folder}: DTS monotonic over all ${ts.video.packets} video and ${ts.audio.packets} audio packets`);
    check(ts.video.maxGap < 2.5 && ts.audio.maxGap < 1, `${folder}: no timestamp jumps (max DTS gap video ${ts.video.maxGap} s at ${ts.video.maxGapAt} s, audio ${ts.audio.maxGap} s)`);
    const startDiff = Math.abs(Number(v.start_time) - Number(a?.start_time ?? v.start_time));
    const endDiff = Math.abs((ts.video.end ?? 0) - (ts.audio.end ?? 0));
    check(startDiff < 0.25, `${folder}: A/V start offset ${startDiff.toFixed(3)} s`);
    check(a ? endDiff < 2.5 : true, `${folder}: A/V end offset ${endDiff.toFixed(3)} s (one GOP at most)`);
    const frames = ts.video.packets;
    check(Math.abs(frames / dur - Number(String(v.avg_frame_rate).split('/').reduce((x, y) => x / (y || 1)))) < 2, `${folder}: ${frames} video packets over ${dur.toFixed(1)} s = ${(frames / dur).toFixed(2)} fps (nominal ${v.avg_frame_rate})`);
    if (keepCut) check(dur > KEEP - 4 && dur <= KEEP + 4.5, `${folder}: duration ${dur.toFixed(2)} s trimmed to KEEP_MINUTES=3 (${KEEP} s, GOP tolerance)`);
    else check(dur <= KEEP + 4.5, `${folder}: duration ${dur.toFixed(2)} s <= keep ${KEEP} s`);
    report[folder] = r;
    return { file, rel, j, r };
}
const aRes = await verifyStream(A, { expectExt: 'mp4', label: 'local h264+aac with discontinuity, SIGKILL, part2', keepCut: true });
const hRes = await verifyStream('loc-hevc', { expectExt: 'mp4', label: 'local HEVC+aac', keepCut: false });
const mRes = await verifyStream('loc-mpeg2', { expectExt: 'mkv', label: 'MPEG-2 + AC-3: MKV fallback', keepCut: false });
if (hRes) { check(hRes.r.video.codec === 'hevc', `hevc source stored as ${hRes.r.video.codec} in MP4 (tag ${hRes.r.video.tag}; Safari/iOS needs hvc1, Chrome Android plays hev1 only with HW HEVC)`); }
if (mRes) { check(mRes.r.video.codec === 'mpeg2video' && mRes.r.audio.codec === 'ac3', `mpeg2+ac3 kept as stream copy in MKV (${mRes.r.video.codec}+${mRes.r.audio.codec})`); check(listDir(adir('loc-mpeg2')).filter((f) => /\.(aac|mp3)$/.test(f)).length === 0, 'ac3 has no audio companion (video-only recording, as designed)'); }

// ---- 1b/2: audio companion alignment for A + API + av_offset
section('2. audio companion, av_offset and API');
let aState = null;
if (aRes) {
    const afiles = listDir(adir(A)).filter((f) => /\.aac$/.test(f));
    check(afiles.length === 1 && !afiles.some((f) => /\.part\d+\./.test(f)), `audio companion merged into one file (${afiles.join(', ')})`);
    const afile = afiles[0];
    const arel = `audio/${A}-audio/${afile}`;
    const ap = JSON.parse(tool('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pts_time,size,duration_time', '-of', 'json', `/data/${arel}`])).packets;
    const vp = JSON.parse(tool('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pts_time,size,duration_time', '-of', 'json', `/data/${aRes.rel}`])).packets;
    let idx = -1; let hdr = null;
    outer: for (const k of [0, 7, 9]) {
        const head = ap.slice(0, 20).map((p) => Number(p.size) - k).join(',');
        for (let i = 0; i + 20 <= vp.length; i += 1) if (vp.slice(i, i + 20).map((p) => Number(p.size)).join(',') === head) { idx = i; hdr = k; break outer; }
    }
    const cdur = Number(probe(arel).format.duration);
    const mdur = Number(aRes.j.streams.find((s2) => s2.codec_type === 'audio').duration || aRes.j.format.duration);
    check(idx === 0, `companion starts with the MP4's audio (packet offset ${idx}, ADTS header ${hdr} bytes)`);
    // Index-aligned comparison: identical up to the SIGKILL point of part1, then the companion may
    // differ by what the killed processes had not written yet (MP4: the open fragment, at most one GOP).
    let prefix = 0;
    while (prefix < Math.min(ap.length, vp.length) && Number(ap[prefix].size) - (hdr ?? 7) === Number(vp[prefix].size)) prefix += 1;
    const part1Packets = evidence.killedTimestamps?.audio?.packets ?? 0;
    info(`companion vs MP4 audio: first ${prefix} packets identical (${(prefix * 1024 / 48000).toFixed(2)} s); part1 MP4 audio had ${part1Packets} packets`);
    check(prefix >= part1Packets - 1, `companion is packet-identical to the MP4 audio up to the SIGKILL point (${prefix} >= ${part1Packets - 1})`);
    // where does the MP4's part2 start in the companion? (shift = companion part1 extra length)
    let shift = null;
    const W = 40;
    const vhead = vp.slice(part1Packets, part1Packets + W).map((p) => Number(p.size)).join(',');
    for (let d = -200; d <= 400 && shift === null; d += 1) {
        const i = part1Packets + d;
        if (i >= 0 && i + W <= ap.length && ap.slice(i, i + W).map((p) => Number(p.size) - (hdr ?? 7)).join(',') === vhead) shift = d;
    }
    const shiftS = shift === null ? null : shift * 1024 / 48000;
    evidence.companionShiftAfterKill = { packets: shift, seconds: shiftS };
    info(`after the kill point the companion is shifted by ${shift} packets (${shiftS?.toFixed(3)} s) against the MP4`);
    check(shift !== null && Math.abs(shiftS) <= 2.1, `A/V shift after the SIGKILL point ${shiftS?.toFixed(3)} s <= one GOP (2 s; the killed MP4 loses its open fragment)`);
    check(Math.abs(cdur - mdur) <= 2.5, `companion duration ${cdur.toFixed(3)} s vs MP4 audio ${mdur.toFixed(3)} s (diff ${Math.abs(cdur - mdur).toFixed(3)} s <= one GOP)`);
    const cerr = decodeErrors(arel);
    check(cerr === '', `companion .aac decodes clean: ${cerr ? cerr.slice(0, 200) : 'no errors'}`);
    const m = /-(\d{4}-\d{2}-\d{2})-(\d{2})\.mp4$/.exec(aRes.file);
    const [, date, hour] = m;
    const hourInfo = (await json('GET', `/api/video/hour?folder=${A}&date=${date}&hour=${hour}`)).data;
    evidence.hourInfo = hourInfo;
    info(`/api/video/hour: ${JSON.stringify(hourInfo)}`);
    check(hourInfo?.available && hourInfo.final && hourInfo.file === aRes.file && hourInfo.ext === 'mp4', 'GET /api/video/hour: final mp4, real file name');
    const sa = Number(aRes.j.streams.find((s) => s.codec_type === 'audio').start_time);
    const sv = Number(aRes.j.streams.find((s) => s.codec_type === 'video').start_time);
    check(Math.abs(hourInfo.av_offset_ms - (sa - Math.min(sa, sv)) * 1000) <= 25, `av_offset_ms ${hourInfo.av_offset_ms} matches the file (audio start ${sa}, video start ${sv})`);
    aState = { folder: A, audioFolder: `${A}-audio`, date, hour, file: aRes.file, avOffsetMs: hourInfo.av_offset_ms, stream: 'Local h264' };
    fs.writeFileSync(path.join(ROOT, 'state.json'), JSON.stringify(aState));
    copyOut(aRes.rel, 'final-loc-h264.mp4');
}

// ---------- 3. nginx
section('3. nginx: Content-Type, Accept-Ranges, 206, download');
if (aRes) {
    const url = `/video/${A}/${aRes.file}`;
    const size = sizeOf(path.join(vdir(A), aRes.file));
    const hdrs = (r) => Object.fromEntries([...r.headers.entries()].filter(([k]) => /^(content-type|content-length|accept-ranges|content-range|content-disposition|cache-control|etag|last-modified)$/.test(k)));
    const head = await http('HEAD', url);
    info(`HEAD ${url} -> ${head.status} ${JSON.stringify(hdrs(head))}`);
    const r1 = await http('GET', url, undefined, { Range: 'bytes=0-1023' });
    const b1 = Buffer.from(await r1.arrayBuffer());
    info(`GET Range bytes=0-1023 -> ${r1.status} ${JSON.stringify(hdrs(r1))}`);
    check(r1.status === 206 && b1.length === 1024 && /^bytes 0-1023\/\d+$/.test(r1.headers.get('content-range') || ''), 'Range 0-1023 -> 206 with Content-Range and 1024 bytes');
    check(/^video\/mp4/.test(r1.headers.get('content-type') || ''), `Content-Type ${r1.headers.get('content-type')}`);
    check(head.headers.get('accept-ranges') === 'bytes', 'Accept-Ranges: bytes on HEAD/200 (nginx omits it on a 206, which is normal)');
    const mid = Math.floor(size / 2);
    const r2 = await http('GET', url, undefined, { Range: `bytes=${mid}-` });
    check(r2.status === 206 && r2.headers.get('content-range') === `bytes ${mid}-${size - 1}/${size}`, `open-ended Range from the middle -> 206 ${r2.headers.get('content-range')}`);
    await r2.body?.cancel();
    const r3 = await http('GET', url, undefined, { Range: `bytes=${size - 100}-` });
    check(r3.status === 206 && (await r3.arrayBuffer()).byteLength === 100, 'Range of the last 100 bytes -> 206 (tail read, as a faststart-less seek would do)');
    const full = await http('GET', url);
    const fb = Buffer.from(await full.arrayBuffer());
    const sha = crypto.createHash('sha256').update(fb).digest('hex');
    info(`GET full -> ${full.status} ${JSON.stringify(hdrs(full))} sha256 ${sha.slice(0, 16)}`);
    check(full.status === 200 && fb.length === size, `full download is ${size} bytes`);
    const cd = full.headers.get('content-disposition');
    info(`Content-Disposition from nginx: ${cd}. The download file name comes from the 'download' attribute of the link (checked in the browser step).`);
    evidence.nginxHeaders = { head: hdrs(head), range: hdrs(r1), full: hdrs(full), contentDisposition: cd };
    const mkvUrl = `/video/loc-mpeg2/${mRes?.file}`;
    if (mRes) {
        const rm = await http('GET', mkvUrl, undefined, { Range: 'bytes=0-1023' });
        info(`mkv GET Range -> ${rm.status} Content-Type ${rm.headers.get('content-type')} Accept-Ranges ${rm.headers.get('accept-ranges')}`);
        check(rm.status === 206, 'the MKV fallback file is also served with Range (206)');
        await rm.arrayBuffer();
    }
}

// ---------- browser: desktop switch + skip, mobile switch, mobile direct playback
if (aState) {
    section('2/3. browser: audio<->video switch, skip buttons, phone emulation');
    const env = { ASL_ROOT: ROOT, BASE, ASL_EVIDENCE_DIR: path.join(EVIDENCE, 'browser-mp4') };
    fs.mkdirSync(env.ASL_EVIDENCE_DIR, { recursive: true });
    const d = runBrowser('e2e-video-browser.mjs', env, 'desktop switch');
    evidence.browserDesktop = d.out.split('\n').filter((l) => /^(PASS|INFO|FAIL|NOT VERIFIED|ALL)/.test(l));
    const mob = runBrowser('e2e-video-browser.mjs', { ...env, VIDEO_BROWSER_MOBILE: '1' }, 'mobile switch');
    evidence.browserMobile = mob.out.split('\n').filter((l) => /^(PASS|INFO|FAIL|NOT VERIFIED|ALL)/.test(l));
    const jobs = [
        { name: 'final loc-h264.mp4 (faststart)', url: `/video/${A}/${aRes.file}`, expect: 'play' },
        { name: 'final loc-hevc.mp4', url: `/video/loc-hevc/${hRes?.file}`, expect: 'info' },
        { name: 'final loc-mpeg2.mkv', url: `/video/loc-mpeg2/${mRes?.file}`, expect: 'info' },
    ];
    const b = runBrowser('e2e-video-mp4-browser.mjs', { ASL_BROWSER_JOBS: JSON.stringify(jobs), ASL_BROWSER_MOBILE: '1', BASE }, 'mobile direct playback');
    evidence.browserMobileDirect = parseBrowser(b.out);
    const res = evidence.browserMobileDirect;
    if (res[0]) check(res[0].ok && res[0].canPlayMp4 !== '' && res[0].mobileUa, `mobile emulation: final mp4 plays, canPlayType(avc1.640028+mp4a.40.2)='${res[0].canPlayMp4}' readyState=${res[0].readyState} currentTime=${res[0].currentTime} error=${res[0].error}`);
    for (const r of res.slice(1)) info(`${r.name}: playable=${r.playable} error=${JSON.stringify(r.error)} readyState=${r.readyState} (informational: depends on the codecs this Chromium build decodes)`);
}

// ---------- 5. real streams
section('5. real streams');
for (const [folder, label, expectUrlSrc] of [['npo3fm-mp4', 'NPO 3FM (resolver strategy npo)', 'npo'], ['radio538-mp4', 'Radio 538 direct URL (multi-variant master)', 'hls']]) {
    const reachable = realTest[folder]?.reachable;
    if (!reachable) { notVerified.push(`${label}: not reachable from the test host`); check(false, `${label} reachable`); continue; }
    const res = await verifyStream(folder, { expectExt: 'mp4', label, keepCut: true });
    if (!res) continue;
    const v = res.r.video; const a = res.r.audio;
    info(`REAL ${label}: container ${res.r.format} ext .mp4, video ${v.codec} ${v.profile} L${v.level} ${v.pix_fmt} ${v.w}x${v.h} ${v.fps}, audio ${a?.codec} ${a?.profile} ${a?.rate} Hz ${a?.ch} ch, ${res.r.duration.toFixed(1)} s, ${(res.r.bytes / 1e6).toFixed(1)} MB`);
    check(v.codec === 'h264' && a?.codec === 'aac', `${label}: ${v.codec} + ${a?.codec} in MP4`);
    if (folder === 'npo3fm-mp4') check(v.h === 1080 && v.w === 1920, `${label}: 1080p (${v.w}x${v.h})`);
    const afiles = listDir(adir(folder));
    check(afiles.some((f) => /\.aac$/.test(f)) && !afiles.some((f) => /\.part\d+\./.test(f)), `${label}: audio companion ${afiles.join(', ')}`);
    const t = probe(res.rel, ['-show_entries', 'format_tags:stream=index,codec_type:stream_tags']);
    evidence[`realTags_${folder}`] = t;
    info(`${folder} mp4 tags: format ${JSON.stringify(t.format?.tags || {})}; streams ${JSON.stringify(t.streams.map((s) => s.tags || {}))}`);
    if (!aState) continue;
}
{
    // real 3FM: tags of the committed MKV fixture vs this MP4 (same source, different container)
    const fx = path.join(REPO, 'src/recorder/test-fixtures/ffprobe-3fm-recorded-mkv.json');
    if (fs.existsSync(fx) && evidence['realTags_npo3fm-mp4']) {
        const f = JSON.parse(fs.readFileSync(fx, 'utf8'));
        const fv = (f.streams || []).find((s) => s.codec_type === 'video')?.tags || {};
        const fa = (f.streams || []).find((s) => s.codec_type === 'audio')?.tags || {};
        const mp = evidence['realTags_npo3fm-mp4'].streams;
        const mv = mp.find((s) => s.codec_type === 'video')?.tags || {};
        const ma = mp.find((s) => s.codec_type === 'audio')?.tags || {};
        info(`real 3FM MKV fixture tags: video ${JSON.stringify(fv)} audio ${JSON.stringify(fa)}`);
        info(`real 3FM MP4 tags now:     video ${JSON.stringify(mv)} audio ${JSON.stringify(ma)}`);
        check(Object.keys(fv).some((k) => /VARIANT_BITRATE/i.test(k)) && !Object.keys(mv).some((k) => /VARIANT_BITRATE/i.test(k)) && !Object.keys(ma).some((k) => /^(VARIANT_BITRATE|COMMENT)$/i.test(k)), 'real 3FM: MKV fixture has VARIANT_BITRATE/COMMENT, the real MP4 does not (matches metadata-diff.md)');
    }
}

// ---------- 4. mixed history + cleaner
section('4. mixed history: .mkv hours next to .mp4 hours, finalise and cleaner');
{
    const when = (hoursAgo) => { const d = new Date(Date.now() - hoursAgo * 3600 * 1000); return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, hour: pad(d.getHours()), iso: d.toISOString(), mtime: Math.floor(d.getTime() / 1000) - 600 }; };
    const MIX = 'mixed';
    const v = await json('POST', '/api/streams', { name: 'Mixed history', country: 'NL', folder: MIX, kind: 'video', source_type: 'hls', url: 'http://host.docker.internal:1/x.m3u8', retention_hours: 2 });
    check(v.status === 201, `mixed stream created (${v.status})`);
    // the schedules must not touch the planted files before the manual runs
    for (const cur of (await json('GET', '/api/jobs/schedules')).data || []) await json('PUT', `/api/jobs/schedules/${cur.type}`, { ...cur, enabled: 0 });
    compose('stop', 'recorder');
    const plan = [
        { key: 'freshMkv', h: 1, ext: 'mkv', expired: false }, { key: 'freshMp4', h: 2, ext: 'mp4', expired: false },
        { key: 'oldMkv', h: 7, ext: 'mkv', expired: true }, { key: 'oldMp4', h: 8, ext: 'mp4', expired: true },
    ].map((p) => ({ ...p, ...when(p.h) }));
    fs.mkdirSync(path.join(ROOT, 'video', MIX), { recursive: true });
    fs.mkdirSync(path.join(ROOT, 'audio', `${MIX}-audio`), { recursive: true });
    for (const p of plan) {
        p.name = `${MIX}-${p.date}-${p.hour}.${p.ext}`;
        const mv = p.ext === 'mp4' ? ['-movflags', '+faststart'] : [];
        // cleaner works on mtime: fresh = 30 min old, expired = older than the 2 h retention
        const age = p.expired ? p.mtime - 3600 : Math.floor(Date.now() / 1000) - 1800;
        tool('sh', ['-c', `ffmpeg -v error -y -f lavfi -i testsrc2=size=640x360:rate=25 -f lavfi -i sine=frequency=330:sample_rate=48000 -t 40 -c:v libx264 -g 50 -pix_fmt yuv420p -c:a aac ${mv.join(' ')} /data/video/${MIX}/${p.name} && chmod -R a+rwX /data/video/${MIX} /data/audio/${MIX}-audio && touch -d @${age} /data/video/${MIX}/${p.name}`], { rw: true });
    }
    info(`planted: ${plan.map((p) => `${p.name}${p.expired ? ' (expired mtime)' : ''}`).join(', ')}`);
    const shaOf = (p) => crypto.createHash('sha256').update(fs.readFileSync(path.join(vdir(MIX), p.name))).digest('hex');
    for (const p of plan) p.sha = shaOf(p);
    await runJob('reconcile');
    const rows = dbQuery(`SELECT file_path, media_type, status FROM recordings WHERE stream_folder='${MIX}' ORDER BY file_path`);
    info(`recordings rows after reconcile: ${JSON.stringify(rows)}`);
    for (const p of plan) check(rows.some((r) => String(r.file_path).endsWith(p.name)) || rows.some((r) => String(r.file_path).includes(`-${p.hour}.`)), `reconcile lists ${p.name}`);
    await runJob('videofinalize');
    for (const p of plan.filter((x) => !x.expired)) {
        check(fs.existsSync(path.join(vdir(MIX), p.name)) && shaOf(p) === p.sha, `videofinalize left ${p.name} untouched (same name and sha256 ${p.sha.slice(0, 12)})`);
    }
    check(listDir(vdir(MIX)).filter((f) => /\.mkv$/.test(f)).length >= 1 && listDir(vdir(MIX)).filter((f) => /\.mp4$/.test(f)).length >= 1, `no conversion: folder still has ${listDir(vdir(MIX)).join(', ')}`);
    // API + UI
    const fm = plan[0]; const fp = plan[1];
    for (const p of [fm, fp]) {
        const h = (await json('GET', `/api/video/hour?folder=${MIX}&date=${p.date}&hour=${p.hour}`)).data;
        info(`/api/video/hour ${p.date} ${p.hour}: ${JSON.stringify(h)}`);
        check(h?.available && h.file === p.name && h.ext === p.ext, `GET /api/video/hour lists ${p.name} (ext ${h?.ext})`);
    }
    const mixedJobs = [
        { name: 'mixed history: .mkv hour', url: `/video/${MIX}/${fm.name}`, expect: 'play' },
        { name: 'mixed history: .mp4 hour', url: `/video/${MIX}/${fp.name}`, expect: 'play' },
    ];
    const b = runBrowser('e2e-video-mp4-browser.mjs', { ASL_BROWSER_JOBS: JSON.stringify(mixedJobs), ASL_BROWSER_MOBILE: '0', BASE }, 'mixed direct playback');
    for (const r of parseBrowser(b.out)) check(r.ok, `Chromium plays ${r.name}: readyState=${r.readyState} currentTime=${r.currentTime} error=${r.error}`);
    const ui = runBrowser('e2e-video-mp4-browser.mjs', { ASL_BROWSER_MODE: 'ui-hours', ASL_UI_STREAM: 'Mixed history', ASL_UI_HOURS: JSON.stringify([{ date: fm.date, hour: fm.hour, label: 'mkv' }, { date: fp.date, hour: fp.hour, label: 'mp4' }]), BASE, ASL_EVIDENCE_DIR: path.join(EVIDENCE, 'browser-mp4') }, 'UI hours');
    for (const r of parseBrowser(ui.out)) check(r.ok, `UI: ${r.name}: ${JSON.stringify(r.detail)}`);
    // cleaner
    const before = listDir(vdir(MIX));
    const cj = await runJob('cleaner');
    const after = listDir(vdir(MIX));
    info(`cleaner before ${before.join(', ')} -> after ${after.join(', ')}`);
    for (const p of plan) {
        if (p.expired) check(!after.includes(p.name), `cleaner removed the expired ${p.ext} hour ${p.name}`);
        else check(after.includes(p.name) && shaOf(p) === p.sha, `cleaner kept the fresh ${p.ext} hour ${p.name} unchanged`);
    }
    evidence.mixed = { planted: plan.map(({ name, ext, expired }) => ({ name, ext, expired })), before, after, cleaner: String(cj?.output || '').slice(0, 800) };
}

fs.writeFileSync(path.join(EVIDENCE, 'e2e-mp4-evidence.json'), JSON.stringify({ passes, failures, notVerified, report, ...evidence }, null, 2));
console.log(`\n${failures.length ? 'FAILED' : 'ALL PASSED'}: ${passes} checks passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL: ${f}`);
if (notVerified.length) console.log(`NOT VERIFIED: ${notVerified.join('; ')}`);
process.exit(failures.length ? 1 : 0);
