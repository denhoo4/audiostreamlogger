#!/usr/bin/env node
// API-level checks for the isolated converter/resolver stack. TEST ONLY.
//
//   BASE=http://127.0.0.1:19731 node scripts/e2e-conv-checks.mjs <phase>
//
// Phases: migration | resolver | ssrf | defaults | refuse | convert-start | convert-verify |
//         state | notify. Refuses to run outside project asl-videotest-conv. The fixture
// server (scripts/e2e-resolver-fixtures.mjs) runs on the host; containers reach it as
// host.docker.internal:8199. Tokenised stream URLs are never printed: the API redacts them
// and the script asserts that no token text appears in any response it logs.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const BASE = process.env.BASE || 'http://127.0.0.1:19731';
const ROOT = '/tmp/asl-videotest-conv';
const PROJECT = 'asl-videotest-conv';
const FX = process.env.FIXTURES || 'http://host.docker.internal:8199';
const FX_HOST = 'http://127.0.0.1:8199';
const COMPOSE = ['compose', '-p', PROJECT, '--env-file', `${ROOT}/.env`, '-f', 'docker-compose.yml', '-f', 'docker-compose.convtest.yml'];
const phase = process.argv[2];
let passes = 0;
let failures = 0;
const pass = (m) => { passes += 1; console.log(`PASS: ${m}`); };
const fail = (m) => { failures += 1; console.log(`FAIL: ${m}`); };
const check = (c, m) => (c ? pass(m) : fail(m));
const info = (m) => console.log(`INFO: ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
async function http(method, url, body) {
    const res = await fetch(`${BASE}${url}`, {
        method, redirect: 'manual',
        headers: { Origin: BASE, ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res;
}
async function json(method, url, body) {
    const res = await http(method, url, body);
    let data = null;
    try { data = await res.json(); } catch { /* none */ }
    return { status: res.status, data };
}
async function login() {
    const res = await http('POST', '/auth/login', { username: 'admin', password: 'test-admin-password' });
    cookie = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
    if (res.status !== 200) throw new Error(`login ${res.status}`);
}
const dc = (...a) => execFileSync('docker', [...COMPOSE, ...a], { encoding: 'utf8', cwd: process.env.REPO || process.cwd(), maxBuffer: 64 << 20 });
function dbQuery(sql) {
    const script = "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/usr/src/app/data/app.db',{readOnly:true});console.log(JSON.stringify(d.prepare(process.argv[1]).all()))";
    return JSON.parse(dc('exec', '-T', 'api', 'node', '-e', script, sql).trim() || '[]');
}
const testUrl = (url, kind = 'video', extra = {}) => json('POST', '/api/streams/test-url', { url, kind, ...extra });
const leaks = (obj) => /FIXEDTOKEN|MINT\d{4}/.test(JSON.stringify(obj));
const listDir = (d) => { try { return fs.readdirSync(d).filter((f) => !f.startsWith('.')).sort(); } catch { return []; } };
const fx = async (p) => (await fetch(`${FX_HOST}${p}`)).json();
const streamRow = async (folder) => (await json('GET', '/api/streams')).data.find((s) => s.folder === folder);

async function migration() {
    const snap = JSON.parse(fs.readFileSync(`${ROOT}/old-snapshot.json`, 'utf8'));
    const state = {};
    for (const [t, k] of [['streams', 'id'], ['recordings', 'id'], ['jobs', 'id'], ['schedules', 'type']]) state[t] = dbQuery(`SELECT * FROM ${t} ORDER BY ${k}`);
    const cols = Object.fromEntries(['streams', 'recordings'].map((t) => [t, dbQuery(`PRAGMA table_info(${t})`).map((c) => c.name)]));
    check(cols.streams.includes('kind') && cols.streams.includes('resolver_state') && cols.streams.includes('derived_from'), `streams columns added: ${cols.streams.filter((c) => ['kind', 'source_type', 'derived_from', 'resolver_config', 'resolver_state'].includes(c)).join(', ')}`);
    check(cols.recordings.includes('media_type'), 'recordings.media_type column added');
    for (const t of ['streams', 'recordings', 'jobs', 'schedules']) {
        const key = t === 'schedules' ? 'type' : 'id';
        for (const old of snap[t]) {
            const now = state[t].find((r) => r[key] === old[key]);
            const diff = now ? Object.keys(old).filter((c) => now[c] !== old[c]) : ['<missing>'];
            // recordings.status may legitimately be rewritten by the recorder/worker for the seeded rows
            check(diff.length === 0, `old ${t} ${key}=${old[key]} unchanged${diff.length ? ` (differs: ${diff})` : ''}`);
        }
    }
    for (const s of state.streams.filter((r) => snap.streams.some((o) => o.id === r.id))) {
        check(s.kind === 'audio' && s.source_type === 'hls' && s.derived_from === null, `old stream ${s.folder}: kind=audio source_type=hls derived_from=NULL`);
    }
    const mt = dbQuery("SELECT stream_folder, media_type FROM recordings WHERE stream_folder LIKE 'old-%' ORDER BY id");
    info(`media_type of old recordings (backfill): ${JSON.stringify(mt)}`);
    const before = JSON.stringify(state.streams.map(({ updated_at, ...r }) => r));
    dc('restart', 'api');
    for (let i = 0; i < 40; i += 1) { try { if ((await fetch(`${BASE}/`)).status < 500) break; } catch { /* up soon */ } await sleep(2000); }
    await sleep(6000);
    const after = JSON.stringify(dbQuery('SELECT * FROM streams ORDER BY id').map(({ updated_at, ...r }) => r));
    check(before === after, 'api restart: migration is a no-op for the streams table (idempotent)');
    await login();
    const list = (await json('GET', '/api/streams')).data;
    check(list.some((s) => s.folder === 'old-one' && s.kind === 'audio'), 'GET /api/streams still lists the old streams after the restart');
}

async function resolver() {
    await login();
    const rows = [];
    const t = async (label, url, kind, expect) => {
        const r = await testUrl(url, kind);
        const res = r.data?.resolution;
        const row = { label, status: r.status, reachable: r.data?.reachable, strategy: res?.strategy, mode: res?.mode, tokenised: res?.tokenised, tokenless: res?.tokenless?.works, streamUrl: res?.streamUrl, detail: (r.data?.detail || r.data?.error || '').slice(0, 140), rejected: (res?.candidates || []).filter((c) => !c.accepted).map((c) => `${c.label}: ${c.reason}`).slice(0, 3) };
        rows.push(row);
        check(!leaks(r.data), `${label}: no token text in the response`);
        expect(row, r);
    };
    await t('direct .m3u8', `${FX}/plain/index.m3u8`, 'video', (r) => check(r.reachable && r.strategy === 'direct', `direct strategy (${r.strategy}), ${r.detail}`));
    await t('page: escaped inline JSON (\\/)', `${FX}/pages/inline-json`, 'video', (r) => check(r.reachable && r.strategy === 'scan' && r.tokenised === false, `scan found the escaped inline-JSON m3u8 (${r.strategy}, ${r.streamUrl})`));
    await t('page: \\u002f JSON', `${FX}/pages/unicode-json`, 'video', (r) => check(r.reachable && r.strategy === 'scan', `scan decoded \\u002f (${r.streamUrl})`));
    await t('page: iframe + player config', `${FX}/pages/iframe`, 'video', (r) => check(r.reachable && r.strategy === 'scan', `scan followed the iframe (${r.streamUrl})`));
    await t('page: redirect to a page', `${FX}/pages/redirect-ok`, 'video', (r) => check(r.reachable && r.strategy === 'scan', `redirect followed, then scanned (${r.streamUrl})`));
    await t('page: ad playlist + clean one', `${FX}/pages/ad-and-clean`, 'video', (r) => check(r.reachable && /plain\/index\.m3u8/.test(r.streamUrl) && !/ssai/.test(r.streamUrl) && r.rejected.some((x) => /ad|ssai/i.test(x)), `ad playlist rejected, clean chosen (${r.streamUrl}; rejected: ${r.rejected.join(' | ')})`));
    await t('page: token, server REQUIRES token', `${FX}/pages/token-fixed`, 'video', (r) => check(r.reachable && r.tokenised === true && r.tokenless === false && r.mode === 'dynamic', `tokenised, tokenless rejected by the server -> mode ${r.mode}`));
    await t('page: token, server does NOT need it', `${FX}/pages/token-soft`, 'video', (r) => check(r.reachable && r.tokenised === true && r.tokenless === true && r.mode === 'tokenless', `tokenised but tokenless works -> mode ${r.mode}`));
    await t('page: token needed for segments only', `${FX}/pages/token-segments`, 'video', (r) => check(r.reachable && r.tokenless === false && r.mode === 'dynamic', `playlist works without token but segment is 403 -> mode ${r.mode} (tokenless rejected)`));
    await t('page: new token on every fetch', `${FX}/pages/token-mint`, 'video', (r) => check(r.reachable && r.mode === 'dynamic' && r.tokenless === false, `fresh token per fetch -> mode ${r.mode}`));
    await t('page: DASH only', `${FX}/pages/dash`, 'video', (r) => check(!r.reachable && /DASH is not supported/.test(r.detail), `DASH message: ${r.detail}`));
    await t('page: no stream in it', `${FX}/pages/empty`, 'video', (r) => check(!r.reachable && r.detail.length > 5, `no stream found message: ${r.detail}`));
    await t('page with audio-only HLS, kind video', `${FX}/pages/audio-hls`, 'video', (r) => check(!r.reachable, `video kind refuses an audio-only source: ${r.detail}`));
    await t('page: audio-only HLS, kind audio', `${FX}/pages/audio-hls`, 'audio', (r) => check(r.reachable, `audio kind accepts the audio HLS (${r.strategy}) ${r.detail}`));
    await t('page: data-stream mp3, kind audio', `${FX}/pages/data-stream`, 'audio', (r) => check(r.reachable && /radio\.mp3/.test(r.streamUrl || ''), `audio kind collects the mp3 candidate (${r.streamUrl})`));
    for (const f of ['radio.pls', 'radio.m3u', 'radio.asx', 'radio.xspf', 'nested.m3u', 'hls.pls']) {
        await t(`playlist file ${f}`, `${FX}/lists/${f}`, 'audio', (r) => check(r.reachable && r.strategy === 'playlist' && r.mode === 'dynamic', `${f}: strategy ${r.strategy}, mode ${r.mode}, target ${r.streamUrl}`));
    }
    await t('playlist loop', `${FX}/lists/loop.m3u`, 'audio', (r) => check(!r.reachable || r.strategy !== 'playlist', `loop is cut, no hang: ${r.detail}`));
    await t('playlist with private + rtmp entries', `${FX}/lists/private.pls`, 'audio', (r) => check(!r.reachable, `private/rtmp entries skipped, nothing usable: ${r.detail}`));
    for (const u of ['rtmp://example.invalid/live', 'rtsp://example.invalid/x', 'mms://example.invalid/x', 'rtp://239.1.1.1:1234', 'file:///etc/passwd']) {
        const r = await testUrl(u, 'audio');
        check(r.status === 400 && /http/i.test(r.data?.error || ''), `scheme refused: ${u.split(':')[0]} -> ${r.status} "${r.data?.error}"`);
        rows.push({ label: `scheme ${u.split(':')[0]}`, status: r.status, detail: r.data?.error });
    }
    fs.writeFileSync(process.env.EVIDENCE ? `${process.env.EVIDENCE}/resolver-matrix.json` : `${ROOT}/resolver-matrix.json`, JSON.stringify(rows, null, 1));
    console.log('MATRIX ' + JSON.stringify(rows.map(({ label, strategy, mode, tokenised, tokenless }) => ({ label, strategy, mode, tokenised, tokenless }))));
}

async function ssrf() {
    await login();
    const blocked = [
        ['loopback 127.0.0.1', 'http://127.0.0.1:8199/pages/inline-json'],
        ['loopback localhost', 'http://localhost:8199/pages/inline-json'],
        ['IPv6 loopback', 'http://[::1]:8199/pages/inline-json'],
        ['metadata 169.254.169.254', 'http://169.254.169.254/latest/meta-data/'],
        ['private 10.0.0.1', 'http://10.0.0.1/live'],
        ['private 172.16.5.5', 'http://172.16.5.5/live'],
        ['private 192.168.1.1', 'http://192.168.1.1/live'],
        ['decimal-encoded 127.0.0.1', 'http://2130706433/live'],
        ['mapped IPv6 ::ffff:127.0.0.1', 'http://[::ffff:127.0.0.1]/live'],
        ['credentials in URL', `${FX}/pages/inline-json`.replace('http://', 'http://user:pw@')],
        ['redirect to 127.0.0.1', `${FX}/pages/redirect-private`],
        ['redirect to 169.254.169.254', `${FX}/pages/redirect-metadata`],
        ['playlist entry 169.254.169.254', `${FX}/lists/private.pls`],
    ];
    for (const [label, url] of blocked) {
        for (const kind of ['video', 'audio']) {
            const r = await testUrl(url, kind);
            const detail = r.data?.detail || r.data?.error || '';
            const guarded = /blocked|no working entry|not allowed/.test(detail);
            check(r.status === 400 || r.data?.reachable === false, `${label} (${kind}) not accepted: ${detail.slice(0, 110)}`);
            check(!/ami-id|instance-id|root:/.test(JSON.stringify(r.data)), `${label} (${kind}): no content of the target in the response`);
            if (kind === 'video') check(guarded, `${label} (video): refused BY THE SSRF GUARD (${detail.slice(0, 60)})`);
            else if (!guarded) console.log(`FINDING: ${label} (audio): the audio Test's first request is NOT guarded (documented pre-existing exemption); it reached the target and only reports status/content-type`);
        }
    }
    // the fixture server must not have been asked for the private redirect targets (nothing to count) but
    // it must have served the redirect pages themselves (proves the hop was followed up to the check)
    const stats = await fx('/__stats');
    check((stats.hits['/pages/redirect-private'] || 0) > 0 && (stats.hits['/pages/redirect-metadata'] || 0) > 0, 'redirect pages were fetched (hop re-check blocked the target)');
}

async function defaults() {
    // In the stack ALLOW_PRIVATE_SOURCE_HOSTS=host.docker.internal. Run the resolver in the api container with the
    // allowlist cleared: the default (empty) must block the fixture host. docker exec -e overrides the container env.
    const script = `
const { resolveStreamUrl } = require('/usr/src/app/lib/resolvers');
(async () => {
  const out = {};
  for (const [k, u] of Object.entries({ page: process.argv[1] + '/pages/inline-json', pls: process.argv[1] + '/lists/radio.pls', redirect: process.argv[1] + '/pages/redirect-ok' })) {
    try { const r = await resolveStreamUrl({ url: u, kind: k === 'pls' ? 'audio' : 'video' }); out[k] = 'RESOLVED ' + r.strategy; }
    catch (e) { out[k] = 'REFUSED: ' + String(e.message).slice(0, 120); }
  }
  console.log(JSON.stringify({ allowlist: JSON.stringify(process.env.ALLOW_PRIVATE_SOURCE_HOSTS), out }));
})();`;
    const run = (allow) => JSON.parse(execFileSync('docker', ['exec', '-e', `ALLOW_PRIVATE_SOURCE_HOSTS=${allow}`, `${PROJECT}-api-1`, 'node', '-e', script, FX], { encoding: 'utf8' }).trim());
    const empty = run('');
    info(`default (empty allowlist): ${JSON.stringify(empty)}`);
    check(Object.values(empty.out).every((v) => v.startsWith('REFUSED')), 'DEFAULT (allowlist empty): page, playlist file and redirect on the private fixture host are all refused');
    const on = run('host.docker.internal');
    info(`allowlist host.docker.internal: ${JSON.stringify(on)}`);
    check(Object.values(on.out).every((v) => v.startsWith('RESOLVED')), 'with ALLOW_PRIVATE_SOURCE_HOSTS=host.docker.internal the same URLs resolve (only this isolated stack)');
    const env = execFileSync('docker', ['exec', `${PROJECT}-api-1`, 'printenv', 'ALLOW_PRIVATE_SOURCE_HOSTS'], { encoding: 'utf8' }).trim();
    info(`stack env ALLOW_PRIVATE_SOURCE_HOSTS=${env}`);
    const real = execFileSync('grep', ['-n', 'ALLOW_PRIVATE_SOURCE_HOSTS', 'docker-compose.yml'], { encoding: 'utf8', cwd: process.env.REPO }).trim();
    check(/:-\}/.test(real), `docker-compose.yml default is empty: ${real.split('\n').pop().trim()}`);
}

async function refuse() {
    await login();
    const rowBefore = await streamRow('conv-refuse');
    const put = (id, body) => json('PUT', `/api/streams/${id}`, body);
    const r1 = await put(rowBefore.id, { name: rowBefore.name, country: 'NL', folder: 'conv-refuse', url: rowBefore.url, kind: 'video' });
    check(r1.status === 422 && /no video stream/.test(r1.data?.error || ''), `audio->video refused for an audio-only (mp3) source: ${r1.status} "${r1.data?.error}"`);
    const after = await streamRow('conv-refuse');
    check(after.kind === 'audio', 'stream is still kind=audio after the refusal');
    check(!(await json('GET', '/api/streams')).data.some((s) => s.folder === 'conv-refuse-audio'), 'no companion row was created by the refused conversion');
    // audio-only HLS source
    const c = await json('POST', '/api/streams', { name: 'Conv Refuse HLS', country: 'NL', folder: 'conv-refuse-hls', url: `${FX}/audio-only/index.m3u8`, kind: 'audio', codec: 'aac', bitrate_kbps: 96 });
    check(c.status === 201, `created audio-only HLS stream (${c.status})`);
    const r2 = await put(c.data.id, { name: 'Conv Refuse HLS', country: 'NL', folder: 'conv-refuse-hls', url: `${FX}/audio-only/index.m3u8`, kind: 'video' });
    check(r2.status === 422, `audio->video refused for an audio-only HLS source: ${r2.status} "${r2.data?.error}"`);
    await json('DELETE', `/api/streams/${c.data.id}`);
}

async function convertStart() {
    await login();
    const a = await streamRow('conv-a2v');
    const v = await streamRow('conv-v2a');
    const files = (folder, base) => listDir(path.join(ROOT, base, folder));
    const snapshot = {
        at: new Date().toISOString(),
        a2v: { audio: files('conv-a2v', 'audio'), video: files('conv-a2v', 'video') },
        v2a: { video: files('conv-v2a', 'video'), audio: files('conv-v2a', 'audio'), comp: files('conv-v2a-audio', 'audio') },
        rows: dbQuery("SELECT stream_folder,date,hour,file_path,status,media_type,size_bytes FROM recordings WHERE stream_folder IN ('conv-a2v','conv-v2a','conv-v2a-audio') ORDER BY id"),
    };
    snapshot.hashes = {};
    for (const [base, folder] of [['audio', 'conv-a2v'], ['video', 'conv-v2a'], ['audio', 'conv-v2a-audio']]) {
        for (const f of files(folder, base)) {
            const p = path.join(ROOT, base, folder, f);
            if (/\.part\d*|\.json$/.test(f) && !/\.(mkv|mp4|aac|mp3)$/.test(f)) continue;
            snapshot.hashes[`${base}/${folder}/${f}`] = fs.statSync(p).size;
        }
    }
    fs.writeFileSync(`${ROOT}/convert-before.json`, JSON.stringify(snapshot, null, 1));
    info(`before conversion: ${JSON.stringify({ a2v: snapshot.a2v, v2a: snapshot.v2a })}`);
    const r1 = await json('PUT', `/api/streams/${a.id}`, { name: a.name, country: 'NL', folder: a.folder, url: a.url, kind: 'video' });
    check(r1.status === 200 && r1.data?.kind === 'video' && r1.data?.conversion?.to === 'video', `audio->video ACCEPTED for a source with video: ${r1.status} conversion=${JSON.stringify(r1.data?.conversion)}`);
    check(r1.data?.derived?.folder === 'conv-a2v-audio' || !!(await streamRow('conv-a2v-audio')), 'audio companion stream created for the converted stream');
    check(r1.data?.folder === 'conv-a2v', 'folder slug unchanged (conv-a2v)');
    const r2 = await json('PUT', `/api/streams/${v.id}`, { name: v.name, country: 'NL', folder: v.folder, url: v.url, kind: 'audio', codec: 'aac', bitrate_kbps: 96 });
    check(r2.status === 200 && r2.data?.kind === 'audio' && r2.data?.conversion?.to === 'audio', `video->audio accepted: ${r2.status} conversion=${JSON.stringify(r2.data?.conversion)}`);
    check(r2.data?.folder === 'conv-v2a', 'folder slug unchanged (conv-v2a)');
    const list = (await json('GET', '/api/streams')).data;
    info(`rows after conversion: ${JSON.stringify(list.filter((s) => s.folder.startsWith('conv-')).map((s) => ({ folder: s.folder, kind: s.kind, derived_from: s.derived_from })))}`);
    fs.writeFileSync(`${ROOT}/convert-at.txt`, new Date().toISOString());
}

async function convertVerify() {
    await login();
    const before = JSON.parse(fs.readFileSync(`${ROOT}/convert-before.json`, 'utf8'));
    const stamp = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const prevHh = String(new Date(now.getTime() - 3600e3).getHours()).padStart(2, '0');
    info(`now ${now.toISOString()} (local hour ${hh})`);
    const list = (f, b) => listDir(path.join(ROOT, b, f));
    // history intact: every pre-conversion data file still exists with at least its old size
    // The test worker trims/merges finished hours (KEEP_MINUTES=1, parts merged into the primary file), so the
    // pre-conversion data is compared by presence of the primary file of each hour, not by byte size.
    for (const k of Object.keys(before.hashes).filter((x) => !/\.part\d+\./.test(x))) {
        const p = path.join(ROOT, k);
        check(fs.existsSync(p) && fs.statSync(p).size > 0, `history intact: ${k} still exists (${fs.existsSync(p) ? fs.statSync(p).size : 0} bytes)`);
    }
    info(`a2v audio dir: ${list('conv-a2v', 'audio')} | video dir: ${list('conv-a2v', 'video')}`);
    info(`v2a video dir: ${list('conv-v2a', 'video')} | audio dir: ${list('conv-v2a', 'audio')} | companion: ${list('conv-v2a-audio', 'audio')}`);
    const rows = dbQuery("SELECT id,stream_folder,date,hour,status,media_type,size_bytes,file_path FROM recordings WHERE stream_folder IN ('conv-a2v','conv-v2a','conv-v2a-audio','conv-a2v-audio') ORDER BY stream_folder,date,hour,id");
    console.log('ROWS ' + JSON.stringify(rows));
    const dup = new Set();
    let dups = 0;
    for (const r of rows) { const k = `${r.stream_folder}|${r.date}|${r.hour}`; if (dup.has(k)) dups += 1; dup.add(k); }
    check(dups === 0, 'no duplicated (stream, date, hour) recordings rows');
    check(rows.every((r) => r.status !== 'recording' || fs.existsSync(path.join(ROOT, r.media_type === 'video' ? 'video' : 'audio', r.stream_folder, path.basename(r.file_path)))), 'every row in status recording points to an existing file (nothing orphaned)');
    const a2vVid = list('conv-a2v', 'video').filter((f) => /\.(mkv|mp4)$/.test(f));
    const v2aAud = list('conv-v2a', 'audio').filter((f) => /\.(aac|mp3)$/.test(f));
    info(`new video files for a2v: ${a2vVid}; new audio files for v2a: ${v2aAud}`);
    check(a2vVid.length > 0, 'audio->video: video recorded after the conversion');
    check(v2aAud.length > 0, 'video->audio: audio recorded in audio/<folder> after the conversion');
    const hv = await json('GET', `/api/video/hour?folder=conv-a2v&date=${stamp(now)}&hour=${prevHh}`);
    const hv2 = await json('GET', `/api/video/hour?folder=conv-a2v&date=${stamp(now)}&hour=${hh}`);
    info(`/api/video/hour old hour (${prevHh}): ${JSON.stringify(hv.data)}; new hour (${hh}): ${JSON.stringify(hv2.data)}`);
    check(hv.data?.available === false, `old audio-only hour ${prevHh} of the converted stream: video not available (audio only)`);
    const lg = dc('logs', '--since', '2h', 'recorder');
    console.log('RECLOG ' + lg.split('\n').filter((l) => /conv-a2v|conv-v2a|Conv A2V|Conv V2A/.test(l)).slice(-40).map((l) => l.replace(/^\S+\s+/, '').slice(0, 200)).join('\n'));
}

async function state() {
    await login();
    const out = {};
    for (const f of ['res-mint', 'res-soft', 'res-fixed', 'res-pls', 'old-one', 'old-two']) {
        const s = await streamRow(f);
        out[f] = s?.resolver_state || null;
        console.log(`STATE ${f}: ${JSON.stringify(out[f])}`);
        check(!leaks(out[f]), `${f}: resolver_state holds no token`);
    }
    const stats = await fx('/__stats');
    console.log(`FIXTURE minted tokens: ${stats.minted}; hits token-mint page: ${stats.hits['/pages/token-mint']}; hits token-soft page: ${stats.hits['/pages/token-soft']}; hits token-fixed page: ${stats.hits['/pages/token-fixed']}`);
    check(out['res-mint']?.mode === 'dynamic' && out['res-mint']?.tokenised === true, 'res-mint state: mode dynamic, tokenised');
    check(out['res-fixed']?.mode === 'dynamic' && out['res-fixed']?.tokenised === true, 'res-fixed state: mode dynamic, tokenised (tokenless rejected)');
    check(out['res-soft']?.mode === 'tokenless' && !!out['res-soft']?.tokenlessUrl && !/token=/.test(out['res-soft'].tokenlessUrl), `res-soft state: mode tokenless, stable URL cached without token (${out['res-soft']?.tokenlessUrl})`);
    check(out['res-pls']?.strategy === 'playlist' && out['res-pls']?.mode === 'dynamic', 'res-pls state: strategy playlist, mode dynamic');
}

async function notify() {
    // Fake Telegram notifier: a snapshot of the live DB (VACUUM INTO) in the api container, the real monitor.runOnce
    // with an injected fake httpClient. Nothing is sent anywhere and the stack's real DB is not modified.
    const script = `
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const { runOnce } = require('/usr/src/app/notify/monitor');
const src = new DatabaseSync('/usr/src/app/data/app.db', { readOnly: true });
const copy = '/tmp/notify-copy.db';
try { fs.unlinkSync(copy); } catch {}
src.exec("VACUUM INTO '" + copy + "'");
src.close();
const db = new DatabaseSync(copy);
const put = (k, v) => db.prepare('INSERT OR REPLACE INTO app_config (key,value) VALUES (?,?)').run(k, v);
put('telegram_enabled', '1'); put('telegram_bot_token', '123456:FAKEFAKEFAKEFAKEFAKEFAKE'); put('telegram_chat_id', '42');
const sent = [];
const httpClient = { async post(url, body) { sent.push(body.text); return { ok: true, status: 200, body: {} }; } };
const setFailures = (folder, n) => {
  const row = db.prepare('SELECT resolver_state FROM streams WHERE folder = ?').get(folder);
  const st = row.resolver_state ? JSON.parse(row.resolver_state) : { v: 1 };
  st.failures = n; if (n) st.lastError = st.lastError || 'resolver failed'; else delete st.lastError;
  db.prepare('UPDATE streams SET resolver_state = ? WHERE folder = ?').run(JSON.stringify(st), folder);
  return st;
};
const steps = [];
const tick = async (label) => { const n = await runOnce({ db, httpClient, now: () => Date.now(), statfs: () => ({ bsize: 4096, blocks: 1e6, bavail: 9e5 }), readdir: (d) => fs.readdirSync(d), stat: (p) => fs.statSync(p), audioDir: '/usr/src/app/audio' }); steps.push({ label, sent: n, messages: sent.splice(0).filter((m) => /old-one|Old Audio One|failing|again|recover|Old Audio/i.test(m)) }); };
(async () => {
  const real = db.prepare("SELECT resolver_state FROM streams WHERE folder='old-one'").get();
  steps.push({ label: 'real recorder counter for old-one', state: JSON.parse(real.resolver_state || 'null') });
  setFailures('old-two', 0);
  setFailures('old-one', 2); await tick('2 failures -> no alert');
  setFailures('old-one', 3); await tick('3 failures -> ONE alert');
  setFailures('old-one', 4); await tick('4 failures -> no repeat');
  await tick('tick again, same counter -> no repeat');
  setFailures('old-one', 0); await tick('counter back to 0 -> recovery message');
  await tick('after recovery -> nothing');
  console.log(JSON.stringify(steps, null, 1));
})();`;
    const out = execFileSync('docker', ['exec', `${PROJECT}-api-1`, 'node', '-e', script], { encoding: 'utf8' });
    console.log(out);
    const steps = JSON.parse(out.slice(out.indexOf('[')));
    const byLabel = (l) => steps.find((s) => s.label.startsWith(l));
    check(byLabel('2 failures').sent === 0, 'no alert at 2 consecutive failures');
    check(byLabel('3 failures').sent === 1 && /Old Audio One/.test(byLabel('3 failures').messages[0] || ''), 'exactly one alert at 3 failures, naming the stream');
    check(byLabel('4 failures').sent === 0 && byLabel('tick again').sent === 0, 'no repeat alert while it keeps failing (4th failure, repeated ticks)');
    check(byLabel('counter back').sent === 1, 'one recovery message when the counter is back to 0');
    check(byLabel('after recovery').sent === 0, 'nothing more after the recovery');
}

const phases = { migration, resolver, ssrf, defaults, refuse, 'convert-start': convertStart, 'convert-verify': convertVerify, state, notify };
if (!phases[phase]) { console.error(`usage: ${Object.keys(phases).join(' | ')}`); process.exit(2); }
await phases[phase]();
console.log(`${phase}: ${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
