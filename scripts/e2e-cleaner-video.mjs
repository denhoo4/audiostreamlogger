#!/usr/bin/env node
// Plants expired/fresh video + companion files in the isolated stack
// asl-videotest-clean, runs the cleaner via the admin API and checks the result.
// TEST ONLY: started by scripts/e2e-cleaner-video.sh.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const BASE = process.env.BASE;
const ROOT = process.env.ASL_ROOT;
const PROJECT = process.env.ASL_PROJECT;
const FILES = (process.env.ASL_COMPOSE_FILES || '').split(':').filter(Boolean);
if (!BASE || ROOT !== '/tmp/asl-videotest-clean' || PROJECT !== 'asl-videotest-clean') {
    console.error('refusing to run outside the isolated stack');
    process.exit(2);
}
const lines = [];
let failed = 0;
const log = (m) => { console.log(m); lines.push(m); };
const check = (cond, m) => { log(`${cond ? 'PASS' : 'FAIL'}: ${m}`); if (!cond) failed += 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const compose = (...args) => execFileSync('docker', ['compose', '-p', PROJECT, '--env-file', process.env.ASL_ENV_FILE,
    ...FILES.flatMap((f) => ['-f', f]), ...args], { encoding: 'utf8' });
let cookie = '';
async function http(method, url, body) {
    const headers = { Origin: BASE, ...(cookie ? { Cookie: cookie } : {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}${url}`, { method, headers, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body) });
    let data = null;
    try { data = await res.json(); } catch { /* no body */ }
    return { status: res.status, data, res };
}
const dbScript = (sql, write) => `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/usr/src/app/data/app.db'${write ? '' : ',{readOnly:true}'});const a=JSON.parse(process.argv[1]);${write ? 'for(const s of a){d.prepare(s[0]).run(...s.slice(1))}console.log("[]")' : 'console.log(JSON.stringify(d.prepare(a[0]).all()))'}`;
const dbRead = (sql) => JSON.parse(compose('exec', '-T', 'api', 'node', '-e', dbScript(sql, false), JSON.stringify([sql])).trim() || '[]');
const dbWrite = (stmts) => compose('exec', '-T', 'api', 'node', '-e', dbScript('', true), JSON.stringify(stmts));
const pad = (n) => String(n).padStart(2, '0');
function stamp(hoursAgo) {
    const d = new Date(Date.now() - hoursAgo * 3600 * 1000); // container and host both run Europe/Amsterdam
    return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, hour: pad(d.getHours()) };
}
// ---- login, disable every schedule so only the manual run touches the files
{
    const r = await http('POST', '/auth/login', { username: 'admin', password: 'test-admin-password' });
    check(r.status === 200, `login (${r.status})`);
    cookie = (r.res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
    const all = (await http('GET', '/api/jobs/schedules')).data || [];
    for (const cur of all) {
        const type = cur.type;
        const s = await http('PUT', `/api/jobs/schedules/${type}`, { ...cur, enabled: 0 });
        check(s.status === 200, `schedule ${type} disabled (${s.status})`);
    }
}
// ---- streams: video (retention 2 h) with derived companion, and an audio stream (retention 2 h)
const HOURS = 2;
{
    const v = await http('POST', '/api/streams', { name: 'Clean video', country: 'NL', folder: 'cvid', kind: 'video', source_type: 'hls', url: 'http://host.docker.internal:1/x.m3u8', retention_hours: HOURS });
    check(v.status === 201 && v.data?.derived?.folder === 'cvid-audio', `video stream + derived audio created (${v.status})`);
    const a = await http('POST', '/api/streams', { name: 'Clean audio', country: 'NL', folder: 'caud', url: 'http://host.docker.internal:1/a.mp3', codec: 'mp3', bitrate_kbps: 128, retention_hours: HOURS });
    check(a.status === 201, `audio stream created (${a.status})`);
    const rows = dbRead("SELECT folder, kind, retention_hours, derived_from FROM streams ORDER BY id");
    log(`streams: ${JSON.stringify(rows)}`);
}
// ---- plant files. mtime = the age of the file; stamp = the hour in the name.
const planted = []; // {rel, expect: 'gone'|'kept'}
const rows = []; // [sql, ...params]
function plant(rel, ageHours, expect, content = 'x') {
    const p = path.join(ROOT, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.chmodSync(path.dirname(p), 0o777);
    fs.writeFileSync(p, content);
    const t = new Date(Date.now() - ageHours * 3600 * 1000);
    fs.utimesSync(p, t, t);
    planted.push({ rel, expect });
}
function row(folder, s, rel, status, expect) {
    rows.push(['INSERT INTO recordings (stream_folder,date,hour,file_path,status,size_bytes) VALUES (?,?,?,?,?,?)', folder, s.date, s.hour, `/usr/src/app/${rel}`, status, 1]);
    planted.push({ row: [folder, s.date, s.hour], expect });
}
const stampStr = (s) => `${s.date}-${s.hour}`;
// E1: both segments and companion expired (5 h)
const e1 = stamp(5);
for (const f of [`cvid-${stampStr(e1)}.mkv`, `cvid-${stampStr(e1)}.part2.mkv`]) plant(`video/cvid/${f}`, 5, 'gone');
for (const f of [`cvid-audio-${stampStr(e1)}.aac`, `cvid-audio-${stampStr(e1)}.json`]) plant(`audio/cvid-audio/${f}`, 5, 'gone');
row('cvid', e1, `video/cvid/cvid-${stampStr(e1)}.mkv`, 'complete', 'gone');
row('cvid-audio', e1, `audio/cvid-audio/cvid-audio-${stampStr(e1)}.aac`, 'complete', 'gone');
// E2: single expired .mkv (4 h) plus companion
const e2 = stamp(4);
plant(`video/cvid/cvid-${stampStr(e2)}.mkv`, 4, 'gone');
for (const f of [`cvid-audio-${stampStr(e2)}.aac`, `cvid-audio-${stampStr(e2)}.json`]) plant(`audio/cvid-audio/${f}`, 4, 'gone');
row('cvid', e2, `video/cvid/cvid-${stampStr(e2)}.mkv`, 'partial', 'gone');
row('cvid-audio', e2, `audio/cvid-audio/cvid-audio-${stampStr(e2)}.aac`, 'partial', 'gone');
// M: expired .mkv but a fresh .part2.mkv of the same hour: segment + row must stay
const m = stamp(3);
plant(`video/cvid/cvid-${stampStr(m)}.mkv`, 3, 'gone');
plant(`video/cvid/cvid-${stampStr(m)}.part2.mkv`, 0.1, 'kept');
row('cvid', m, `video/cvid/cvid-${stampStr(m)}.mkv`, 'partial', 'kept');
// X: mixed history, the same cases with .mp4 files (expired mp4 + part2.mp4 gone; expired .mkv + fresh .part2.mp4 kept)
const x1 = stamp(6);
for (const f of [`cvid-${stampStr(x1)}.mp4`, `cvid-${stampStr(x1)}.part2.mp4`]) plant(`video/cvid/${f}`, 6, 'gone');
row('cvid', x1, `video/cvid/cvid-${stampStr(x1)}.mp4`, 'complete', 'gone');
const x2 = stamp(7);
plant(`video/cvid/cvid-${stampStr(x2)}.mkv`, 7, 'gone');
plant(`video/cvid/cvid-${stampStr(x2)}.part2.mp4`, 0.1, 'kept');
row('cvid', x2, `video/cvid/cvid-${stampStr(x2)}.mkv`, 'partial', 'kept');
// F: fresh hour (1 h stamp, 30 min mtime) with companion
const f1 = stamp(1);
plant(`video/cvid/cvid-${stampStr(f1)}.mkv`, 0.5, 'kept');
for (const f of [`cvid-audio-${stampStr(f1)}.aac`, `cvid-audio-${stampStr(f1)}.json`]) plant(`audio/cvid-audio/${f}`, 0.5, 'kept');
row('cvid', f1, `video/cvid/cvid-${stampStr(f1)}.mkv`, 'complete', 'kept');
row('cvid-audio', f1, `audio/cvid-audio/cvid-audio-${stampStr(f1)}.aac`, 'complete', 'kept');
// C: current hour, still being written (status recording)
const c0 = stamp(0);
plant(`video/cvid/cvid-${stampStr(c0)}.mkv`, 0, 'kept');
plant(`video/cvid/cvid-${stampStr(c0)}.part2.mp4`, 0, 'kept');
plant(`audio/cvid-audio/cvid-audio-${stampStr(c0)}.aac`, 0, 'kept');
row('cvid', c0, `video/cvid/cvid-${stampStr(c0)}.mkv`, 'recording', 'kept');
row('cvid-audio', c0, `audio/cvid-audio/cvid-audio-${stampStr(c0)}.aac`, 'recording', 'kept');
// D: old dotfile in the video folder is never touched (documented behaviour)
plant('video/cvid/.inprogress-old', 9, 'kept');
// A: audio stream regression: expired mp3+json gone, fresh kept
const a5 = stamp(5);
for (const f of [`caud-${stampStr(a5)}.mp3`, `caud-${stampStr(a5)}.json`]) plant(`audio/caud/${f}`, 5, 'gone');
row('caud', a5, `audio/caud/caud-${stampStr(a5)}.mp3`, 'complete', 'gone');
const a1 = stamp(1);
plant(`audio/caud/caud-${stampStr(a1)}.mp3`, 0.5, 'kept');
row('caud', a1, `audio/caud/caud-${stampStr(a1)}.mp3`, 'complete', 'kept');
dbWrite(rows);
log(`planted ${planted.filter((p) => p.rel).length} files and ${rows.length} recordings rows`);
// ---- run the cleaner via the admin API ("Run now")
const c = await http('POST', '/api/jobs', { type: 'cleaner' });
check(c.status === 201, `cleaner enqueued (${c.status})`);
let job = null;
for (let i = 0; i < 60 && !job; i += 1) {
    const l = await http('GET', '/api/jobs?limit=50');
    const j = (l.data || []).find((x) => x.id === c.data.id);
    if (j && (j.status === 'done' || j.status === 'failed')) job = j; else await sleep(2000);
}
check(job?.status === 'done', `cleaner job finished: ${job?.status}`);
log('--- cleaner job output ---');
log(String(job?.output || ''));
log('--- end ---');
// ---- verify
const present = (rel) => fs.existsSync(path.join(ROOT, rel));
const dbRows = dbRead('SELECT stream_folder, date, hour FROM recordings');
const hasRow = ([f, d, h]) => dbRows.some((r) => r.stream_folder === f && r.date === d && r.hour === h);
for (const p of planted) {
    if (p.rel) check(present(p.rel) === (p.expect === 'kept'), `${p.expect === 'gone' ? 'removed' : 'kept   '} file ${p.rel}`);
    else check(hasRow(p.row) === (p.expect === 'kept'), `${p.expect === 'gone' ? 'removed' : 'kept   '} row  ${p.row.join(' ')}`);
}
check(/video: \d+ file\(s\) deleted/.test(job?.output || ''), 'job output has a per-root video summary');
log(`RESULT: ${failed === 0 ? 'ALL PASSED' : `${failed} FAILED`}`);
const out = process.env.ASL_EVIDENCE_FILE;
if (out) fs.writeFileSync(out, `# Cleaner video e2e (project ${PROJECT})\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n`);
process.exit(failed ? 1 : 0);
