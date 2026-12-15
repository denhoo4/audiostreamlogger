# audiostreamlogger — TODO & status

Living document for open and future work. The full modernization roadmap and the
whole frontend UI/UX overhaul are done and merged to `origin/main`. For the story of
what was built and why, see [HISTORY.md](HISTORY.md); for how the system fits
together see [ARCHITECTURE.md](ARCHITECTURE.md); for working style and preferences
see [HANDOVER.md](HANDOVER.md).

Last updated: 2026-10-23 (OIDC id_token now requires an exp claim (security hardening); Beijing Music Radio and Radio Mirchi stream candidates researched; frontend login wall built on branch `user-login` (local accounts, Google, Microsoft, allow-list with approval, nginx `auth_request` on `/audio/`, Settings tab "Users & login", scrubbed DB download, docs/AUTH-SETUP.md), all suites, e2e and live 9703 checks green, pending merge, master switch OFF; correct Z100 URL found (stream.revma.ihrhls.com/zc1469); push of the login feature authorised, documentation review pass queued; TRUST_PROXY_HOPS=2 set on production; DASH/.mpd stream URLs found unsupported (Test rejects them, ffmpeg hangs at the live edge); login production prerequisites recorded (NPM, TRUST_PROXY_HOPS=2, redirect URIs); login feature building on branch `user-login` with the decisions listed under the big-feature item; SLAM/100% NL/Radio 538 moved to the streamtheworld redirect URLs locally; login/user-management feature kicked off (questions pending); streamtheworld 503 resolved locally and in production via the redirect URLs; log check on 2026-12-15: 19 of 20 recording streams have 3598-3600 s hours, four streamtheworld mounts return 503 (config), StuBru hours are ~190 s short; everything on local main pushed to origin on 2026-12-14, production now pulls it; production confirmed working by the user; Radio538 URL replaced by the user, all 24 local streams verified writing (2026-12-14); stall timeout + previous-hour kill deployed locally (246323c), Radio538 source found dead (HTTP 503); hang pattern traced to the 3 restarts in 7 minutes on 2026-12-13, fix scoped down to one ffmpeg timeout option plus an hourly kill of a stale process; log review after a week of running: confirmed that a stalled ffmpeg is never killed and blocks its stream forever (7 of 25 streams silent for 33 h locally), stale `recording` rows for a failing stream, StuBru ~190 s late start — see the three new open follow-ups under the simple-recorder section. Earlier: local-batch: merge cap, async worker probes, station-arrow clamp, Dependabot batch, per-stream retention, Recordings & Health ordering and Telegram notifier done; DB optimisation checked, no action needed; schedulable recording dropped; frontend login/user management stays open, not part of this run. Nothing pushed.)

## Current state

### REGRESSION (found on the local stack after a 2h run, FIFTH) — premature finalise truncates hours; recorder CPU-starved
Observed over ~2h on localhost:9703 (host load avg ~40 on 4 cores, recorder
container `unhealthy`, 255% CPU, 26 capture ffmpeg + 37 finalise/preview ffmpeg
running at once). Every finalised hour contains silence (`has_silence=1` on all
rows; avg `gap_seconds` per hour 194-1570s). In hours 08 and 10 the AAC streams
(100_nl, nrj_france, qmusic_nl, joe_be, nrk_mp3, kink, mix_megapol, ...) are
~3500-3600s of silence, i.e. an almost empty hour; mp3 streams lose a steady
~190-300s at the start of each hour.
VERIFIED root cause of the near-empty AAC hours: the ffmpeg `end` handler in
recorder.js (`command.on('end')`) treats ANY clean ffmpeg exit as "the hour is
complete" and calls `finalizeIfNeeded` unconditionally. A radio source that closes
the connection cleanly mid-hour (ffmpeg exit 0 after ~5 min) therefore finalises
the hour right away (log: `finalised nrj_france-2026-12-07-10.aac` at 09:20Z for an
hour that ends 10:00Z), writes a truncated primary, and the idempotency guard
(`primary already exists`) then blocks every later correct finalise. The `end`
path also schedules NO restart (only the `error` path does), so capture resumes
only via the 30s catch-up poll. The silence-fix's "stop+await live capture before
finalise" makes it worse: a premature finalise kills the freshly restarted
capture. FIX DIRECTION: in the `end` handler, if `secondsUntilNextHour()` is above
RESTART_FLOOR_SECONDS treat the exit as a drop (schedule a restart like the error
path) and do NOT finalise; only finalise when the hour has actually ended
(otherwise leave it to the cron/boot backstop). Also never let a finalise run for
an hour that is still the current hour.
VERIFIED contributing factor: node-cron logged `missed execution at 10:00:00 /
11:00:00 ... blocking IO or high CPU`, so the hourly tick (and its heartbeat write)
did not fire; the compose healthcheck keys off that heartbeat, hence `unhealthy`.
Streams then only start via the catch-up poll, minutes late.
SUSPECTED, NOT PROVEN: the CPU load is driven by the live preview re-encoding the
whole elapsed hour for every stream every ~2.5 min (cost grows through the hour)
plus the simultaneous full-hour concat re-encode at the boundary, and by sync
`execFileSync` ffprobe calls in `measure-duration.js` blocking the event loop.
Measure before changing. z100's source returns HTTP 502 (external), but the retry
loop produced ~2570 failed starts in 130 min (backoff cap 60s) which adds load;
consider a much higher backoff cap for persistently failing streams.
A hypothesis that was CHECKED AND REFUTED: AAC hours are not silenced by the
"unmeasurable open fragment" orphan path (zero such log lines in the window).
NOT fixed; local-only (origin/main untouched).

### REGRESSION (found 2026-11-07, FOURTH) — systemic: multiple concurrent OVERLAPPING open fragments per hour
The live-preview "measure-in-place-and-include" fix (aeacaf9) still yields silent
previews on the live stack. Deeper root cause now visible: when the recorder
restarts mid-hour (deploy/recreate) it starts a NEW fragment but the previous
fragment(s) are NEVER closed, so the sidecar accumulates MULTIPLE `status:"open"`
fragments at offsets 4 / 114 / ~1806 that each captured from their own offset to
"now" — i.e. they OVERLAP the same wall-clock span with the same audio. Observed
identically on npo_radio_1, kink, radio538. includeOpenFragments measures them
(114-0 ~1703s, 1806-0 ~283s) and marks them closed, but buildTimeline then tiles
overlapping fragments onto one timeline → broken/garbage concat that renders as
silence. This is a FRAGMENT-LIFECYCLE defect, not a preview defect: a restart
must close/supersede the prior fragment (and not leave multiple live ffmpegs
writing overlapping offsets), OR the whole fragment/finalise/preview model should
be simplified. This is the 4th consecutive bug on the same "open fragment"
concept — STRONG signal the design is over-engineered (see the simplification
investigation queued below). NOT fixed; local-only.

### DIRECTION (user, after the 2h local run) — leaning towards the SIMPLE recorder model
The user considers the fragment/finalise/preview model too complex and is fine
with a simple logger: start once per hour at xx:00 with `-t <remaining>`, write
directly to `<folder>-<stamp>.<ext>`, and on boot/catch-up only start a stream
when no file with that name exists yet (a crash then loses the rest of that
hour). Further symptoms that motivated this: RTV Connect records only
intermittently, many gaps between hours, and even "good" hours have silence at
the start (~00:00-02:30, late start via catch-up poll on a CPU-starved recorder)
and at the end (~58:30-60:00). Proposed shape: restore the pre-redesign recorder
(before `recorder-hour-resilience`) while KEEPING the independent good parts
(AAC support + copy-when-codecs-match, worker AAC frame-count duration, player
explicit duration for past `.aac`, mobile live-hour client duration,
`stop_grace_period`, selective-restart cronjob doc) and REMOVING `.inprogress`,
the sidecar ledger, finalise, the `.live` preview and the gap flag usage.
DECIDED (user): mid-hour drop = (b) retry into `.partN` files for that hour, and
the user accepts that a successful hour is ~60 min minus a few startup seconds
(no silence padding, no exact-3600s guarantee). Additions requested:
- **Hourly merge of the previous hour's parts.** A worker step that, once the
  previous hour is fully past (no live recorder ffmpeg writing it, e.g. run at
  ~xx:10), concatenates `<stamp>.<ext>` + `.part2..N` in order into the single
  primary `<folder>-<stamp>.<ext>` (temp file + atomic rename, then delete the
  parts, update the recordings row, then peaks). Re-encode only if the parts'
  codec params differ. Note: `jobs.type`/`schedules.type` have a SQL `CHECK`
  limited to cleaner/peakfilegenerator/reconcile, so a NEW job type needs a
  table-rebuild migration; running the merge as the first step of the existing
  hourly peakfilegenerator job avoids that (peaks must be built after the merge
  anyway). Decide at design time.
- **No part-file flood.** The user has seen ~40 parts in one hour, most likely a
  broken stream URL retried every few seconds. Mitigations: do not advance the
  part number (or delete the file) when an attempt captured no audio, raise the
  backoff cap well above 60s, and cap attempts per hour before giving up until
  the next hour.
Known limitation to state: after a drop, live playback of the current hour shows
only the primary (part 1) until the merge runs. Not started.
REFINED DESIGN (user, final shape):
- Recorder: a 60-second supervision loop checks every stream; a stream with no
  running ffmpeg is started. If the hour's primary `<folder>-<stamp>.<ext>`
  already exists it records into the next `.partN`, otherwise into the primary.
  This one loop replaces boot catch-up, the new-stream poll and the per-stream
  backoff restarts. Proposed (to confirm): keep the exact xx:00 hourly start so
  hours do not lose up to 60s, with the loop as the safety net; an attempt that
  captured no audio leaves no part behind, so a broken URL cannot produce dozens
  of parts.
- Worker: the hourly peakfilegenerator job first merges the previous hour's
  parts into the primary, then builds waveforms for all files. Only hours whose
  files are no longer being written are merged. If all parts share codec, sample
  rate and channels they are concatenated without re-encoding; otherwise the
  merged file is encoded with the codec/bitrate configured for the stream in the
  DB (output extension follows that codec; a primary with a different extension
  is replaced).
- One-time: leftover `.inprogress/` and `.live/` dirs from the fragment model are
  removed on first boot of the new version.
- Waveforms are generated only AFTER all merges in the job are done (user
  requirement): an hour that still has parts gets no waveform in that run.
DONE — merged to main and pushed to origin (the fragment-model regressions above
are superseded). Measured on localhost:9703 for hour 13 (on-time start): mp3
copy/transcode 3599-3600 s, AAC copy LC + HE-AAC 3598-3600 s; recorder CPU ~13%
(was ~255%), host load ~2 (was ~40).
Follow-ups found while verifying (open):
- [x] **Merged hour can exceed 60 min.** DONE on `local-batch` (5f8fa1c): merged output is capped at 3600 s. m2o hour 13 (primary + `.part2`, AAC
      copy) merged to 3630 s. Likely cause (not proven): the source's
      burst-on-connect buffer re-sends ~30 s that the primary already captured, so
      the parts overlap at the join. Fix idea: cap the merged output at 3600 s.
- [x] **Worker blocks for minutes in the hourly waveform job** (fixed on
      `local-batch`, pushed to origin 2026-12-14). Handlers are async (`async-exec.js`, concurrency 2),
      rows are only probed when missing, NULL or changed (size/mtime), metadata is
      written in batches of 25 short transactions, and shutdown waits for the
      running job. Local run: ~1 s instead of 3-4 min, worker stays healthy.
- [x] Browser kept running a stale frontend bundle after a rebuild (the current
      hour then requested the removed `.live/` preview -> 404 -> "Failed to load
      the recording"). Fixed (71c408d, pushed to origin): nginx sends
      `Cache-Control: no-cache` for index.html and long immutable caching for the
      hashed `/assets/`. An already-open tab still needs one reload.
- [x] **HUNG ffmpeg blocks a stream forever (CONFIRMED 2026-12-14, severe). DONE 2026-12-14, commit 246323c.** After
      a recorder restart on 2026-12-13 ~01:21Z, 7 of 25 streams (npo_radio_1/2/5,
      npo_3fm, radio538, rtv_connect, nrk_mp3) each got an ffmpeg
      (`-t 2320 ... -02.part2.<ext>`) that is STILL alive 33 h later: state S in
      poll(), no bytes written in a 20 s window (two never wrote a byte), output
      file long gone. `-t` counts output timestamps, so a stalled input never
      ends it, and there is no `-rw_timeout`/watchdog anywhere. The 60 s loop
      guards with `running.has(folder)` (recorder.js ~L131; entries are deleted
      only when the process ends), so it never restarts these streams: they
      recorded nothing for 33 h and the hourly start skips them too. The WATCH
      item about the stubru part2 written past its hour was the same cause.
      Production shows the same shape (direct-HTTP streams have 7-35 hours total
      with the last at 2026-12-07-18, the deploy time, while HLS streams
      stubru/m2o/nrk_mp3/1live/latvijas keep recording) - consistent with this,
      not proven.
      PATTERN (from the 2026-12-13 log): the container was restarted three times
      in 7 minutes by the 10-minute deploy cronjob (shutdowns at 01:14:43Z and
      01:20:38Z, boot at 01:21:20Z). The 01:14:50Z boot started all 25 streams
      and every one received data. The 01:21:20Z boot started all 25 again, 49 s
      after the previous connections were killed, and 7 of 25 never received data
      (NPO Radio 1/2/3FM/5 on icecast.omroep.nl, Radio538, RTV Connect, NRK mP3);
      the other 18 ended at 02:00Z and restarted normally. Since then ~430
      ordinary hourly starts produced no hang, so the stall only shows up right
      after a restart burst. It is NOT tied to source type or host (Radio538
      hung while its five streamtheworld siblings did not). WHY the server stays
      silent is unknown (suspects: per-IP reconnect limiting by the source, or a
      half-open previous connection); the recorder cannot tell it apart from a
      slow source because nothing ever times out.
      MINIMAL FIX (user is wary of added complexity, keep it to this): (1) one
      input option, `-rw_timeout` (microseconds, ~15 s), so a silent source makes
      ffmpeg exit with an error and the EXISTING restart/loop logic starts it
      again; verify with a local TCP server that accepts and sends nothing, and
      check it also works for the HLS inputs; (2) at the hourly start, if a stream
      still has an ffmpeg from the previous hour, kill it and start the new one
      (a few lines in the existing start path). No new modules, no watchdog
      timer. Optional and separate: the stale-row and StuBru items below.
      DONE: every input gets `-rw_timeout 20000000` (INPUT_STALL_TIMEOUT_US in
      recorder.js). Measured in the recorder image (ffmpeg 5.1.9): silent TCP
      source exits after 20 s, icecast-like source silent after some bytes 20 s,
      HLS with a hanging segment 40 s (two attempts); a live source flowing at
      real-time rate kept running past 40 s. The http `-timeout` option was
      rejected: it works for direct HTTP but not for HLS segment fetches. A
      previous-hour entry in `running` (stamp stored on the entry,
      `isStaleEntry` in supervise.js) is SIGTERMed (SIGKILL after 5 s) and
      replaced at the next start; the old handlers only delete their own entry.
      Local deploy 2026-12-14 11:46:57 CET: 23 ffmpegs running, all with the option.
      Earlier workaround: `docker compose restart recorder`.
- [x] **VERIFY ON PRODUCTION after the 2026-12-14 push** (user reports everything works on production, 2026-12-14; individual checks not seen by the assistant) (stall timeout, hourly kill,
      worker async probes, merge cap, reconcile migration): `docker compose exec
      recorder ps -eo etimes,args | grep ffmpeg` shows every ffmpeg younger than
      the current hour and with `-rw_timeout 20000000`; worker `healthy` during
      the :05 job; `.part2` files from the deploy are merged at :05 (one file per
      hour, <= 3600 s, waveform after the merge); the Streams table in Settings
      shows hours growing again for the streams that stopped on 2026-12-07.
- [ ] **DASH (`.mpd`) stream URLs cannot be recorded.** Found 2026-12-15 with BBC
      Radio 1 (`.../dash/nonuk/pc_hd_abr_v2/aks/bbc_radio_one.mpd`): (1) the
      Settings "Test" button rejects it because `probe-stream-url.js` only accepts
      audio/* and HLS/ogg content types and the manifest is `application/dash+xml`
      ("not an audio stream"); (2) more importantly, Debian's ffmpeg 5.1 DASH
      demuxer records ~15 s of catch-up segments and then loops on HTTP 404 for
      the next live segment forever (hard-killed after 130 s; `-rw_timeout` does
      not apply), so adding the content type would only make the Test misleading.
      Workaround for BBC: use the same path with `hls` and `.m3u8` (master playlist
      -> akamaized HLS, HE-AAC 48 kHz): `.../audio/simulcast/hls/nonuk/pc_hd_abr_v2/aks/bbc_radio_one.m3u8`;
      measured 60 s of real audio in 49 s wall-clock, Test says reachable, suggests
      aac/96. Not tested for a full hour. Optional improvement: make the Test
      answer "DASH is not supported, use the HLS (.m3u8) variant" for
      `application/dash+xml` / `.mpd` URLs.
- [x] **Z100 New York stream URL** — RESOLVED 2026-12-15: the old URL
      `https://cloud.revma.ihrhls.com/zc1469?rj-org=n07b-e2` is a stale redirect
      target (HTTP 502). Use the stable iHeart entry point
      `https://stream.revma.ihrhls.com/zc1469` (iHeart station id 1469), which
      redirects to a live server with a short-lived token. Verified: ffprobe
      HE-AACv2 48 kHz stereo ~48 kbps, a 20 s copy recording decodes as 20.0 s at
      -15.4 dB mean, the Settings Test says reachable. Same lesson as the
      streamtheworld mounts: prefer the provider's stable redirecting URL over a
      resolved server URL. (Z100 is currently not in the local DB.)
- [ ] **New streams the user wants to add (researched 2026-12-15, not yet added).**
      Beijing Music Radio 97.4 FM (country CN): best candidate is the official BRTV
      HLS `https://brtv-radiolive.rbc.cn/alive/fm974.m3u8` (AAC-LC 48 kHz stereo,
      decoded at -11 dB; one earlier request took >40 s, so watch for slow starts and
      for geo-blocking of non-Chinese IPs). Alternatives via Qingting FM: MP3 64 kbps
      `https://lhttp.qtfm.cn/live/332/64k.mp3` (slow start, ~29 s) and HLS
      `https://ls-hw.qtfm.cn/live/332/64k.m3u8` (HE-AAC 44.1 kHz). Radio Mirchi
      98.3 FM (country IN): the verified working stream is
      `https://playerservices.streamtheworld.com/api/livestream-redirect/NJS_HIN_ESTAAC.aac`
      (HE-AAC 44.1 kHz ~64 kbps, icy-url radiomirchi.com, genre "Best Of"); it looks
      like the national Hindi feed, NOT a city-specific 98.3 FM simulcast, and Mirchi
      uses 98.3 in several cities (Delhi, Mumbai, Kolkata, Bangalore, Chennai, ...).
      Waiting for the user to say which city/feed is wanted.
- [ ] **Stale `recording` rows for a stream that never produces audio.** z100's
      source returns HTTP 502; each attempt inserts a `recording` row, then the
      attempt is removed ("left no usable audio") but the row stays: 443 rows, no
      size, locally; production shows Z100 as 261 hours / 0 B. Fix: delete (or
      never insert) the row when an attempt is discarded, and have the cleaner /
      reconcile drop `recording` rows without a file once their hour is past.
      Also: back off hard for a persistently failing stream (now ~1 attempt per
      minute = ~1460 log lines in 8 h).
- [x] **Radio538 source returned HTTP 503** — RESOLVED 2026-12-14: the user replaced
      the URL; the local recorder now writes radio538 (file growing). (checked 2026-12-14 from host and
      container, two user agents; SLAM and Veronica on the same streamtheworld
      host return 200). The stream URL `https://25243.live.streamtheworld.com/RADIO538.mp3`
      is dead or blocked for this IP, so this is NOT a recorder bug. Production
      shows Radio 538 stopped at the 2026-12-07 deploy; check/replace the URL in
      the admin (not a code change).
- [x] **Four streamtheworld mounts returned 503 "Server down for maintenance"** — RESOLVED
      2026-12-15: the four URLs were switched to the redirect endpoint locally (all four
      record again, files growing) and by the user in production (reported working).
      SLAM, 100% NL and Radio 538 were switched to the redirect form as well on
      2026-12-15 (local; the user did the same in production); the running
      ffmpegs pick the new URL up at the next hourly start. (found
      2026-12-15; failing since 2026-12-14 18:00Z): KINK (28973), Radio Veronica
      (22553), EHR FM (22653), BNR Nieuwsradio (29083). SLAM on the same domain
      still returns 200. The numbered hosts are individual servers. The redirect
      endpoint `https://playerservices.streamtheworld.com/api/livestream-redirect/<MOUNT>`
      (e.g. `.../KINKAAC2.aac`, `VERONICA.mp3`, `EHR.mp3`, `BNR_NIEUWSRADIO.mp3`)
      returned 200 and redirected to a live server, and ffmpeg decoded audio from
      all four. Config change only (stream URLs in the admin), no code change;
      using the redirect form for every streamtheworld stream (SLAM, 100% NL, ...)
      would also survive a server being moved. The recorder retries each of these
      once a minute (~880 failed starts per stream per day) and logs it; harmless
      but noisy (see the backoff item).
- [ ] **StuBru hours are ~57 min, not late.** Re-measured 2026-12-15: StuBru now
      starts at +8 s, but every hour is 3408-3412 s long (all other streams
      3598-3600 s). So the recording is ~190 s SHORT of media, not late. The
      source is HLS with a discontinuity in its playlist (consistent with
      ad-insertion; not proven that ad breaks are the cause). ffmpeg's `-t`
      counts media time, so it is still running at the next hour and the stale
      process kill ends it. Needs a look at what happens at the discontinuity
      (dropped audio vs a timestamp jump) before choosing a fix; the old
      "probe is slow" theory is superseded.
- [ ] **m2o gets a ~30 s `.part2` at the end of most hours.** Its HLS source delivers
      ~30 s of back-filled media at connect, so ffmpeg reaches `-t` about 30 s
      before the wall-clock hour ends, the 60 s loop then starts a short part2,
      and the worker merges and caps it (log: `capped 3630s to 3600s`) every hour.
      Harmless (the file is shifted ~30 s) but one extra merge per hour; fix would
      be a larger remaining-time floor for starting a part.
- [ ] The "had a previous-hour ffmpeg still running; killed it" line is logged as
      ERROR 22x/day for StuBru and 20x/day for Latvijas Radio 5 (HLS, transcoded):
      for them it is the normal way an hour ends, so it should be INFO.
- [ ] Stray `.partN` after a recorder restart mid-hour is expected (merged at the
      next hourly job). Restarting the worker mid-job fails that job ("worker
      restarted mid-job"); the next hourly run catches up.

### TECH-DEBT / SIMPLIFICATION (queued) — reconsider the fragment+finalise+preview model
Four regressions in one session all trace to the same accidental complexity:
fragments + sidecar ledger + a separate finalise step + a separate live preview,
with a fragile "open vs closed vs crash-orphaned" fragment distinction and
multiple concurrent capture processes per hour. Investigate (design-first,
read-only) whether a SIMPLER model meets the firm requirements (one 3600s file
with silence for real gaps; survive restarts; AAC exact; current hour playable):
e.g. capture directly into ONE growing per-hour file (old model) + a post-hoc
silence-pad only for real drops, which removes the fragment/ledger/finalise/
preview machinery and the open-fragment distinction entirely (the current hour is
just the growing file; no separate preview). Weigh refactor risk vs the ongoing
bug stream. Decide WITH the user before building.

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
- [x] **DONE — Simple recorder + part merge (user direction, 2026-10-23; branch
      `simple-recorder`).** The fragment/timeline/live-preview model was judged
      over-engineered and replaced. Recorder: one ffmpeg per stream started at the top
      of the hour, a 60 s loop restarts any stream that is not running, and a restart
      writes `<folder>-<stamp>.part2`, `.part3`, ... (the first capture writes the
      primary file). Worker: `peakfilegenerator` first merges the previous hour's parts
      into the single primary file (re-encoding to the DB codec only when the parts'
      codecs differ) and only then generates the waveform, so the waveform always
      belongs to the final file. API/frontend: the `.live` preview surfacing,
      `liveAudioUrl` and the Gaps column are removed; the live hour plays the growing
      primary file with `liveHourElapsedSeconds()`, past `.aac` hours keep an explicit
      3600 s duration. The `gap_seconds`/`has_silence` DB columns are kept (no
      migration) but are no longer written or shown. This SUPERSEDES the fragment-model
      entries below (finalise duration/silence fixes, the live-preview regression and
      the "Two regressions" design), which are kept only as history.
      - Follow-up (fixed): old DBs lacked the reconcile job type (CHECK never
        migrated, INSERT OR IGNORE hid it); fixed by a guarded table rebuild
        migration (`migrateJobTypeCheck` in `db/schema.js`).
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
- [x] **"Move station up" must not cross the country boundary.** DONE on `local-batch` (5498bc4): arrows clamp within the country group. In the admin
      streams list, the up/down arrows for a STATION should clamp at the top/bottom
      position WITHIN its country group (not jump into the adjacent country). The
      COUNTRY up/down buttons already clamp correctly — mirror that behavior for the
      per-station reorder. Frontend (StreamTable reorder) + the reorder persistence.

### Dependencies (Dependabot, all CI-green on GitHub)
- [x] **Dependabot batch.** DONE on `local-batch` (448e9d1), pinned versions, tested locally first, then pushed to origin on 2026-12-14. #26 cross-spawn 7.0.6 -> 7.1.2 (api), #25 frontend
      minor/patch group (11 updates), #22 @testing-library/jest-dom 6.9.1 -> 7.0.1
      (major, dev), #21 jsdom 30.1.3 -> 31.0.0 (major, dev). Plan: apply all four
      together on a local branch on top of the simple recorder, verify suites +
      image builds + the localhost:9703 stack, merge to LOCAL main; Dependabot
      closes the PRs itself once the bumps reach origin/main.

### Config / recording features
- [x] **Per-stream retention instead of one global retention.** Each stream gets
      DONE on `local-batch` (pushed to origin 2026-12-14): `streams.retention_hours`, per-folder cleaner
      window, editor field, backup export/import.
      its own log-retention window; the cleaner uses the per-stream value instead of
      the single global `log_retention`. Additive schema (a retention column on
      `streams`, falling back to the global default when unset) + the cleaner reading
      per-stream + the admin UI (a retention field per stream, likely in the stream
      row/editor). Keep the global as the default/fallback.
      DECIDED (user): a "retention (hours)" field per stream in the stream editor;
      empty = use the global value.
- [x] ~~Schedulable recording period per stream~~ — DROPPED by the user, will not
      be built.

### DB
- [x] **DB optimizations.** CLOSED, no action needed (2026-10-23): EXPLAIN QUERY PLAN on a copy of the live db (753 recordings, 100 jobs) shows every hot query under 1.1 ms and every filtered query using an index; only whole-table aggregates scan. No index added. Review the SQLite schema/queries for indexes and query
      shape (e.g. the recordings/analysis/health/storage queries, the jobs/schedules
      polling). Add missing indexes, tighten hot queries. Use Graphify + EXPLAIN
      QUERY PLAN to target the real hot paths; additive/index-only, no destructive
      migration. (Scope to be refined — gather the actual slow/among-frequent queries
      first.) User notices no slowness: measure, apply clear wins only, otherwise
      close as "no action needed".

### Admin UI structure
- [x] **Recordings & Health in the same order/structure as the Streams tab.** DONE on `local-batch` (04439bb): follows sort_order and country headers. The
      merged Recordings & Health table should present streams in the SAME order as
      the Streams tab (i.e. honor the manual stream `sort_order` + `country_order`
      grouping), so the two tabs line up. Frontend-only (ordering/grouping of the
      RecordingsHealth rows, reusing the country-order + sort_order helpers).

### Notifications
- [x] **Build in notifications.** DONE on `local-batch` (pushed to origin 2026-12-14): Telegram,
      send-only (`sendMessage` over HTTPS; the app never polls the bot or sets a
      webhook, enforced by `telegram-no-polling.test.js`, so the same token can be
      shared with another bot program). Events: stream not recording >10 min (+
      recovery), hour missing, disk >85% (clears <80%), failed worker job, recorder
      heartbeat stale (>5 min). Settings -> System -> Notifications: masked token
      (write-only; the API returns `token_set` + last 4 chars), chat id, enabled
      toggle, test button, one toggle per event with a preview of the Dutch message.
      The monitor lives in the api (`src/api/notify/`, 60 s timer) and persists
      incident state in `notification_incidents`, so restarts never re-send.
      The recorder now also writes `app_config.recorder_last_heartbeat`.
      Known limits: the token is NOT in the JSON backup, and since the login
      work (branch `user-login`) also not in the `app.db` download (scrubbed copy); many streams down at once are grouped into
      one message. Live test message sent with the real bot from the local `.env`
      (token never stored on the 9703 stack); the Settings screen itself was not
      visually checked (left to the user).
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
      IN PROGRESS (user, 2026-12-15) on branch `user-login` (worktree; local merge
      only, not pushed). DECIDED: (1) frontend users are a separate concept from
      the admin (separate table, cookie and middleware); the admin Settings screen
      and its login stay exactly as they are and are NOT behind the new wall; an
      admin session does not grant player access. (2) Everything else goes behind
      the login: player data endpoints and `/audio/` (nginx `auth_request` to the
      api). (3) Sign-in: local accounts (admin sets the password, user can change
      it, no email/reset flow), Google, Microsoft. (4) Allow-list: the admin can
      add email addresses in advance and allow whole domains; unknown accounts
      that try to log in become "pending approval" for the admin to approve or
      block. (5) Configured in Settings (providers, public base URL, domains,
      session length, master switch "Require login for the player", default OFF
      on upgrade so a deploy cannot lock everyone out). Production URL:
      https://logger.dennisflix.nl (HTTPS). NOT in this round: starred/long-term
      saved hours (stays below as the open part of this item), email sending,
      self-registration. The user must create the Google and Microsoft apps
      himself (docs/AUTH-SETUP.md will explain how).
      PRODUCTION PREREQUISITES (agreed 2026-12-15): production is
      https://logger.dennisflix.nl behind Nginx Proxy Manager (TLS, forwards HTTP
      to the frontend container) -> frontend nginx -> api, so `.env` on the
      server needs `TRUST_PROXY_HOPS=2`; in NPM keep "Cache Assets" OFF (the audio
      is login-gated) and Force SSL ON; redirect URIs to register:
      https://logger.dennisflix.nl/auth/app/oidc/google/callback and
      https://logger.dennisflix.nl/auth/app/oidc/microsoft/callback; roll out with
      the master switch OFF, add yourself, test in a private window, then switch
      ON. The user got a runbook prompt for a separate Claude environment that has
      access to the production host.
      User authorised pushing the login feature to production (2026-12-15) once
      the local merge, the security review and the live checks on 9703 are green;
      the master switch stays OFF after the deploy.
      Done so far (user, 2026-12-15): `TRUST_PROXY_HOPS=2` is set in the production
      `.env`. Still open on the user side: new Google client secret (the first one
      was pasted in chat), Microsoft app registration, NPM "Cache Assets" off and
      Force SSL on, then the Settings steps after the deploy.
  - [x] **Login + user-management part: BUILT on branch `user-login` (2026-10-23),
        pending merge.** One commit per feature: nginx `auth_request` scaffolding,
        schema + core services, app assembly + route manifest, local login API,
        admin auth API + scrubbed backup, OIDC (Google + Microsoft, `jose` 6.3.1),
        frontend login wall, Settings "Users & login" tab, e2e + docs. Verified:
        api/worker/recorder/frontend suites, real image builds, `nginx -t`,
        `scripts/e2e-auth.sh` (45 checks, mock IdP), mock OIDC from a container on
        the compose network, live checks on the 9703 stack (left running the new
        code with the switch OFF). Evidence:
        `.agents/tasks/user-login-final-2026-10-23/verification.md`. Setup:
        [AUTH-SETUP.md](AUTH-SETUP.md). Not verifiable by agents: the real Google
        and Microsoft consent screens (manual checklist in AUTH-SETUP.md).
        Follow-ups (not built, by design):
        - [ ] Optional 5 s nginx auth cache (`proxy_cache` keyed on `als_user`) if
              seek bursts make the per-request check measurable.
        - [ ] Rate limits are in-memory per api process (reset on restart; fine for
              one api instance).
        - [ ] Accepted residual risk: any Google account can fill the 200-entry
              approval list; the Settings banner shows it, the admin clears it.
        - [x] Hardening (security review LOW #2, 2026-10-23): OIDC id_token verification now requires an `exp` claim (`requiredClaims: ['exp']`), so a signed token without `exp` is rejected; covered by two negative tests in `oidc-flow.test.js`.
        - [ ] Production rollout per AUTH-SETUP.md section 5 (after merge + deploy).
  - [ ] **Per-user starred / long-term saved hours**: still open (needs the login
        above; own design pass).

## Remaining tech debt (lower priority)

- [ ] **Documentation review pass (queued, user request 2026-12-15).** After the login
      feature is merged and pushed: a job walks README.md and everything under docs/
      (HANDOVER, ARCHITECTURE, HISTORY, TESTING, AUTH-SETUP, TODO), checks every
      claim against the code and the running stack (commands, ports, env vars,
      routes, file names, test counts, the removed fragment/finalise model, the
      simple recorder + part merge, Telegram notifier, per-stream retention, login),
      removes stale text, fixes contradictions and records what changed. Docs only,
      English.
- HE-AAC (SBR) ADTS duration is measured with 2048 samples/frame (profile from ffprobe); verified on the 9703 stack. Open: hour-13 `.part2` merge and a `file_path` convention mismatch (`folder/file` from the worker vs bare name from the recorder) are cosmetic and unresolved.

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
