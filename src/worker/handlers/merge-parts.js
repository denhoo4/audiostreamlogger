/**
 * Part merge (FEAT-002), run as the FIRST step of every peakfilegenerator job.
 *
 * The recorder writes the primary `<folder>-<stamp>.<ext>` and, after a restart
 * of a failed stream within the same hour, `<folder>-<stamp>.part2.<ext>`,
 * `.part3`, ... This module glues every past hour's parts back into ONE primary
 * file so the waveform is generated from the final file only.
 *
 * - planMerges / decideMerge are pure (no fs/ffprobe) and unit-tested.
 * - Parts with identical codec/sample rate/channels/sample format are joined
 *   without re-encoding: raw ADTS .aac by byte concatenation (ADTS frames
 *   self-sync; VERIFIED by ffprobe frame count == sum of the parts), mp3/opus/
 *   flac via the ffmpeg concat demuxer with `-c copy`.
 * - Otherwise (or when a verification fails) the parts are re-encoded with the
 *   stream's configured codec from the DB, using the recorder's encoder args.
 * - Output goes to `.merge-tmp-<stamp>.<ext>` in the same folder and is renamed
 *   onto the primary name. Any failure removes the temp file and keeps the
 *   parts untouched (the next run retries).
 */
const fs = require('fs');
const path = require('path');
const { execFileAsync } = require('./async-exec');
const { ffprobeStreamInfoArgs, ffprobeAacFrameCountArgs } = require('./exec-args');
const { parseRecordingParts, isIgnoredEntry } = require('../filename-utils');
const { updateRecordingAfterMerge, streamFolderExists } = require('../recordings-db');
const { resolveEncoding, outputOptionsFor, CODECS, SAMPLE_RATE, OPUS_SAMPLE_RATE } = require('./merge-encoding');

const { parseWindow, isHourClosed, treatHoursClosed } = require('../hour-window');
const AUDIO_EXTS = new Set(['.mp3', '.opus', '.flac', '.aac']);
// A part still being written (or just closed) must not be merged.
const MIN_PART_AGE_MS = 2 * 60 * 1000;
const TMP_PREFIX = '.merge-tmp-';
// ffprobe codec_name -> recording extension (only the four allowlisted codecs
// can be stream-copied; anything else is re-encoded).
const CODEC_EXT = { mp3: 'mp3', aac: 'aac', opus: 'opus', flac: 'flac' };
// Duration tolerance when verifying a merged file against the sum of its parts.
const DURATION_TOLERANCE_SECONDS = 1;
const DURATION_TOLERANCE_RATIO = 0.002;
// A merged hour never exceeds this (a source re-sending audio on reconnect can
// make the parts sum to slightly more than an hour). Overridable for tests.
const HOUR_SECONDS = parseWindow().keepSeconds;

/** Local-hour stamp "YYYY-MM-DD-HH" (same format as the recorder's filenames). */
function currentHourStamp(now) {
    return (
        `${now.getFullYear()}-` +
        `${String(now.getMonth() + 1).padStart(2, '0')}-` +
        `${String(now.getDate()).padStart(2, '0')}-` +
        `${String(now.getHours()).padStart(2, '0')}`
    );
}

/**
 * Group files per folder + stamp and return the hours that must be merged.
 *
 * entries: [{ folder, name, mtimeMs }]. A group is returned only when it holds
 * at least one `.partN` (N >= 2), its stamp is NOT the current hour and every
 * file is at least MIN_PART_AGE_MS old. files are ordered primary first, then
 * numerically by part (part10 after part2). streamsByFolder: { folder: row }.
 * Returns [{ folder, stamp, files: [name...], stream }] sorted for stable runs.
 */
function planMerges(entries, now, streamsByFolder = {}, overlapSeconds = 0) {
    const current = currentHourStamp(now);
    const groups = new Map();
    for (const entry of entries) {
        const parts = parseRecordingParts(entry.name);
        if (parts === null) {
            continue;
        }
        const key = `${entry.folder}\u0000${parts.stamp}`;
        if (!groups.has(key)) {
            groups.set(key, { folder: entry.folder, stamp: parts.stamp, items: [] });
        }
        groups.get(key).items.push({ name: entry.name, part: parts.part, mtimeMs: entry.mtimeMs });
    }

    const plans = [];
    for (const group of groups.values()) {
        // TEST_TREAT_HOURS_CLOSED=1 (test only) lets the current hour be merged too.
        if (group.stamp === current && !treatHoursClosed()) {
            continue;
        }
        // With a recording overlap the hour's last file keeps growing past the hour end.
        if (overlapSeconds > 0 && !isHourClosed(group.stamp, now, overlapSeconds, 0)) {
            continue;
        }
        if (!group.items.some((i) => i.part >= 2)) {
            continue;
        }
        if (group.items.some((i) => now.getTime() - i.mtimeMs < MIN_PART_AGE_MS)) {
            continue;
        }
        group.items.sort((a, b) => a.part - b.part);
        plans.push({
            folder: group.folder,
            stamp: group.stamp,
            files: group.items.map((i) => i.name),
            stream: streamsByFolder[group.folder] || null,
        });
    }
    plans.sort((a, b) => (a.folder + a.stamp).localeCompare(b.folder + b.stamp));
    return plans;
}

/**
 * Decide how to join parts given their probed stream parameters.
 * probes: [{ codec, sampleRate, channels, sampleFmt }] in play order.
 * Returns { mode: 'copy', ext } when all parts match a known codec, otherwise
 * { mode: 'encode', enc, ext, fallback } where enc is the stream's configured
 * encoding from the DB, or (stream missing/invalid) the first part's codec.
 */
function decideMerge(probes, stream) {
    const first = probes[0];
    const identical = probes.every(
        (p) =>
            p.codec === first.codec &&
            p.sampleRate === first.sampleRate &&
            p.channels === first.channels &&
            p.sampleFmt === first.sampleFmt
    );
    if (identical && CODEC_EXT[first.codec] !== undefined) {
        return { mode: 'copy', ext: CODEC_EXT[first.codec] };
    }
    const configured =
        stream && typeof stream.codec === 'string' && CODECS[stream.codec] !== undefined
            ? resolveEncoding(stream)
            : null;
    if (configured !== null) {
        return { mode: 'encode', enc: configured, ext: configured.ext, fallback: false };
    }
    const enc = resolveEncoding({ codec: CODEC_EXT[first.codec] });
    return { mode: 'encode', enc, ext: enc.ext, fallback: true };
}

/** Probe codec/sample rate/channels/sample format of the first audio stream. */
async function probeStreamInfo(file) {
    const out = await execFileAsync('ffprobe', ffprobeStreamInfoArgs(file));
    const pick = (key) => {
        const m = out.match(new RegExp(`^${key}=(.+)$`, 'm'));
        return m === null ? null : m[1].trim();
    };
    const codec = pick('codec_name');
    if (codec === null) {
        throw new Error(`ffprobe found no audio stream in ${file}`);
    }
    return {
        codec,
        sampleRate: Number(pick('sample_rate')),
        channels: Number(pick('channels')),
        sampleFmt: pick('sample_fmt'),
    };
}

/** Number of decodable AAC frames of a raw ADTS file (ffprobe -count_frames). */
async function aacFrameCount(file) {
    const out = await execFileAsync('ffprobe', ffprobeAacFrameCountArgs(file));
    const m = out.match(/^nb_read_frames=(\d+)$/m);
    if (m === null) {
        throw new Error(`ffprobe returned no AAC frame count for ${file}`);
    }
    return Number(m[1]);
}

/** Append every src file, in order, to dest (raw ADTS byte concatenation). */
function concatFilesSync(srcs, dest) {
    const out = fs.openSync(dest, 'w');
    const buf = Buffer.allocUnsafe(1024 * 1024);
    try {
        for (const src of srcs) {
            const fd = fs.openSync(src, 'r');
            try {
                let n;
                while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
                    fs.writeSync(out, buf, 0, n);
                }
            } finally {
                fs.closeSync(fd);
            }
        }
    } finally {
        fs.closeSync(out);
    }
}

async function runFfmpeg(args) {
    try {
        await execFileAsync('ffmpeg', args);
    } catch (error) {
        throw new Error(`ffmpeg failed: ${error.message}`.slice(0, 700));
    }
}

/** Stream-copy join through the concat demuxer (mp3/opus/flac). */
async function ffmpegConcatCopy(files, tmpPath, hourSeconds = HOUR_SECONDS) {
    const listPath = `${tmpPath}.list.txt`;
    const escape = (f) => f.replace(/'/g, "'\\''");
    fs.writeFileSync(listPath, files.map((f) => `file '${escape(f)}'\n`).join(''));
    try {
        await runFfmpeg(['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listPath, '-map', '0:a', '-c', 'copy', '-t', String(hourSeconds), tmpPath]);
    } finally {
        fs.rmSync(listPath, { force: true });
    }
}

/**
 * Re-encode join with the concat FILTER (copes with differing codecs, sample
 * rates and channel counts): every input is resampled to the target rate and a
 * common channel layout, then encoded with the recorder's encoder arguments.
 */
async function ffmpegConcatEncode(files, probes, enc, tmpPath, hourSeconds = HOUR_SECONDS) {
    const rate = enc.codec === 'opus' ? OPUS_SAMPLE_RATE : SAMPLE_RATE;
    const layout = probes.some((p) => p.channels >= 2) ? 'stereo' : 'mono';
    const inputs = files.flatMap((f) => ['-i', f]);
    const norm = files
        .map((_, i) => `[${i}:a]aresample=${rate},aformat=channel_layouts=${layout}[a${i}]`)
        .join(';');
    const labels = files.map((_, i) => `[a${i}]`).join('');
    const graph = `${norm};${labels}concat=n=${files.length}:v=0:a=1[out]`;
    await runFfmpeg(['-y', '-v', 'error', ...inputs, '-filter_complex', graph, '-map', '[out]', '-t', String(hourSeconds), ...outputOptionsFor(enc), tmpPath]);
}

function durationWithinTolerance(actual, expected) {
    return Math.abs(actual - expected) <= Math.max(DURATION_TOLERANCE_SECONDS, expected * DURATION_TOLERANCE_RATIO);
}

/**
 * Merge one planned hour. Returns { ok:true, finalPath, ext, durationSeconds,
 * sizeBytes, mode, removed } or { ok:false, error }. NEVER throws; on failure the
 * temp file is removed and every part is left in place.
 */
async function mergeHour(plan, { audioDir, probeDurationSeconds, log, hourSeconds = HOUR_SECONDS }) {
    const dir = path.join(audioDir, plan.folder);
    const tmpBase = path.join(dir, `${TMP_PREFIX}${plan.stamp}`);
    let tmpPath = null;
    try {
        // Zero-byte parts carry no audio (a failed attempt): ignore + delete them
        // after a successful merge instead of letting them block the hour.
        const usable = [];
        const empty = [];
        for (const name of plan.files) {
            (fs.statSync(path.join(dir, name)).size > 0 ? usable : empty).push(name);
        }
        if (usable.length === 0) {
            return { ok: false, error: 'no non-empty part to merge' };
        }
        const paths = usable.map((n) => path.join(dir, n));
        const probes = [];
        for (const p of paths) {
            probes.push(await probeStreamInfo(p));
        }

        let mode;
        let ext;
        let enc = null;
        if (usable.length === 1) {
            // Nothing to join (e.g. only a .part2 survived): just promote it.
            mode = 'rename';
            ext = path.extname(usable[0]).slice(1);
        } else {
            const decision = decideMerge(probes, plan.stream);
            mode = decision.mode;
            ext = decision.ext;
            enc = decision.enc || null;
            if (decision.fallback) {
                log.push(`Merge ${plan.folder} ${plan.stamp}: stream codec unknown, falling back to first part's codec (${ext}).`);
            }
        }

        const finalPath = path.join(dir, `${plan.folder}-${plan.stamp}.${ext}`);
        tmpPath = `${tmpBase}.${ext}`;
        fs.rmSync(tmpPath, { force: true });

        if (mode === 'rename') {
            fs.copyFileSync(paths[0], tmpPath);
        } else {
            let sumSeconds = 0;
            for (let i = 0; i < paths.length; i += 1) {
                sumSeconds += await probeDurationSeconds(paths[i], path.extname(usable[i]));
            }
            const capped = sumSeconds > hourSeconds;
            const expected = Math.min(sumSeconds, hourSeconds);
            if (capped) {
                log.push(`Merge ${plan.folder} ${plan.stamp}: capped ${Math.round(sumSeconds)}s to ${hourSeconds}s.`);
            }
            const verify = async () => durationWithinTolerance(await probeDurationSeconds(tmpPath, `.${ext}`), expected);
            let done = false;
            if (mode === 'copy') {
                if (ext === 'aac') {
                    concatFilesSync(paths, tmpPath);
                    if (capped) {
                        // Trim the tail (last part) by stream copy, then verify by duration.
                        const trimmed = `${tmpPath}.trim`;
                        await runFfmpeg(['-y', '-v', 'error', '-i', tmpPath, '-t', String(hourSeconds), '-c', 'copy', '-f', 'adts', trimmed]);
                        fs.renameSync(trimmed, tmpPath);
                        done = await verify();
                    } else {
                        let wanted = 0;
                        for (const p of paths) {
                            wanted += await aacFrameCount(p);
                        }
                        const got = await aacFrameCount(tmpPath);
                        done = got === wanted;
                        if (!done) {
                            log.push(`Merge ${plan.folder} ${plan.stamp}: ADTS concat frame count ${got} != ${wanted}, re-encoding instead.`);
                        }
                    }
                } else {
                    await ffmpegConcatCopy(paths, tmpPath, hourSeconds);
                    done = await verify();
                    if (!done) {
                        log.push(`Merge ${plan.folder} ${plan.stamp}: stream-copy duration mismatch, re-encoding instead.`);
                    }
                }
                if (!done) {
                    fs.rmSync(tmpPath, { force: true });
                    mode = 'encode';
                    // Keep the parts' codec/ext; take bitrate/bit depth from the
                    // stream row only when it configures that same codec.
                    enc = resolveEncoding(
                        plan.stream && plan.stream.codec === ext ? plan.stream : { codec: ext }
                    );
                }
            }
            if (!done) {
                await ffmpegConcatEncode(paths, probes, enc, tmpPath, hourSeconds);
                if (!(await verify())) {
                    throw new Error('re-encoded merge duration does not match the sum of the parts');
                }
            }
        }

        // Commit: rename onto the primary name, then drop the parts. The window
        // between the two steps is two syscalls; a crash there is retried next run.
        fs.renameSync(tmpPath, finalPath);
        tmpPath = null;
        const removed = [];
        for (const name of plan.files) {
            const p = path.join(dir, name);
            if (p !== finalPath) {
                fs.rmSync(p, { force: true });
                removed.push(name);
            }
            // Stale peaks (primary regenerated; legacy part peaks are obsolete).
            const parsed = parseRecordingParts(name);
            const suffix = parsed.part > 1 ? `.part${parsed.part}` : '';
            fs.rmSync(path.join(dir, `${plan.folder}-${plan.stamp}${suffix}.json`), { force: true });
        }
        const durationSeconds = await probeDurationSeconds(finalPath, `.${ext}`);
        return {
            ok: true,
            finalPath,
            ext,
            mode,
            removed,
            durationSeconds,
            sizeBytes: fs.statSync(finalPath).size,
        };
    } catch (error) {
        if (tmpPath !== null) {
            fs.rmSync(tmpPath, { force: true });
        }
        return { ok: false, error: error.message };
    }
}

/** Collect {folder,name,mtimeMs} for every recording file in the known stream folders. */
function collectEntries(audioDir, streamFolders, log) {
    const entries = [];
    for (const dirent of fs.readdirSync(audioDir, { withFileTypes: true })) {
        if (!dirent.isDirectory() || isIgnoredEntry(dirent.name) || !streamFolders.has(dirent.name)) {
            continue;
        }
        for (const name of fs.readdirSync(path.join(audioDir, dirent.name))) {
            if (isIgnoredEntry(name) || !AUDIO_EXTS.has(path.extname(name))) {
                continue;
            }
            try {
                const stat = fs.statSync(path.join(audioDir, dirent.name, name));
                entries.push({ folder: dirent.name, name, mtimeMs: stat.mtimeMs });
            } catch (error) {
                log.push(`Merge: cannot stat ${dirent.name}/${name}: ${error.message}`);
            }
        }
    }
    return entries;
}

/**
 * Phase 1 of the peakfilegenerator job: merge every eligible past hour.
 * Returns { merged, failed }. Failures are logged, never thrown.
 */
async function runMerges({ db, audioDir, streamFolders, streamsByFolder, now, log, probeDurationSeconds, hourSeconds, overlapSeconds = 0 }) {
    const counters = { merged: 0, failed: 0 };
    const plans = planMerges(collectEntries(audioDir, streamFolders, log), now, streamsByFolder, overlapSeconds);
    const mergedLabels = [];
    for (const plan of plans) {
        if (!streamFolderExists(db, plan.folder)) {
            log.push(`Merge: stream ${plan.folder} no longer exists, skipping ${plan.stamp}.`);
            continue;
        }
        const result = await mergeHour(plan, { audioDir, probeDurationSeconds, log, hourSeconds });
        if (!result.ok) {
            log.push(`Merge failed for ${plan.folder} ${plan.stamp} (parts kept): ${result.error}`);
            counters.failed += 1;
            continue;
        }
        if (!streamFolderExists(db, plan.folder)) {
            log.push(`Merge: stream ${plan.folder} was deleted during the merge, not writing a row.`);
            continue;
        }
        try {
            updateRecordingAfterMerge(db, {
                folder: plan.folder,
                stamp: plan.stamp,
                ext: result.ext,
                durationSeconds: result.durationSeconds,
                sizeBytes: result.sizeBytes,
            });
        } catch (error) {
            log.push(`Merge ${plan.folder} ${plan.stamp}: recordings row update failed: ${error.message}`);
        }
        counters.merged += 1;
        mergedLabels.push(`${plan.folder} ${plan.stamp} (${plan.files.length} files, ${result.mode})`);
    }
    log.push(
        counters.merged > 0
            ? `Merged ${counters.merged} hour(s): ${mergedLabels.join(', ')}.`
            : 'Merged 0 hour(s).'
    );
    return counters;
}

module.exports = {
    planMerges,
    decideMerge,
    mergeHour,
    runMerges,
    currentHourStamp,
    probeStreamInfo,
    aacFrameCount,
    HOUR_SECONDS,
    TMP_PREFIX,
    MIN_PART_AGE_MS,
};
