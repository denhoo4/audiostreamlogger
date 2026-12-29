const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { runVideoFinalize } = require('../handlers/videofinalize');

const DDL = `
CREATE TABLE streams (
  id INTEGER PRIMARY KEY AUTOINCREMENT, folder TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'audio', derived_from INTEGER, video_container TEXT);
CREATE TABLE recordings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_folder TEXT NOT NULL, date TEXT NOT NULL, hour TEXT NOT NULL,
  file_path TEXT NOT NULL, status TEXT NOT NULL, duration_seconds REAL, size_bytes INTEGER,
  segment_count INTEGER NOT NULL DEFAULT 1, width INTEGER, height INTEGER, video_codec TEXT, av_offset_ms INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (stream_folder, date, hour));
`;
const STAMP = '2026-10-23-10';
const NOW = new Date(2026, 9, 23, 12, 0, 0); // hour 10 closed (11:00 + 3 min + 60 s)
let tmp, videoDir, audioDir, db, calls;

beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asl-vfin-'));
    videoDir = path.join(tmp, 'video');
    audioDir = path.join(tmp, 'audio');
    fs.mkdirSync(path.join(videoDir, 'tv'), { recursive: true });
    db = new DatabaseSync(':memory:');
    db.exec(DDL);
    db.prepare("INSERT INTO streams (folder, kind) VALUES ('tv', 'video')").run();
    db.prepare("INSERT INTO streams (folder, kind, derived_from) VALUES ('tv-audio', 'audio', 1)").run();
    calls = [];
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

// a file of the next hour: the trim is then not skipped by the keep-63 fallback
const putNext = () => put('tv-2026-10-23-11.mkv');

function put(name, content = 'x') {
    const p = path.join(videoDir, 'tv', name);
    fs.writeFileSync(p, content);
    return p;
}

// Fake ffprobe/ffmpeg. probes: basename -> {duration, vcodec, w, h, acodec, aStart, vStart}
function makeExec(probes, { failFfmpeg = false } = {}) {
    return async (bin, args) => {
        calls.push({ bin, args });
        if (bin === 'ffmpeg') {
            if (failFfmpeg) {
                throw new Error('boom');
            }
            const out = args[args.length - 1];
            fs.writeFileSync(out, 'final');
            const inIdx = args.indexOf('-i');
            // the output takes over the probe description of the (first) input
            const src = path.basename(args[inIdx + 1]);
            const list = src.startsWith('.trim-tmp-list') ? null : probes[src];
            const first = { ...(list || Object.values(probes)[0]) };
            // concat: the output is as long as all listed parts together
            if (src.startsWith('.trim-tmp-list')) {
                const names = [...fs.readFileSync(args[inIdx + 1], 'utf8').matchAll(/file '(.+)'/g)].map((m) => path.basename(m[1]));
                first.duration = names.reduce((t, n) => t + probes[n].duration, 0);
            }
            const desc = { ...first, duration: args.includes('-t') ? Number(args[args.indexOf('-t') + 1]) : first.duration };
            probes[path.basename(out)] = desc;
            probes[path.basename(out).replace(/^\.trim-tmp-/, '')] = desc;
            return '';
        }
        const file = path.basename(args[args.length - 1]);
        const p = probes[file];
        if (!p) {
            throw new Error(`no such file ${file}`);
        }
        if (args.join(' ').includes('format=duration')) {
            return JSON.stringify({
                streams: [
                    { codec_type: 'video', codec_name: p.vcodec, width: p.w, height: p.h },
                    { codec_type: 'audio', codec_name: p.acodec },
                ],
                format: p.duration === null ? {} : { duration: String(p.duration) },
            });
        }
        return JSON.stringify({
            streams: [
                { codec_type: 'video', start_time: String(p.vStart ?? 0) },
                { codec_type: 'audio', start_time: String(p.aStart ?? 0) },
            ],
        });
    };
}
const P = (over = {}) => ({ duration: 3780, vcodec: 'h264', w: 1920, h: 1080, acodec: 'aac', aStart: 0, vStart: 0.08, ...over });
const run = (execFileAsync, over = {}) =>
    runVideoFinalize(db, { videoDir, audioDir, now: NOW, keepSeconds: 3600, overlapSeconds: 180, execFileAsync, ...over });
const listing = () => fs.readdirSync(path.join(videoDir, 'tv')).filter((n) => !n.includes('-11.')).sort();
const row = () => db.prepare('SELECT * FROM recordings').get();

test('trims a 63 minute mkv to 60 minutes, updates the row and extracts the missing audio', async () => {
    putNext();
    put(`tv-${STAMP}.mkv`);
    const out = await run(makeExec({ [`tv-${STAMP}.mkv`]: P() }));
    const ff = calls.filter((c) => c.bin === 'ffmpeg');
    assert.strictEqual(ff.length, 2); // trim + audio extraction
    assert.deepStrictEqual(ff[0].args.slice(ff[0].args.indexOf('-t'), ff[0].args.indexOf('-t') + 2), ['-t', '3600']);
    assert.ok(!ff[0].args.includes('-movflags'));
    assert.ok(ff[1].args.includes('-vn'));
    const r = row();
    assert.strictEqual(r.file_path, `tv/tv-${STAMP}.mkv`);
    assert.strictEqual(r.duration_seconds, 3600);
    assert.strictEqual(r.width, 1920);
    assert.strictEqual(r.video_codec, 'h264');
    assert.strictEqual(r.av_offset_ms, 0);
    assert.strictEqual(r.size_bytes, 5);
    assert.strictEqual(db.prepare("SELECT video_container FROM streams WHERE folder='tv'").get().video_container, 'mkv');
    assert.ok(fs.existsSync(path.join(audioDir, 'tv-audio', `tv-audio-${STAMP}.aac`)));
    assert.deepStrictEqual(listing(), [`tv-${STAMP}.mkv`]);
    assert.match(out, /1 finalised \(1 trimmed\)/);
});

test('an open hour is not touched', async () => {
    put(`tv-${STAMP}.mkv`);
    const out = await run(makeExec({ [`tv-${STAMP}.mkv`]: P() }), { now: new Date(2026, 9, 23, 11, 2, 0) });
    assert.strictEqual(calls.length, 0);
    assert.match(out, /0 finalised/);
});

test('a legacy .ts with h264+aac becomes .mp4 with faststart and the .ts is removed', async () => {
    putNext();
    put(`tv-${STAMP}.ts`);
    await run(makeExec({ [`tv-${STAMP}.ts`]: P({ duration: 180 }) }), { keepSeconds: 60 });
    const trim = calls.find((c) => c.bin === 'ffmpeg');
    assert.ok(Number(trim.args[trim.args.indexOf('-moov_size') + 1]) >= 1000000);
    assert.ok(!trim.args.includes('-movflags'));
    assert.deepStrictEqual(listing(), [`tv-${STAMP}.mp4`]);
    assert.strictEqual(row().file_path, `tv/tv-${STAMP}.mp4`);
    assert.strictEqual(row().duration_seconds, 60);
    assert.strictEqual(db.prepare("SELECT video_container FROM streams WHERE folder='tv'").get().video_container, 'mp4');
});

test('keep-63 fallback: next hour without file keeps the full recording, with file trims', async () => {
    put(`tv-${STAMP}.mkv`);
    await run(makeExec({ [`tv-${STAMP}.mkv`]: P() }));
    // no next-hour file: no cut at all, the row keeps 63 minutes
    assert.strictEqual(row().duration_seconds, 3780);
    assert.ok(!calls.some((c) => c.bin === 'ffmpeg' && c.args.includes('-t')));
});

test('next hour present: the 63 minutes are cut back to 60', async () => {
    put(`tv-${STAMP}.mkv`);
    put('tv-2026-10-23-11.mkv');
    await run(makeExec({ [`tv-${STAMP}.mkv`]: P(), 'tv-2026-10-23-11.mkv': P({ duration: 3600 }) }));
    assert.strictEqual(db.prepare("SELECT duration_seconds FROM recordings WHERE hour='10'").get().duration_seconds, 3600);
});

test('mismatching parts are left untouched and reported', async () => {
    put(`tv-${STAMP}.mkv`);
    put(`tv-${STAMP}.part2.mkv`);
    const out = await run(makeExec({ [`tv-${STAMP}.mkv`]: P(), [`tv-${STAMP}.part2.mkv`]: P({ w: 1280, h: 720 }) }));
    assert.deepStrictEqual(listing(), [`tv-${STAMP}.mkv`, `tv-${STAMP}.part2.mkv`]);
    assert.ok(!calls.some((c) => c.bin === 'ffmpeg'));
    assert.match(out, /1 left unmerged/);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM recordings').get().n, 0);
});

test('matching parts are concatenated and cut in one pass, parts removed', async () => {
    putNext();
    put(`tv-${STAMP}.mkv`);
    put(`tv-${STAMP}.part2.mkv`);
    await run(makeExec({ [`tv-${STAMP}.mkv`]: P({ duration: 2000 }), [`tv-${STAMP}.part2.mkv`]: P({ duration: 1780 }) }), {
        keepSeconds: 3000,
    });
    const concat = calls.find((c) => c.bin === 'ffmpeg');
    assert.ok(concat.args.includes('concat'));
    assert.strictEqual(concat.args[concat.args.indexOf('-t') + 1], '3000');
    assert.ok(listing().every((n) => !n.includes('part2') && !n.startsWith('.')));
    assert.strictEqual(row().segment_count, 1);
});

test('an unchanged measured final file is skipped without ffmpeg/ffprobe', async () => {
    put(`tv-${STAMP}.mkv`, 'abcde');
    db.prepare(
        "INSERT INTO recordings (stream_folder,date,hour,file_path,status,duration_seconds,size_bytes,av_offset_ms) VALUES ('tv','2026-10-23','10','x','complete',3600,5,0)"
    ).run();
    fs.mkdirSync(path.join(audioDir, 'tv-audio'), { recursive: true });
    fs.writeFileSync(path.join(audioDir, 'tv-audio', `tv-audio-${STAMP}.aac`), 'a');
    const out = await run(makeExec({}));
    assert.strictEqual(calls.length, 0);
    assert.match(out, /1 unchanged/);
});

test('crash recovery: a verified final next to a leftover .ts removes the .ts', async () => {
    put(`tv-${STAMP}.mp4`);
    put(`tv-${STAMP}.ts`);
    await run(makeExec({ [`tv-${STAMP}.mp4`]: P({ duration: 3600 }), [`tv-${STAMP}.ts`]: P() }));
    assert.deepStrictEqual(listing(), [`tv-${STAMP}.mp4`]);
    assert.strictEqual(row().file_path, `tv/tv-${STAMP}.mp4`);
});

test('an ffmpeg failure keeps the original, removes the temp file and does not throw', async () => {
    putNext();
    put(`tv-${STAMP}.mkv`);
    const out = await run(makeExec({ [`tv-${STAMP}.mkv`]: P() }, { failFfmpeg: true }));
    assert.deepStrictEqual(listing(), [`tv-${STAMP}.mkv`]);
    assert.match(out, /1 error/);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM recordings').get().n, 0);
});

test('an unreadable source is reported and nothing is deleted', async () => {
    put(`tv-${STAMP}.mkv`);
    const out = await run(makeExec({}));
    assert.ok(fs.existsSync(path.join(videoDir, 'tv', `tv-${STAMP}.mkv`)));
    assert.match(out, /not a valid video/);
});

test('schema without kind column and missing video folder are tolerated', async () => {
    fs.rmSync(path.join(videoDir, 'tv'), { recursive: true });
    assert.match(await run(makeExec({})), /0 finalised/);
    const old = new DatabaseSync(':memory:');
    old.exec('CREATE TABLE streams (id INTEGER PRIMARY KEY, folder TEXT)');
    assert.match(await runVideoFinalize(old, { videoDir, audioDir }), /nothing to do/);
});
test('a stream deleted mid-run: no row, no derived audio dir, no error', async () => {
    putNext();
    put(`tv-${STAMP}.mkv`);
    const inner = makeExec({ [`tv-${STAMP}.mkv`]: P() });
    const exec = async (bin, args) => {
        const out = await inner(bin, args);
        if (bin === 'ffmpeg') {
            // the api deletes the stream (rows + dirs) while ffmpeg is running
            db.prepare('DELETE FROM streams').run();
            fs.rmSync(path.join(videoDir, 'tv'), { recursive: true, force: true });
        }
        return out;
    };
    await run(exec);
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM recordings').get().n, 0);
    assert.ok(!fs.existsSync(path.join(audioDir, 'tv-audio')));
    assert.ok(!fs.existsSync(path.join(videoDir, 'tv')));
});
test('repairDerivedAudio-path: a video stream without folder never creates the audio dir', async () => {
    fs.rmSync(path.join(videoDir, 'tv'), { recursive: true, force: true });
    await run(makeExec({}));
    assert.ok(!fs.existsSync(path.join(audioDir, 'tv-audio')));
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM recordings').get().n, 0);
});

test('a fragmented .mp4 (moov then moof) is remuxed once to a faststart .mp4 even when short', async () => {
    putNext();
    const b = (type, payload) => {
        const x = Buffer.alloc(8 + payload);
        x.writeUInt32BE(8 + payload, 0);
        x.write(type, 4, 'latin1');
        return x;
    };
    put(`tv-${STAMP}.mp4`, Buffer.concat([b('ftyp', 8), b('moov', 20), b('moof', 20), b('mdat', 20)]));
    await run(makeExec({ [`tv-${STAMP}.mp4`]: P({ duration: 1800 }) }));
    const ff = calls.find((c) => c.bin === 'ffmpeg');
    assert.ok(ff, 'remuxed');
    assert.ok(Number(ff.args[ff.args.indexOf('-moov_size') + 1]) >= 1000000);
    assert.ok(!ff.args.includes('-movflags'));
    assert.deepStrictEqual(listing(), [`tv-${STAMP}.mp4`]);
    assert.strictEqual(row().file_path, `tv/tv-${STAMP}.mp4`);
    assert.strictEqual(db.prepare("SELECT video_container FROM streams WHERE folder='tv'").get().video_container, 'mp4');
});
test('.mp4 parts are concatenated into one .mp4 with faststart', async () => {
    putNext();
    put(`tv-${STAMP}.mp4`);
    put(`tv-${STAMP}.part2.mp4`);
    await run(makeExec({ [`tv-${STAMP}.mp4`]: P({ duration: 1000 }), [`tv-${STAMP}.part2.mp4`]: P({ duration: 1000 }) }));
    const concat = calls.find((c) => c.bin === 'ffmpeg');
    assert.ok(concat.args.includes('concat'));
    assert.ok(Number(concat.args[concat.args.indexOf('-moov_size') + 1]) >= 1000000);
    assert.ok(!concat.args.includes('-movflags'));
    assert.deepStrictEqual(listing(), [`tv-${STAMP}.mp4`]);
});
test('an hour with an .mkv part and a .part2.mp4 becomes one .mkv without faststart', async () => {
    putNext();
    put(`tv-${STAMP}.mkv`);
    put(`tv-${STAMP}.part2.mp4`);
    await run(makeExec({ [`tv-${STAMP}.mkv`]: P({ duration: 1000 }), [`tv-${STAMP}.part2.mp4`]: P({ duration: 1000 }) }));
    const ff = calls.filter((c) => c.bin === 'ffmpeg');
    // the .mp4 part is first remuxed to a transient .mkv (concat keeps the first time base), then joined
    assert.match(ff[0].args[ff[0].args.length - 1], /\.trim-tmp-pre1-.*\.mkv$/);
    const concat = ff.find((c) => c.args.includes('concat'));
    assert.ok(!concat.args.includes('-movflags'));
    assert.deepStrictEqual(listing(), [`tv-${STAMP}.mkv`]);
    assert.strictEqual(db.prepare("SELECT video_container FROM streams WHERE folder='tv'").get().video_container, 'mkv');
});
test('an already faststart measured .mp4 is skipped, a fragmented one with the same row is not', async () => {
    const mk = (type, n) => {
        const x = Buffer.alloc(8 + n);
        x.writeUInt32BE(8 + n, 0);
        x.write(type, 4, 'latin1');
        return x;
    };
    const fast = Buffer.concat([mk('ftyp', 8), mk('moov', 20), mk('mdat', 20)]);
    put(`tv-${STAMP}.mp4`, fast);
    db.prepare(
        "INSERT INTO recordings (stream_folder,date,hour,file_path,status,duration_seconds,size_bytes,av_offset_ms) VALUES ('tv','2026-10-23','10','x','complete',3600,?,0)"
    ).run(fast.length);
    fs.mkdirSync(path.join(audioDir, 'tv-audio'), { recursive: true });
    fs.writeFileSync(path.join(audioDir, 'tv-audio', `tv-audio-${STAMP}.aac`), 'a');
    await run(makeExec({}));
    assert.strictEqual(calls.length, 0);
    const frag = Buffer.concat([mk('ftyp', 8), mk('moov', 20), mk('moof', 8), mk('mdat', 12)]);
    put(`tv-${STAMP}.mp4`, frag);
    db.prepare('UPDATE recordings SET size_bytes = ?').run(frag.length);
    await run(makeExec({ [`tv-${STAMP}.mp4`]: P({ duration: 3600 }) }));
    assert.ok(calls.some((c) => c.bin === 'ffmpeg'));
});

test('a failed one-pass .mp4 write falls back to +faststart once', async () => {
    putNext();
    put(`tv-${STAMP}.mp4`);
    const inner = makeExec({ [`tv-${STAMP}.mp4`]: P() });
    const out = await run(async (bin, args) => {
        if (bin === 'ffmpeg' && args.includes('-moov_size')) {
            fs.writeFileSync(args[args.length - 1], 'broken');
            throw new Error('reserved_moov_size is too small');
        }
        return inner(bin, args);
    });
    const ff = calls.filter((c) => c.bin === 'ffmpeg');
    assert.strictEqual(ff[0].args[ff[0].args.indexOf('-movflags') + 1], '+faststart');
    assert.match(out, /1 finalised \(1 trimmed\).* 0 error\(s\)/);
    assert.strictEqual(fs.readFileSync(path.join(videoDir, 'tv', `tv-${STAMP}.mp4`), 'utf8'), 'final');
});

test('a new file that is too short never replaces the original', async () => {
    putNext();
    put(`tv-${STAMP}.mp4`, 'original');
    const inner = makeExec({ [`tv-${STAMP}.mp4`]: P() });
    const out = await run(async (bin, args) => {
        const res = await inner(bin, args);
        const file = path.basename(args[args.length - 1]);
        if (bin === 'ffprobe' && file.startsWith('.trim-tmp-') && args.join(' ').includes('format=duration')) {
            return JSON.stringify({ ...JSON.parse(res), format: { duration: '1200' } });
        }
        return res;
    });
    assert.match(out, /output is 1200s, expected about 3600s/);
    assert.match(out, /1 error\(s\)/);
    assert.deepStrictEqual(listing(), [`tv-${STAMP}.mp4`]);
    assert.strictEqual(fs.readFileSync(path.join(videoDir, 'tv', `tv-${STAMP}.mp4`), 'utf8'), 'original');
});
