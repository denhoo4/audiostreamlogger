/**
 * Video branch of the recorder (kind=video). recorder.js dispatches here from
 * startIfIdle; the audio branch there is untouched.
 *
 * One ffmpeg process, one input, TWO outputs: the video file (stream copy) and the
 * audio companion (the same audio track, -vn -c:a copy) written into the derived
 * `<folder>-audio` folder. Every attempt resolves the source URL again (it may be
 * tokenised); that URL is never logged and never stored.
 *
 * All collaborators are injected so tests run without ffmpeg, DB or network.
 */
const fs = require('fs');
const path = require('path');
const { isValidFolder, isContainedPath } = require('./folder-utils');
const { decideStart, scanHour, isStaleEntry, otherKindHasHour } = require('./supervise');
const { segmentOutputName, videoStartBackoffMs, nextVideoFailures } = require('./backoff-helpers');
const { videoOutputOptions, audioCompanionOptions, chooseContainerAndExt } = require('./video-options');
const { secondsUntilNextHour, currentHourStamp } = require('./time-helpers');
const { isTailExpired } = require('./record-window');

const INPUT_STALL_TIMEOUT_US = 20 * 1000 * 1000;
const RESOLVE_TRIES = 3;
const RESOLVE_RETRY_MS = 10 * 1000;
// Same threshold as the audio branch: a clean end after this long restarts at once.
const IMMEDIATE_RESTART_MIN_RUN_MS = 60 * 1000;

// VIDEO_TEST_SECS: positive integer = fixed -t for video recordings (test only).
function parseVideoTestSecs(env = process.env) {
    const raw = env.VIDEO_TEST_SECS;
    if (raw === undefined || raw === '') {
        return null;
    }
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
}

// Strip anything URL-shaped from a message before it reaches the log.
function redact(text) {
    return String(text).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>');
}

function createVideoRecorder({
    ffmpegFactory = () => require('fluent-ffmpeg')(),
    videoBase,
    audioBase,
    running,
    tails,
    overlapSeconds = 0,
    testSecs = null,
    isShuttingDown = () => false,
    killStale = () => {},
    dbWrite,
    recordingsDb,
    resolveStreamUrl,
    detectVideo,
    cleanupEmptyAttempt,
    isStreamKnown = () => true,
    // Restart after a clean hour: recorder.js re-reads the stream row so a changed
    // kind/url applies. The default keeps the captured item (tests, old behaviour).
    restart = (folder, item) => startIfIdle(item),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => new Date(),
    log,
}) {
    // Per folder: consecutive failed starts and the earliest next start.
    const backoff = new Map();
    // folder -> stamp already logged by the hour guard (one info line per hour).
    const guardLogged = new Map();
    function hourBelongsToAudio(folder, stamp) {
        if (!otherKindHasHour(audioBase, folder, stamp)) {
            return false;
        }
        if (guardLogged.get(folder) !== stamp) {
            guardLogged.set(folder, stamp);
            log.info(`recorder: folder ${folder} already has an audio recording for ${stamp} (stream was converted); video starts at the next hour.`);
        }
        return true;
    }

    function syncRowIn(base, folder, stamp) {
        const dir = path.join(base, folder);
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

    // Resolve a fresh URL: up to 3 tries 10 s apart. Returns the URL or null.
    async function resolveWithRetry(item, entry) {
        for (let i = 0; i < RESOLVE_TRIES; i++) {
            if (isShuttingDown() || running.get(item.folder) !== entry) {
                return null;
            }
            try {
                const res = await resolveStreamUrl(item);
                if (res && typeof res.url === 'string' && res.url) {
                    return res.url;
                }
                log.error(`recorder: resolver for ${item.name} (folder ${item.folder}) returned no URL (try ${i + 1}/${RESOLVE_TRIES}).`);
            } catch (err) {
                log.error(`recorder: resolving ${item.name} (folder ${item.folder}) failed (try ${i + 1}/${RESOLVE_TRIES}): ${redact(err && err.message)}`);
            }
            if (i < RESOLVE_TRIES - 1) {
                await sleep(RESOLVE_RETRY_MS);
            }
        }
        return null;
    }

    function noteFailure(folder, runMs) {
        const prev = backoff.get(folder) || { failures: 0, notBefore: 0 };
        const failures = nextVideoFailures(prev.failures, runMs);
        const delay = videoStartBackoffMs(failures);
        backoff.set(folder, { failures, notBefore: failures === 0 ? 0 : Date.now() + delay });
        if (failures > 0) {
            log.error(`recorder: video stream folder ${folder} failed to start ${failures}x in a row; next attempt in ${Math.round(delay / 1000)}s.`);
        }
    }

    async function startIfIdle(item) {
        if (isShuttingDown()) {
            return;
        }
        const { folder } = item;
        const audioFolder = item.audio_folder || `${folder}-audio`;
        if (!isValidFolder(folder) || !isContainedPath(videoBase, folder)
            || !isValidFolder(audioFolder) || !isContainedPath(audioBase, audioFolder)) {
            log.error(`recorder: skipping video stream ${item.name}: invalid folder ${JSON.stringify(folder)}`);
            return;
        }
        const existing = running.get(folder);
        if (existing) {
            if (!isStaleEntry(existing, currentHourStamp(now()))) {
                return;
            }
            running.delete(folder);
            const olderTail = tails.get(folder);
            if (olderTail && olderTail !== existing) {
                tails.delete(folder);
                olderTail.intentionalStop = true;
                killStale(olderTail.command);
            }
            if (isTailExpired(existing, Date.now(), overlapSeconds)) {
                existing.intentionalStop = true;
                killStale(existing.command);
            } else {
                tails.set(folder, existing);
            }
        }
        const bo = backoff.get(folder);
        if (bo && Date.now() < bo.notBefore) {
            return;
        }
        // Converted stream: never write into an hour the audio kind already owns.
        if (hourBelongsToAudio(folder, currentHourStamp(now()))) {
            return;
        }

        // Mark running synchronously, before the first await.
        const entry = { command: null, intentionalStop: false, stamp: currentHourStamp(now()) };
        running.set(folder, entry);
        let spawned = false;
        try {
            const url = await resolveWithRetry(item, entry);
            if (!url) {
                if (!isShuttingDown() && running.get(folder) === entry) {
                    noteFailure(folder, null);
                }
                return;
            }
            const detected = await detectVideo(url);
            if (isShuttingDown() || running.get(folder) !== entry) {
                return;
            }
            if (!detected) {
                log.error(`recorder: probe of ${item.name} (folder ${folder}) failed or found no video stream.`);
                noteFailure(folder, null);
                return;
            }

            // Hour, time left and file names come from one clock reading taken after
            // resolve + probe, so the file name always matches the hour.
            const t = now();
            const stamp = currentHourStamp(t);
            const secondsLeft = secondsUntilNextHour(t);
            entry.stamp = stamp;
            if (hourBelongsToAudio(folder, stamp)) {
                return;
            }
            const { videoExt, audioExt } = chooseContainerAndExt(detected);
            const audioOpts = audioCompanionOptions(detected);
            if (!audioOpts) {
                log.warn(`recorder: ${item.name} (folder ${folder}) has ${detected.audioCodec ? `audio codec ${detected.audioCodec}, which cannot be extracted` : 'no audio track'}; recording video only, no audio version.`);
            }
            const vDir = path.join(videoBase, folder);
            const aDir = path.join(audioBase, audioFolder);
            const vFound = scanHour(vDir, folder, stamp);
            const vDecision = decideStart({
                running: false,
                secondsLeft,
                primaryExists: vFound.primary.length > 0,
                existingParts: vFound.parts.map((p) => p.n),
                folder,
                stamp,
                ext: videoExt,
            });
            if (vDecision.action === 'skip') {
                return;
            }
            // Part numbers of the two folders stay aligned (same N for both files).
            let partNumber = vDecision.partNumber;
            if (audioOpts) {
                const aFound = scanHour(aDir, audioFolder, stamp);
                const aDecision = decideStart({
                    running: false,
                    secondsLeft,
                    primaryExists: aFound.primary.length > 0,
                    existingParts: aFound.parts.map((p) => p.n),
                    folder: audioFolder,
                    stamp,
                    ext: audioExt,
                });
                if (aDecision.action === 'start') {
                    partNumber = Math.max(partNumber, aDecision.partNumber);
                }
            }
            const videoName = segmentOutputName(folder, stamp, partNumber - 1, videoExt);
            const audioName = audioOpts ? segmentOutputName(audioFolder, stamp, partNumber - 1, audioExt) : null;
            // The stream may have been deleted while we were probing/resolving.
            if (!isStreamKnown(folder)) {
                return;
            }
            fs.mkdirSync(vDir, { recursive: true });
            const videoPath = path.join(vDir, videoName);
            let audioPath = null;
            if (audioName) {
                fs.mkdirSync(aDir, { recursive: true });
                audioPath = path.join(aDir, audioName);
            }

            const folders = [{ folder, ext: videoExt, mediaType: 'video' }];
            if (audioName) {
                folders.push({ folder: audioFolder, ext: audioExt, mediaType: 'audio' });
            }
            for (const f of folders) {
                if (partNumber === 1) {
                    dbWrite('start', (db) => recordingsDb.upsertRecordingStart(db, { folder: f.folder, stamp, ext: f.ext, mediaType: f.mediaType }));
                } else {
                    dbWrite('segment', (db) => recordingsDb.markSegment(db, { folder: f.folder, stamp, attempt: partNumber - 1 }));
                }
            }
            dbWrite('video-info', (db) => recordingsDb.setVideoInfo(db, {
                folder, stamp, videoCodec: detected.videoCodec, width: detected.width, height: detected.height,
            }));

            const duration = testSecs || secondsLeft + overlapSeconds;
            const command = ffmpegFactory()
                .input(url)
                .inputOptions('-rw_timeout', String(INPUT_STALL_TIMEOUT_US))
                .inputOptions('-user_agent', `${item.name} Logger`)
                .output(videoPath)
                .outputOptions(videoOutputOptions(detected))
                .duration(duration);
            if (audioPath) {
                command.output(audioPath).outputOptions(audioOpts).duration(duration);
            }
            entry.command = command;
            const startedAt = Date.now();
            let settled = false;
            const onExit = async (reason, clean) => {
                if (settled) {
                    return;
                }
                settled = true;
                try {
                    // A video without audio must not be dropped for lacking an audio stream.
                    const videoCheck = detected.audioCodec ? {} : { runFfprobe: probeVideoStream };
                    const vres = await cleanupEmptyAttempt(videoPath, videoCheck);
                    if (!vres.kept) {
                        const gone = entry.intentionalStop && vres.reason === 'missing';
                        (gone ? log.info : log.error)(`recorder: ${item.name} (folder ${folder}) attempt left no usable video (${vres.reason}); removed.`);
                    }
                    if (audioPath) {
                        const ares = await cleanupEmptyAttempt(audioPath);
                        if (!ares.kept) {
                            const gone = entry.intentionalStop && ares.reason === 'missing';
                            (gone ? log.info : log.error)(`recorder: ${item.name} (folder ${audioFolder}) attempt left no usable audio (${ares.reason}); removed.`);
                        }
                    }
                    syncRowIn(videoBase, folder, stamp);
                    if (audioPath) {
                        syncRowIn(audioBase, audioFolder, stamp);
                    }
                } catch (err) {
                    log.error(`recorder: post-exit handling for ${folder} failed:`, err);
                }
                if (running.get(folder) === entry) {
                    running.delete(folder);
                }
                if (tails.get(folder) === entry) {
                    tails.delete(folder);
                }
                const runMs = Date.now() - startedAt;
                if (entry.intentionalStop || isShuttingDown()) {
                    log.info(`recorder: ffmpeg for ${item.name} (folder ${folder}) stopped (${redact(reason)}).`);
                    return;
                }
                if (clean) {
                    backoff.delete(folder);
                } else {
                    noteFailure(folder, runMs);
                }
                if (!clean) {
                    log.error(`recorder: ffmpeg for ${item.name} (folder ${folder}) failed (${redact(reason)}); the 60s loop will retry.`);
                    return;
                }
                // VIDEO_TEST_SECS runs once: no immediate restart.
                if (!testSecs && runMs >= IMMEDIATE_RESTART_MIN_RUN_MS) {
                    Promise.resolve(restart(folder, item)).catch((err) => log.error(`recorder: restart for ${folder} failed:`, err));
                }
            };
            command
                // The command line contains the tokenised URL: never log it.
                .on('start', () => log.info(`Started video recording for ${item.name} in folder ${folder} -> ${videoName}${audioName ? ` + ${audioName}` : ''} (${duration}s).`))
                .on('error', (err) => { onExit(`error: ${redact(err && err.message)}`, false); })
                .on('end', () => { onExit('finished', true); });
            command.run();
            spawned = true;
        } catch (err) {
            log.error(`recorder: start for video folder ${folder} failed: ${redact(err && err.message)}`);
            noteFailure(folder, null);
        } finally {
            if (!spawned && running.get(folder) === entry) {
                running.delete(folder);
            }
            if (!spawned && tails.get(folder) === entry) {
                tails.delete(folder);
            }
        }
    }

    const forget = (folder) => backoff.delete(folder);
    return { startIfIdle, backoff, forget };
}

// ffprobe runner for the empty-attempt check of a video file without audio.
function probeVideoStream(args) {
    const { defaultRunFfprobe } = require('./cleanup-attempt');
    return defaultRunFfprobe(args.map((a) => (a === 'a' ? 'v' : a)));
}

module.exports = { createVideoRecorder, parseVideoTestSecs, redact, RESOLVE_TRIES, RESOLVE_RETRY_MS };
