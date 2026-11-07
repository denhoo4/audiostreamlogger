# audiostreamlogger — TODO & status

Living document for open and future work. The full modernization roadmap and the
whole frontend UI/UX overhaul are done and merged to `origin/main`. For the story of
what was built and why, see [HISTORY.md](HISTORY.md); for how the system fits
together see [ARCHITECTURE.md](ARCHITECTURE.md); for working style and preferences
see [HANDOVER.md](HANDOVER.md).

Last updated: 2026-10-23 (branch `live-preview-silence-fix`: fixed the third live-preview regression — the LIVE current-hour preview finalised to PURE SILENCE because `writeLivePreview` routed its only (still-open) fragment through `buildTimeline`'s open-exclusion; the preview path now MEASURES the open fragment IN PLACE and INCLUDES it (on an in-memory clone, without closing it or touching the sidecar/capture) via a new `includeOpenFragments`, with a bounded ffprobe `timeout`/`maxBuffer` so the growing-file read can never hang; `buildTimeline` and the canonical finalise are unchanged. Earlier, branch `finalise-silence-fix`: fixed the SEVERE regression from `9375e53` where every normal hour finalised to PURE SILENCE — the canonical finalise now CLOSES+MEASURES the healthy stream's still-open final fragment before building the timeline so it is INCLUDED, while a genuinely crash-orphaned open fragment stays excluded; `buildTimeline` and the live-preview open-exclusion are unchanged. Earlier, branch `finalise-duration-fix`: recorder now MEASURES each fragment's real encoded length from the file when it closes instead of trusting the ~3x-too-long wall-clock estimate, `buildTimeline` excludes still-open fragments at the shared choke point, and the live-preview failure path + boot sweep no longer leak `.live-tmp.*`/`.finalize.*` temps — see the checked-off items under "Bugs / correctness". Earlier, merged to `main`: FEAT-001 fixes the AAC finalised-hour duration regression — worker measures AAC length by frame count, the player forces a full-hour scrubber for past `.aac`, plus a one-off backfill for existing wrong rows; FEAT-002 fixes the unplayable current/in-progress hour — the recorder writes a non-canonical, elapsed-length live preview to `audio/<folder>/.live/<stamp>.<ext>` every ~2.5 min, the api browse surfaces that hour, the cleaner ages stale previews out, and the player's live branch loads the preview via `liveAudioUrl()`; the canonical one-3600s-primary finalise is untouched. REMAINING MANUAL STEP: run the one-off AAC duration backfill once from inside a worker container with the real ./data + ./audio mounts — `node handlers/aac-duration-backfill.js` — to correct existing `.aac` rows with wrong historical durations).

## Current state

Everything shipped is merged and on `origin/main`. Working tree clean. Only the
items below are genuinely open. Completed work (the Mantine UI overhaul, manual
country ordering, the admin content reworks, the player restyle and fixes, the
peak-file model revert, the Refresh-button removal) lives in [HISTORY.md](HISTORY.md).

## Open items

- [x] **wavesurfer.js v8 upgrade (done on `wavesurfer8`).** The player's
      `wavesurfer.js` moved from `7.12.12` to `8.0.5` (Dependabot PR #15) — the
      only dependency change (its regions plugin ships from the same package,
      unchanged import path `wavesurfer.js/dist/plugins/regions.esm.js`). This is
      a MAJOR bump but the public surface this app uses is unchanged: verified
      against the installed v8.0.5 `.d.ts` that `create`/`registerPlugin`/
      `load(url, channelData?, duration?)`/`zoom`/`skip`/`seekTo`/`setTime`/
      `getDuration`/`getCurrentTime`/`getWrapper`/`getScroll` and the regions
      `addRegion`/`clearRegions`/`setOptions`/`start`/`end` all keep their v7
      names and signatures. The three real v8 semantics (`load()` now returns a
      `Promise<void>` that rejects with AbortError on supersession — relevant to
      the live-hour poll, kept fire-and-forget; `getMediaElement()` can return
      null under WebAudio — not called here; `peaks` type widened — assignable)
      are documented in `useWavesurfer.ts` and needed no code change beyond
      comments. The vitest WaveSurfer/Regions mock was migrated to the v8 shape
      (load/play/playPause return promises; region.play(stopAtEnd?)) without
      weakening any behavioral assertion. The lockfile is reproducible (`npm ci`
      clean) and the frontend build + full vitest suite are green on v8 (149
      tests, same as the v7 baseline). Runtime behaviors that the mocked suite
      cannot prove require a browser check — see
      `.agents/tasks/audiostreamlogger-wavesurfer8-2026-10-23/verification.md`.
- [x] **TypeScript 7.0.2 upgrade (merged to `main`, PR #14).** The frontend
      `typescript` devDependency moved from `5.9.3` to `7.0.2` (Dependabot PR #14) —
      the native Go-based `tsgo` compiler. The npm `typescript@7.0.2` package ships
      `bin/tsc` plus 20 per-platform optional binaries under
      `@typescript/typescript-<os>-<arch>` (linux-x64 selected in Docker/CI); `tsc`
      is invoked exactly as before, so the unchanged `tsc -b && vite build` script
      works as-is. No source changes and no type fixes were needed. Verified clean:
      `npm ci` reproducible, a full `tsc -b --force` type-check passes with zero
      errors, `vite build` emits a byte-identical bundle, and the full vitest suite
      is green (149 tests, same baseline). The build/test toolchain (vite 8,
      `@vitejs/plugin-react`, vitest) does its type-stripping via esbuild/rolldown
      and does not consume the TypeScript compiler API, so TS 7's API-compat caveats
      don't apply here; CI needs no change. See
      `.agents/tasks/audiostreamlogger-typescript7-2026-10-23/verification.md`.
- [x] **Mantine v9 upgrade (done on `mantine9`).** All `@mantine/*` packages moved
      from `8.3.18` to the installed `9.7.5` line as one coordinated upgrade
      (`@mantine/core`, `@mantine/dates`, `@mantine/hooks`), with
      `postcss-preset-mantine` aligned. The lockfile is reproducible (`npm ci`
      clean) and the frontend build + full vitest suite are green on v9. This
      single coordinated upgrade supersedes the split Dependabot PRs #16 and #17
      (which bumped individual Mantine packages piecemeal) — close those as
      done-by-this-upgrade.
- [x] **AAC stream support + Test auto-detect (done on `aac-copy-support`).** AAC
      is now a first-class recordable codec alongside mp3/opus/flac (raw ADTS
      `.aac`, lossy bitrate set `[96,128,160,192,256,320]`). Full stack:
      - **API** — `aac` validates like any lossy codec; a pure `lib/codec-detect.js`
        owns copy-eligibility / bitrate-snap / suggestion, and the Test probe
        (`lib/probe-stream-url.js`) runs an injectable `ffprobe` seam on a terminal
        2xx to return `detectedCodec` / `detectedBitrateKbps` / `formatName` /
        `suggested` (mp3/192 fallback).
      - **Recorder** — records in the configured codec and **copies** the source
        bytes (`-c:a copy`, no resample, configured bitrate ignored) only when the
        detected source codec equals the configured codec and the container is
        copy-eligible (mp3/`mp3`, aac/`aac`|`adts`); otherwise it transcodes. The
        ffprobe detect is bounded and SIGTERM-safe.
      - **Worker** — `.aac` is recognized everywhere audio extensions are
        enumerated and peaked via a decode-to-WAV pipe (audiowaveform 1.10.2 can't
        read raw ADTS directly); mp3/opus/flac keep the direct path.
      - **Frontend** — `aac` is a `Codec` + `CODEC_OPTIONS` entry; a successful Test
        pre-fills the editor codec/bitrate from `suggested` (snapped to the codec's
        set, mp3/192 fallback for an unknown codec), leaving the user free to
        override; the probe still never saves.
      All four suites pass with the new cases, and the real-image AAC
      encode/copy/peak-pipe/transcode smokes are green.
- [x] **Mobile player button layout.** On a mobile device the player controls wrap
      unattractively. Lay them out more symmetrically and keep the play/pause button
      in a stable centre position. Done: the transport zone is now three centred
      zones (rewind skips | play/pause | forward skips), each skip zone an
      equal-flex group that wraps internally so the negative and positive skips
      stay balanced around the always-centred play/pause at narrow widths.
- [x] **Mobile current-hour seek bug (primary fix on `mobile-seek-fix`).** On a
      mobile device the current (in-progress) hour could only be played from the
      start and the skip buttons did nothing; completed files worked. Root cause:
      the live hour is a growing, header-less MP3 whose media duration is
      Infinity/unknown on mobile, so WaveSurfer's `media.currentTime` seeks were
      dropped. Fix (frontend only): a pure `liveHourElapsedSeconds()` helper
      derives the current hour's length from the Amsterdam wall clock and is passed
      to WaveSurfer as an explicit `load(url, undefined, duration)` for the live
      hour (recomputed each reload/poll), giving getDuration/seekTo/skip a finite
      timeline; past hours keep their precomputed-peaks path unchanged. Verified
      green in the vitest suite. RESIDUAL FOLLOW-UP: an explicit duration fixes
      WaveSurfer's math but the mobile `<audio>` element may still refuse to
      physically seek a growing header-less file — needs an on-device check; if it
      still won't seek, escalate to serving a header-stamped/finalized live-hour
      snapshot (backend, not done here). See
      `.agents/tasks/mobile-seek-verification.md`.

## New backlog (user, 2026-10-23) — grouped by theme

### Bugs / correctness (fix first)
- [x] **DONE — recorder finalise fed a ~3x-too-long (wall-clock) fragment duration
      and read the still-open fragment; temps leaked (user, 2026-10-23; branch
      `finalise-duration-fix`).** Three coupled defects in the recorder
      finalise + live-preview machinery, all fixed:
      1. **Sidecar `actualDuration` was WALL-CLOCK, not real audio.**
         `recorder.js closeFragment` stored `Math.round((Date.now()-startedAtMs)/1000)`
         — the time ffmpeg RAN, which on a stalling source is far longer than the
         audio captured. Measured on the live stack: `joe_nl 40-0.aac` recorded 158s
         vs a real 28.9s (~5.5x), `kiss_fm_germany 40-0.mp3` 193s vs 60.7s (~3.2x);
         a well-behaved `ehr_fm 14-0.mp3` recorded 3600 vs 3595 (correct — proving it
         is wall-clock-vs-real-audio confusion, NOT a fixed factor). `buildTimeline`
         tiles each fragment by its stored duration, so the inflated value broke the
         concat / overran the preview. Fix: a new pure+injectable
         `src/recorder/measure-duration.js` MEASURES each fragment from the encoded
         file when it CLOSES (ffprobe `format=duration` for mp3/opus/flac; AAC frame
         count `nb_read_frames*1024/sample_rate` for raw ADTS `.aac`, reusing the
         worker's proven approach) and stores THAT; wall-clock is kept only as a
         logged last-resort fallback when the probe can't measure.
      2. **Still-OPEN fragment was fed to finalise/preview.** `buildTimeline` now
         drops any fragment with `status:"open"` at the single pure choke point both
         the canonical finalise and the live preview route through (a missing
         `status` counts as closed for legacy sidecars). For that to cover the
         canonical path, `finalize-sidecar.js`'s `rawFragments` projection forwards
         `status: f.status` — without it a crash-orphaned PAST hour (SIGKILLed before
         `closeFragment`) would still be tiled by the open fragment's inflated
         `plannedDuration`. The open fragment's range becomes silence instead, so
         feeding a growing file to ffmpeg (the >120s hang) can no longer happen.
      3. **Temps leaked on failure + the boot sweep missed `.live-tmp.*`.**
         `writeLivePreview` now removes its `.live-tmp.*` on any throw (mirrors the
         existing `.finalize.*` cleanup in `finalize-sidecar.js`), and the boot sweep
         was extracted to a pure `src/recorder/sweep-temps.js` that also descends one
         level into each folder's `.live/` to age out the `.live-tmp.*` backlog.
      Both new recorder files are added to `Dockerfile.recorder`'s COPY list.
      Verified inside docker: recorder `node --test` 174 pass / 8 pure-skip (new
      cases: measured-vs-stored duration, open-fragment exclusion, failure-leaves-no-
      temp, sweep of both temp kinds), worker 86/86; plus REAL-DATA proof on the
      local stack at `localhost:9703` — measured durations match ffprobe within ~1s,
      finalised past hours are exactly ~3600s, the boot sweep removed a 497-temp
      backlog, the current-hour `.live` preview is produced non-blocking, and past
      hours no longer 404. See
      `.agents/tasks/audiostreamlogger-finalise-duration-fix-2026-10-23/verification.md`.
- [x] **DONE — every normal hour finalised to PURE SILENCE (SEVERE regression from
      `9375e53`; branch `finalise-silence-fix`).** Root cause: a HEALTHY stream
      captures the whole hour as ONE fragment that stays `status:"open"` until its
      ffmpeg ends and `closeFragment()` measures the real length. Commit `9375e53`
      made `finalize-sidecar.js` forward `status` into `buildTimeline`, so the
      `!f.open` guard — intended ONLY for a crash-orphaned open fragment — now fired
      on the CANONICAL hour-boundary finalise too: it built its timeline while that
      final fragment was still open, excluded it, found zero usable fragments, and
      silence-padded the entire hour to 3600 s (proven on the local stack:
      `npo_radio_1-2026-11-07-15.mp3` mean AND max volume -91.0 dB vs the good 13h
      at ~-23 dB). Fix (a REFINEMENT of the open-fragment rule, NOT a revert): the
      canonical finalise now CLOSES+MEASURES any still-open fragment of the hour
      BEFORE building the timeline, so a normal final fragment is INCLUDED; only a
      genuinely crash-orphaned open fragment (past hour, unmeasurable file) stays
      open → excluded → its range becomes silence. New
      `closeOpenFragments(workDir,{measure})` in `src/recorder/inprogress.js`
      (reuses `measureFragmentDuration`; a finite >0 measure flips the fragment to
      `closed`, a null measure leaves it open), called from `finalizeIfNeeded`
      (`recorder.js`) after a bounded `stopLiveCaptureForHour` SIGTERMs+awaits the
      hour's live capture so its `closeFragment()` runs. `buildTimeline` and the
      live-preview path are UNCHANGED — live preview still excludes the open
      fragment (deliberate elapsed-length, must not block). Verified inside docker:
      recorder `node --test` 182 pass / 0 fail / 8 skip (7 new cases incl. a
      normal-open-fragment-is-included regression guard and the orphan-stays-excluded
      case), api 296/0, worker 86/0, frontend build + vitest 154/0; plus REAL-DATA
      volumedetect on `localhost:9703` — the fixed canonical finalise over the real
      16h open fragment produced mean -20.0 dB (real audio, matching the good hours),
      duration ≈3600 s, silence ONLY over the uncaptured tail (gapSeconds 1438, not
      the whole hour). See
      `.agents/tasks/audiostreamlogger-finalise-silence-fix-2026-10-23/verification.md`.
- [x] **DONE — LIVE current-hour PREVIEW finalised to PURE SILENCE (third
      live-preview regression; branch `live-preview-silence-fix`).** Root cause:
      the same HEALTHY-stream shape that broke the canonical finalise also broke the
      live preview, but it needs the OPPOSITE fix. A healthy uninterrupted stream
      captures the whole hour as ONE fragment that stays `status:"open"` for the
      entire hour. `writeLivePreview` built its timeline through the shared
      `buildTimeline`, whose `!f.open` filter DROPS every open fragment — correct for
      the canonical path (a crash-orphaned open fragment on a PAST hour must stay
      excluded), but wrong for the live preview, so mid-hour the preview's only
      fragment was dropped and the whole elapsed span became silence. Proven on the
      local stack: `npo_radio_1/.live/2026-11-07-17.mp3` mean AND max -91.0 dB while
      the open fragment `181-0.mp3` was -17.5 dB real audio. Fix (in the live-preview
      path only, `buildTimeline` UNCHANGED): new pure, exported
      `includeOpenFragments(fragments, measure, workDir, stateExt)` in
      `src/recorder/live-preview.js` MEASURES each still-open fragment IN PLACE to its
      CURRENT encoded length (reusing `measureFragmentDuration`) on an IN-MEMORY
      clone and includes it as `status:"closed"` with a rounded `actualDuration`,
      WITHOUT closing the fragment, flipping the on-disk sidecar status, or disturbing
      the ongoing ffmpeg capture; a missing / zero-byte / unreadable / unmeasurable
      open fragment is LEFT OPEN -> excluded -> silence (the safe orphan fallback).
      The measure is a BOUNDED, non-blocking read: `measureFragmentDuration` now
      forwards a hard `timeout` + `maxBuffer` (`deps.execOptions`, default
      `{timeout:10000, maxBuffer:1MiB}`) to every `execFileSync` so an ffprobe of the
      growing file can never hang/OOM the preview tick (the earlier >120s hang mode).
      The canonical hour-boundary finalise, `closeOpenFragments`, and the
      crash-orphan exclusion are UNTOUCHED. Verified inside docker: recorder
      `node --test` 189 pass / 0 fail / 8 skip (new live-preview single-open-fragment
      inclusion test + unmeasurable-falls-back-to-silence + `includeOpenFragments`
      no-mutation/zero-byte/missing + two bounded-exec forwarding cases), api 296/0,
      worker 86/0, frontend build + vitest 154/0; plus REAL-DATA volumedetect on
      `localhost:9703` — BEFORE the current-hour `.live` preview was -91.0 dB silence,
      AFTER the fixed build it is ~-18/-20 dB REAL audio at elapsed length, and the
      canonical hour-boundary finalise is unregressed (`npo_radio_1-2026-11-07-17.mp3`
      -18.0 dB, exactly 01:00:00). See
      `.agents/tasks/audiostreamlogger-live-preview-silence-fix-2026-10-23/verification.md`.
- [ ] **Two regressions from the recorder-hour-resilience redesign (design done,
      2026-10-23; `main` @ ed8abd6).** Investigated read-only; one design proposal
      covers both: `.agents/tasks/aac-duration-and-live-hour-design.md`.
      (1) **AAC hours report 1000+ minutes.** The finalised `.aac` audio is really
          ~3600 s, but raw ADTS has no container duration, so both the worker's
          `ffprobe format=duration` (`probeDurationSeconds`,
          `src/worker/handlers/peakfilegenerator.js:63`) and the browser's
          WaveSurfer decode (past-hour `ws.load(url, peaks)` with no explicit
          duration, `src/frontend/src/App.tsx`) estimate it ~16x too long (same
          ratio as Firefox bug 2001908 for 44.1 kHz AAC). Metadata-only bug.
          Fix: measure AAC duration by frame count / decode (not
          `format=duration`); pass an explicit 3600 s duration to `ws.load` for
          past `.aac` hours. mp3/opus/flac unaffected (real container/stream
          duration). Optional backfill of the bad historical `duration_seconds`.
      (2) **Current (in-progress) hour not playable.** The live hour now exists
          only as hidden `.inprogress/<stamp>/` fragments; the primary
          `<folder>-<stamp>.<ext>` appears only at finalise (top of next hour), so
          the browse tree (`folderContent` regex in `src/api/services/browse.js`)
          never lists it and the live URL 404s. Recommended fix (Option A): a
          periodic partial finalise writing a non-canonical `.live/<stamp>` preview
          (reusing `buildTimeline`/`finalizeHour`), served via `/audio/`, with the
          player's existing live branch + `liveHourElapsedSeconds()` duration;
          canonical hour-boundary finalise and all firm invariants untouched. Open
          sub-decisions (cadence, preview length, recorder-vs-worker, live lag
          acceptability) listed in the design doc.
- [x] **DONE — "Hour completeness & recorder-lifecycle resilience" — one
      coordinated design for ALL the partial/half-hour edge cases (user, 2026-10-23).**
      The user wants every "an hour isn't a full hour" cause designed together, once,
      instead of patched piecemeal, because they are the same problem (the recorder
      being interrupted or mis-cutting the hour). Collect and design for:
      1. **Auto-deploy restarts (NEW, the main real-world cause).** The user runs a
         cronjob every 10 minutes that `git pull`s and `docker compose up -d` when a
         new version exists — which RESTARTS the recorder container MID-HOUR on every
         deploy, truncating the in-progress recording. The design must make the
         recorder survive/resume across a restart so a deploy doesn't leave a half
         hour: e.g. on startup, if a recording for the current hour already exists
         but is short, RESUME/continue capturing the remainder of the current hour
         (the existing startup catch-up records the remainder only when NO file
         exists — extend it to top up a truncated current-hour file), and/or MERGE
         the pre-restart partial with the post-restart remainder into one file at
         hour finalize. Consider a graceful-shutdown handoff so compose stop → start
         loses as little as possible.
      2. **Mid-hour stream drops / `.partN` segments.** A dropped stream is currently
         restarted into `<folder>-<stamp>.partN` (recorder-resilience). The user wants
         a SINGLE file per hour and NO `.partN` files. DECISION NEEDED: (a) accept a
         gap on drop (one file, remainder missing) vs (b) keep capturing on drop then
         MERGE/concat segments into the single `<folder>-<stamp>.<ext>` at hour
         finalize (recommended if no data loss wanted). This is the same merge
         machinery the deploy-restart case needs — design them together.
      3. **AAC hours longer/shorter than one hour.** Per-hour AAC files aren't exactly
         1h (likely the ADTS copy/transcode timestamps or the hour-boundary cut).
         Make AAC hours exactly one hour like the other codecs. May share the
         hour-boundary cutting logic the above cases touch.
      4. **The "one file per hour" invariant everywhere.** Once segments are merged /
         resumes are stitched, the recordings-row / peak-generation / cleaner /
         reconcile / player assumptions should see exactly ONE file per (stream, hour)
         with ~3600s duration. Audit those consumers so they match the new invariant.
      Approach: DESIGN-FIRST workflow (Graphify-driven impact on the recorder
      record/duration/segment/catch-up + the recordings/peak/cleaner consumers)
      resolving the (a)/(b) decision and the restart-resume/merge mechanism, THEN
      implement. Do NOT patch these as three separate quick fixes — they share the
      hour-boundary + segment-merge + resume-on-restart machinery and must be one
      coherent design. (Note: the auto-deploy restart is operational, not a code bug,
      but the recorder should be resilient to it; also worth telling the user a
      zero-downtime recorder deploy or a drain-before-restart could reduce the cut.)
      - DONE and merged to `main` (branch `recorder-hour-resilience`, design under
        `.agents/tasks/audiostreamlogger-recorder-hour-resilience-2026-10-23/`).
        Phase 0 (FEAT-001) DONE: the finalise primitive — a pure
        `buildTimeline(fragments, hourSeconds=3600)` that tiles the hour and
        inserts silence for every gap, plus a `finalizeHour(workDir, outPath, enc,
        {segments})` ffmpeg runner (concat-with-silence path for mp3/opus/flac and
        AAC-with-gap, AAC no-gap copy-remux fast path with no resample). Pure argv
        builders, array-only ffmpeg options. New files `src/recorder/finalize-timeline.js`
        + `finalize-hour.js` (shipped via Dockerfile.recorder); not wired into the
        recorder yet (later phases stitch resumes/merges onto this engine). Note:
        raw ADTS `.aac` hours have no container duration — verify AAC hour length by
        counting frames, not `ffprobe format=duration`.
        Phase 1+2 (FEAT-002) DONE: the recorder core is now wired onto that
        engine. Capture routes through a hidden per-hour work dir
        `audio/<folder>/.inprogress/<stamp>/` writing offset-named fragments
        (`<startOffset>-<attempt>.<ext>`) plus an atomic `state.json` sidecar;
        the primary `<folder>-<stamp>.<ext>` is written ONLY by an idempotent,
        mutex-guarded `finalizeIfNeeded` (triggered by ffmpeg-end, a cron
        past-hour backstop, and a boot resume pass) that lays the fragments on
        the 3600s timeline and fills gaps/down-windows with silence — so a
        mid-hour drop or an update reboot yields exactly ONE ~3600s file with
        silence for the gap, no more `.partN` files. New `src/recorder/inprogress.js`
        (shipped via Dockerfile.recorder) + pure `elapsedThisHour` (time-helpers)
        + pure `currentHourDecision` (catchup-helpers). `.inprogress` is a
        dotfile excluded from every audio-tree walk (reconcile/peakgen/cleaner/
        backfill) via a new `isIgnoredEntry`.
        Phase 3 (FEAT-003) DONE: AAC hour exactness now flows through that
        same shared finalise (resolving item 3 below). An AAC hour captured as
        one unbroken copy-eligible fragment finalises to exactly 3600s via the
        copy-remux fast path (no re-encode, no resample); any gap routes to the
        decode->concat-with-silence->re-encode-AAC path and also lands on exactly
        3600s. A drifting/non-zero source start PTS is re-anchored so the hour is
        still exactly 3600 +/- one AAC frame. Verified by new drifting-PTS
        integration cases in `src/recorder/finalize-hour.int.test.js` (run inside
        the Dockerfile.recorder image; AAC duration measured by frame count, not
        `format=duration`). No production code change was needed — FEAT-001's
        `finalizeHour` already selects copy-vs-concat from the timeline shape and
        FEAT-002 already routes AAC through `finalizeIfNeeded`; FEAT-003 added the
        regression coverage that proves it.
        Phase 4 (FEAT-004) DONE: `.partN` is retired for WRITES (capture only
        ever writes the hidden `.inprogress/<stamp>/` fragments; the legacy
        `.partN` branch is kept for READ back-compat so old multi-part hours on
        disk still parse and fold into ONE `complete` slot — retention ages the
        legacy files out). Additive guarded schema migration
        `migrateRecordingsGapFlag` adds `recordings.gap_seconds` (nullable) +
        `has_silence` (0/1, default 0) — the status CHECK is untouched, a
        gap-padded hour stays `complete`. The recorder finalise now writes the
        per-hour gap flag (silence seconds summed from the timeline) via
        `markComplete`; the two byte-identical reconcile-planner copies and the
        worker row writers fold a multi-part hour to one `complete` slot; the
        cleaner ages out orphaned `.inprogress/<stamp>` work dirs (>2h past their
        hour). The gap flag is surfaced in Recordings & Health: the api summary
        carries `silence_hours` + `gap_seconds_total` and the frontend shows a
        `Gaps` column. This resolves item 2 (single file, no `.partN`) and
        item 4 (one-file-per-hour invariant across the consumers) above.
        Phase 5 (FEAT-005) DONE: deploy restart-minimisation (ops/docs only, no
        app code). `docker-compose.yml` gives the recorder service
        `stop_grace_period: 15s` so Docker waits past recorder.js's 8s SIGTERM
        grace and ffmpeg closes its `.inprogress` fragments cleanly before
        SIGKILL on a `docker compose up -d` recreate. `docs/HANDOVER.md` now
        documents the selective-restart cronjob snippet: it diffs the pulled
        range (`HEAD@{1}..HEAD`), builds a per-service list by grepping
        `^src/recorder/|^Dockerfile.recorder` -> recorder (and the api/worker/
        frontend equivalents), and only `docker compose up -d --build $svc` for
        the changed services — so a frontend/api/worker-only deploy never touches
        the recorder, and when the recorder does bounce, stop_grace_period + the
        boot resume pass means a recreate loses only the brief down-window
        (filled with silence), not the hour. The snippet lives in the user's
        crontab (outside the repo) and is not applied automatically. This
        addresses item 1's operational mitigation (reduce reboots + drain before
        restart).
- [x] **DONE — recorder finalise CRASH-LOOP hotfix (production incident,
      2026-10-23; branch `recorder-finalise-hotfix`, merged to `main`).** After the
      recorder-hour-resilience redesign went to production the recorder
      crash-looped on boot, leaving a pile of empty `.finalize.*` temp files and
      a leftover `.inprogress` dir, and recorded nothing. Root causes:
      (1) **Unhandled rejection killed the process.** `finalizeIfNeeded`'s mutex
          cleanup was a floating `run.finally(cleanup)` whose derived promise
          re-raised the finalise rejection with no handler; under Node's default
          `--unhandled-rejections=throw` (prod node v26) that stray rejection
          crashed the recorder (the stacktrace ending at `finalize-hour.js:181`
          with no "backstop finalise failed" prefix). There was also no
          process-level guard.
      (2) **A missing fragment was fatal.** The per-hour `state.json` ledger
          referenced a fragment (`956-0.mp3`) that did not exist on disk; it was
          fed straight to ffmpeg, which exited 1 ("No such file or directory").
      (3) **Empty `.finalize.*` temps piled up** because the crash happened
          mid-finalise so the temp-cleanup `catch` never ran; no boot sweep
          existed for the backlog.
      (4) **The boot resume pass blocked the current hour** — it was `await`ed
          before `runCatchup`, so a boot-pass crash prevented the current hour
          from ever being scheduled.
      Fix: a fail-safe finalise core (`finalize-sidecar.js`) validates every
      sidecar fragment against the disk BEFORE building the timeline — a
      missing/zero-byte/unreadable fragment is dropped and becomes silence
      (`buildTimeline` widens the surrounding silence so the hour stays exactly
      3600s); an all-missing hour is a clean skip (no broken/empty file, no
      crash) with the orphaned work dir removed; a failed finalise removes its
      own temp before re-throwing. The mutex cleanup is now
      `run.then(cleanup, cleanup).catch(()=>{})` so no derived promise is left
      unhandled. Added `process.on('unhandledRejection')` + `uncaughtException`
      guards that LOG and keep running (never `process.exit`). Added a boot-time
      sweep of stale `.finalize.*` temps (contained-folder-guarded). Re-ordered
      the boot IIFE so current-hour catch-up is scheduled FIRST and the
      best-effort past-hour resume runs AFTER without blocking it. New tests:
      `finalize-sidecar.test.js` (pure fail-safe + boot-isolation + mutex-cleanup
      cases), `finalize-missing-fragment.int.test.js` (ffmpeg regression
      reproducing the exact `956-0.mp3` + stale-temps production state), and
      `filterUsableFragments` unit cases in `finalize-timeline.test.js`. Recorder
      suite: 141 pass / 8 skip pure (was 131/5), 149 pass / 0 skip with ffmpeg.
      No firm invariant regressed (one ~3600s file per hour with silence for
      gaps; `.partN` still read, never written; AAC copy-remux when no gap;
      idempotent finalise). See
      `.agents/tasks/audiostreamlogger-recorder-finalise-hotfix-2026-10-23/verification.md`.
- [x] **DONE — AAC finalised-hour duration reported ~16x too long + can't
      play the current hour (user, 2026-10-23; branch `aac-duration-live-hour`,
      review APPROVED, NOT yet merged/pushed).** Both regressions resolved on the
      branch: FEAT-001 fixes the ~16x-too-long AAC duration and FEAT-002 makes the
      current/in-progress hour playable via the `.live` preview. Details below.
      The user saw every AAC hour report >1000 minutes and could only play PAST
      hours. Root cause for the duration: a raw ADTS `.aac` has no container
      duration, so `ffprobe format=duration` (and the browser's own estimate)
      overshoots ~16x for 44.1 kHz AAC. FEAT-001 (DONE on the branch, NOT yet
      merged, NO recorder change): the worker now measures AAC length by FRAME
      COUNT (`nb_read_frames*1024/sample_rate`, AAC-LC) instead of
      `format=duration` (mp3/opus/flac keep the cheap container probe); the player
      forces the known full-hour length (`SECONDS_PER_HOUR=3600`) for a finalised
      PAST `.aac` so the scrubber is correct instead of trusting the browser's ADTS
      estimate; and a standalone, idempotent one-off
      `src/worker/handlers/aac-duration-backfill.js` (run `node
      handlers/aac-duration-backfill.js` inside a worker container with the real
      `./data`+`./audio`) re-measures existing `.aac` rows whose `duration_seconds`
      is NULL or implausible (>4000s) and leaves plausible/non-aac rows untouched.
      Note: ffprobe emits `-show_entries` fields in its own internal order
      (`sample_rate` before `nb_read_frames`), so the probe uses keyed output and
      parses by name, not position. The "can't play the current (live) hour" part
      of the report is a SEPARATE live-preview feature (not in FEAT-001). Verified
      inside docker: worker `node --test` 82/82, frontend build + 152/152 vitest,
      an ffmpeg frame-count smoke within 1s of a synthesized 83s AAC, and
      worker/frontend image builds with the worker booting with no MODULE_NOT_FOUND.
      FEAT-002 (DONE on the branch, NOT yet merged) fixes the "can't play the
      current (live) hour" half via design Option A — a recorder-side periodic
      PARTIAL finalise: every ~2.5 min (`LIVE_PREVIEW_MS`) the recorder lays the
      current hour's captured `.inprogress` fragments on an ELAPSED-length timeline
      (`buildTimeline` + `finalizeHour` with `hourSeconds=elapsedThisHour()`, NOT a
      3600s pad) and writes a NON-canonical preview to
      `audio/<folder>/.live/<stamp>.<ext>` (new `src/recorder/live-preview.js`,
      added to `Dockerfile.recorder`'s per-file COPY list). The api browse scan
      surfaces the current hour from that preview, the frontend live branch loads
      it via a new `liveAudioUrl()` (keeping the client-derived
      `liveHourElapsedSeconds` duration, `Date.now()` cache-bust and `LIVE_POLL_MS`
      refresh), and the cleaner ages stale past-hour previews out of `.live`. The
      canonical hour-boundary finalise (`finalizeIfNeeded`, the
      `fs.existsSync(primaryPath)` guard, exactly one ~3600s primary per
      (stream,hour)) is UNTOUCHED — the preview's distinct `<stamp>.<ext>` name can
      never satisfy that guard. Verified inside docker: recorder `node --test`
      153/8-skipped, worker 86/86, api 296/296, frontend build + 154/154 vitest,
      all four real images build, the recorder image boots logging "Recorder is
      OK!" with no MODULE_NOT_FOUND (proving the new COPY line), and a coexistence
      smoke in the recorder image produced a ~1500s `.live` preview and exactly one
      ~3600s canonical primary with distinct names side by side.
- [ ] **"Move station up" must not cross the country boundary.** In the admin
      streams list, the up/down arrows for a STATION should clamp at the top/bottom
      position WITHIN its country group (not jump into the adjacent country). The
      COUNTRY up/down buttons already clamp correctly — mirror that behavior for the
      per-station reorder. Frontend (StreamTable reorder) + the reorder persistence.

### Config / recording features
- [ ] **Per-stream retention instead of one global retention.** Each stream gets
      its own log-retention window; the cleaner uses the per-stream value instead of
      the single global `log_retention`. Additive schema (a retention column on
      `streams`, falling back to the global default when unset) + the cleaner reading
      per-stream + the admin UI (a retention field per stream, likely in the stream
      row/editor). Keep the global as the default/fallback.
- [ ] **Schedulable recording period per stream (future start + end date).** Allow a
      stream to be recorded only during a chosen PERIOD — a start (possibly in the
      future) and an end date — rather than always-on. The recorder only records a
      stream while "now" is within its window; outside the window it doesn't capture.
      Additive schema (start/end on `streams`, nullable = always-on) + recorder
      honoring it + admin UI. Consider how this interacts with catch-up and the
      new-stream poll.

### DB
- [ ] **DB optimizations.** Review the SQLite schema/queries for indexes and query
      shape (e.g. the recordings/analysis/health/storage queries, the jobs/schedules
      polling). Add missing indexes, tighten hot queries. Use Graphify + EXPLAIN
      QUERY PLAN to target the real hot paths; additive/index-only, no destructive
      migration. (Scope to be refined — gather the actual slow/among-frequent queries
      first.)

### Admin UI structure
- [ ] **Recordings & Health in the same order/structure as the Streams tab.** The
      merged Recordings & Health table should present streams in the SAME order as
      the Streams tab (i.e. honor the manual stream `sort_order` + `country_order`
      grouping), so the two tabs line up. Frontend-only (ordering/grouping of the
      RecordingsHealth rows, reusing the country-order + sort_order helpers).

### Notifications
- [ ] **Build in notifications.** (NEEDS CLARIFICATION — see the question relayed to
      the user.) Unclear yet: notify about WHAT (e.g. a stream going down / a failed
      recording / a job failure / disk filling up?), to WHOM, and via WHICH channel
      (in-app banner, email, the existing Telegram bot, web push?). Decide the trigger
      events + channel before building. Placeholder until the user specifies.

### Big feature — frontend auth + user management + long-term saved hours
- [ ] **Frontend login + user management + per-user saved/starred hours.** A large,
      multi-part feature:
      - A **frontend login screen** so the player/admin is per-user (today only the
        admin screen is login-gated with a single seeded admin).
      - **User management in the backend**: multiple users. The user wants to AVOID
        storing passwords where possible — support **OAuth via Gmail (Google) and
        Outlook (Microsoft)** as sign-in, AND still allow a **local user**. So: both
        local accounts and Google/Microsoft OAuth users can be granted access.
      - **Per-user long-term saved hours**: a separate place where chosen hours are
        kept for the long term (exempt from the retention cleaner). Mechanism idea:
        a **star** toggle on an hour in the frontend; starred hours are preserved.
        Because it's per-user, it hangs off the login/user-management above.
      DECISIONS NEEDED (build-time): the OAuth provider setup (Google + Microsoft
      OAuth apps, redirect URIs, client id/secret in `.env`), how a local user +
      OAuth users coexist in the `users` table, session model, which routes become
      user-gated vs public, and whether "starred/long-term" hours are a per-user set
      of (stream, date, hour) that the cleaner must skip + the storage/retention
      interaction. This is big enough for its own design-first workflow (likely split
      into: auth/OAuth + user model, then per-user starred-hours + cleaner exemption,
      then the frontend login + star UI). Do NOT start without a design pass.

## Remaining tech debt (lower priority)

- [ ] Duplicated settings read + minute validation across services, with diverging
      bounds and messages. Fix: one shared `loadSettings()` + `validateMinute()`
      module. (Largely mooted by the DB migration, but the shared-validation nit
      remains.)

## Known failure modes / environment notes

Operational notes that still bite in practice:

- **Rebuild the whole stack after a frontend/api change** (`docker compose up -d
  --build`), not a single service. A stale image once rendered an "undefined"
  Stream Health panel.
- **New recorder/worker modules need a matching `COPY` line** in their Dockerfile —
  those images copy source files individually. A missing `COPY folder-utils.js`
  crashed the recorder at boot in production. Verify with a real `docker build`, not
  just `node --test`.
- The host has **no Node**: all node/npm/build/test runs happen inside the
  `node:26-bookworm` image and the service images (for ffmpeg/audiowaveform).
- A **live production stack runs on host port 9703** — never bind 9703 and never
  touch repo-root `./audio` or `./data`. Smoke tests use a throwaway temp dir, an
  alternate port, and `-p <project>`, and tear down with `docker compose down` (no
  `-v`).
- `.env` is gitignored; `.env.example` is the committed template. The running stack
  needs a real `SESSION_SECRET` or it falls back to an insecure dev secret with a
  warning.

(Working-style and process notes now live in [HANDOVER.md](HANDOVER.md).)
