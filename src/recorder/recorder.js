const fs = require('fs');
const ffmpeg = require('fluent-ffmpeg');
const path = require('path');
const cron = require('node-cron');
const log = require('./log');
const { secondsUntilNextHour, currentHourStamp } = require('./time-helpers');
const { readStreams, readStreamsResult, readRecorderMinute } = require('./streams-db');
const { reapRemoved } = require('./reap-removed');
const { isValidFolder, isContainedPath } = require('./folder-utils');
const recordingsDb = require('./recordings-db');
const { resolveEncoding, outputOptionsFor, copyOutputOptions } = require('./encoding');
const { detectSource, isCopyEligible, probeInputOptions } = require('./detect-source');
const { decideStart, scanHour, isStaleEntry, otherKindHasHour, freshItem } = require('./supervise');
const { cleanupEmptyAttempt } = require('./cleanup-attempt');
const { bootCleanupAll } = require('./boot-cleanup');
const { parseRecordMinutes, overlapSeconds, isTailExpired } = require('./record-window');
const { createVideoRecorder, parseVideoTestSecs } = require('./video-recorder');
const { detectVideo } = require('./detect-video');
const { resolveStreamUrl } = require('./resolvers');
const { createAttemptTracker, redact: redactUrls } = require('./start-attempt');
const { createHandover } = require('./handover');
const { selfCheck } = require('./self-check');
const { createStallWatch, watch, runLength, CHECK_INTERVAL_MS } = require('./stall-watch');

// Last-resort process-level safety net: a single stray async rejection must never
// kill the recorder (a dead recorder records nothing for every stream). These
// handlers log a loud, greppable line and DELIBERATELY DO NOT call process.exit.
process.on('unhandledRejection', (reason) => {
    const detail = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
    log.error('recorder: UNHANDLED REJECTION (kept running, not fatal):', detail);
});
process.on('uncaughtException', (err) => {
    const detail = err instanceof Error ? (err.stack || err.message) : String(err);
    log.error('recorder: UNCAUGHT EXCEPTION (kept running, not fatal):', detail);
});

// On-disk root under which every stream's audio folder lives.
const AUDIO_BASE = path.join(__dirname, 'audio');
// On-disk root for video streams (VIDEO_DIR overrides, e.g. for tests).
const VIDEO_BASE = process.env.VIDEO_DIR || path.join(__dirname, 'video');

// Recorder's own read-write DB handle. Every recordings write is best-effort and
// no-ops on a null handle; a DB hiccup never disturbs ffmpeg.
let recordingsHandle = null;
try {
    recordingsHandle = recordingsDb.openDb();
} catch (err) {
    log.error('recorder: recordings DB not ready at boot, trying again later:', err.message);
}
function dbWrite(label, fn) {
    if (!recordingsHandle) {
        return;
    }
    try {
        fn(recordingsHandle);
    } catch (err) {
        log.error(`recorder: recordings ${label} write failed:`, err.message);
    }
}

// Decides whether this recorder may start recordings while update.sh replaces it.
const handover = createHandover({
    getDb: () => {
        recordingsHandle = recordingsHandle || recordingsDb.openDb();
        return recordingsHandle;
    },
    withBusyRetry: recordingsDb.withBusyRetry,
    log,
});

// Heartbeat touched at boot and on every 60s supervision pass; the compose
// healthcheck checks its freshness.
const HEARTBEAT = '/tmp/heartbeat';
function writeHeartbeat() {
    try {
        fs.writeFileSync(HEARTBEAT, new Date().toISOString());
    } catch (err) {
        log.error('recorder: failed to write heartbeat:', err);
    }
    // For the monitor of the api: only the recorder that has to record counts.
    if (handover.mine()) {
        dbWrite('heartbeat', (db) => recordingsDb.writeHeartbeat(db));
    }
}

const SUPERVISE_INTERVAL_MS = 60 * 1000;
// How often to check for streams deleted in the api (one read-only query).
const REAP_INTERVAL_MS = 5 * 1000;
// A clean ffmpeg end after at least this long immediately re-checks the stream
// (so the hour rollover has no ~60s gap); shorter runs wait for the 60s loop so
// a source that closes instantly can never spin hot.
const IMMEDIATE_RESTART_MIN_RUN_MS = 60 * 1000;
// ffmpeg's -t only counts media time, so a source that goes silent would hang
// ffmpeg forever. -rw_timeout (microseconds) makes any stalled read, including
// HLS playlist/segment fetches, fail so the normal restart logic takes over.
const INPUT_STALL_TIMEOUT_US = 20 * 1000 * 1000;
// A stale previous-hour ffmpeg gets SIGKILL when SIGTERM did not end it by then.
const STALE_KILL_GRACE_MS = 5000;

// Streams with an ffmpeg in flight, keyed by folder. A folder is added
// synchronously BEFORE any await/spawn and removed only after the attempt is
// cleaned up, so the hourly tick and the 60s loop can never start two ffmpegs.
const running = new Map();
// Previous-hour ffmpegs still inside their overlap window (RECORD_MINUTES > 60),
// keyed by folder. They end by their own -t; reapTails() only kills a hung one.
const tails = new Map();
// Each hour's ffmpeg runs this many seconds past the hour boundary; the worker
// trims the finished file back to KEEP_MINUTES.
const RECORD_MINUTES = parseRecordMinutes();
const OVERLAP_SECONDS = overlapSeconds();
log.info(`recorder: recording RECORD_MINUTES=${RECORD_MINUTES} per hour (overlap ${OVERLAP_SECONDS}s past the hour boundary).`);
// Test knob (video streams only, off by default): record a fixed number of seconds.
const VIDEO_TEST_SECS = parseVideoTestSecs();
if (process.env.VIDEO_TEST_SECS && !VIDEO_TEST_SECS) {
    log.warn(`recorder: ignoring invalid VIDEO_TEST_SECS=${JSON.stringify(process.env.VIDEO_TEST_SECS)} (want a positive integer).`);
}
if (VIDEO_TEST_SECS) {
    log.warn(`recorder: !!! VIDEO_TEST_SECS=${VIDEO_TEST_SECS} is set: video streams record only ${VIDEO_TEST_SECS}s per attempt and do not restart immediately. TEST ONLY, never use in production. !!!`);
}
let shuttingDown = false;
let currentMinute = readRecorderMinute();

// Spawn ffmpeg writing straight to `outPath` for `durationSeconds`. COPY path:
// when the detected source codec matches the configured codec and the container
// is copy-eligible, the source is stream-copied (no re-encode, no resample).
function spawnFfmpeg(item, outPath, durationSeconds, detected) {
    const { name, folder, url } = item;
    const enc = resolveEncoding(item);
    if (enc.clamped && typeof item.codec !== 'undefined' && item.codec !== null) {
        log.error(`recorder: unknown codec ${item.codec} for ${folder}, falling back to mp3`);
    }
    const copy = isCopyEligible(enc.codec, detected);
    if (copy) {
        log.info(`recorder: source for ${name} (folder ${folder}) matches configured ${enc.codec} (container ${detected.formatName}); stream-copying without re-encode.`);
    }
    const probeOptions = probeInputOptions(detected);
    if (probeOptions.length > 0) {
        log.info(`recorder: source for ${name} (folder ${folder}) was not identified in time; recording with a bounded probe.`);
    }
    let command = ffmpeg()
        .input(url)
        .inputOptions(probeOptions)
        .inputOptions('-rw_timeout', String(INPUT_STALL_TIMEOUT_US))
        .inputOptions('-user_agent', `'${name} Logger'`)
        .duration(durationSeconds);
    if (!copy) {
        command = command.audioFrequency(44100);
    }
    return command
        .outputOptions(copy ? copyOutputOptions(enc) : outputOptionsFor(enc))
        // Write every packet at once. Otherwise ffmpeg holds back up to 256 kB, which is
        // minutes of a silent source, and stall-watch.js would take that for a stall.
        .outputOptions('-flush_packets', '1')
        .output(outPath);
}

// Update the recordings row from what is really on disk for this hour.
function syncRow(folder, stamp) {
    const dir = path.join(AUDIO_BASE, folder);
    const { primary, parts } = scanHour(dir, folder, stamp);
    const names = [...primary, ...parts.map((p) => p.name)];
    if (names.length === 0) {
        dbWrite('delete', (db) => recordingsDb.deleteRecordingRow(db, { folder, stamp }));
        return;
    }
    let size = 0;
    for (const n of names) {
        try {
            size += fs.statSync(path.join(dir, n)).size;
        } catch { /* vanished */ }
    }
    if (names.length > 1) {
        dbWrite('segment', (db) => recordingsDb.markSegment(db, { folder, stamp, attempt: names.length - 1 }));
    }
    dbWrite('complete', (db) => recordingsDb.markComplete(db, { folder, stamp, sizeBytes: size }));
}

// SIGTERM a stale ffmpeg, SIGKILL if it is still alive after the grace period.
function killStale(command) {
    if (!command) {
        return;
    }
    try {
        command.kill('SIGTERM');
    } catch (err) {
        log.error('recorder: SIGTERM of stale ffmpeg failed:', err);
    }
    setTimeout(() => {
        try {
            command.kill('SIGKILL');
        } catch { /* already gone */ }
    }, STALE_KILL_GRACE_MS).unref();
}

// Per-attempt source handling shared by both kinds: resolve (hourly and on every
// retry), persist the resolver state, 1/2/5/10 minute backoff, failure counter.
const attempts = createAttemptTracker({
    resolveStreamUrl: (item) => resolveStreamUrl(item),
    // The recorder that is finishing must not overwrite the state of the next one.
    saveState: (folder, state) => {
        if (handover.mine()) {
            dbWrite('resolver-state', (db) => recordingsDb.saveResolverState(db, { folder, state }));
        }
    },
    log,
});
// Video streams (kind=video) are handled by video-recorder.js.
const videoRecorder = createVideoRecorder({
    attempts,
    videoBase: VIDEO_BASE,
    audioBase: AUDIO_BASE,
    running,
    tails,
    overlapSeconds: OVERLAP_SECONDS,
    testSecs: VIDEO_TEST_SECS,
    isShuttingDown: () => shuttingDown,
    mayStart: () => handover.mine(),
    killStale,
    dbWrite,
    recordingsDb,
    resolveStreamUrl: (item) => resolveStreamUrl(item),
    detectVideo,
    cleanupEmptyAttempt,
    isStreamKnown: (folder) => isStreamKnown(folder),
    restart: (folder, item) => restartFolder(folder, item),
    log,
});
// A folder counts as known when it is in the streams table. A failed DB read
// fails open so a flaky DB never blocks or kills recordings.
function isStreamKnown(folder) {
    const { ok, streams } = readStreamsResult();
    return !ok || streams.some((s) => s.folder === folder);
}
// Stop recordings of streams that were deleted in the api (row gone). Runs every
// REAP_INTERVAL_MS and before each supervision pass; a failed read does nothing.
function reapRemovedTick() {
    if (shuttingDown || (running.size === 0 && tails.size === 0)) {
        return;
    }
    try {
        const { ok, streams } = readStreamsResult();
        if (!ok) {
            return;
        }
        reapRemoved({ running, tails, streams, killStale, log, forgetVideo: videoRecorder.forget });
    } catch (err) {
        log.error('recorder: error while reaping removed streams:', err);
    }
}
// Restart after a clean hour with the CURRENT stream row (a changed kind/url
// applies at the rollover); falls back to the captured item when the DB read
// fails and does nothing when the stream is gone. startIfIdle dispatches on the
// fresh kind.
function restartFolder(folder, captured) {
    const fresh = freshItem(readStreamsResult(), folder, captured);
    return fresh ? startIfIdle(fresh) : undefined;
}
function restartNow(folder, captured) {
    Promise.resolve(restartFolder(folder, captured)).catch((err) => log.error(`recorder: restart for ${folder} failed:`, err));
}
// folder -> stamp already logged by the hour guard (one info line per hour).
const guardLogged = new Map();
function hourBelongsToVideo(folder, stamp, name) {
    if (!otherKindHasHour(VIDEO_BASE, folder, stamp)) {
        return false;
    }
    if (guardLogged.get(folder) !== stamp) {
        guardLogged.set(folder, stamp);
        log.info(`recorder: ${name} (folder ${folder}) already has a video recording for ${stamp} (stream was converted); audio starts at the next hour.`);
    }
    return true;
}
// Start one recording for `item` if none is running and the hour has time left.
// Shared by the hourly cron tick and the 60s loop.
async function startIfIdle(item) {
    if (shuttingDown) {
        return;
    }
    if (item.kind === 'video') {
        return videoRecorder.startIfIdle(item);
    }
    const { folder } = item;
    if (!isValidFolder(folder) || !isContainedPath(AUDIO_BASE, folder)) {
        log.error(`recorder: skipping stream ${item.name}: invalid folder ${JSON.stringify(folder)}`);
        return;
    }
    const existing = running.get(folder);
    if (existing) {
        if (!isStaleEntry(existing, currentHourStamp(new Date()))) {
            return;
        }
        // The previous hour's ffmpeg is still in its overlap window: park it as a
        // tail (it ends by its own -t) and start the new hour next to it.
        running.delete(folder);
        const olderTail = tails.get(folder);
        if (olderTail && olderTail !== existing) {
            log.info(`recorder: ${item.name} (folder ${folder}) older tail ffmpeg (${olderTail.stamp}) still running; stopping it.`);
            tails.delete(folder);
            olderTail.intentionalStop = true;
            killStale(olderTail.command);
        }
        if (isTailExpired(existing, Date.now(), OVERLAP_SECONDS)) {
            log.info(`recorder: ${item.name} (folder ${folder}) previous-hour ffmpeg (${existing.stamp}) still running past its window; stopping it.`);
            existing.intentionalStop = true;
            killStale(existing.command);
        } else {
            tails.set(folder, existing);
        }
    }
    if (!handover.mine()) {
        return; // the other recorder does this hour
    }
    // Converted stream: never write into an hour the video kind already owns.
    if (hourBelongsToVideo(folder, currentHourStamp(new Date()), item.name)) {
        return;
    }
    attempts.noteKind(item);
    if (attempts.blocked(folder)) {
        return;
    }
    // Mark running synchronously, before the first await.
    const entry = { command: null, intentionalStop: false, stamp: currentHourStamp(new Date()) };
    running.set(folder, entry);
    let spawned = false;
    try {
        // Resolve the source for this attempt (a plain audio URL passes straight through).
        const url = await attempts.resolve(item, () => !shuttingDown && running.get(folder) === entry);
        if (!url) {
            if (!shuttingDown && running.get(folder) === entry) {
                attempts.failed(item, null);
            }
            return;
        }
        // Bounded (<=8s) source probe; resolves null on any failure -> transcode.
        const detected = await detectSource(url);
        if (shuttingDown || !handover.mine()) {
            return;
        }
        if (running.get(folder) !== entry) {
            return; // replaced as stale while probing
        }
        // Hour, time left and output name are all decided here, after the probe,
        // from one clock reading, so the file name always matches the hour.
        const now = new Date();
        const stamp = currentHourStamp(now);
        const secondsLeft = secondsUntilNextHour(now);
        entry.stamp = stamp;
        if (hourBelongsToVideo(folder, stamp, item.name)) {
            return;
        }
        const enc = resolveEncoding(item);
        const dir = path.join(AUDIO_BASE, folder);
        const found = scanHour(dir, folder, stamp);
        const decision = decideStart({
            running: false,
            secondsLeft,
            primaryExists: found.primary.length > 0,
            existingParts: found.parts.map((p) => p.n),
            folder,
            stamp,
            ext: enc.ext,
        });
        if (decision.action === 'skip') {
            return;
        }
        // The stream may have been deleted while we were probing.
        if (!isStreamKnown(folder)) {
            return;
        }
        fs.mkdirSync(dir, { recursive: true });
        const outPath = path.join(dir, decision.outputName);
        if (decision.partNumber === 1) {
            dbWrite('start', (db) => recordingsDb.upsertRecordingStart(db, { folder, stamp, ext: enc.ext, mediaType: 'audio' }));
        } else {
            dbWrite('segment', (db) => recordingsDb.markSegment(db, { folder, stamp, attempt: decision.partNumber - 1 }));
        }
        const startedAt = Date.now();
        const command = spawnFfmpeg({ ...item, url }, outPath, secondsLeft + OVERLAP_SECONDS, detected);
        entry.command = command;
        watch(entry, command, [outPath], startedAt, (ranMs) => attempts.clean(item, ranMs));
        let settled = false;
        const onExit = async (reason, clean) => {
            if (settled) {
                return;
            }
            settled = true;
            entry.exited = true;
            try {
                const res = await cleanupEmptyAttempt(outPath);
                if (!res.kept) {
                    // A deleted stream's folder is gone on purpose: not an error.
                    const gone = entry.intentionalStop && res.reason === 'missing';
                    (gone ? log.info : log.error)(`recorder: ${item.name} (folder ${folder}) attempt left no usable audio (${res.reason}); removed.`);
                }
                syncRow(folder, stamp);
            } catch (err) {
                log.error(`recorder: post-exit handling for ${folder} failed:`, err);
            }
            // Only remove our own entry: a stale-kill may have replaced it.
            if (running.get(folder) === entry) {
                running.delete(folder);
            }
            if (tails.get(folder) === entry) {
                tails.delete(folder);
            }
            if (entry.intentionalStop || shuttingDown) {
                log.info(`recorder: ffmpeg for ${item.name} (folder ${folder}) stopped (${reason}).`);
                return;
            }
            const runMs = runLength(entry);
            if (entry.stalled) {
                attempts.failed(item, runMs, 'recording stopped writing');
                restartNow(folder, item);
                return;
            }
            if (!clean) {
                attempts.failed(item, runMs, 'recording ended with an error');
                log.error(`recorder: ffmpeg for ${item.name} (folder ${folder}) failed (${redactUrls(reason)}); the 60s loop will retry.`);
                return;
            }
            // Already counted while it ran: do not clear newer failures.
            if (!entry.healthy) {
                attempts.clean(item, runMs);
            }
            if (runMs >= IMMEDIATE_RESTART_MIN_RUN_MS) {
                restartNow(folder, item);
            }
        };
        command
            .on('start', () => log.info(`Started recording for ${item.name} in folder ${folder} -> ${decision.outputName}.`))
            .on('error', (err) => { onExit(`error: ${redactUrls(err.message)}`, false); })
            .on('end', () => { onExit('finished', true); });
        command.run();
        spawned = true;
    } catch (err) {
        attempts.failed(item, null, 'start failed');
        log.error(`recorder: start for ${folder} failed: ${redactUrls(err && err.message)}`);
    } finally {
        if (!spawned && running.get(folder) === entry) {
            running.delete(folder);
        }
        if (!spawned && tails.get(folder) === entry) {
            tails.delete(folder);
        }
    }
}

function startAll(reason) {
    const streams = readStreams();
    streams.forEach((item) => {
        startIfIdle(item).catch((err) => {
            log.error(`recorder: start (${reason}) for ${item.folder} failed:`, err);
        });
    });
}

// Stop previous-hour ffmpegs that outlived their overlap window (hung source).
// Normal tails end by their own -t and never reach this.
function reapTails() {
    const now = Date.now();
    for (const [folder, entry] of tails) {
        if (isTailExpired(entry, now, OVERLAP_SECONDS)) {
            log.info(`recorder: folder ${folder} previous-hour ffmpeg (${entry.stamp}) still running past its window; stopping it.`);
            tails.delete(folder);
            entry.intentionalStop = true;
            killStale(entry.command);
        }
    }
}

const checkStalls = createStallWatch({
    running,
    currentStamp: () => currentHourStamp(new Date()),
    stop: killStale,
    log,
});

// Every REAP_INTERVAL_MS and at each hour change: is this still the recorder that has
// to record? The previous hour always runs on to its normal end.
let wasMine = true;
let ready = false;
function handoverTick() {
    if (shuttingDown) {
        return;
    }
    handover.sync({ active: running.size + tails.size, ready });
    const mine = handover.mine();
    if (mine === wasMine) {
        return;
    }
    wasMine = mine;
    if (mine) {
        log.info('recorder: this recorder records from now on.');
        startAll('handover');
        return;
    }
    log.info('recorder: another recorder records from now on; this one starts nothing new.');
    const stamp = currentHourStamp(new Date());
    for (const entry of running.values()) {
        if (entry.stamp === stamp && entry.command) {
            entry.intentionalStop = true;
            killStale(entry.command);
        }
    }
}

// The 60s supervision pass: re-read streams (picks up added/edited ones), start
// any that are not running, and write the heartbeat.
function superviseTick() {
    writeHeartbeat();
    try {
        reapTails();
        reapRemovedTick();
        startAll('loop');
    } catch (err) {
        log.error('recorder: error during supervision pass:', err);
    }
}

// Hourly cron tick at the recorder minute: same startIfIdle path as the loop.
function recordingTick() {
    writeHeartbeat();
    try {
        log.info(`Hourly tick at ${String(new Date().getHours()).padStart(2, '0')}:${currentMinute.toString().padStart(2, '0')}.`);
        startAll('hourly');
    } catch (err) {
        log.error('recorder: error during scheduled recording tick:', err);
    }
}

let task = cron.schedule(`${currentMinute} * * * *`, recordingTick);
// With an overlap nothing ends at :00 any more, so start the new hour explicitly.
// startIfIdle is idempotent; this may coincide with the recorder_minute tick.
let rolloverTask = cron.schedule('0 * * * *', () => {
    handoverTick();
    startAll('rollover');
});

// Hot-reschedule: re-read recorder_minute from the DB and replace the cron task
// when it changed (first re-reads sooner, then every 5 minutes).
const RESCHEDULE_STEADY_MS = 5 * 60 * 1000;
const RESCHEDULE_FIRST_RETRIES_MS = [15 * 1000, 60 * 1000];
let rescheduleTimer = null;
function rescheduleCheck() {
    try {
        const newMinute = readRecorderMinute();
        if (newMinute !== currentMinute) {
            task.stop();
            task = cron.schedule(`${newMinute} * * * *`, recordingTick);
            log.info(`recorder: recorder_minute changed from ${currentMinute} to ${newMinute}; rescheduled to run at xx:${newMinute.toString().padStart(2, '0')}.`);
            currentMinute = newMinute;
        }
    } catch (err) {
        log.error('recorder: re-read/reschedule check failed:', err);
    }
}
function scheduleReread(delays) {
    if (shuttingDown) {
        return;
    }
    const [next, ...rest] = delays;
    rescheduleTimer = setTimeout(() => {
        rescheduleCheck();
        scheduleReread(rest);
    }, next !== undefined ? next : RESCHEDULE_STEADY_MS);
    rescheduleTimer.unref();
}
scheduleReread(RESCHEDULE_FIRST_RETRIES_MS);

// --- Graceful shutdown -------------------------------------------------------
// SIGTERM every running ffmpeg so each file is closed, not truncated, wait for
// the post-exit cleanup, and exit 0 (bounded by SHUTDOWN_GRACE_MS < compose
// stop_grace_period).
const SHUTDOWN_GRACE_MS = 8000;
let superviseTimer = null;
let reapTimer = null;
let stallTimer = null;
function shutdown(signal) {
    if (shuttingDown) {
        return;
    }
    shuttingDown = true;
    log.info(`recorder: received ${signal}, shutting down gracefully (finalizing ${running.size + tails.size} active recording(s)).`);
    try {
        task.stop();
        rolloverTask.stop();
    } catch (err) {
        log.error('recorder: error stopping cron task during shutdown:', err);
    }
    if (rescheduleTimer) {
        clearTimeout(rescheduleTimer);
        rescheduleTimer = null;
    }
    if (superviseTimer) {
        clearInterval(superviseTimer);
        superviseTimer = null;
    }
    if (reapTimer) {
        clearInterval(reapTimer);
        reapTimer = null;
    }
    if (stallTimer) {
        clearInterval(stallTimer);
        stallTimer = null;
    }
    handover.leave();
    for (const [folder, entry] of running) {
        // No command yet = still inside the source probe; startIfIdle bails itself.
        if (!entry.command) {
            running.delete(folder);
            continue;
        }
        entry.intentionalStop = true;
        try {
            entry.command.kill('SIGTERM');
        } catch (err) {
            log.error(`recorder: error finalizing recording for ${folder} during shutdown:`, err);
        }
    }
    for (const [folder, entry] of tails) {
        if (!entry.command) {
            tails.delete(folder);
            continue;
        }
        entry.intentionalStop = true;
        try {
            entry.command.kill('SIGTERM');
        } catch (err) {
            log.error(`recorder: error finalizing tail recording for ${folder} during shutdown:`, err);
        }
    }
    const finish = () => {
        log.info('recorder: shutdown complete, exiting 0.');
        process.exit(0);
    };
    const poll = setInterval(() => {
        if (running.size === 0 && tails.size === 0) {
            clearInterval(poll);
            finish();
        }
    }, 200);
    poll.unref();
    setTimeout(() => {
        clearInterval(poll);
        if (running.size + tails.size > 0) {
            log.error(`recorder: ${running.size + tails.size} recording(s) did not finalize within ${SHUTDOWN_GRACE_MS}ms; exiting 0 anyway.`);
        }
        finish();
    }, SHUTDOWN_GRACE_MS).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// --- Boot ---------------------------------------------------------------------
handoverTick();
writeHeartbeat();
selfCheck([AUDIO_BASE, VIDEO_BASE]).then(
    () => { ready = true; },
    (err) => log.error('recorder: self check failed, not taking over from another recorder:', err.message)
);
try {
    const swept = bootCleanupAll({ audioBase: AUDIO_BASE, videoBase: VIDEO_BASE }, readStreams());
    if (swept.dirs || swept.files) {
        log.info(`recorder: boot cleanup removed ${swept.dirs} legacy dir(s) and ${swept.files} temp file(s).`);
    }
} catch (err) {
    log.error('recorder: boot cleanup failed (continuing):', err);
}
superviseTimer = setInterval(superviseTick, SUPERVISE_INTERVAL_MS);
reapTimer = setInterval(() => {
    handoverTick();
    reapRemovedTick();
}, REAP_INTERVAL_MS);
stallTimer = setInterval(checkStalls, CHECK_INTERVAL_MS);
superviseTick();
