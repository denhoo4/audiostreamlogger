/**
 * In-progress capture work-dir + sidecar helpers (Phases 1+2 — FEAT-002).
 *
 * Capture no longer writes the primary `<folder>-<stamp>.<ext>` directly. Each
 * hour's fragments are written to a HIDDEN per-hour work dir
 *   audio/<folder>/.inprogress/<stamp>/
 * as offset-named fragments `<startOffset>-<attempt>.<ext>`, with a single
 * atomic per-hour `state.json` sidecar describing what has been captured so the
 * idempotent finalise can tile the fragments onto the 3600s timeline later
 * (buildTimeline/finalizeHour, FEAT-001). The `.inprogress` dir is a dotfile so
 * it is excluded from every audio-tree walk (reconcile/peakgen/cleaner/backfill).
 *
 * The path/name builders here are PURE (no fs): they only compose strings, so
 * they unit-test in isolation (mirrors time-helpers.js / backoff-helpers.js).
 * readState/writeState are the only impure surface — writeState is ATOMIC
 * (temp file + fs.renameSync) so a crash mid-write never leaves a half-written
 * sidecar, and readState returns null for a missing/garbage sidecar so callers
 * treat "no usable state" the same as "no sidecar".
 *
 * Sidecar shape (design §3.4):
 *   {
 *     folder,            // stream folder name
 *     stamp,             // 'YYYY-MM-DD-HH'
 *     ext,               // resolved codec extension (mp3/opus/flac/aac)
 *     copyEligible,      // bool — source matched configured codec + copy container
 *     fragments: [       // ordered by append; buildTimeline re-sorts by offset
 *       { file, startOffset, plannedDuration, attempt, status, actualDuration? }
 *     ]
 *   }
 * `status` is 'open' while ffmpeg is still writing a fragment and 'closed' once
 * it ends/errors (with actualDuration set from the observed capture length).
 */
const fs = require('fs');
const path = require('path');
const { measureFragmentDuration } = require('./measure-duration');

// The hidden work-dir name lives under each stream folder. A single constant so
// the dotfile-exclusion walks (isIgnoredEntry) and the path builder agree.
const INPROGRESS_DIR = '.inprogress';

// Sidecar filename inside the per-hour work dir.
const STATE_FILE = 'state.json';

/**
 * Absolute (or audioBase-relative) path to the per-hour work dir:
 *   <audioBase>/<folder>/.inprogress/<stamp>
 * PURE string composition — does NOT create the directory.
 */
function inprogressDir(audioBase, folder, stamp) {
    return path.join(audioBase, folder, INPROGRESS_DIR, stamp);
}

/**
 * Offset-named fragment filename `<startOffset>-<attempt>.<ext>`. The leading
 * startOffset (whole seconds from the top of the hour) is what buildTimeline
 * tiles on; the attempt disambiguates two fragments that happen to start at the
 * same offset. Non-finite/negative inputs clamp to 0 so a bad caller can never
 * produce a path-traversal or NaN name.
 */
function fragmentName(startOffset, attempt, ext = 'mp3') {
    const off = Number.isFinite(startOffset) && startOffset > 0 ? Math.floor(startOffset) : 0;
    const att = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
    return `${off}-${att}.${ext}`;
}

/**
 * Read + parse the sidecar at `<dir>/state.json`. Returns the parsed object, or
 * null for a missing file / unreadable dir / unparseable JSON (callers treat a
 * null state the same as "no in-progress work"). Never throws.
 */
function readState(dir) {
    try {
        const raw = fs.readFileSync(path.join(dir, STATE_FILE), 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return null;
        }
        if (!Array.isArray(parsed.fragments)) {
            parsed.fragments = [];
        }
        return parsed;
    } catch {
        return null;
    }
}

/**
 * Atomically write the sidecar to `<dir>/state.json`: write a temp file in the
 * same dir then fs.renameSync over the target (rename is atomic within a
 * filesystem), so a reader never observes a half-written sidecar and a crash
 * mid-write leaves the previous good state intact. Assumes `dir` already exists
 * (callers mkdirSync it before the first write).
 */
function writeState(dir, state) {
    const target = path.join(dir, STATE_FILE);
    // A per-write-unique temp name in the SAME dir keeps the rename atomic
    // (cross-dir renames are not guaranteed atomic) and avoids two concurrent
    // writers clobbering each other's temp file.
    const tmp = path.join(dir, `.state.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, target);
}

/**
 * Close + MEASURE any still-`open` fragment in the per-hour sidecar BEFORE the
 * canonical finalise builds its timeline (finalise-silence-fix).
 *
 * WHY THIS EXISTS — the "every normal hour finalises to pure silence" regression
 * -----------------------------------------------------------------------------
 * A HEALTHY stream captures the whole hour as ONE fragment whose sidecar entry
 * stays `status:"open"` until `closeFragment()` (in recorder.js's
 * superviseStream) runs on ffmpeg end/error and measures its real length. The
 * canonical hour-boundary / cron-backstop finalise can build its timeline while
 * that final fragment is STILL open, and `buildTimeline` drops every `open`
 * fragment (the `!f.open` guard) — so the whole hour is silence-padded to 3600s
 * even though real audio sits on disk.
 *
 * The distinction this helper encodes:
 *   - A NORMAL final fragment still being written at the natural hour boundary
 *     has a real, measurable encoded length on disk → we CLOSE it in place (flip
 *     to `status:"closed"` with its measured `actualDuration`) so buildTimeline
 *     INCLUDES it.
 *   - A genuinely CRASH-ORPHANED open fragment (a PAST hour the recorder was
 *     SIGKILLed on before closeFragment ran) has no measurable length — the file
 *     is missing / zero-byte / unreadable, so `measureFragmentDuration` returns
 *     null — and we LEAVE it `open` so buildTimeline still EXCLUDES it and its
 *     range becomes silence (exactly today's safe behaviour).
 *
 * BEST-EFFORT: this never throws. It reuses the authoritative file-based
 * `measureFragmentDuration` (never wall-clock), and the measure seam + fs are
 * injectable so it unit-tests without a real ffprobe. A fragment that already
 * carries a usable `actualDuration` is left untouched (idempotent). Returns the
 * number of fragments it closed.
 *
 * @param {string} workDir the `.inprogress/<stamp>` dir holding state.json + fragments.
 * @param {object} [deps]  injectable seams: { measure, readState, writeState, log }.
 * @returns {number} how many open fragments were closed+measured in place.
 */
function closeOpenFragments(workDir, deps = {}) {
    const measure = deps.measure || measureFragmentDuration;
    const read = deps.readState || readState;
    const write = deps.writeState || writeState;
    const log = deps.log || console;

    let closed = 0;
    try {
        const state = read(workDir);
        if (!state || !Array.isArray(state.fragments) || state.fragments.length === 0) {
            return 0;
        }
        let mutated = false;
        for (const frag of state.fragments) {
            if (!frag || frag.status !== 'open') {
                continue;
            }
            // Already measured (closeFragment ran but status was left open): just
            // flip the status so buildTimeline includes it.
            if (Number.isFinite(frag.actualDuration) && frag.actualDuration > 0) {
                frag.status = 'closed';
                mutated = true;
                closed += 1;
                continue;
            }
            if (typeof frag.file !== 'string' || frag.file.length === 0) {
                continue; // nothing to measure — leave open (orphan).
            }
            let measured = null;
            try {
                measured = measure(path.join(workDir, frag.file), frag.ext || state.ext);
            } catch {
                measured = null; // defensive: measure must never throw here.
            }
            if (Number.isFinite(measured) && measured > 0) {
                // A real, measurable length → this is the normal final fragment.
                frag.status = 'closed';
                frag.actualDuration = Math.round(measured * 1000) / 1000;
                mutated = true;
                closed += 1;
            } else {
                // Unmeasurable → genuinely crash-orphaned. Leave it open so
                // buildTimeline excludes it and its range becomes silence.
                (log.warn || log.error || log.log).call(
                    log,
                    `recorder: open fragment ${JSON.stringify(frag.file)} in ${workDir} is unmeasurable; leaving orphaned (its range becomes silence).`,
                );
            }
        }
        if (mutated) {
            write(workDir, state);
        }
    } catch (err) {
        // Best-effort: a failure here must never block/crash the finalise.
        (log.error || log.log).call(
            log,
            `recorder: closeOpenFragments failed for ${workDir}:`,
            err && err.message ? err.message : err,
        );
    }
    return closed;
}

module.exports = {
    INPROGRESS_DIR,
    STATE_FILE,
    inprogressDir,
    fragmentName,
    readState,
    writeState,
    closeOpenFragments,
};
