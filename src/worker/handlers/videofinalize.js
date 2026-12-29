/**
 * videofinalize job handler (video logger).
 *
 * For every stream with kind='video' and a folder under VIDEO_DIR, each CLOSED
 * hour is brought into its final shape, all by stream copy (no re-encode, source
 * metadata kept):
 *  - several parts (<folder>-<stamp>.partN.<ext>) are joined with the concat
 *    demuxer ONLY when video codec/size and the audio codec of every part
 *    match; otherwise the parts are left untouched and reported. For an .mkv
 *    output an .mp4 part is remuxed to a transient .mkv first (concat keeps
 *    the first file's time base);
 *  - a recording longer than KEEP_MINUTES + 2 s is cut to KEEP_MINUTES, unless
 *    the keep-63 fallback applies (the next hour started but has no file);
 *  - a single fragmented .mp4 of the recorder gets its index (and the cut) in
 *    place: the media bytes are not rewritten (mp4-index.js). Several parts, or a
 *    layout the indexer does not know, are remuxed to a regular .mp4 with the
 *    moov before the mdat (one pass, +faststart as fallback); a legacy .ts becomes
 *    .mp4 when every stream is mp4 compatible, else .mkv. A recorder .mkv (older hours, or the codec
 *    fallback) stays .mkv, and an hour that mixes .mkv with .mp4 parts becomes
 *    one .mkv (mixed history, no mp4 remux of old hours);
 *  - the recordings row gets file_path, duration, size, width, height,
 *    video_codec and av_offset_ms; streams.video_container is updated;
 *  - when the derived audio hour is missing it is extracted from the final video.
 *
 * A remux goes to a `.trim-tmp-*` dotfile that is renamed over the target, so a
 * failure leaves the originals alone. Indexing in place keeps the file readable at
 * every step and is undone when the result does not verify. One bad hour never fails the job.
 */
const fs = require('fs');
const path = require('path');
const { execFileAsync: defaultExec } = require('./async-exec');
const {
    ffmpegVideoFinalizeArgs,
    ffprobeVideoInfoArgs,
    ffprobeStartTimesArgs,
    ffmpegAudioExtractArgs,
    ffmpegConcatArgs,
} = require('./exec-args');
const { parseRecordingParts, isIgnoredEntry, VIDEO_EXTS } = require('../filename-utils');
const { updateVideoRecording, splitStamp, streamFolderExists } = require('../recordings-db');
const { withBusyRetry } = require('../db');
const { AUDIO_DIR, VIDEO_DIR } = require('./paths');
const { parseWindow, isHourClosed, shouldKeepFull, nextStamp } = require('../hour-window');
const { TRIM_TMP_PREFIX } = require('./trim-hour');
const { needsIndex } = require('./mp4-layout');
const { indexInPlace } = require('./mp4-index');

// Cut only above keep + this many seconds (the user accepts a few seconds either way).
const TRIM_TOLERANCE_SECONDS = 2;
// Room reserved for the moov of a finalised .mp4, per second of recording. Measured
// need: about 0.9 KB/s for 50 fps h264 + aac. The unused rest stays as a free box.
const MOOV_BYTES_PER_SECOND = 3000;
const MOOV_MIN_BYTES = 1000000;
// A new file shorter than this share of the expected length never replaces the originals.
const MIN_WRITTEN_RATIO = 0.98;
const MP4_AUDIO_CODECS = new Set(['aac', 'mp3', 'ac3', 'eac3', 'opus']);
const MP4_VIDEO_CODECS = new Set(['h264', 'hevc']);
const AUDIO_COMPANION_EXT = { aac: '.aac', mp3: '.mp3' };
const AUDIO_FILE_EXTS = new Set(['.mp3', '.opus', '.flac', '.aac']);

function num(v) {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
}

/** ffprobe a video file -> { duration, video:{codec,width,height}, audio:[codec], others } (rejects when unreadable). */
async function probeVideo(exec, filePath) {
    const out = await exec('ffprobe', ffprobeVideoInfoArgs(filePath));
    const doc = JSON.parse(out);
    const streams = Array.isArray(doc.streams) ? doc.streams : [];
    const v = streams.find((s) => s.codec_type === 'video');
    if (!v) {
        throw new Error('no video stream');
    }
    return {
        duration: num(doc.format && doc.format.duration),
        video: { codec: v.codec_name, width: v.width ?? null, height: v.height ?? null },
        audio: streams.filter((s) => s.codec_type === 'audio').map((s) => s.codec_name),
        others: streams.filter((s) => s.codec_type !== 'video' && s.codec_type !== 'audio').length,
    };
}

/** audio start minus the earliest start, in ms (>= 0); null without audio or video. */
async function measureAvOffsetMs(exec, filePath) {
    const doc = JSON.parse(await exec('ffprobe', ffprobeStartTimesArgs(filePath)));
    const streams = Array.isArray(doc.streams) ? doc.streams : [];
    const a = streams.find((s) => s.codec_type === 'audio');
    const v = streams.find((s) => s.codec_type === 'video');
    const aStart = a ? num(a.start_time) : null;
    const vStart = v ? num(v.start_time) : null;
    if (aStart === null || vStart === null) {
        return null;
    }
    return Math.round((aStart - Math.min(aStart, vStart)) * 1000);
}

function sameShape(a, b) {
    return (
        a.video.codec === b.video.codec &&
        a.video.width === b.video.width &&
        a.video.height === b.video.height &&
        a.audio.join(',') === b.audio.join(',')
    );
}

function chooseContainer(sources, info) {
    // Recorder output: every source mp4 -> mp4. Any mkv source (old hour, or the
    // deploy-boundary hour .mkv + .part2.mp4) -> mkv, which holds both.
    if (sources.every((s) => s.ext === '.mp4')) {
        return 'mp4';
    }
    const legacyTs = sources.every((s) => s.ext === '.ts');
    const compatible =
        MP4_VIDEO_CODECS.has(info.video.codec) &&
        info.others === 0 &&
        info.audio.every((c) => MP4_AUDIO_CODECS.has(c));
    return legacyTs && compatible ? 'mp4' : 'mkv';
}

function readRows(db, folder) {
    try {
        const rows = db
            .prepare(
                'SELECT date, hour, duration_seconds, size_bytes, av_offset_ms FROM recordings WHERE stream_folder = ?'
            )
            .all(folder);
        return new Map(rows.map((r) => [`${r.date}-${r.hour}`, r]));
    } catch {
        return new Map();
    }
}

/** True when any file of `stamp` (any ext, incl. .partN) exists in the folder. */
function hourHasFile(names, stamp) {
    return names.some((n) => {
        const p = parseRecordingParts(n);
        return p !== null && p.stamp === stamp;
    });
}

/**
 * Run an ffmpeg remux to `tmp`. An .mp4 is written in one pass with a reserved
 * moov, which halves the disk writes of +faststart; when that fails (for example
 * a reservation that is too small) the +faststart variant is tried once.
 */
async function remux(exec, buildArgs, tmp, { container, seconds, cut }) {
    if (container === 'mp4' && seconds) {
        const moovSize = Math.max(MOOV_MIN_BYTES, Math.ceil(seconds * MOOV_BYTES_PER_SECOND));
        try {
            await exec('ffmpeg', buildArgs({ keepSeconds: cut, container, moovSize }));
            return;
        } catch {
            fs.rmSync(tmp, { force: true });
        }
    }
    await exec('ffmpeg', buildArgs({ keepSeconds: cut, container }));
}

/** Rejects unless `file` is readable and about as long as expected (null: any length). */
async function assertComplete(exec, file, expected) {
    const written = await probeVideo(exec, file);
    if (expected !== null && !(written.duration >= minSecondsFor(expected))) {
        throw new Error(`output is ${written.duration}s, expected about ${expected}s`);
    }
}
const minSecondsFor = (expected) => expected * MIN_WRITTEN_RATIO - TRIM_TOLERANCE_SECONDS;

/**
 * Finalise one fragmented .mp4 without rewriting it. Resolves false, with the file
 * as readable as before, when that is not possible: the caller then remuxes.
 */
async function finalizeInPlace(ctx, file, { cut, expected }) {
    let undo = null;
    try {
        const done = await indexInPlace(file, { keepSeconds: cut, minSeconds: expected === null ? 0 : minSecondsFor(expected) });
        undo = done.undo;
        await assertComplete(ctx.exec, file, expected);
        return true;
    } catch (e) {
        if (undo) {
            await undo();
        }
        ctx.log.push(`${path.basename(file)}: remuxing instead of indexing in place (${String(e.message).slice(0, 200)}).`);
        return false;
    }
}

async function finalizeHour(ctx, folder, stamp, files, names) {
    const { exec, now, keepSeconds, overlapSeconds, log, counters, rows, folderPath } = ctx;
    let sources = files;

    // Crash recovery: a final file next to the .ts of the same slot. Verified final wins.
    const ts1 = files.find((f) => f.part === 1 && f.ext === '.ts');
    const fin1 = files.find((f) => f.part === 1 && f.ext !== '.ts');
    if (ts1 && fin1) {
        let ok = false;
        try {
            const info = await probeVideo(exec, path.join(folderPath, fin1.name));
            ok = info.duration !== null;
        } catch {
            ok = false;
        }
        if (ok) {
            fs.rmSync(path.join(folderPath, ts1.name), { force: true });
            sources = files.filter((f) => f !== ts1);
            log.push(`Recovered ${stamp}: removed leftover ${ts1.name} next to ${fin1.name}.`);
        } else {
            fs.rmSync(path.join(folderPath, fin1.name), { force: true });
            sources = files.filter((f) => f !== fin1);
            log.push(`Recovered ${stamp}: dropped unreadable ${fin1.name}, finalising ${ts1.name} again.`);
        }
    }

    const keepFull = shouldKeepFull({
        stamp,
        now,
        nextHourFileExists: hourHasFile(names, nextStamp(stamp)),
    });
    const limit = keepSeconds + TRIM_TOLERANCE_SECONDS;
    const split = splitStamp(stamp);
    const row = rows.get(`${split.date}-${split.hour}`);

    // Idempotent skip: one final file, row measured and unchanged, nothing left to cut.
    if (sources.length === 1 && sources[0].ext !== '.ts') {
        const f = sources[0];
        const stat = fs.statSync(path.join(folderPath, f.name));
        const fragmented = f.ext === '.mp4' && needsIndex(path.join(folderPath, f.name));
        const measured = !fragmented && row && row.av_offset_ms !== null && row.av_offset_ms !== undefined && row.size_bytes === stat.size;
        if (measured && (row.duration_seconds <= limit || keepFull)) {
            counters.skipped += 1;
            return { final: f, ext: f.ext };
        }
    }

    // Validate every source before touching anything.
    const infos = [];
    for (const s of sources) {
        const p = path.join(folderPath, s.name);
        let size = 0;
        try {
            size = fs.statSync(p).size;
            if (size === 0) {
                throw new Error('empty file');
            }
            infos.push(await probeVideo(exec, p));
        } catch (e) {
            counters.errors += 1;
            log.push(`Skipping ${folder} ${stamp}: ${s.name} is not a valid video (${e.message}).`);
            return null;
        }
    }
    if (infos.some((i, idx) => idx > 0 && !sameShape(infos[0], i))) {
        counters.unmerged += 1;
        log.push(`Leaving ${folder} ${stamp}: ${sources.length} parts differ in codec/size, not merged.`);
        return null;
    }

    const sumDuration = infos.every((i) => i.duration !== null) ? infos.reduce((t, i) => t + i.duration, 0) : null;
    const cut = !keepFull && sumDuration !== null && sumDuration > limit ? keepSeconds : null;
    const needsWork =
        sources.length > 1 ||
        sources[0].ext === '.ts' ||
        sources[0].part !== 1 ||
        cut !== null ||
        sumDuration === null ||
        (sources[0].ext === '.mp4' && needsIndex(path.join(folderPath, sources[0].name)));
    // Untouched files keep their name; remuxed ones get the chosen container.
    const container = needsWork ? chooseContainer(sources, infos[0]) : sources[0].ext.slice(1);
    const finalName = needsWork ? `${folder}-${stamp}.${container}` : sources[0].name;
    const finalPath = path.join(folderPath, finalName);

    const expected = cut ?? sumDuration;
    const inPlace =
        needsWork &&
        sources.length === 1 &&
        sources[0].name === finalName &&
        sources[0].ext === '.mp4' &&
        needsIndex(finalPath) &&
        (await finalizeInPlace(ctx, finalPath, { cut, expected }));
    if (inPlace) {
        counters.inPlace += 1;
    } else if (needsWork) {
        const tmp = path.join(folderPath, `${TRIM_TMP_PREFIX}${finalName}`);
        let listPath = null;
        const pre = [];
        try {
            if (sources.length > 1) {
                // The concat demuxer keeps the first file's time base, so an .mp4 part
                // (1/90000) joined into an .mkv (1/1000) gets its timestamps scaled
                // wrong (measured: 10 s became 30 min). Remux such a part to a
                // transient .mkv first (stream copy), then join.
                const inputs = [];
                for (const [i, s] of sources.entries()) {
                    const p = path.join(folderPath, s.name);
                    if (container === 'mkv' && s.ext === '.mp4') {
                        const mkvPart = path.join(folderPath, `${TRIM_TMP_PREFIX}pre${i}-${stamp}.mkv`);
                        pre.push(mkvPart);
                        await exec('ffmpeg', ffmpegVideoFinalizeArgs(p, mkvPart, { container: 'mkv' }));
                        inputs.push(mkvPart);
                    } else {
                        inputs.push(p);
                    }
                }
                listPath = path.join(folderPath, `${TRIM_TMP_PREFIX}list-${stamp}.txt`);
                const list = inputs
                    .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
                    .join('\n');
                fs.writeFileSync(listPath, `${list}\n`);
                await remux(exec, (o) => ffmpegConcatArgs(listPath, tmp, o), tmp, { container, seconds: expected, cut });
            } else {
                const src = path.join(folderPath, sources[0].name);
                await remux(exec, (o) => ffmpegVideoFinalizeArgs(src, tmp, o), tmp, { container, seconds: expected, cut });
            }
            if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
                throw new Error('ffmpeg produced no output');
            }
            // The originals are only replaced by a file that is readable and complete.
            await assertComplete(exec, tmp, expected);
            fs.renameSync(tmp, finalPath);
        } catch (e) {
            fs.rmSync(tmp, { force: true });
            counters.errors += 1;
            log.push(`Error finalising ${folder} ${stamp}: ${String(e.message).slice(0, 300)}`);
            return null;
        } finally {
            if (listPath) {
                fs.rmSync(listPath, { force: true });
            }
            for (const p of pre) {
                fs.rmSync(p, { force: true });
            }
        }
        // The new file is in place: drop every source that is not the final file itself.
        for (const s of sources) {
            if (s.name !== finalName) {
                fs.rmSync(path.join(folderPath, s.name), { force: true });
            }
        }
    }
    if (needsWork) {
        if (cut !== null) {
            counters.trimmed += 1;
            log.push(`Trimmed ${finalName} to ${keepSeconds}s.`);
        }
        counters.finalized += 1;
    } else {
        counters.measured += 1;
    }

    // Measure the final file and write the row.
    const info = await probeVideo(exec, finalPath);
    const offset = await measureAvOffsetMs(exec, finalPath);
    const sizeBytes = fs.statSync(finalPath).size;
    // Stream deleted while ffmpeg/ffprobe ran: do not insert a row for it.
    if (!streamFolderExists(ctx.db, folder)) {
        return null;
    }
    updateVideoRecording(ctx.db, {
        folder,
        stamp,
        ext: container,
        durationSeconds: info.duration,
        sizeBytes,
        width: info.video.width,
        height: info.video.height,
        videoCodec: info.video.codec,
        avOffsetMs: offset,
    });
    ctx.containers.add(container);
    return { final: { name: finalName, ext: `.${container}` }, ext: `.${container}`, info };
}

/** Extract the audio of a final video into the derived folder when that hour is missing. */
async function repairDerivedAudio(ctx, derivedFolder, stamp, finalFile, info) {
    const { exec, log, counters, audioDir, folderPath } = ctx;
    const dir = path.join(audioDir, derivedFolder);
    let names = [];
    try {
        names = fs.readdirSync(dir);
    } catch (e) {
        if (e.code !== 'ENOENT') {
            throw e;
        }
    }
    const present = names.some((n) => {
        const p = parseRecordingParts(n);
        return p !== null && p.stamp === stamp && AUDIO_FILE_EXTS.has(path.extname(n));
    });
    if (present) {
        return;
    }
    let probed = info;
    if (!probed) {
        try {
            probed = await probeVideo(exec, path.join(folderPath, finalFile.name));
        } catch {
            return;
        }
    }
    const ext = AUDIO_COMPANION_EXT[probed.audio[0]];
    if (!ext) {
        return;
    }
    // The stream may have been deleted while we were probing: never recreate its dir.
    if (!fs.existsSync(folderPath)) {
        return;
    }
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(folderPath, finalFile.name);
    const target = path.join(dir, `${derivedFolder}-${stamp}${ext}`);
    const tmp = path.join(dir, `${TRIM_TMP_PREFIX}${path.basename(target)}`);
    try {
        await exec('ffmpeg', ffmpegAudioExtractArgs(src, tmp, ext));
        if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
            throw new Error('audio extraction produced no output');
        }
        // Same mtime as the video, so retention treats both files alike.
        const st = fs.statSync(src);
        fs.utimesSync(tmp, st.atime, st.mtime);
        fs.renameSync(tmp, target);
        counters.audioRepaired += 1;
        log.push(`Extracted missing audio ${path.basename(target)} from ${finalFile.name}.`);
    } catch (e) {
        fs.rmSync(tmp, { force: true });
        counters.errors += 1;
        log.push(`Error extracting audio for ${derivedFolder} ${stamp}: ${String(e.message).slice(0, 300)}`);
    }
}

/**
 * Run the videofinalize job once; resolves with a summary string.
 * options (tests): execFileAsync, now, keepSeconds, overlapSeconds, videoDir, audioDir.
 */
async function runVideoFinalize(db, options = {}) {
    const log = [];
    const window = parseWindow();
    const videoDir = options.videoDir ?? VIDEO_DIR;
    const audioDir = options.audioDir ?? AUDIO_DIR;
    const counters = { finalized: 0, inPlace: 0, trimmed: 0, measured: 0, skipped: 0, unmerged: 0, errors: 0, audioRepaired: 0 };
    const base = {
        exec: options.execFileAsync ?? defaultExec,
        now: options.now ?? new Date(),
        keepSeconds: options.keepSeconds ?? window.keepSeconds,
        overlapSeconds: options.overlapSeconds ?? window.overlapSeconds,
        log,
        counters,
        db,
        audioDir,
    };

    let streams;
    try {
        // Video streams plus streams converted back to audio that still hold video
        // hours (recordings.media_type = 'video'); the older schema only knows kind.
        try {
            streams = db
                .prepare(
                    `SELECT id, folder FROM streams s
                      WHERE s.derived_from IS NULL
                        AND (s.kind = 'video'
                             OR EXISTS (SELECT 1 FROM recordings r WHERE r.stream_folder = s.folder AND r.media_type = 'video'))`
                )
                .all();
        } catch {
            streams = db.prepare("SELECT id, folder FROM streams WHERE kind = 'video'").all();
        }
    } catch {
        return 'videofinalize: schema has no video streams yet, nothing to do.';
    }
    log.push(`Videofinalize run at ${new Date().toISOString()}: ${streams.length} video stream(s), scanning ${videoDir}.`);

    for (const stream of streams) {
        const folder = stream.folder;
        const folderPath = path.join(videoDir, folder);
        let names;
        try {
            names = fs.readdirSync(folderPath).filter((n) => !isIgnoredEntry(n));
        } catch (e) {
            if (e.code !== 'ENOENT') {
                log.push(`Error reading ${folderPath}: ${e.message}`);
                counters.errors += 1;
            }
            continue;
        }
        // Leftovers of a crashed run (the worker runs one job at a time).
        try {
            for (const n of fs.readdirSync(folderPath)) {
                if (n.startsWith(TRIM_TMP_PREFIX)) {
                    fs.rmSync(path.join(folderPath, n), { force: true });
                }
            }
        } catch {
            /* best effort */
        }

        let derivedFolder = `${folder}-audio`;
        try {
            const d = db.prepare('SELECT folder FROM streams WHERE derived_from = ?').get(stream.id);
            if (d) {
                derivedFolder = d.folder;
            }
        } catch {
            /* old schema */
        }

        const byStamp = new Map();
        for (const n of names) {
            const ext = path.extname(n);
            if (!VIDEO_EXTS.has(ext)) {
                continue;
            }
            const p = parseRecordingParts(n);
            if (p === null) {
                continue;
            }
            if (!byStamp.has(p.stamp)) {
                byStamp.set(p.stamp, []);
            }
            byStamp.get(p.stamp).push({ name: n, part: p.part, ext });
        }

        const ctx = { ...base, folderPath, rows: readRows(db, folder), containers: new Set() };
        for (const stamp of [...byStamp.keys()].sort()) {
            if (!isHourClosed(stamp, ctx.now, ctx.overlapSeconds)) {
                continue;
            }
            if (!streamFolderExists(db, folder)) {
                log.push(`Stream ${folder} was deleted during the run; skipping the rest of its hours.`);
                break;
            }
            const files = byStamp.get(stamp).sort((a, b) => a.part - b.part || (a.ext === '.ts' ? -1 : 1));
            try {
                const result = await finalizeHour(ctx, folder, stamp, files, names);
                if (result) {
                    await repairDerivedAudio(ctx, derivedFolder, stamp, result.final, result.info ?? null);
                }
            } catch (e) {
                counters.errors += 1;
                log.push(`Error processing ${folder} ${stamp}: ${String(e.message).slice(0, 300)}`);
            }
        }
        // The container of the latest finalised hour is what the UI reports.
        if (ctx.containers.size > 0) {
            const container = [...ctx.containers].pop();
            try {
                withBusyRetry(() =>
                    db.prepare('UPDATE streams SET video_container = ? WHERE id = ?').run(container, stream.id)
                );
            } catch (e) {
                log.push(`Error updating video_container for ${folder}: ${e.message}`);
            }
        }
    }

    log.push(
        `Videofinalize done: ${counters.finalized} finalised (${counters.trimmed} trimmed), ${counters.inPlace} of them in place, ${counters.measured} measured, ${counters.skipped} unchanged, ${counters.unmerged} left unmerged, ${counters.audioRepaired} audio extracted, ${counters.errors} error(s).`
    );
    return log.join('\n');
}

module.exports = { runVideoFinalize, probeVideo, measureAvOffsetMs };
