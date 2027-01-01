// ffmpeg-backed videofinalize tests. They need real ffmpeg/ffprobe (the worker
// image has them, the dev host may not) and are skipped when ffmpeg is absent.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync, execFileSync, execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { runVideoFinalize } = require('../handlers/videofinalize');

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const skip = HAS_FFMPEG ? false : 'ffmpeg/ffprobe not installed';
const NOW = new Date(2026, 9, 23, 12, 0, 0);
const STAMP = '2026-10-23-10';
let tmp, videoDir, audioDir, db;

function gen(out, seconds, extra = []) {
    execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', `testsrc=size=320x180:rate=25:duration=${seconds}`,
        '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', ...extra, out,
    ]);
}
const probe = (f, entries) =>
    JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'json', f]).toString());

before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-vfin-ff-'));
    videoDir = path.join(tmp, 'video');
    audioDir = path.join(tmp, 'audio');
    fs.mkdirSync(path.join(videoDir, 'tv'), { recursive: true });
    db = new DatabaseSync(':memory:');
    db.exec(`
CREATE TABLE streams (id INTEGER PRIMARY KEY AUTOINCREMENT, folder TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'audio', derived_from INTEGER, video_container TEXT);
CREATE TABLE recordings (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL,
  file_path TEXT NOT NULL, status TEXT NOT NULL, duration_seconds REAL, size_bytes INTEGER, segment_count INTEGER NOT NULL DEFAULT 1,
  width INTEGER, height INTEGER, video_codec TEXT, av_offset_ms INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (stream_folder, date, hour));
INSERT INTO streams (folder, kind) VALUES ('tv', 'video');
INSERT INTO streams (folder, kind, derived_from) VALUES ('tv-audio', 'audio', 1);`);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const run = () =>
    runVideoFinalize(db, { videoDir, audioDir, now: NOW, keepSeconds: 60, overlapSeconds: 180 });

test('a 3 minute h264+aac .ts becomes a ~60 s faststart .mp4 with row, audio and no .ts', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    gen(path.join(dir, `tv-${STAMP}.ts`), 180, ['-f', 'mpegts']);
    fs.writeFileSync(path.join(dir, 'tv-2026-10-23-11.mkv'), 'next hour exists');
    const out = await run();
    const mp4 = path.join(dir, `tv-${STAMP}.mp4`);
    assert.ok(fs.existsSync(mp4), out);
    assert.ok(!fs.existsSync(path.join(dir, `tv-${STAMP}.ts`)));
    const dur = Number(probe(mp4, 'format=duration').format.duration);
    assert.ok(Math.abs(dur - 60) <= 2.5, `duration ${dur}`);
    // faststart: the moov atom sits before mdat
    const head = fs.readFileSync(mp4).subarray(0, 64 * 1024).toString('latin1');
    assert.ok(head.indexOf('moov') !== -1 && head.indexOf('moov') < (head.indexOf('mdat') === -1 ? Infinity : head.indexOf('mdat')));
    const r = db.prepare("SELECT * FROM recordings WHERE stream_folder='tv'").get();
    assert.strictEqual(r.file_path, `tv/tv-${STAMP}.mp4`);
    assert.strictEqual(r.width, 320);
    assert.strictEqual(r.height, 180);
    assert.strictEqual(r.video_codec, 'h264');
    assert.ok(r.av_offset_ms >= 0);
    assert.ok(Math.abs(r.duration_seconds - dur) < 0.01);
    assert.strictEqual(r.size_bytes, fs.statSync(mp4).size);
    assert.ok(fs.existsSync(path.join(audioDir, 'tv-audio', `tv-audio-${STAMP}.aac`)));
    assert.strictEqual(db.prepare("SELECT video_container FROM streams WHERE id=1").get().video_container, 'mp4');
});

test('an .mkv keeps its source stream tags through the cut and two parts are joined', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    fs.rmSync(path.join(audioDir, 'tv-audio'), { recursive: true, force: true });
    const stamp = '2026-10-23-09';
    gen(path.join(dir, `tv-${stamp}.mkv`), 40, ['-metadata:s:a:0', 'language=dut', '-metadata:s:v:0', 'comment=src']);
    gen(path.join(dir, `tv-${stamp}.part2.mkv`), 40, ['-metadata:s:a:0', 'language=dut', '-metadata:s:v:0', 'comment=src']);
    const out = await run();
    const f = path.join(dir, `tv-${stamp}.mkv`);
    assert.ok(!fs.existsSync(path.join(dir, `tv-${stamp}.part2.mkv`)), out);
    const dur = Number(probe(f, 'format=duration').format.duration);
    assert.ok(Math.abs(dur - 60) <= 2.5, `duration ${dur}`);
    const tags = probe(f, 'stream=codec_type:stream_tags').streams;
    assert.ok(tags.some((s) => s.codec_type === 'audio' && s.tags && s.tags.language === 'dut'));
    assert.ok(tags.some((s) => s.codec_type === 'video' && s.tags && (s.tags.COMMENT || s.tags.comment) === 'src'));
    assert.strictEqual(db.prepare("SELECT segment_count FROM recordings WHERE hour='09'").get().segment_count, 1);
    assert.ok(fs.readdirSync(dir).every((n) => !n.startsWith('.trim-tmp-')));
});

// ---- MP4 (fragmented recorder output -> one regular faststart .mp4) ----
const { needsIndex } = require('../handlers/mp4-layout');
const { spawn } = require('node:child_process');
// The recorder's exact output options for h264 + aac (src/recorder/video-options.js).
const FRAG_OPTS = [
    '-map', '0', '-c', 'copy', '-map_metadata', '0', '-fflags', '+bitexact', '-bsf:a', 'aac_adtstoasc',
    '-movflags', '+frag_keyframe+empty_moov+delay_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4',
];
const TS_ARGS = (seconds, extra = []) => [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc=size=320x180:rate=25:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', ...extra,
    '-f', 'mpegts',
];
/** HLS-like MPEG-TS (ADTS aac). `jump` seconds: a second segment whose timestamps leap forward (discontinuity). */
function genTs(out, seconds, jump = null) {
    if (jump === null) {
        execFileSync('ffmpeg', [...TS_ARGS(seconds), out]);
        return;
    }
    const first = Math.floor(seconds * 0.6);
    execFileSync('ffmpeg', [...TS_ARGS(first), `${out}.a`]);
    execFileSync('ffmpeg', [...TS_ARGS(seconds - first, ['-output_ts_offset', String(jump)]), `${out}.b`]);
    fs.writeFileSync(out, Buffer.concat([fs.readFileSync(`${out}.a`), fs.readFileSync(`${out}.b`)]));
    fs.rmSync(`${out}.a`);
    fs.rmSync(`${out}.b`);
}
/** Record `src` into a fragmented mp4 like the recorder does. killAfterMs: real-time input, SIGKILL mid-write. */
function recordFrag(src, out, killAfterMs = null) {
    if (killAfterMs === null) {
        execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', src, ...FRAG_OPTS, out]);
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const p = spawn('ffmpeg', ['-y', '-v', 'error', '-re', '-i', src, ...FRAG_OPTS, out], { stdio: 'ignore' });
        p.on('exit', () => resolve());
        setTimeout(() => p.kill('SIGKILL'), killAfterMs);
    });
}
const decodeErrors = (f) => spawnSync('ffmpeg', ['-v', 'error', '-i', f, '-f', 'null', '-']).stderr.toString().trim();
function packetTimes(f, sel) {
    const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_entries', 'packet=dts_time', '-of', 'csv=p=0', f]).toString();
    return out.split('\n').filter(Boolean).map(Number);
}
function assertMonotonic(f, label) {
    for (const sel of ['v:0', 'a:0']) {
        const t = packetTimes(f, sel);
        assert.ok(t.length > 10, `${label} ${sel}: packets`);
        for (let i = 1; i < t.length; i++) {
            assert.ok(t[i] > t[i - 1], `${label} ${sel}: dts not strictly increasing at ${i} (${t[i - 1]} -> ${t[i]})`);
        }
    }
}
function assertSync(f, label) {
    const s = probe(f, 'stream=codec_type,start_time,duration').streams;
    const v = s.find((x) => x.codec_type === 'video');
    const a = s.find((x) => x.codec_type === 'audio');
    assert.ok(Math.abs(Number(v.start_time) - Number(a.start_time)) < 0.2, `${label}: start ${v.start_time} vs ${a.start_time}`);
    // Matroska has no per-stream duration: compare the last packet times instead.
    const vEnd = packetTimes(f, 'v:0').pop();
    const aEnd = packetTimes(f, 'a:0').pop();
    assert.ok(Math.abs(vEnd - aEnd) < 0.5, `${label}: last packet ${vEnd} vs ${aEnd}`);
}
function assertRegularMp4(f, label) {
    assert.strictEqual(needsIndex(f), false, `${label}: still fragmented`);
    const boxes = [];
    const buf = fs.readFileSync(f);
    for (let p = 0; p + 8 <= buf.length; ) {
        boxes.push(buf.toString('latin1', p + 4, p + 8));
        const size = buf.readUInt32BE(p);
        p += size === 1 ? Number(buf.readBigUInt64BE(p + 8)) : size || buf.length;
    }
    assert.ok(boxes.filter((b) => b === 'moov').length === 1 && boxes.includes('mdat'), `${label}: boxes ${boxes}`);
    assert.ok(!boxes.includes('moof'), `${label}: has moof`);
    assert.strictEqual(decodeErrors(f), '', `${label}: decode errors`);
}
const dummyNext = (dir, hour) => fs.writeFileSync(path.join(dir, `tv-2026-10-23-${hour}.mkv`), 'next hour exists');
const duration = (f) => Number(probe(f, 'format=duration').format.duration);
/** Real length of a raw .aac: its header has none, and ffprobe only estimates one from the bitrate (0.6 s off in a minute). */
function aacDuration(f) {
    const s = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_packets', '-show_entries', 'stream=nb_read_packets,sample_rate', '-of', 'json', f]).toString()).streams[0];
    return (Number(s.nb_read_packets) * 1024) / Number(s.sample_rate);
}

test('needsIndex tells a fragmented recorder mp4 from a faststart one', { skip }, () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'frag-'));
    genTs(path.join(dir, 's.ts'), 6);
    recordFrag(path.join(dir, 's.ts'), path.join(dir, 'frag.mp4'));
    assert.strictEqual(needsIndex(path.join(dir, 'frag.mp4')), true);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', path.join(dir, 'frag.mp4'), '-c', 'copy', '-movflags', '+faststart', path.join(dir, 'fast.mp4')]);
    assert.strictEqual(needsIndex(path.join(dir, 'fast.mp4')), false);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', path.join(dir, 'frag.mp4'), '-c', 'copy', path.join(dir, 'tail.mp4')]);
    assert.strictEqual(needsIndex(path.join(dir, 'tail.mp4')), false, 'moov after mdat');
});

test('a 63 s fragmented .mp4 with a timestamp jump is trimmed to ~60 s and becomes one faststart .mp4', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    const stamp = '2026-10-23-01';
    dummyNext(dir, '02');
    const src = path.join(tmp, 'disc.ts');
    genTs(src, 63, 100); // 38 s, then a 100 s leap in the timestamps
    recordFrag(src, path.join(dir, `tv-${stamp}.mp4`));
    assert.strictEqual(needsIndex(path.join(dir, `tv-${stamp}.mp4`)), true);
    const srcDur = duration(path.join(dir, `tv-${stamp}.mp4`));
    assert.ok(Math.abs(srcDur - 63) < 1.5, `the recorder-side remux closes the jump: ${srcDur}`);
    const out = await run();
    const f = path.join(dir, `tv-${stamp}.mp4`);
    assert.ok(fs.existsSync(f), out);
    assert.match(out, /Trimmed tv-2026-10-23-01\.mp4 to 60s/);
    assert.ok(Math.abs(duration(f) - 60) <= 2.5, `duration ${duration(f)}`);
    assertRegularMp4(f, 'trimmed');
    assertMonotonic(f, 'trimmed');
    assertSync(f, 'trimmed');
    assert.ok(fs.readdirSync(dir).every((n) => !n.startsWith('.trim-tmp-')));
    const r = db.prepare("SELECT * FROM recordings WHERE hour='01'").get();
    assert.strictEqual(r.file_path, `tv/tv-${stamp}.mp4`);
    assert.strictEqual(r.size_bytes, fs.statSync(f).size);
    assert.ok(r.av_offset_ms >= 0 && r.av_offset_ms < 200);
    // Audio companion: stream copy of the aac track, aligned with the video, decodes clean.
    const aac = path.join(audioDir, 'tv-audio', `tv-audio-${stamp}.aac`);
    assert.ok(fs.existsSync(aac), out);
    assert.strictEqual(decodeErrors(aac), '');
    assert.ok(Math.abs(aacDuration(aac) - duration(f)) < 0.6, `audio ${aacDuration(aac)} vs video ${duration(f)}`);
    // A second run leaves the finished file alone (idempotent).
    const before = fs.statSync(f);
    const again = await run();
    assert.match(again, /unchanged/);
    assert.strictEqual(fs.statSync(f).mtimeMs, before.mtimeMs);
});

test('a SIGKILLed fragmented part plus .part2.mp4 are joined into one faststart .mp4', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    const stamp = '2026-10-23-03';
    dummyNext(dir, '04');
    const s1 = path.join(tmp, 'p1.ts');
    const s2 = path.join(tmp, 'p2.ts');
    genTs(s1, 20);
    genTs(s2, 10);
    const p1 = path.join(dir, `tv-${stamp}.mp4`);
    const p2 = path.join(dir, `tv-${stamp}.part2.mp4`);
    await recordFrag(s1, p1, 5000);
    recordFrag(s2, p2);
    const d1 = duration(p1);
    const d2 = duration(p2);
    assert.ok(d1 > 1 && d1 < 19, `killed part is readable: ${d1}`);
    const out = await run();
    const f = path.join(dir, `tv-${stamp}.mp4`);
    assert.ok(fs.existsSync(f), out);
    assert.ok(!fs.existsSync(p2));
    assert.ok(Math.abs(duration(f) - (d1 + d2)) < 1, `joined ${duration(f)} vs ${d1}+${d2}`);
    assertRegularMp4(f, 'joined');
    assertMonotonic(f, 'joined');
    assertSync(f, 'joined');
    assert.strictEqual(db.prepare("SELECT segment_count FROM recordings WHERE hour='03'").get().segment_count, 1);
    assert.strictEqual(decodeErrors(path.join(audioDir, 'tv-audio', `tv-audio-${stamp}.aac`)), '');
});

test('parts after one that stops inside a video frame are joined too', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    const stamp = '2026-10-22-12';
    fs.writeFileSync(path.join(dir, 'tv-2026-10-22-13.mkv'), 'next hour exists');
    const s = path.join(tmp, 'half.ts');
    genTs(s, 10);
    const part = (n) => path.join(dir, `tv-${stamp}${n === 1 ? '' : `.part${n}`}.mp4`);
    for (const n of [1, 2, 3]) {
        recordFrag(s, part(n));
    }
    // A power cut or reboot: part 2 ends halfway the key frame of its last fragment.
    const whole = fs.readFileSync(part(2));
    const mdat = whole.indexOf('mdat', whole.lastIndexOf('moof'));
    fs.writeFileSync(part(2), whole.subarray(0, mdat + 504));
    const expected = duration(part(1)) + duration(part(2)) + duration(part(3));
    const out = await run();
    assert.ok(!fs.existsSync(part(2)) && !fs.existsSync(part(3)), out);
    assert.ok(Math.abs(duration(part(1)) - expected) < 1.5, `joined ${duration(part(1))} vs ${expected}`);
    assertRegularMp4(part(1), 'half frame');
    assertMonotonic(part(1), 'half frame');
    assertSync(part(1), 'half frame');
});

test('an hour that mixes an .mkv part with a .part2.mp4 becomes one .mkv', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    const stamp = '2026-10-23-05';
    dummyNext(dir, '06');
    const s = path.join(tmp, 'mix.ts');
    genTs(s, 10);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', s, '-map', '0', '-c', 'copy', path.join(dir, `tv-${stamp}.mkv`)]);
    recordFrag(s, path.join(dir, `tv-${stamp}.part2.mp4`));
    const out = await run();
    assert.ok(fs.existsSync(path.join(dir, `tv-${stamp}.mkv`)), out);
    assert.ok(!fs.existsSync(path.join(dir, `tv-${stamp}.part2.mp4`)));
    assert.ok(!fs.existsSync(path.join(dir, `tv-${stamp}.mp4`)));
    assert.ok(Math.abs(duration(path.join(dir, `tv-${stamp}.mkv`)) - 20) < 1.5);
    assert.strictEqual(decodeErrors(path.join(dir, `tv-${stamp}.mkv`)), '');
    assertMonotonic(path.join(dir, `tv-${stamp}.mkv`), 'mixed');
    assertSync(path.join(dir, `tv-${stamp}.mkv`), 'mixed');
});

test('an old single .mkv hour is left untouched', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    const stamp = '2026-10-23-07';
    dummyNext(dir, '08');
    const f = path.join(dir, `tv-${stamp}.mkv`);
    genTs(path.join(tmp, 'old.ts'), 8);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', path.join(tmp, 'old.ts'), '-map', '0', '-c', 'copy', f]);
    const bytes = fs.readFileSync(f);
    const out = await run();
    assert.ok(fs.readFileSync(f).equals(bytes), out);
    assert.ok(!fs.existsSync(path.join(dir, `tv-${stamp}.mp4`)));
});

test('mp4 keeps the source stream language tag and adds no format encoder tag', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    // A closed slot of the previous day, with its next hour present (no keep-full fallback).
    const day = '2026-10-22-09';
    fs.writeFileSync(path.join(dir, 'tv-2026-10-22-10.mkv'), 'next hour exists');
    genTs(path.join(tmp, 'tag.ts'), 8, null);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', path.join(tmp, 'tag.ts'), '-map', '0', '-c', 'copy', '-fflags', '+bitexact', '-metadata:s:a:0', 'language=nld', '-bsf:a', 'aac_adtstoasc', '-movflags', '+frag_keyframe+empty_moov+delay_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4', path.join(dir, `tv-${day}.mp4`)]);
    await run();
    const f = path.join(dir, `tv-${day}.mp4`);
    const info = probe(f, 'format_tags:stream=codec_type:stream_tags');
    assert.ok(info.streams.some((s) => s.codec_type === 'audio' && s.tags && s.tags.language === 'nld'));
    assert.strictEqual(info.format.tags && info.format.tags.encoder, undefined);
    assertRegularMp4(f, 'tags');
});

test('ffmpeg killed halfway leaves every original untouched and the next run finishes the hour', { skip }, async () => {
    const dir = path.join(videoDir, 'tv');
    for (const n of fs.readdirSync(dir)) fs.rmSync(path.join(dir, n), { force: true });
    const frag = ['-movflags', '+frag_keyframe+empty_moov+delay_moov+default_base_moof'];
    const src = path.join(dir, `tv-${STAMP}.mp4`);
    const part = path.join(dir, `tv-${STAMP}.part2.mp4`);
    gen(src, 40, frag);
    gen(part, 30, frag);
    fs.writeFileSync(path.join(dir, 'tv-2026-10-23-11.mkv'), 'next hour exists');
    const before = [fs.readFileSync(src), fs.readFileSync(part)];
    let killed = 0;
    // -re slows the real ffmpeg down, so that it is writing when it is killed.
    const execFileAsync = (bin, args) =>
        new Promise((resolve, reject) => {
            const slow = bin === 'ffmpeg' ? ['-re', ...args] : args;
            const child = execFile(bin, slow, { encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
            if (bin === 'ffmpeg') {
                setTimeout(() => { killed += 1; child.kill('SIGKILL'); }, 1500);
            }
        });
    const out = await runVideoFinalize(db, { videoDir, audioDir, now: NOW, keepSeconds: 60, overlapSeconds: 180, execFileAsync });
    assert.strictEqual(killed, 2, 'one-pass write and its fallback were both killed');
    assert.match(out, /Error finalising/);
    assert.ok(fs.readFileSync(src).equals(before[0]));
    assert.ok(fs.readFileSync(part).equals(before[1]));
    // A worker that is killed itself leaves its temp file behind.
    fs.writeFileSync(path.join(dir, `.trim-tmp-tv-${STAMP}.mp4`), before[0].subarray(0, 5000));
    const again = await run();
    assert.match(again, /1 finalised \(1 trimmed\)/);
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.includes(STAMP)), [`tv-${STAMP}.mp4`]);
    const dur = Number(probe(src, 'format=duration').format.duration);
    assert.ok(Math.abs(dur - 60) <= 2.5, `duration ${dur}`);
});

// ---- Indexing in place (mp4-index.js) ----
const { indexInPlace } = require('../handlers/mp4-index');
const packets = (f) =>
    execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'packet=codec_type,pts_time,dts_time,duration_time,size,flags', '-of', 'csv=p=0', f])
        .toString().split('\n').filter(Boolean).sort().join('\n');
const byFfmpeg = (src, out, cut) =>
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', src, '-map', '0', '-c', 'copy', ...(cut ? ['-t', String(cut)] : []), '-avoid_negative_ts', 'make_zero', out]);
/** A 20 s source with B-frames and a recording of it. */
function indexFixture(name) {
    const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
    const ts = path.join(dir, 's.ts');
    execFileSync('ffmpeg', [...TS_ARGS(20, ['-preset', 'veryfast', '-bf', '2']), ts]);
    const frag = path.join(dir, 'frag.mp4');
    recordFrag(ts, frag);
    return { dir, frag, copy: (n) => (fs.copyFileSync(frag, path.join(dir, n)), path.join(dir, n)) };
}

/** The same packets (size, key flag, timing) apart from one shift of the whole file: make_zero moves a B-frame file by the reorder delay. */
function assertSamePackets(a, b, label) {
    const list = (f) =>
        ['v:0', 'a:0'].map((sel) =>
            JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_entries', 'packet=pts_time,dts_time,size,flags', '-of', 'json', f], { maxBuffer: 1 << 26 })).packets
        );
    const [la, lb] = [list(a), list(b)];
    const shift = Number(lb[0][0].dts_time) - Number(la[0][0].dts_time);
    la.forEach((track, t) => {
        assert.ok(track.length > 10);
        assert.strictEqual(track.length, lb[t].length, `${label}: packet count of track ${t}`);
        track.forEach((p, i) => {
            const q = lb[t][i];
            assert.deepStrictEqual([p.size, p.flags], [q.size, q.flags], `${label}: track ${t} packet ${i}`);
            for (const k of ['pts_time', 'dts_time']) {
                assert.ok(Math.abs(Number(p[k]) + shift - Number(q[k])) < 0.0015, `${label}: track ${t} packet ${i} ${k} ${p[k]} vs ${q[k]}`);
            }
        });
    });
}

test('indexing in place gives the same packets as an ffmpeg remux, with and without a cut', { skip }, async () => {
    const { dir, frag, copy } = indexFixture('idx');
    for (const cut of [null, 12.5]) {
        const f = copy(`a${cut}.mp4`);
        const ref = path.join(dir, `b${cut}.mp4`);
        await indexInPlace(f, { keepSeconds: cut });
        byFfmpeg(frag, ref, cut);
        assertSamePackets(f, ref, `cut ${cut}`);
        assertRegularMp4(f, `cut ${cut}`);
        assert.ok(Math.abs(duration(f) - duration(ref)) < 0.1);
    }
});

test('the media bytes stay where they are and undo brings back the fragmented file', { skip }, async () => {
    const { frag, copy } = indexFixture('undo');
    const before = fs.readFileSync(frag);
    const f = copy('a.mp4');
    const { undo } = await indexInPlace(f);
    const after = fs.readFileSync(f);
    const moov = before.indexOf('moov') - 4;
    const firstMoof = before.indexOf('moof') - 4;
    assert.ok(after.subarray(0, moov).equals(before.subarray(0, moov)));
    const lastMoof = before.lastIndexOf('moof') - 4;
    assert.ok(after.subarray(firstMoof, lastMoof).equals(before.subarray(firstMoof, lastMoof)));
    await undo();
    const undone = fs.readFileSync(f);
    assert.ok(undone.equals(before.subarray(0, undone.length)));
    assert.strictEqual(packets(f), packets(frag));
});

test('a stop at any step leaves a readable recording that the next run finishes', { skip }, async () => {
    const { frag, copy } = indexFixture('stop');
    const ref = copy('ref.mp4');
    await indexInPlace(ref, { keepSeconds: 12.5 });
    const done = fs.readFileSync(ref);
    // Steps 1 and 2 of the job: overlap dropped, then (part of) the new moov appended.
    const h = copy('head.mp4');
    const { undo } = await indexInPlace(h, { keepSeconds: 12.5 });
    await undo();
    const cutOff = fs.readFileSync(h);
    const moov = done.subarray(cutOff.length);
    for (const written of [0, 5, 100, Math.floor(moov.length / 2), moov.length]) {
        const f = path.join(path.dirname(frag), `stop${written}.mp4`);
        fs.writeFileSync(f, Buffer.concat([cutOff, moov.subarray(0, written)]));
        assert.strictEqual(needsIndex(f), true, `${written}: still to do`);
        assert.ok(duration(f) >= 12.5, `${written}: readable, ${duration(f)}`);
        await indexInPlace(f, { keepSeconds: 12.5 });
        assert.ok(fs.readFileSync(f).equals(done), `${written}: same result as an unbroken run`);
    }
});

test('a recording that stops inside a fragment is refused untouched, and the job remuxes it', { skip }, async () => {
    const { frag } = indexFixture('kill');
    const stamp = '2026-10-22-20';
    const f = path.join(videoDir, 'tv', `tv-${stamp}.mp4`);
    const whole = fs.readFileSync(frag);
    const broken = whole.subarray(0, whole.lastIndexOf('moof') + 900);
    fs.writeFileSync(f, broken);
    await assert.rejects(indexInPlace(f), /incomplete/);
    assert.ok(fs.readFileSync(f).equals(broken));
    const out = await run();
    assert.match(out, new RegExp(`tv-${stamp}.mp4: remuxing instead of indexing in place`));
    // The frame that was being written when the recording stopped may be damaged, as before.
    assert.strictEqual(needsIndex(f), false);
    assert.ok(duration(f) > 17, `duration ${duration(f)}`);
});

test('too short an index is refused before the file changes', { skip }, async () => {
    const { frag, copy } = indexFixture('short');
    const f = copy('a.mp4');
    await assert.rejects(indexInPlace(f, { minSeconds: 25 }), /expected at least 25s/);
    assert.ok(fs.readFileSync(f).equals(fs.readFileSync(frag)));
});

test('a result that does not verify is undone and remuxed', { skip }, async () => {
    const { frag } = indexFixture('verify');
    const stamp = '2026-10-22-21';
    const f = path.join(videoDir, 'tv', `tv-${stamp}.mp4`);
    fs.copyFileSync(frag, f);
    const { execFileAsync } = require('../handlers/async-exec');
    let probes = 0;
    const flaky = async (bin, args) => {
        // The second probe of this file is the check of the indexed result.
        if (bin === 'ffprobe' && args.at(-1) === f && ++probes === 2) {
            throw new Error('probe says no');
        }
        return execFileAsync(bin, args);
    };
    const out = await runVideoFinalize(db, { videoDir, audioDir, now: NOW, keepSeconds: 60, overlapSeconds: 180, execFileAsync: flaky });
    assert.match(out, /remuxing instead of indexing in place \(probe says no\)/);
    assertRegularMp4(f, 'remuxed');
    assert.strictEqual(packets(f), (byFfmpeg(frag, `${frag}.ref.mp4`), packets(`${frag}.ref.mp4`)));
});
