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
const PASS = process.env.ASL_ADMIN_PASSWORD || 'test-admin-password';
const TEST_SECS = Number(process.env.VIDEO_TEST_SECS || 180);
const PAGE_URL = 'https://www.npo3fm.nl/live';
const FOLDER = 'npo3fm-video';
if (!BASE || !/^\/tmp\/asl-videotest(-[a-z0-9]+)*$/.test(ROOT || '') || !/^asl-videotest(-[a-z0-9]+)*$/.test(PROJECT || '')) {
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

// ---- 6. existing audio regression: runs with --audio-regression AFTER the browser step,
// because restarting the recorder also starts a new video attempt (a new .part file
// makes the finalised test hour non-final again).
async function audioRegression() {
    console.log('== audio regression');

    compose('up', '-d', '--no-build', 'recorder');
    const r = await json('POST', '/api/streams', { name: 'Audio regression', country: 'NL', folder: 'e2e-audio', url: AUDIO_URL, codec: 'mp3', bitrate_kbps: 128 });
    check(r.status === 201 || (r.status === 409 && dbQuery(`SELECT 1 AS x FROM streams WHERE folder='e2e-audio'`).length === 1), `audio stream created (${r.status})`);
    const edir = path.join(ROOT, 'audio', 'e2e-audio');
    const until = Date.now() + 240000;
    while (Date.now() < until && !listDir(edir).some((f) => f.endsWith('.mp3') && fs.statSync(path.join(edir, f)).size > 100000)) await sleep(5000);
    const files = listDir(edir);
    if (!files.length) console.log(compose('logs', '--tail', '40', 'recorder'));
    check(files.length > 0 && files.every((f) => /\.(mp3|json)$/.test(f)), `audio files are still mp3: ${files.join(', ')}`);
    const ap = ffprobe(`audio/e2e-audio/${files.find((f) => f.endsWith('.mp3'))}`, ['-show_streams']);
    check(ap.streams.length === 1 && ap.streams[0].codec_name === 'mp3' && Number(ap.streams[0].bit_rate) === 128000, `audio regression file is mp3 128 kbit/s (${ap.streams[0]?.codec_name}, ${ap.streams[0]?.bit_rate})`);
    check(!listDir(path.join(ROOT, 'video')).includes('e2e-audio'), 'audio stream has no video folder');
    const row = dbQuery(`SELECT kind, source_type, derived_from, codec FROM streams WHERE folder='e2e-audio'`)[0];
    check(row?.kind === 'audio' && row.derived_from === null && row.codec === 'mp3', `audio stream row: ${JSON.stringify(row)}`);
    compose('stop', 'recorder');
}
if (process.argv.includes('--audio-regression')) {
    const res = await http('POST', '/auth/login', { username: USER, password: PASS });
    check(res.status === 200, `login (${res.status})`);
    cookie = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
    if (!AUDIO_URL) {
        console.log('NOT VERIFIED: audio regression stream (set ASL_AUDIO_URL to an mp3 stream to run it)');
        process.exit(0);
    }
    await audioRegression();
    console.log(`ALL PASSED (${passes} checks)`);
    process.exit(0);
}

// ---- 0. migration proof: pre-change DB rows survive unchanged, restart is a no-op
console.log('== migration proof');
const oldSnap = JSON.parse(fs.readFileSync(path.join(ROOT, 'old-snapshot.json'), 'utf8'));
function migrationState() {
    const out = {};
    for (const [t, order] of [['streams', 'id'], ['recordings', 'id'], ['jobs', 'id'], ['schedules', 'type']]) {
        out[t] = dbQuery(`SELECT * FROM ${t} ORDER BY ${order}`);
    }
    return out;
}
// every old column of every old row must have its old value; new columns hold defaults
function assertOldRowsUnchanged(state, label) {
    for (const t of ['streams', 'recordings', 'jobs', 'schedules']) {
        for (const oldRow of oldSnap[t]) {
            const key = t === 'schedules' ? 'type' : 'id';
            const now = state[t].find((r) => r[key] === oldRow[key]);
            const diff = now ? Object.keys(oldRow).filter((c) => now[c] !== oldRow[c]) : ['<missing>'];
            check(diff.length === 0, `${label}: ${t} ${key}=${oldRow[key]} unchanged${diff.length ? ` (differs: ${diff})` : ''}`);
        }
    }
}
const migrated = migrationState();
assertOldRowsUnchanged(migrated, 'after migration');
for (const s of migrated.streams.filter((r) => oldSnap.streams.some((o) => o.id === r.id))) {
    check(s.kind === 'audio' && s.source_type === 'hls' && s.derived_from === null, `old stream ${s.folder}: kind=audio source_type=hls derived_from=NULL`);
}
check(migrated.schedules.some((s) => s.type === 'videofinalize'), 'videofinalize schedule seeded on the migrated DB');
check(dbQuery(`SELECT sql FROM sqlite_master WHERE name='jobs'`)[0].sql.includes('videofinalize'), 'jobs CHECK now allows videofinalize');
{
    const before = JSON.stringify(migrated);
    compose('restart', 'api');
    for (let i = 0; i < 30; i += 1) {
        try { const r = await fetch(`${BASE}/`); if (r.status < 500) break; } catch { /* api not up */ }
        await sleep(2000);
    }
    await sleep(5000);
    const after = migrationState();
    assertOldRowsUnchanged(after, 'after api restart');
    // jobs/schedules last_run_at may legitimately advance; compare table definitions and old rows only
    check(JSON.stringify(after.streams) === JSON.stringify(migrated.streams), 'api restart is a no-op for streams (idempotent migration)');
    check(before.length > 0, 'migration proof done');
}
evidence.migration = { oldStreams: oldSnap.streams.length, oldRecordings: oldSnap.recordings.length };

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
const isVideoFile = (f) => /\.(mkv|mp4)$/.test(f);
while (!listDir(vdir).some(isVideoFile) && Date.now() < deadline) await sleep(5000);
check(listDir(vdir).some(isVideoFile), `recorder wrote ${listDir(vdir)[0]}`);
await sleep(30000);
compose('restart', 'recorder');
info('recorder restarted mid-run to force a .partN file');
const isPart2 = (f) => /\.part2\.(mkv|mp4)$/.test(f);
while (!listDir(vdir).some(isPart2) && Date.now() < deadline) await sleep(5000);
check(listDir(vdir).some(isPart2), 'part file .part2.mkv/.mp4 created after the restart');
check(listDir(adir).some((f) => /\.part2\./.test(f)), 'audio companion also has .part2');
// The recorder's 60 s loop starts a new VIDEO_TEST_SECS attempt after each one, so stop the
// test recorder (this isolated project only) after 40 s of part2 to freeze the files.
await sleep(40000);
compose('stop', 'recorder');
info('test recorder stopped after ~40 s of part2');
// wait until the part2 attempt has ended: every file in both folders stable for 40 s and no
// 'recording' row left (the worker treats the current hour as closed in this stack, so
// finalising earlier would merge a file that is still being written)
const endBy = Date.now() + (TEST_SECS + 300) * 1000;
const open = () => dbQuery(`SELECT count(*) AS n FROM recordings WHERE status='recording'`)[0]?.n;
const sizes = () => [vdir, adir].flatMap((d) => listDir(d).map((f) => `${f}:${fs.statSync(path.join(d, f)).size}`)).join('|');
let lastSizes = sizes();
let stableSince = Date.now();
while (Date.now() < endBy) {
    await sleep(5000);
    const now = sizes();
    if (now !== lastSizes) { lastSizes = now; stableSince = Date.now(); }
    if (Date.now() - stableSince > 40000 && open() === 0) break;
}
check(open() === 0 && Date.now() - stableSince > 40000, 'part2 attempt ended: files stable and no recordings row left in status recording');
evidence.rowsAfterRecording = dbQuery(`SELECT stream_folder,file_path,status,size_bytes,width,height,video_codec FROM recordings`);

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
// merge-parts only touches parts older than 2 minutes: wait, then merge + peaks; retry once
for (let attempt = 1; attempt <= 3; attempt += 1) {
    const newest = Math.max(0, ...listDir(adir).map((f) => fs.statSync(path.join(adir, f)).mtimeMs));
    const wait = newest + 130000 - Date.now();
    if (wait > 0) { info(`waiting ${Math.ceil(wait / 1000)} s so merge-parts accepts the audio parts`); await sleep(wait); }
    await runJob('peakfilegenerator');
    if (!listDir(adir).some((f) => /\.part\d+\./.test(f))) break;
}
check(!listDir(adir).some((f) => /\.part\d+\./.test(f)), 'audio companion parts merged into one file');

// ---- 4. ffprobe evidence
console.log('== ffprobe evidence');
const vfiles = listDir(vdir);
info(`video files: ${vfiles.join(', ')}`);
const finals = vfiles.filter((f) => /\.(mkv|mp4)$/.test(f));
check(finals.length >= 1 && !vfiles.some((f) => f.endsWith('.ts')), 'final video file(s) present, no .ts left');
const file = finals[0];
const fileExt = path.extname(file).slice(1);
// MP4 after finalise must be faststart (moov before mdat) and no longer fragmented (no moof).
function topLevelBoxes(abs) {
    const fd = fs.openSync(abs, 'r');
    const size = fs.fstatSync(fd).size;
    const boxes = [];
    const hdr = Buffer.alloc(16);
    for (let pos = 0; pos + 8 <= size;) {
        fs.readSync(fd, hdr, 0, 16, pos);
        let len = hdr.readUInt32BE(0);
        if (len === 1) len = Number(hdr.readBigUInt64BE(8));
        else if (len === 0) len = size - pos;
        boxes.push(hdr.toString('latin1', 4, 8));
        if (len < 8) break;
        pos += len;
    }
    fs.closeSync(fd);
    return boxes;
}
if (fileExt === 'mp4') {
    const boxes = topLevelBoxes(path.join(vdir, file));
    info(`mp4 top-level boxes: ${boxes.join(',')}`);
    check(boxes.includes('moov') && boxes.indexOf('moov') < boxes.indexOf('mdat'), 'finalised mp4 is faststart: moov before mdat');
    check(!boxes.includes('moof'), 'finalised mp4 is no longer fragmented (no moof)');
    evidence.mp4Boxes = boxes;
}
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
const pk = (rel, sel) => ffprobe(rel, ['-select_streams', sel, '-show_entries', 'packet=pts_time,size,duration_time', '-of', 'json']).packets || [];
const aPackets = pk(arel, 'a:0');
const vaPackets = pk(vrel, 'a:0');
// span = end of the last packet - start of the first (a missing duration_time on
// some Matroska/MP4 packets would make a plain sum too short)
const span = (ps) => {
    const ts = ps.map((p) => Number(p.pts_time)).filter(Number.isFinite);
    const last = ps[ps.length - 1];
    return ts.length ? Math.max(...ts) + Number(last?.duration_time || 0.021333) - Math.min(...ts) : 0;
};
const dA = span(aPackets);
const dV = span(vaPackets);
info(`packets: companion ${aPackets.length}, video audio track ${vaPackets.length}`);
// start is exact (checked below); the end may differ by up to one GOP because the video is cut on a keyframe (accepted by the user)
check(Math.abs(dA - dV) < 2.5, `companion duration ${dA.toFixed(3)} s vs video audio ${dV.toFixed(3)} s (diff ${Math.abs(dA - dV).toFixed(3)} s, bound 2.5 s = one GOP)`);
// alignment: the first 20 packet sizes of the companion must appear in the video's audio
// track. A raw ADTS .aac packet carries the 7 (or 9 with CRC) byte ADTS header that
// Matroska and MP4 strip, so a constant size difference k in {0, 7, 9} is accepted.
let matchedIndex = -1;
let headerBytes = null;
outer: for (const k of [0, 7, 9]) {
    const head = aPackets.slice(0, 20).map((p) => Number(p.size) - k).join(',');
    for (let i = 0; i + 20 <= vaPackets.length; i += 1) {
        if (vaPackets.slice(i, i + 20).map((p) => Number(p.size)).join(',') === head) { matchedIndex = i; headerBytes = k; break outer; }
    }
}
check(matchedIndex >= 0, `first 20 companion packets found in the video file (index ${matchedIndex}, ADTS header ${headerBytes} bytes)`);
const frameSec = Number(vaPackets[0]?.duration_time || 0.021333);
check(matchedIndex * frameSec < 0.025, `companion starts with the video audio (offset ${(matchedIndex * frameSec * 1000).toFixed(1)} ms < 25 ms)`);
// and the full packet sequence is identical up to the shorter end
const n = Math.min(aPackets.length, vaPackets.length - matchedIndex);
let same = 0;
for (let i = 0; i < n; i += 1) if (Number(aPackets[i].size) - headerBytes === Number(vaPackets[i + matchedIndex].size)) same += 1;
check(same === n, `companion packet sizes identical to the video audio track for all ${n} common packets (${same} equal)`);
evidence.alignment = { matchedIndex, headerBytes, commonPackets: n, equal: same, companionSeconds: dA, videoAudioSeconds: dV };
const hourInfo = (await json('GET', `/api/video/hour?folder=${FOLDER}&date=${date}&hour=${hour}`)).data;
evidence.hourInfo = hourInfo;
check(hourInfo?.available && hourInfo.final, 'GET /api/video/hour: available and final');
check(hourInfo.file === file && hourInfo.ext === fileExt, `GET /api/video/hour returns the real file ${hourInfo.file} (ext ${hourInfo.ext})`);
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
async function serve(url, size, extra = {}) {
    const r = await http('GET', url, undefined, { Range: 'bytes=0-1023', ...extra });
    check(r.status === 206, `${url} Range -> 206`);
    check(/^bytes 0-1023\//.test(r.headers.get('content-range') || ''), `Content-Range: ${r.headers.get('content-range')}`);
    check(Number(r.headers.get('content-length')) === 1024, 'partial body is 1024 bytes');
    const mid = Math.floor(size / 2);
    const r2 = await http('GET', url, undefined, { Range: `bytes=${mid}-`, ...extra });
    check(r2.status === 206 && (r2.headers.get('content-range') || '') === `bytes ${mid}-${size - 1}/${size}`, `open-ended Range from the middle -> 206 ${r2.headers.get('content-range')}`);
    await r2.body?.cancel();
    const full = await http('GET', url, undefined, extra);
    const buf = Buffer.from(await full.arrayBuffer());
    check(full.status === 200 && buf.length === size, `${url} full download = ${size} bytes`);
    check((full.headers.get('accept-ranges') || '') === 'bytes', 'Accept-Ranges: bytes on the full response');
    if (/\.mp4$/.test(url)) check(/^video\/mp4\b/.test(full.headers.get('content-type') || ''), `mp4 Content-Type is video/mp4 (${full.headers.get('content-type')})`);
    info(`download headers: Content-Type=${full.headers.get('content-type')} Content-Length=${full.headers.get('content-length')} Cache-Control=${full.headers.get('cache-control')} Content-Disposition=${full.headers.get('content-disposition')}`);
    return { contentType: full.headers.get('content-type'), cacheControl: full.headers.get('cache-control'), contentRange: r.headers.get('content-range') };
}
const vurl = `/video/${FOLDER}/${file}`;
const aurl = `/audio/${FOLDER}-audio/${afile}`;
evidence.nginx = {
    video: await serve(vurl, fs.statSync(path.join(vdir, file)).size),
    audio: await serve(aurl, fs.statSync(path.join(adir, afile)).size),
};
// 401 without a player session: switch the login wall on in the throwaway DB only,
// check, log in as a throwaway player user, check again, switch it off.
{
    const put = (b) => json('PUT', '/api/admin/auth/settings', b);
    check((await put({ requireLogin: true })).status === 200, 'login wall switched on (test DB)');
    const bare = async (u) => (await fetch(`${BASE}${u}`, { headers: { Range: 'bytes=0-1023' } })).status;
    check(await bare(vurl) === 401, `${vurl} without a session -> 401`);
    check(await bare(aurl) === 401, `${aurl} without a session -> 401`);
    check((await http('GET', vurl, undefined, { Range: 'bytes=0-1023' })).status === 401, 'admin cookie alone does not open /video/ (401)');
    const email = 'e2e-video-player@example.test';
    const pw = 'e2e-video-' + Math.random().toString(36).slice(2) + 'Aa1!';
    const cu = await json('POST', '/api/admin/auth/users', { email, password: pw });
    check(cu.status === 201, `throwaway player user created (${cu.status})`);
    const lr = await fetch(`${BASE}/auth/app/login`, { method: 'POST', headers: { Origin: BASE, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: pw }) });
    check(lr.status === 200, `player login (${lr.status})`);
    const ucookie = (lr.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
    const withUser = await fetch(`${BASE}${vurl}`, { headers: { Range: 'bytes=0-1023', Cookie: ucookie } });
    check(withUser.status === 206, `${vurl} with a player session -> 206`);
    await withUser.body?.cancel();
    check((await put({ requireLogin: false })).status === 200, 'login wall switched off again');
    const users = (await json('GET', '/api/admin/auth/users')).data || [];
    const u = users.find((x) => x.email === email);
    if (u) await http('DELETE', `/api/admin/auth/users/${u.id}`);
}

fs.writeFileSync(path.join(ROOT, 'state.json'), JSON.stringify({
    folder: FOLDER, hourInfo: { ext: hourInfo.ext, container: hourInfo.container }, audioFolder: `${FOLDER}-audio`, date, hour, file, source,
    avOffsetMs: hourInfo.av_offset_ms, stream: stream.name,
}));
fs.writeFileSync(path.join(EVIDENCE, 'e2e-evidence.json'), JSON.stringify({ source, notVerified, ...evidence }, null, 2));
console.log(`ALL PASSED (${passes} checks)`);
if (notVerified.length) console.log(`NOT VERIFIED: ${notVerified.join('; ')}`);
