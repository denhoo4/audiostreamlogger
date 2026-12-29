# audiostreamlogger — TODO & status

Living document for open and future work. Everything shipped is on `origin/main`
(the modernization roadmap, the UI/UX overhaul, the simple recorder, per-stream
retention, Telegram notifications, the frontend login wall and the video logger). For the story of
what was built and why, including the resolved regressions and superseded designs,
see [HISTORY.md](HISTORY.md); for how the system fits together see
[ARCHITECTURE.md](ARCHITECTURE.md); for working style and preferences see
[HANDOVER.md](HANDOVER.md).

Last updated: 2026-12-28 (documentation pass against the code, the test suites and the
production database).

## Open now (most important first)

Item numbers are stable, because other notes refer to them; closed items (2, 3, 5, 6
and 7) moved to *Recently done*.

### 1. Login wall: last checks (user)
The login wall is live in production: the public base URL is set, Google and Microsoft
are both enabled and in use, and "Require login for the player" is ON. Not confirmed yet:
- [ ] The first Google client secret was pasted in a chat: check that it was replaced
      by a new one and deleted in Google Cloud.
- [ ] Nginx Proxy Manager: Force SSL ON and **Cache Assets OFF** (audio and video are
      login-gated).
- [ ] Walk the manual checklist at the end of [AUTH-SETUP.md](AUTH-SETUP.md) with the
      real providers (approval flow, blocked user, refused tenant, sign out).

### 1b. Recorder and worker robustness (found 2026-12-28)
- [ ] **Deleting a stream during the waveform job fails that job.** The folder list is
      read once; when a folder disappears before its turn, `readdirSync` in
      `peakfilegenerator.js` throws ENOENT and the remaining folders wait for the next
      hourly run (seen in production on 2026-12-28). Fix: skip a folder that is gone.
- [ ] **22 streams reconnect at the same moment.** On 2026-12-28 at 02:26, 06:03 and
      16:08 the same number of streams (22) started a `.part2` within seconds, without a
      recorder restart; the job log shows the same pattern in hours 16 and 22 of
      2026-12-27. The merged hours still end at 3600 s, but may miss or repeat a few
      seconds. Cause unknown; first suspect is the network or internet connection of
      the server, because unrelated providers drop together.
- [ ] **Deploy script.** The server's update script does a plain
      `docker compose up -d --build` instead of the selective snippet in
      [HANDOVER.md](HANDOVER.md), and it has not run since 2026-12-17. Decide whether
      automatic deploys should come back, and if so with the selective version.

### 4. Per-user starred / long-term saved hours (open part of the login feature)
Needs the login wall (done) and its own design pass; do not start without one.
- A **star** toggle on an hour in the player; starred hours are kept for the long
  term, exempt from the retention cleaner.
- Per user: a set of (stream, date, hour) that the cleaner must skip, plus the
  storage/retention interaction (how much may be kept, what happens to the waveform
  and the `recordings` row, what the user sees when the stream is deleted).
- Decided for the login feature and still valid: frontend users are separate from
  the admin; email sending and self-registration are not part of it.

### 8. Dependency updates (checked 2026-12-28, to do in the test environment)
Checked with `npm outdated`, `npm audit` (0 vulnerabilities in all four services),
Docker Hub and the open PRs. Most important first:
- [ ] **nginx base image is stale.** `nginx:1.29-bookworm` in `Dockerfile.frontend` was
      last updated 2025-09-30 (nginx 1.29.1, about 55 outdated OS packages, many of
      them security updates). Dependabot has no PR open for it. Move to the
      stable line, `nginx:1.30-trixie` (1.30.9 on 2026-12-28; Debian 12 -> 13), and
      update the tag in `docs/ARCHITECTURE.md` (2x) and the `.github/dependabot.yml`
      comment. Test: SPA fallback, `auth_request` and Range requests on `/audio/`,
      video playback, `/api` and `/util` proxying, the compose healthcheck.
- [ ] **Rebuild api, worker and recorder** with `docker compose build --pull --no-cache`:
      each image has about 15 outdated OS packages. Check afterwards what is left.
- [ ] Recorder: `node-cron` 4.6.0 -> 4.7.0.
- [ ] Frontend: `@mantine/core`, `@mantine/dates` and `@mantine/hooks` 9.9.1 -> 9.9.2
      (together), `vite` 8.4.5 -> 8.4.6, `wavesurfer.js` 8.1.5 -> 8.1.7,
      `@tabler/icons-react` 3.61.0 -> 3.63.0, `@vitejs/plugin-react` 6.3.1 -> 6.4.0.
- [ ] PR #32 (`jsdom` 31.3.0 + `@vitejs/plugin-react` 6.4.0): do not merge as is, 9
      `App.test.tsx` tests fail in CI with "calendar did not open". This matches the
      known `jsdom` 31.1+ breakage; keep `jsdom` at 31.0.1 until the tests are fixed
      and take plugin-react separately.
- [ ] Close PR #22 (`jest-dom` 8.0.0): that version is already on main.
- [ ] After testing: roll out to production. Recreating the recorder can interrupt a
      running recording, so pick the moment.

Held back: `audiowaveform` stays at 1.10.2; 1.10.3 still has no .deb asset (re-checked
2026-12-28). Dependabot does not track this download. The replacement of the
deprecated `fluent-ffmpeg` is under tech debt (12).

### 8b. Video clip export (planned, decided 2026-12-22)
Download a snippet (for example 1:51 to 4:30) from the video version, like the audio
`POST /api/selection-export` does today (`src/api/routes/util.js`, `selection-export`).
Decisions:
- Frame-accurate **smart cut**: re-encode only the head (from the chosen start to the
  next keyframe, at most about 2 s) with the source codec parameters, stream-copy the
  rest, cut the end at packet level, join the parts. No full re-encode, so the CPU cost
  hardly depends on the clip length and the source quality is kept.
- Server protection: maximum clip length **30 minutes** (clear message above that),
  **one export at a time** (queue), `nice` priority so recording and the worker keep
  precedence, free-disk check before starting, temp files always cleaned up. Measure the
  real timing and load on this machine with a test clip before fixing the limits.
- Output container: **MP4** (same as the recorded video hours; plays on phones).
  MKV only if the codecs cannot be muxed into MP4.
- The audio clip button on a video stream keeps working on the derived audio file.
- Player: the selection and download button exist in video mode too (same selection
  as in audio mode). The endpoint needs to accept video files from `video/<folder>/`.

### 8c. Separate retention for audio and video (new feature, requested 2026-12-29)
Keep the audio of a video stream for a different time than its video. Example: **audio
2 weeks (336 h), video 24 hours**. New feature, so build and test it in the test
environment first, not directly in production.

How it works now: a video stream has one `streams.retention_hours` (empty = global
`log_retention`). The cleaner applies it to `video/<folder>/` and also to the audio in
`audio/<folder>-audio/`: `resolveStreamOverrides` in `src/worker/handlers/cleaner.js` uses
`COALESCE(parent, own)` for the derived audio stream. A shorter video retention therefore
always deletes the audio too.

What has to change:
- [ ] **Database and API:** a nullable `audio_retention_hours` on the video stream
      (guarded migration in `src/api/db/schema.js`; 1 to 8760). Empty = same as the video,
      so nothing changes for existing streams after an update. Include it in
      `services/streams.js`, `validate-stream.js`, the routes, the OpenAPI spec and the
      JSON backup and import (`lib/backup.js`, `routes/backup.js`).
- [ ] **Cleaner:** separate thresholds for the audio and the video root; the derived audio
      uses the new value first. Decide what applies to old hours in `audio/<folder>/` and
      `video/<folder>/` of a stream that was converted between audio and video. Update
      `scripts/cleaner-dryrun.sh` / `.js` if needed.
- [ ] **Audio shorter than video:** `repairDerivedAudio` in `videofinalize.js` extracts
      missing audio from the video again, so expired audio would come back every hour. The
      hour list is also built from the audio folders only (`services/browse.js`), so
      such video hours would disappear from the player. Either solve both, or only allow
      an audio retention that is at least as long as the video retention (simplest, and
      enough for the example).
- [ ] **Settings:** a second field "Audio retention (hours)" in the editor of a video
      stream, and both values in the table (`StreamTable.tsx`).
- [ ] **Storage estimate:** `/api/analysis/storage-estimate` gives the derived audio the
      retention of its video stream; use the new value.
- [ ] **Player:** check an hour whose video is gone but whose audio remains: it must load
      with waveform in audio mode, without an error or an offer to download the video.
- [ ] **Tests and docs:** cleaner tests (video gone, audio and its `recordings` row kept),
      migration, backup round trip, UI; update `README.md` and `docs/ARCHITECTURE.md`.

### 8d. Update the recorder without a gap (new feature, requested 2026-12-29)
Goal: at the start of any hour the new recorder starts the new hour, while the old one
finishes the previous hour up to its normal end, 3 minutes past the hour
(`RECORD_MINUTES`). Today `scripts/update.sh` waits for a quiet moment, but replacing the
recorder still cuts the running hour: `SIGTERM` stops every ffmpeg and the next start
writes a `.part2`. Not built yet; build and test it in the test environment first.

What already helps: files and `recordings` rows are per hour, and one recorder already
runs two ffmpegs per stream during the overlap (`tails` in `recorder.js`). So two
recorders do not clash as long as each hour has exactly one owner, and the stations see
no more connections than they do now at each hour change.

To solve:
- [ ] **Old recorder: a "finish" mode**, separate from `SIGTERM`. It starts nothing new
      (hourly tick, rollover, the 60 s loop, restarts), except a retry when a stream of
      its own hour drops, and exits when its last ffmpeg has ended by itself.
- [ ] **New recorder: wait for the hour.** It now starts recording as soon as it boots.
      In the old hour it would find the file of the other recorder, write a `.part2` and
      mark the hour `partial`. It must be started before the hour, with its sources
      already checked, and only record from the new hour on.
- [ ] **Never an hour without an owner.** When the new recorder is not healthy just
      before the hour, the old one must simply go on. So the handover needs an explicit
      claim that both can read, for example a row in the database with the hour and the
      instance. That is also what a rollback needs.
- [ ] **Two containers of one service.** Compose stops the old container before it
      starts the new one, `stop_grace_period` is 15 s, and `restart: unless-stopped`
      starts a recorder that exited by itself again. Options: two recorder services
      that take turns, or `update.sh` starting the second container itself.
- [ ] **Shared state in the database.** Both write `recorder_last_heartbeat`, so the
      monitor cannot see that one of them hangs, and both write `streams.resolver_state`,
      where the last write wins. Check that a token or session of a station survives that.
- [ ] **Changes during the overlap.** Both react to a deleted, changed or converted
      stream (`reap-removed.js`); decide who does what. The cleanup at boot
      (`boot-cleanup.js`) must not touch files the old recorder still writes.
- [ ] **Video** (`video-recorder.js`) needs the same, including the audio file that the
      same ffmpeg writes.
- [ ] `RECORD_MINUTES=60` has no overlap, so a small gap stays possible there.
- [ ] Extra CPU and memory while two recorders run, on a machine that is already busy
      at the hour.

Done when a test replaces the recorder at an hour change and both hours are complete,
in one file each, without a `.part2`.

### 9. Verifications only a person can do
- [ ] **Mobile current-hour seek (on-device check).** The live hour is a growing,
      header-less file whose media duration is unknown on mobile; the client now passes
      an explicit duration (`liveHourElapsedSeconds()`) so WaveSurfer's math works, but
      the mobile `<audio>` element may still refuse to seek physically. If it does,
      escalate to serving a header-stamped snapshot of the live hour (backend work).
- [ ] **wavesurfer.js 8 runtime behaviour in a real browser** (zoom, regions, skip,
      live-hour poll; `load()` now returns a promise that rejects with AbortError on
      supersession): the mocked vitest suite cannot prove it. Notes in
      `.agents/tasks/audiostreamlogger-wavesurfer8-2026-10-23/verification.md` (local,
      not tracked in git).
- [ ] **Settings -> System -> Notifications** was never checked visually (a live test
      message was sent with the real bot).
- [ ] **Phone playback of MP4 video (checklist).** Video hours are now MP4 (fragmented
      while recording, faststart after the worker pass; MKV only as fallback). A real
      phone was not tested by the agents. On the Android phone in Chrome:
      1. Open a video hour and press play.
      2. Seek (drag the waveform, also in the current hour).
      3. Use the 10-minute skip buttons forward and back.
      4. Switch audio <-> video and check the position stays the same.
      5. Download the video hour.
      HEVC streams may not play in the browser, but the download works.
- [ ] **Audio companion can run up to one GOP ahead after a recorder crash.** Found in the
      isolated MP4 e2e (2026-12-22): when the recording ffmpeg is killed, the fragmented MP4
      loses its open fragment (at most one GOP, about 2 s) while the `.aac` companion (now
      written with `-flush_packets 1`; before it lost up to its whole write buffer, measured
      18 s on a low-bitrate test stream) keeps every packet. After the merge the companion
      is up to one GOP longer than the video from the kill point on, so the audio <-> video
      switch can be off by up to ~2 s in such an hour. A clean stop is not affected. Option:
      a shorter `-frag_duration` for the MP4 (smaller loss, a few more boxes).

### 10. DASH (`.mpd`) stream URLs cannot be recorded
Found 2026-12-15 with BBC Radio 1 (`.../dash/nonuk/pc_hd_abr_v2/aks/bbc_radio_one.mpd`):
the Settings Test rejects it ("not an audio stream", `application/dash+xml`), and
Debian's ffmpeg 5.1 DASH demuxer records ~15 s of catch-up segments, then loops on
HTTP 404 at the live edge forever (`-rw_timeout` does not apply), so accepting the
content type would only make the Test misleading. Workaround: use the HLS variant,
`.../audio/simulcast/hls/nonuk/pc_hd_abr_v2/aks/bbc_radio_one.m3u8` (HE-AAC 48 kHz;
60 s of audio in 49 s wall-clock; Test suggests aac/96; not tested for a full hour).
- [x] The Test answers "DASH is not supported, use the HLS (.m3u8) variant" for
      `.mpd` / `application/dash+xml` (done 2026-12-22).

### 11. Login follow-ups (not built, by design)
- [ ] Optional 5 s nginx auth cache (`proxy_cache` keyed on `als_user`) if seek bursts
      make the per-request `auth_request` check measurable.
- [ ] Rate limits are in-memory per api process (reset on restart; fine for one api).
- [ ] Accepted residual risk: any Google account can fill the 200-entry approval list;
      the Settings banner shows it and the admin clears it.

### 12. Tech debt (lower priority, queued)
- [ ] Duplicated settings read + minute validation across services, with diverging
      bounds and messages. Fix: one shared `loadSettings()` + `validateMinute()` module.
- [ ] `recordings.file_path` convention mismatch (`folder/file` written by the worker
      vs the bare file name written by the recorder); cosmetic, unresolved.
- [ ] Dead remains of the fragment model: the analysis API and the `Recording` types
      still carry `silence_hours`/`gap_seconds_total` (always 0 for new rows), the
      DB columns `gap_seconds`/`has_silence` are no longer written, and
      `/api/analysis/gaps` is unused by the UI. Remove them in one pass with a
      migration decision.
- [ ] `fluent-ffmpeg` 2.1.3 (api and recorder) is deprecated on npm and no longer
      supported. Not urgent; replace it with direct ffmpeg/ffprobe `spawn` calls.
- [ ] `recorder_minute` has no Settings field (only the DB or a backup import).
- [ ] `src/api/test/notify-monitor.test.js` only passes with `TZ=UTC`: in
      `Europe/Amsterdam` 9 of its 10 tests fail (fixed UTC timestamps).
- [ ] Restarting the worker mid-job fails that job ("worker restarted mid-job"); the
      next scheduled run catches up (shutdown waits up to 10 s first).
- [ ] Resolver follow-ups: the audio
      Test request `probeOnce` is not SSRF-guarded (admin only); a directly typed
      `.m3u8` or audio-extension URL skips the guard by design; the audio sniff fails
      open (the typed URL is used when it cannot be read); a directly typed tokenised
      URL that does not work tokenless is used as typed and cannot be refreshed;
      `ALLOW_PRIVATE_SOURCE_HOSTS` must stay empty in production; no headless browser
      (JavaScript-only sites, DRM), no BBC video resolver; `source_type` is legacy
      and could be dropped in a later migration.
- [ ] Kind conversion limits: it takes effect at the next hour (if the old kind wrote
      the current hour and its ffmpeg dies, the new kind waits one more hour); a
      `source_type=npo` stream cannot be converted video to audio until it is
      re-saved with a plain URL; real ffmpeg recordings across a conversion and the
      old-schema migration were only unit-tested.
- [ ] Video logger, known limits: no late-start fallback when the stream is down at the
      hour boundary; a merged derived audio hour with several parts is capped at
      `KEEP_MINUTES`; `./video` is created root-owned on the first `up`; a non-zero
      `av_offset_ms` is only covered by unit tests (3FM gives 0); nginx serves
      `.mkv`/`.aac` as `application/octet-stream`.

## Recently done
- 2026-12-29: `videofinalize` no longer rewrites a video hour. It adds the index to the
  recorder's file in place, and `.aac` hours are measured and trimmed by their frame
  headers. With 11 video streams the hourly jobs took about 64 minutes on an HDD. See
  *Indexing in place* in ARCHITECTURE.
- 2026-12-29: StuBru lost about 3 minutes of audio in every hour. Its HLS segments carry
  an extra stream of an unknown type, so ffmpeg kept analysing for about 9 minutes before
  it created the file. A source that `detectSource` cannot identify in 8 s is now recorded
  with `-probesize 200000`; the ffmpeg command of all other sources is unchanged. The
  63/60 overlap had hidden the loss (the item 3 hours of ~57 min were this).
- 2026-12-29: the player offers the video of an hour only after `videofinalize` has
  processed it. Before, the hour counted as final when the capture ended, so for about
  20 to 35 minutes the browser got a fragmented MP4 without an index.
- 2026-12-28: documentation pass. Closed after checking the production database
  (hours of 2026-12-26 to 28):
  - Item 2, stale `recording` rows: none left, only the current hour has them.
  - Item 3, StuBru hours of ~57 min: now 3600 s; the two shorter ones (~3460 s) fall in
    hours in which the recorder was recreated. Its `-t` still counts media time, so
    the "stopped" INFO line at xx:04 is normal.
  - Item 5, the m2o `.part2`: every hour is 3600 s; m2o only had parts in the two hours
    in which the recorder was recreated.
  - Item 6, the previous-hour kill is logged at INFO.
  - Item 7, new streams: Beijing Music Radio 97.4, Radio Mirchi and Z100 New York are
    added and record full hours.
  - The 63/60 recording: hours are 3600 s in production.
- 2026-12-29: finished video hours are no longer deleted when the empty-attempt probe
  times out. With five video streams ending together, the parallel probes on one HDD
  all passed the 120 s limit and every video hour from 2026-12-28 22:00 through
  2026-12-29 09:00 was removed (NPO Radio 2 from 21:00; the audio companions were
  kept). Now an interrupted probe keeps the file, and files of 256 MB and larger are
  probed one at a time.
- 2026-12-28: the probe timeout of the empty-attempt check went from 5 s to 120 s
  (`68c9ff2`), because complete video hours on an HDD were removed; see the entry above.
- 2026-12-22: video is recorded as fragmented MP4 and finalised to faststart MP4, with
  MKV as fallback (`82e37ac`); see HISTORY.
- 2026-12-22 (`4a85a2e`): Streams
  Type column without a companion row, audio/video kind conversion, generic URL
  resolver (direct, NPO, playlist files, page scan, token handling, SSRF guard),
  start backoff and the `source_failing` Telegram alert; closes the DASH message
  (item 10) and the failing-source backoff chores. See HISTORY.
- 2026-12-22 (`08f4d25`): report "the cleaner does not
  remove video files" investigated. No bug reproduced: the cleaner already sweeps
  `./video` and the derived `-audio` companion, and no video file was older than its
  retention yet (video recording had started that day). Hardened: the recordings row of
  an hour is now kept while any segment (`.mkv`, `.partN.mkv`) of that hour remains
  on disk, and the cleaner log names both roots and prints a per-root summary
  (`audio: N file(s) deleted ...`, `video: ...`). Regression tests added; read-only
  `scripts/cleaner-dryrun.sh` shows what the cleaner would remove. Still open: stale
  dotfiles (`.inprogress`) are never aged out, by design.
- 2026-12-22 (`4f94f28`): a stream that is
  recording can be deleted (the recorder stops its ffmpeg within about 5 s, the
  running hour is lost, the dialog warns about it), and a video stream opens in the
  video view after Load when the hour is final. Known residual risks: the api's
  delayed cleanup sweep (20 s) is lost when the api restarts in that window; the
  worker re-checks that the stream still exists before a write, so one file
  operation can still slip through, and the next reconcile removes such a row; an
  orphan folder without a stream row is re-indexed by reconcile.
- 2026-12-21: the video logger (`4ad7d73`), verified end to end in the isolated stack
  with the real 3FM stream and released on main on 2026-12-22.
- 2026-12-21: every hour is recorded as 63 minutes (`RECORD_MINUTES`) and trimmed to
  60 (`KEEP_MINUTES`) by the peakfilegenerator job; see HISTORY. Chores: stale
  `recording` rows are removed by reconcile, the previous-hour kill is logged at INFO
  (the process now ends by its own `-t`; a leftover is stopped after hour end +
  overlap + 30 s), frontend README rewritten, Dependabot comment fixed.
- 2026-12-15: documentation review pass: README and all docs under
  `docs/` re-verified against the code, compose files, Dockerfiles, nginx and the
  running stack.
- 2026-12-15: frontend login wall (local accounts, Google, Microsoft, allow-list with
  approval, nginx `auth_request` on `/audio/`, Settings tab "Users & login", scrubbed
  DB download, AUTH-SETUP.md), merged and pushed with the switch OFF; OIDC id_token
  verification requires an `exp` claim. Z100 URL found; BBC DASH finding.
- 2026-12-15: streamtheworld mounts (KINK, Veronica, EHR FM, BNR, later SLAM, 100% NL,
  Radio 538) switched to the redirect endpoint locally and in production; Radio538's
  dead URL replaced by the user.
- 2026-12-14: input stall timeout (`-rw_timeout`) and previous-hour ffmpeg kill
  (`246323c`); everything below pushed to origin the same day and then pulled by
  production.
- 2026-12-07 (commits): the simple recorder with part merge replaced the fragment
  model, plus the reconcile job-type migration (`migrateJobTypeCheck`); merged hour
  capped at 3600 s; async worker probes (hourly job ~1 s); `Cache-Control` headers for
  index.html and `/assets/`; Dependabot batch (cross-spawn, frontend group, jest-dom 7,
  jsdom 31); per-stream retention; Recordings & Health in Streams-tab order; station
  arrows clamp inside the country; Telegram notifier.
- Earlier: wavesurfer.js 8, TypeScript 7.0.2, Mantine 9, AAC support with Test
  auto-detect, mobile player layout and live-hour duration, DB review (no index
  needed). Schedulable recording periods per stream were dropped by the user. Details
  in [HISTORY.md](HISTORY.md).

## Known failure modes / environment notes

Operational notes that still bite in practice:

- **A deploy that recreates the recorder cuts the current hour.** The cronjob should
  only restart services whose source changed (snippet in [HANDOVER.md](HANDOVER.md)).
  A burst of recorder restarts was the trigger of the 2026-12-13 hung-ffmpeg incident;
  the stall timeout now ends such a process within ~20 s, and the 60 s loop restarts
  the stream. `.partN` files after a restart are expected and merged at the next
  hourly job.
- **The live hour shows only the primary file** (part 1) until the worker merges the
  parts of that hour after it has ended.
- **A source can make the hour shorter than 60 min.** There is no silence padding: a
  late-started or interrupted hour stays short. Hours are recorded 63 minutes and trimmed to 60 (the
  merge caps at 3600 s too); a file is only cut when longer, never padded. While an
  hour is still inside its 3 minute overlap (xx:00-xx:03) the player treats it as a
  finished hour (no waveform yet, fixed 3600 s) although the file still grows; this
  is transient. `RECORD_MINUTES=60` disables the overlap.
- **Streams that hang or die.** A silent source ends after the 20 s stall timeout
  (an HLS hang after two attempts, ~40 s) and is restarted by the loop; a dead URL is
  retried with a backoff of 1, 2, 5 and 10 minutes and leaves no file. Provider server URLs go away: use
  the provider's stable redirect URL (streamtheworld `livestream-redirect`, iHeart
  `stream.revma.ihrhls.com/zc<id>`). DASH `.mpd` is not supported (item 10).
- **Rebuild the whole stack after a frontend/api change** (`docker compose up -d
  --build`), not a single service. A stale image once rendered an "undefined"
  Stream Health panel.
- **A new recorder module needs a matching `COPY` line** in `Dockerfile.recorder`;
  that image copies source files one by one. A missing `COPY folder-utils.js` crashed
  the recorder at boot in production. Verify with a real `docker build`, not just
  `node --test`.
- **The host has no Node**: all node/npm/build/test runs happen inside the
  `node:26-bookworm` image and the service images (for ffmpeg/audiowaveform).
- **The user's local test stack runs on host port 9703** (production is a separate
  server that uses the same port): never bind 9703 and never touch repo-root `./audio` or `./data`. Smoke
  tests use a throwaway temp dir, an alternate port, and `-p <project>`, and tear down
  with `docker compose down` (no `-v`).
- `.env` is gitignored; `.env.example` is the committed template. Without a
  `SESSION_SECRET` the api makes a random one in `data/session-secret`. Behind a TLS proxy set
  `TRUST_PROXY_HOPS=2` and `COOKIE_SECURE=true`.
- **`AUTH_ALLOW_DISCOVERY_OVERRIDE` is test-only** (set by `docker-compose.e2e.yml`);
  never set it in production.

(Working-style and process notes live in [HANDOVER.md](HANDOVER.md).)
