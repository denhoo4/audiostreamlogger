# audiostreamlogger — TODO & status

Living document for open and future work. Everything shipped is on `origin/main`
(the modernization roadmap, the UI/UX overhaul, the simple recorder, per-stream
retention, Telegram notifications and the frontend login wall). For the story of
what was built and why, including the resolved regressions and superseded designs,
see [HISTORY.md](HISTORY.md); for how the system fits together see
[ARCHITECTURE.md](ARCHITECTURE.md); for working style and preferences see
[HANDOVER.md](HANDOVER.md).

Last updated: 2026-12-28 (dependency check, see item 8; before that, 2026-10-23: video recorded as MP4 with MKV fallback, phone checklist; generic URL resolver with token handling, SSRF guard, playlist files, backoff and source_failing alert; running streams can be deleted, video view is the default after Load; video streams from a multi-variant HLS master, e.g. Radio 538 visual radio, map video and audio of the same variant; the NPO resolver passes direct .m3u8 URLs through; Video button enables itself after an hour is finalised; 63-minute recording trimmed to 60 minutes, chores worked
off: stale `recording` rows, INFO log for the previous-hour kill, frontend README,
Dependabot comment; video logger on main (pushed 2026-10-23 as an interim release) and verified end
to end in the isolated stack with the real NPO 3FM stream).

## Open now (most important first)

### 1. Production rollout of the login wall (user)
The code is deployed, the master switch "Require login for the player" is OFF.
`TRUST_PROXY_HOPS=2` is set in the production `.env`. The user confirmed that
production works after the login deploy. Production is
https://logger.dennisflix.nl behind Nginx Proxy Manager (TLS, forwards HTTP to the
frontend container). Still to do by the user, in this order
([AUTH-SETUP.md](AUTH-SETUP.md) section 5):
- [ ] In NPM: Force SSL ON, **Cache Assets OFF** (the audio is login-gated).
- [ ] Google: create the OAuth web client and a **new client secret** (the first
      secret was pasted in a chat; treat it as leaked and delete it), redirect URI
      `https://logger.dennisflix.nl/auth/app/oidc/google/callback`.
- [ ] Microsoft: Entra app registration (multitenant + personal accounts), redirect
      URI `https://logger.dennisflix.nl/auth/app/oidc/microsoft/callback`, optional
      claims `email` and `xms_edov`.
- [ ] Settings -> Users & login: set the public base URL, add yourself, enable the
      providers, test in a private window (also the current hour), then switch the
      master switch ON.
- [ ] Walk the manual checklist at the end of AUTH-SETUP.md with the real providers
      (agents only tested against a mock IdP).
- [ ] Production check of the 2026-12-14/15 pushes (the user reported "everything
      works", the individual checks were not seen): every recorder ffmpeg is younger
      than the current hour and has `-rw_timeout 20000000`
      (`docker compose exec recorder ps -eo etimes,args | grep ffmpeg`); the worker
      stays `healthy` during the :05 job; `.partN` files are merged at :05 into one
      file per hour of at most 3600 s with the waveform afterwards; the Streams
      table shows hours growing for the streams that stopped on 2026-12-07.
- [ ] Production check of the 63/60 recording (see Recently done, 2026-10-23): at
      xx:00-xx:04 each stream has two ffmpeg processes (`docker compose exec recorder
      ps -eo etimes,args | grep ffmpeg`; the old one has `-t` about 3780 s) and the old
      one is gone by xx:04; after the :05 job the worker log shows `N trimmed to
      3600s`, files are at most ~3600 s (`ffprobe`, or `duration_seconds` in the
      DB) and the waveform matches; disk use per hour is ~5% higher until the trim.

### 2. Stale `recording` rows in the `recordings` table
Found with Z100 (source answered HTTP 502): rows with status `recording` and no
file or size (production showed Z100 as 261 hours / 0 B; locally 443 rows at the
time). Current state, verified on the local stack on 2026-12-15: 173 `recording`
rows, 149 of them for hours up to 2026-12-07 whose file no longer exists (1live 58,
stubru 54, ...); the other 24 are the current hour. The simple recorder no longer
creates them: when an attempt leaves no file, `syncRow` calls
`deleteRecordingRow` (only deletes status `recording`). They survive because
`reconcile` (`reconcile-planner.js`) never removes or restatuses a row with status
`recording`, and the cleaner only deletes rows of files it unlinks.
- [x] Fix: reconcile drops `recording` rows without a file once their hour is past
      (the guard stays for the current hour). Done 2026-10-23; the stale rows
      disappear at the next 03:30 reconcile (or a manual Run now).
- [x] A persistently failing source is retried with a backoff of 1, 2, 5 and 10
      minutes for audio and video (done 2026-10-23, `start-attempt.js`); one Telegram
      alert after 3 failed attempts in a row plus a recovery message.

### 3. StuBru (HLS) hours are ~57 min, not late
(With the 63-minute recording the "killed it" line is INFO now and the extra 3 minutes
give StuBru more material to cut from; re-measure its hour length after deploy.)
Re-measured 2026-12-15: StuBru now starts at +8 s, but every hour is 3408-3412 s
long (all other streams 3598-3600 s), so the recording is ~190 s SHORT of media. The
source is HLS with a discontinuity in its playlist (consistent with ad insertion; not
proven). ffmpeg's `-t` counts media time, so the process is still running at the next
hour and the previous-hour kill ends it (this is why the "killed it" line appears,
see item 6). Needs a look at what happens at the discontinuity (dropped audio vs a
timestamp jump) before choosing a fix. The earlier "probe is slow" theory is
superseded. Same family: HLS sources deliver back-filled media at connect (see 5).

### 4. Per-user starred / long-term saved hours (open part of the login feature)
Needs the login wall (done) and its own design pass; do not start without one.
- A **star** toggle on an hour in the player; starred hours are kept for the long
  term, exempt from the retention cleaner.
- Per user: a set of (stream, date, hour) that the cleaner must skip, plus the
  storage/retention interaction (how much may be kept, what happens to the waveform
  and the `recordings` row, what the user sees when the stream is deleted).
- Decided for the login feature and still valid: frontend users are separate from
  the admin; email sending and self-registration are not part of it.

### 5. m2o gets a ~30 s `.part2` at the end of most hours
Expected to be solved by the 63-minute recording (ffmpeg reaches `-t` inside the
overlap window and the next hour is already running); verify in production, then
delete this item. Its HLS source delivers ~30 s of back-filled media at connect, so ffmpeg reaches `-t`
about 30 s before the wall-clock hour ends, the 60 s loop then starts a short part2,
and the worker merges and caps it every hour (log: `capped 3630s to 3600s`). Harmless
(the file is shifted ~30 s) but one extra merge per hour; the fix would be a larger
remaining-time floor for starting a part (`MIN_REMAINING_SECONDS` in `supervise.js`
is 30 s).

### 6. (done 2026-10-23) "Previous-hour ffmpeg killed" is no longer logged as ERROR
See Recently done.

### 7. New streams to add (researched 2026-12-15, not yet added)
- **Beijing Music Radio 97.4 FM** (country CN): best candidate is the official BRTV HLS
  `https://brtv-radiolive.rbc.cn/alive/fm974.m3u8` (AAC-LC 48 kHz stereo, decoded at
  -11 dB; one earlier request took >40 s, so watch for slow starts and for geo-blocking
  of non-Chinese IPs). Alternatives via Qingting FM: MP3 64 kbps
  `https://lhttp.qtfm.cn/live/332/64k.mp3` (slow start, ~29 s) and HLS
  `https://ls-hw.qtfm.cn/live/332/64k.m3u8` (HE-AAC 44.1 kHz).
- **Radio Mirchi 98.3 FM** (country IN): the verified working stream is
  `https://playerservices.streamtheworld.com/api/livestream-redirect/NJS_HIN_ESTAAC.aac`
  (HE-AAC 44.1 kHz ~64 kbps, icy-url radiomirchi.com, genre "Best Of"). It looks like
  the national Hindi feed, NOT a city-specific 98.3 FM simulcast, and Mirchi uses 98.3 in
  several cities (Delhi, Mumbai, Kolkata, Bangalore, Chennai, ...). Waiting for the user
  to say which city/feed is wanted.
- **Z100 New York** (resolved URL, currently not in the local DB):
  `https://stream.revma.ihrhls.com/zc1469` (iHeart id 1469; the old
  `cloud.revma.ihrhls.com/zc1469?rj-org=...` URL is a stale redirect target, HTTP 502).
  Verified HE-AACv2 48 kHz ~48 kbps, a 20 s copy recording decodes, the Test says
  reachable.
- After adding: use the Test button, let one hour record, and check the hour length.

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

### 8b. Video clip export (planned, decided 2026-10-23)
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
      isolated MP4 e2e (2026-10-23): when the recording ffmpeg is killed, the fragmented MP4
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
      `.mpd` / `application/dash+xml` (done 2026-10-23).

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
- [x] `src/frontend/README.md` rewritten (done 2026-10-23).
- [x] `.github/dependabot.yml` comment now names `nginx:1.29-bookworm` (done 2026-10-23).
- [ ] Restarting the worker mid-job fails that job ("worker restarted mid-job"); the
      next scheduled run catches up (shutdown waits up to 10 s first).

- [ ] Resolver follow-ups (branch `feature/streams-convert-resolver`): the audio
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
      old-schema migration were only unit-tested in F2.
- [ ] Video logger (branch `feature/video-logger`, local only, not pushed).
      Done: spike with the real 3FM stream, data model and API, recorder, worker
      `videofinalize`, frontend switch and download, isolated-stack tooling
      (`scripts/e2e-video.sh`, `docker-compose.videotest.yml`) and docs. Verified
      end to end on 2026-10-23 in the isolated stack: migration of a pre-video DB,
      real 3FM recording with a `.part2`, merge and trim, ffprobe and packet
      alignment, nginx Range/401, H.264 playback and the audio/video switch in
      Chromium, audio regression (report:
      `.agents/tasks/video-logger-2026-10-23/e2e-report.md`). Open: no late-start
      fallback when the stream is down at the hour boundary, a merged derived audio
      hour with several parts is capped at `KEEP_MINUTES`, (the Video option
      needs a new Load after the hour is finalised: fixed, the player re-checks every
      30 s), `./video` is created root-owned on first
      `up`, a non-zero `av_offset_ms` is only covered by unit tests (3FM gives 0),
      the Matroska muxer adds `encoder=Lavf` and `DURATION` tags, nginx serves
      `.mkv`/`.aac` as `application/octet-stream`, 6 `notify-monitor` test
      failures that also exist on `main`. Proposal:
      [VIDEO-LOGGER-PROPOSAL.md](VIDEO-LOGGER-PROPOSAL.md); spike:
      [VIDEO-LOGGER-SPIKE.md](VIDEO-LOGGER-SPIKE.md).
## Recently done
- 2026-10-23 (branch `feature/streams-convert-resolver`, not pushed): Streams
  Type column without a companion row, audio/video kind conversion, generic URL
  resolver (direct, NPO, playlist files, page scan, token handling, SSRF guard),
  start backoff and the `source_failing` Telegram alert; closes the DASH message
  (item 10) and the failing-source backoff chores. See HISTORY.
- 2026-10-23 (branch `fix/cleaner-video`, not pushed): report "the cleaner does not
  remove video files" investigated. No bug reproduced: the cleaner already sweeps
  `./video` and the derived `-audio` companion, and no video file was older than its
  retention yet (video recording had started that day). Hardened: the recordings row of
  an hour is now kept while any segment (`.mkv`, `.partN.mkv`) of that hour remains
  on disk, and the cleaner log names both roots and prints a per-root summary
  (`audio: N file(s) deleted ...`, `video: ...`). Regression tests added; read-only
  `scripts/cleaner-dryrun.sh` shows what the cleaner would remove. Still open: stale
  dotfiles (`.inprogress`) are never aged out, by design.
- 2026-10-23 (branch `fix/delete-running-video-default`, not pushed): a stream that is
  recording can be deleted (the recorder stops its ffmpeg within about 5 s, the
  running hour is lost, the dialog warns about it), and a video stream opens in the
  video view after Load when the hour is final. Known residual risks: the api's
  delayed cleanup sweep (20 s) is lost when the api restarts in that window; the
  worker re-checks that the stream still exists before a write, so one file
  operation can still slip through, and the next reconcile removes such a row; an
  orphan folder without a stream row is re-indexed by reconcile.

- 2026-10-23: every hour is recorded as 63 minutes (`RECORD_MINUTES`) and trimmed to
  60 (`KEEP_MINUTES`) by the peakfilegenerator job; see HISTORY. Chores: stale
  `recording` rows are removed by reconcile, the previous-hour kill is logged at INFO
  (the process now ends by its own `-t`; a leftover is stopped after hour end +
  overlap + 30 s), frontend README rewritten, Dependabot comment fixed. Skipped on
  purpose: items needing the user or production (1, 7, 8, 9, 11), a backoff for failing
  sources (behaviour change), StuBru investigation (3), starred hours (4), the DASH
  message (10) and the larger tech-debt items in 12 (shared settings module,
  `file_path` convention, fragment-model leftovers, `recorder_minute` field, worker
  restart mid-job) because each needs a decision or a design.
- 2026-12-15: documentation review pass (this change): README and all docs under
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
  late-started or interrupted hour stays short; HLS sources with discontinuities
  (StuBru) deviate (item 3). Hours are recorded 63 minutes and trimmed to 60 (the
  merge caps at 3600 s too); a file is only cut when longer, never padded. While an
  hour is still inside its 3 minute overlap (xx:00-xx:03) the player treats it as a
  finished hour (no waveform yet, fixed 3600 s) although the file still grows; this
  is transient. `RECORD_MINUTES=60` disables the overlap.
- **Streams that hang or die.** A silent source ends after the 20 s stall timeout
  (an HLS hang after two attempts, ~40 s) and is restarted by the loop; a dead URL is
  retried every minute and leaves no file (item 2). Provider server URLs go away: use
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
- **The user's local test stack runs on host port 9703** (production is remote and
  separate): never bind 9703 and never touch repo-root `./audio` or `./data`. Smoke
  tests use a throwaway temp dir, an alternate port, and `-p <project>`, and tear down
  with `docker compose down` (no `-v`).
- `.env` is gitignored; `.env.example` is the committed template. The running stack
  needs a real `SESSION_SECRET` or it falls back to an insecure dev secret with a
  warning. In production `TRUST_PROXY_HOPS=2` is set; `COOKIE_SECURE=true` is expected behind NPM (not verified).
- **`AUTH_ALLOW_DISCOVERY_OVERRIDE` is test-only** (set by `docker-compose.e2e.yml`);
  never set it in production.

(Working-style and process notes live in [HANDOVER.md](HANDOVER.md).)
