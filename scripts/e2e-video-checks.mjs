#!/usr/bin/env node
// API, ffprobe and nginx checks for the isolated video stack. TEST ONLY.
// Started by scripts/e2e-video.sh, which exports the ASL_* variables and BASE.
// No dependencies; Node 22. Never log a tokenised stream URL: only the
// resolved summary (codecs, sizes) is printed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE;
const ROOT = process.env.ASL_ROOT;
const PROJECT = process.env.ASL_PROJECT;
const ENV_FILE = process.env.ASL_ENV_FILE;
const FILES = (process.env.ASL_COMPOSE_FILES || '').split(':').filter(Boolean);
const FALLBACK = process.env.ASL_FALLBACK_URL || '';
const AUDIO_URL = process.env.ASL_AUDIO_URL || '';
const EVIDENCE = process.env.ASL_EVIDENCE_DIR;
const USER = process.env.ASL_ADMIN_USER || 'admin';
const PASS = process.env.ASL_ADMIN_PASSWORD || 'admin';
const TEST_SECS = Number(process.env.VIDEO_TEST_SECS || 180);
const PAGE_URL = 'https://www.npo3fm.nl/live';
const FOLDER = 'npo3fm-video';
if (!BASE || ROOT !== '/tmp/asl-videotest' || PROJECT !== 'asl-videotest') {
    console.error('refusing to run outside the isolated stack (use scripts/e2e-video.sh)');
    process.exit(2);
}

let passes = 0;
const notVerified = [];
const evidence = {};
const pass = (m) => { passes += 1; console.log(`PASS: ${m}`); };
const fail = (m) => { console.error(`FAIL: ${m}`); process.exit(1); };
const check = (cond, m) => (cond ? pass(m) : fail(m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const info = (m) => console.log(`INFO: ${m}`);

// ---- HTTP helpers (cookie jar + Origin, as in scripts/e2e-auth.sh)
let cookie = '';
async function http(method, url, body, extra = {}) {
    const headers = { Origin: BASE, ...(cookie ? { Cookie: cookie } : {}), ...extra };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}${url}`, {
        method, headers, redirect: 'manual',
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res;
}
async function json(method, url, body) {
    const res = await http(method, url, body);
    let data = null;
    try { data = await res.json(); } catch { /* no body */ }
    return { status: res.status, data };
}

// ---- docker helpers (project asl-videotest only)
const compose = (...args) =>
    execFileSync('docker', ['compose', '-p', PROJECT, '--env-file', ENV_FILE,
        ...FILES.flatMap((f) => ['-f', f]), ...args], { encoding: 'utf8' });
function ffprobe(rel, args) {
    // Uses the worker image built by the stack (ffprobe is inside it).
    return JSON.parse(execFileSync('docker', ['run', '--rm', '-v', `${ROOT}:/data:ro`,
        '--entrypoint', 'ffprobe', `${PROJECT}-worker`, '-v', 'error', '-of', 'json',
        ...args, `/data/${rel}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
}
function dbQuery(sql) {
    const script = `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/usr/src/app/data/app.db',{readOnly:true});console.log(JSON.stringify(d.prepare(process.argv[1]).all()))`;
    return JSON.parse(compose('exec', '-T', 'api', 'node', '-e', script, sql).trim() || '[]');
}
const listDir = (d) => { try { return fs.readdirSync(d).filter((f) => !f.startsWith('.')).sort(); } catch { return []; } };

// ---- 1. login, stream, test-url
console.log('== login and stream setup');
{
    const res = await http('POST', '/auth/login', { username: USER, password: PASS });
    check(res.status === 200, `login (${res.status})`);
    cookie = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
    check(cookie.includes('connect.sid'), 'session cookie received');
}
let stream = {
    name: 'NPO 3FM visual', country: 'NL', folder: FOLDER, kind: 'video',
    source_type: 'npo', url: PAGE_URL,
};
let source = '3fm';
let probe = (await json('POST', '/api/streams/test-url', {
    url: stream.url, kind: 'video', source_type: 'npo',
})).data;
info(`3FM test-url: reachable=${probe?.reachable} detected=${JSON.stringify(probe?.video ? {
    codec: probe.video.videoCodec, w: probe.video.width, h: probe.video.height,
    fps: probe.video.fps, audio: probe.video.audioCodec } : null)}`);
if (!probe?.reachable) {
    if (!FALLBACK) {
        console.error('3FM unreachable and no --fallback-url given');
        process.exit(1);
    }
    notVerified.push('NPO 3FM stream (unreachable from the test host); local HLS fallback used');
    source = 'fallback';
    stream = { name: 'Fallback visual', country: 'NL', folder: FOLDER, kind: 'video', source_type: 'hls', url: FALLBACK };
    probe = (await json('POST', '/api/streams/test-url', { url: FALLBACK, kind: 'video', source_type: 'hls' })).data;
    check(probe?.reachable === true, 'fallback stream reachable');
}
check(probe?.video?.videoCodec === 'h264', `video codec detected: ${probe?.video?.videoCodec}`);
evidence.probe = probe?.video || null;
{
    const r = await json('POST', '/api/streams', stream);
    check(r.status === 201, `create video stream (${r.status})`);
    check(r.data?.derived?.folder === `${FOLDER}-audio`, 'derived audio stream created');
}
{
    const r = await json('GET', '/api/settings');
    const row = (r.data || []).find((s) => s.folder === FOLDER);
    check(row?.kind === 'video' && row.audio_folder === `${FOLDER}-audio`, '/api/settings lists the video stream with audio_folder');
    check(!(r.data || []).some((s) => s.folder === `${FOLDER}-audio`), 'derived row hidden from /api/settings');
}

// ---- 2. recording + part test
console.log('== recording');
const vdir = path.join(ROOT, 'video', FOLDER);
const adir = path.join(ROOT, 'audio', `${FOLDER}-audio`);
const deadline = Date.now() + 8 * 60 * 1000;
while (!listDir(vdir).some((f) => f.endsWith('.mkv')) && Date.now() < deadline) await sleep(5000);
check(listDir(vdir).some((f) => f.endsWith('.mkv')), `recorder wrote ${listDir(vdir)[0]}`);
await sleep(30000);
compose('restart', 'recorder');
info('recorder restarted mid-run to force a .partN file');
while (!listDir(vdir).some((f) => /\.part2\.mkv$/.test(f)) && Date.now() < deadline) await sleep(5000);
check(listDir(vdir).some((f) => /\.part2\.mkv$/.test(f)), 'part file .part2.mkv created after the restart');
check(listDir(adir).some((f) => /\.part2\./.test(f)), 'audio companion also has .part2');
// wait until no recordings row is still 'recording' for these folders
const endBy = Date.now() + (TEST_SECS + 240) * 1000;
const open = () => dbQuery(`SELECT count(*) AS n FROM recordings WHERE status='recording'`)[0]?.n;
while (open() > 0 && Date.now() < endBy) await sleep(5000);
check(open() === 0, 'all recordings rows left status recording');
evidence.rowsAfterRecording = dbQuery(`SELECT folder,file_path,status,size_bytes,width,height,video_codec FROM recordings`);

// ---- 3. jobs
console.log('== jobs');
async function runJob(type) {
    const c = await json('POST', '/api/jobs', { type });
    check(c.status === 201, `${type} enqueued (${c.status})`);
    const id = c.data.id;
    for (let i = 0; i < 120; i += 1) {
        const l = await json('GET', '/api/jobs?limit=50');
        const job = (l.data || []).find((j) => j.id === id);
        if (job && (job.status === 'done' || job.status === 'failed')) {
            check(job.status === 'done', `${type} finished: ${job.status}`);
            evidence[type] = String(job.output || '').slice(0, 400);
            return;
        }
        await sleep(3000);
    }
    fail(`${type} did not finish in time`);
}
await runJob('videofinalize');
await runJob('peakfilegenerator');

// ---- 4. ffprobe evidence
console.log('== ffprobe evidence');
const vfiles = listDir(vdir);
info(`video files: ${vfiles.join(', ')}`);
const finals = vfiles.filter((f) => /\.(mkv|mp4)$/.test(f));
check(finals.length >= 1 && !vfiles.some((f) => f.endsWith('.ts')), 'final video file(s) present, no .ts left');
const file = finals[0];
const stem = file.replace(/\.[^.]+$/, '');
const m = /-(\d{4}-\d{2}-\d{2})-(\d{2})(?:\.part\d+)?\.[a-z0-9]+$/.exec(file);
check(!!m, `file name carries date and hour (${file})`);
const [, date, hour] = m;
const vrel = `video/${FOLDER}/${file}`;
const vj = ffprobe(vrel, ['-show_format', '-show_streams']);
const vstreams = vj.streams.map((s) => ({ type: s.codec_type, codec: s.codec_name, w: s.width, h: s.height,
    start: s.start_time, tags: s.tags || {} }));
evidence.videoFile = { file, format: vj.format.format_name, duration: vj.format.duration, tags: vj.format.tags || {}, streams: vstreams };
console.log(JSON.stringify(evidence.videoFile, null, 2));
check(vj.streams.some((s) => s.codec_name === 'h264'), 'stored video is h264');
check(vj.streams.some((s) => s.codec_type === 'audio' && ['aac', 'mp3'].includes(s.codec_name)), 'stored audio is aac/mp3');
const dur = Number(vj.format.duration);
const keep = Number(process.env.KEEP_MINUTES || 1) * 60;
check(dur <= Math.max(keep, TEST_SECS) + 2.5, `duration ${dur.toFixed(2)} s within expected bound (<= ${Math.max(keep, TEST_SECS) + 2} s)`);
info(`encoder tag policy: format tags ${JSON.stringify(vj.format.tags || {})}`);

const afiles = listDir(adir).filter((f) => /\.(aac|mp3)$/.test(f));
check(afiles.length >= 1, `audio companion present: ${afiles.join(', ')}`);
const afile = afiles.find((f) => f.includes(stem.replace(FOLDER, `${FOLDER}-audio`))) || afiles[0];
const arel = `audio/${FOLDER}-audio/${afile}`;
const pk = (rel, sel) => ffprobe(rel, ['-select_streams', sel, '-show_entries', 'packet=size,duration_time', '-of', 'json']).packets || [];
const aPackets = pk(arel, 'a:0');
const vaPackets = pk(vrel, 'a:0');
const sum = (ps) => ps.reduce((t, p) => t + Number(p.duration_time || 0), 0);
const dA = sum(aPackets);
const dV = sum(vaPackets);
check(Math.abs(dA - dV) < 0.1, `companion duration ${dA.toFixed(3)} s vs video audio ${dV.toFixed(3)} s (< 0.1 s apart)`);
// alignment: the first 20 packet sizes of the companion must appear in the video's audio track
const head = aPackets.slice(0, 20).map((p) => p.size).join(',');
let matchedIndex = -1;
for (let i = 0; i + 20 <= vaPackets.length; i += 1) {
    if (vaPackets.slice(i, i + 20).map((p) => p.size).join(',') === head) { matchedIndex = i; break; }
}
check(matchedIndex >= 0, `first 20 companion packets found in the video file (index ${matchedIndex})`);
check(matchedIndex * 1024 / 48000 < 0.025, 'companion starts with the video audio (offset < 25 ms)');
const hourInfo = (await json('GET', `/api/video/hour?folder=${FOLDER}&date=${date}&hour=${hour}`)).data;
evidence.hourInfo = hourInfo;
check(hourInfo?.available && hourInfo.final, 'GET /api/video/hour: available and final');
const audioStart = Number(vj.streams.find((s) => s.codec_type === 'audio')?.start_time || 0);
const minStart = Math.min(...vj.streams.filter((s) => ['audio', 'video'].includes(s.codec_type)).map((s) => Number(s.start_time || 0)));
check(Math.abs(hourInfo.av_offset_ms - (audioStart - minStart) * 1000) <= 25,
    `av_offset_ms ${hourInfo.av_offset_ms} matches the file (${((audioStart - minStart) * 1000).toFixed(0)} ms, +-25)`);
const peaks = afile.replace(/\.[^.]+$/, '.json');
check(listDir(adir).includes(peaks), `peaks file ${peaks} exists`);
const pj = JSON.parse(fs.readFileSync(path.join(adir, peaks), 'utf8'));
check((pj.data || pj).length > 0, 'peaks file is not empty');

// ---- 5. nginx
console.log('== nginx');
async function serve(url, size) {
    const r = await http('GET', url, undefined, { Range: 'bytes=0-1023' });
    check(r.status === 206, `${url} Range -> 206`);
    check(/^bytes 0-1023\//.test(r.headers.get('content-range') || ''), 'Content-Range present');
    check((r.headers.get('accept-ranges') || '') === 'bytes', 'Accept-Ranges: bytes');
    const full = await http('GET', url);
    const buf = Buffer.from(await full.arrayBuffer());
    check(full.status === 200 && buf.length === size, `${url} full download = ${size} bytes`);
}
await serve(`/video/${FOLDER}/${file}`, fs.statSync(path.join(vdir, file)).size);
await serve(`/audio/${FOLDER}-audio/${afile}`, fs.statSync(path.join(adir, afile)).size);
info('login wall is off in the test stack, so the 401 check is covered by scripts/e2e-auth.sh');

// ---- 6. existing audio regression (optional)
console.log('== audio regression');
if (AUDIO_URL) {
    const r = await json('POST', '/api/streams', { name: 'Audio regression', country: 'NL', folder: 'e2e-audio', url: AUDIO_URL, codec: 'mp3', bitrate_kbps: 128 });
    check(r.status === 201, 'audio stream created');
    await sleep(90000);
    const files = listDir(path.join(ROOT, 'audio', 'e2e-audio'));
    check(files.length > 0 && files.every((f) => /\.(mp3|json)$/.test(f)), `audio files are still mp3: ${files.join(', ')}`);
} else {
    notVerified.push('audio regression stream (set ASL_AUDIO_URL to an mp3 stream to run it)');
}

fs.writeFileSync(path.join(ROOT, 'state.json'), JSON.stringify({
    folder: FOLDER, audioFolder: `${FOLDER}-audio`, date, hour, file, source,
    avOffsetMs: hourInfo.av_offset_ms, stream: stream.name,
}));
fs.writeFileSync(path.join(EVIDENCE, 'e2e-evidence.json'), JSON.stringify({ source, notVerified, ...evidence }, null, 2));
console.log(`ALL PASSED (${passes} checks)`);
if (notVerified.length) console.log(`NOT VERIFIED: ${notVerified.join('; ')}`);
