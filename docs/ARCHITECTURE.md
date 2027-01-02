# Architecture

audiostreamlogger is a four-service Docker Compose application that records
internet radio streams hourly (audio, and video where available), generates waveform peak files, prunes old
recordings, and serves a web UI to browse, play, and download them. This
document describes how the services fit together, where configuration lives, and
how to run and test the stack. For day-to-day usage see [README.md](../README.md);
for the testing approach see [TESTING.md](TESTING.md).

## Services

All source lives under `src/`. Every service runs on `node:26-bookworm` (the
frontend builds on it and serves through `nginx:stable-trixie`). Main
dependencies: api = Express 5, `node:sqlite`, argon2, `jose`, zod; recorder =
`fluent-ffmpeg` + `node-cron` (the recorder needs ffmpeg, the worker ffmpeg and
audiowaveform 1.10.2); frontend = React 19, Vite 8, Vitest 5, TypeScript 7,
Mantine 9, wavesurfer.js 8 (exact pins live in each `package.json`).

### recorder (`src/recorder/`)

Records every configured stream with ffmpeg. The model is deliberately simple:

- At the hourly tick (cron at minute `recorder_minute`, default 0) each stream
  gets one ffmpeg with `-t <seconds until the next hour + overlap>`, writing
  straight to `<folder>-<YYYY-MM-DD-HH>.<ext>`. The overlap is
  `RECORD_MINUTES - 60` minutes (default 63, so 3 minutes; `RECORD_MINUTES=60`
  restores the exact-hour behaviour). The file of hour H therefore keeps growing
  until H+1:03, and the worker later trims it to 60 minutes (see the worker). A
  second cron at minute 0 (`rollover`) starts the next hour, because nothing ends
  at :00 any more. For about 3 minutes per hour each stream has **two ffmpeg
  processes** (the tail of hour H and the start of H+1); the old one is parked in
  a `tails` map and only killed when it outlives hour end + overlap + 30 s.
  That costs a little extra network and, for transcoded streams, CPU.
- A **60 s supervision loop** re-reads the streams (so new and edited streams are
  picked up) and starts every stream that has no running ffmpeg. If the hour's
  primary file already exists the new capture goes into
  `<folder>-<stamp>.part2.<ext>`, then `.part3`, and so on. No capture starts
  when fewer than 30 s of the hour remain. A clean end after at least 60 s
  restarts the stream immediately, so the hour rollover has no gap.
- An attempt that captures no audio (missing/empty file, no audio stream) is
  removed and consumes no part number, so a dead URL leaves nothing behind. The check
  is an ffprobe of up to 120 s, because a finished video hour on an HDD takes ~24 s.
  Files of 256 MB and larger are probed one at a time. A probe that times out or is
  killed keeps the file; only a file that ffprobe itself rejects is removed.
- Every ffmpeg input has an input stall timeout (`-rw_timeout`, 20 s, which also
  covers HLS playlist/segment fetches) so a silent source ends the process and the
  loop restarts it. A previous-hour ffmpeg that is still alive after its overlap
  window (hung source, or an HLS source whose `-t` counts media time, such as
  StuBru) is logged at INFO, SIGTERMed (SIGKILL after 5 s) and replaced.
- **Stalled recordings** (`stall-watch.js`). An ffmpeg can also run on without writing,
  while its source still delivers data, for example a live HLS playlist that keeps
  loading without new segments. Every 15 s the recorder looks at the size of the files
  of each running recording of the current hour. After 8 checks in a row without growth
  (2 minutes) it stops that ffmpeg and starts the next `.partN` right away; the earlier
  part is kept. For video, growth of either the video or the audio file is enough. All
  outputs use `-flush_packets 1`: without it ffmpeg holds back up to 256 kB, so a silent
  FLAC or Opus recording can go minutes without a write while nothing is wrong. A source
  that writes less than a minute before it stalls counts as a failed attempt, with the
  normal backoff.
- **Removed streams.** The api and recorder share only the SQLite file, so the
  `streams` row is the stop signal. A reaper (`reap-removed.js`, every 5 s and before
  each supervision pass) compares `running`/`tails` with the streams table and stops
  the ffmpeg of every folder that is gone (SIGTERM, `intentionalStop` blocks a
  restart). It acts only on a successful read (`readStreamsResult().ok`); a failed
  read never kills recordings. Right before creating a dir or a `recordings` row a
  start re-checks that its stream still exists (fails open on a read error).
- It writes a `recordings` row per hour-slot (`recording` on the first start,
  `partial` once a part is started, size/`complete` when an attempt ends; the row
  is dropped again when an hour ends without any file) and shuts down cleanly on
  SIGTERM/SIGINT (`SHUTDOWN_GRACE_MS` 8 s, below compose's
  `stop_grace_period: 15s`).
- Health: the loop touches `/tmp/heartbeat` every 60 s and writes
  `app_config.recorder_last_heartbeat` for the notification monitor. The compose
  healthcheck marks the container healthy while the heartbeat is younger than
  300 s.
- **Handover to a new version** (`handover.js`). `scripts/update.sh` starts the new
  recorder as a second container of the same service, 3 to 10 minutes before the hour.
  At the hour the new one starts the new hour; the old one starts nothing any more, but
  its ffmpegs run on to the normal end of the previous hour, 3 minutes later. So every
  hour is written by one recorder, in one file. They agree through the row
  `app_config.recorder_handover` (the moment, who hands over to whom, and a sign of life
  of both every 5 s). The new recorder only signs up after a self check (`self-check.js`:
  ffmpeg, ffprobe, writable directories); if it does not, or if it gives no sign of life
  for 45 s, the old one records on, also after the hour. A minute after the hour
  `update.sh` also checks that files of the new hour are growing for at least half of the
  audio and half of the video streams. If nothing is written at all, or still too little
  after 2 minutes and 20 seconds, it removes the new recorder and the old one takes the
  hour back. That hour then misses its first 1 to 2.5 minutes. Only the recorder that has to record
  writes `recorder_last_heartbeat` and `streams.resolver_state`. With
  `RECORD_MINUTES=60` there is no overlap, so the normal small gap at the hour stays.
  A recorder without `handover.js` (1.0.2 and older) is still replaced a few minutes
  after the hour, with a gap. The second container cannot be made when a
  `docker-compose.local.yml` sets `container_name` for the recorder.
- At boot it sweeps leftovers of the old fragment model (`.inprogress/`, `.live/`,
  `.finalize.*`, `.live-tmp.*`) from the configured stream folders.

The previous "fragment" model (hidden `.inprogress/` capture, a `state.json`
sidecar, a finalise step padding the hour to exactly 3600 s with silence, a
`.live/` preview) is gone; see [HISTORY.md](HISTORY.md). A successful hour is
recorded as 63 minutes and trimmed to 60 minutes by the worker (about 60 minutes
minus a few start-up seconds when the stream started late), and a gap is **not**
padded. The
live hour is simply the growing primary file. The DB columns
`recordings.gap_seconds`/`has_silence` still exist (and the analysis endpoints
still sum them) but nothing writes them any more.

**Codec & copy-vs-transcode.** Each stream records in its configured codec
(`mp3`/`opus`/`aac`/`flac`; the on-disk extension equals the codec, and `aac` is
raw ADTS written with an explicit `-f adts` muxer). Before each start the recorder
runs a bounded ffprobe source-detect (up to 8 s; it resolves `null` on any failure
and never blocks startup): when the detected source codec equals the configured
codec **and** the container is copy-eligible (`mp3` in an `mp3` format, `aac` in an
`aac`/`adts` format), it records with `-c:a copy` — storing the source bytes
verbatim with no resample and **ignoring** the configured bitrate. Otherwise it
transcodes to the configured codec/bitrate (`opus`/`flac` always transcode; mp3/
aac/flac at 44.1 kHz, opus pinned to 48 kHz). A shutdown signal arriving
mid-probe aborts that stream without crashing the graceful-shutdown loop.

### worker (`src/worker/`)

A generic job runner. It polls the `jobs` table and executes **one job at a time**
across all types:

- **cleaner** — deletes recordings past the retention window and removes the
  matching `recordings` row. Retention is in hours (1 to 8760) and **per stream**:
  `streams.retention_hours` (set in the stream editor) wins; when empty the global
  `app_config.log_retention` applies (default 2 hours).
  It deletes with pauses, about 20 MB per second and at most 25 minutes per run: deleting
  everything at once kept a hard disk so busy that recordings lost minutes.
- **peakfilegenerator** — phase 1 **merges** the `.partN` files of every past hour
  (all parts at least 2 minutes old, never the current hour) into the single
  primary file: when all parts have the same codec, sample rate, channels and
  sample format they are joined without re-encoding (byte concatenation for raw
  ADTS `.aac`, the ffmpeg concat demuxer with `-c copy` otherwise), else the hour
  is re-encoded to the stream's configured codec from the DB. The merged hour is
  capped at `KEEP_MINUTES` (3600 s; a source's burst-on-connect buffer can overlap
  the join), is written to a `.merge-tmp-*` file and renamed, and on any failure
  the parts stay for the next run. Phase 2 handles the final files only: hours
  that still have unmerged parts are skipped, and so is every hour whose recorder
  process may still be writing (the current hour, and the previous hour until
  hour end + overlap + 60 s; the browser decodes the live hour client-side, see
  the peak-file model below). Per file it probes the duration once, **trims** a
  file longer than `KEEP_MINUTES` + 2 s back to `KEEP_MINUTES` (a clean
  raw `.aac` is truncated at a frame border, which writes nothing; otherwise a stream
  copy via a `.trim-tmp-*` file and a rename; FLAC is re-encoded losslessly so its header
  length is right; a shorter file is never touched or padded), and then
  generates the `audiowaveform` peak file from the trimmed file, so the stored
  duration and the waveform both describe 60 minutes. Existing recordings keep
  their row duration and are not re-probed. A failed trim keeps the original and
  is retried at the next run. Until the trim (about :05) an hour file is ~5% larger;
  a trim by stream copy needs one temporary extra copy on disk.
- **videofinalize** — merges, trims and finalises video hours (see *Video logger*).
- **reconcile** — a two-way disk↔DB sync: inserts missing `recordings` rows, removes
  orphans, and fixes drifted status/segment counts (a folded hour is always
  `complete`). It never restatuses a `recording` row that has a file, and it
  keeps the current hour; a past-hour `recording` row without a file is removed.
  Schedulable like
  the others, with a Run-now control in the admin Jobs tab.

Default schedules (seeded on first start, editable in the Jobs tab): peakfilegenerator
hourly at :05, videofinalize hourly at :06, cleaner hourly at :10, reconcile daily at 03:30. The `jobs` and
`schedules` tables carry a `CHECK` on the job type; `migrateJobTypeCheck`
(`db/schema.js`) rebuilds them on old databases that predate the `reconcile` or `videofinalize` type.

Durations and sizes are measured asynchronously (`async-exec.js`, concurrency 2)
and **only for new or changed rows**: a `recordings` row is ffprobed only when
its duration/size is missing or the file's size/mtime changed, and metadata is
written in batches of 25 short transactions, so the hourly job takes about a
second instead of minutes. Raw ADTS `.aac` has no container duration, so its
length is the frame count × 1024 samples divided by the sample rate, read from the
frame headers in one pass (`handlers/adts.js`). A file that is not one clean row of
frames falls back to the decoded frame count of ffprobe (`nb_read_frames` × 1024,
2048 for HE-AAC); mp3/opus/flac use ffprobe's
`format=duration`. A one-off `handlers/aac-duration-backfill.js` can re-measure
old implausible `.aac` rows.

The worker replaces the old standalone `cleaner` + `peakfilegenerator` containers.
The worker runs one job at a time. Jobs of other types wait and run one after
another, oldest first; only a second waiting job of the same type is skipped
("skipped, busy"). The poll
loop ticks every 3 s, the heartbeat runs on its own timer, and shutdown waits up
to 10 s for the running job. A job still `running` at the next boot is marked
failed ("worker restarted mid-job"); the next scheduled run catches up.

**Peak-file model.** Completed hours are peaked once by the worker's
`peakfilegenerator` run and the player loads that `.json`. The current, still-growing
hour is **not** peaked by the backend — the player decodes it client-side from the
audio (cache-busted on Load). An earlier experiment (item 24) that regenerated the
current hour's peak file live on a worker timer was **reverted**: it produced a short
peak file stretched across the full hour. The `currenthourpeaks` handler and its
timer no longer exist.

`mp3`/`opus`/`flac` hours are peaked by running `audiowaveform` directly on the
recording. `aac` hours use a **decode-to-WAV pipe** instead
(`ffmpeg -i <file> -f wav - | audiowaveform --input-format wav -i - -o <json>`,
with the spawn buffer sized for the ~635 MB/hour decoded WAV), because
`audiowaveform` 1.10.2 cannot read a raw ADTS `.aac` file directly. The resulting
`.json` is shape-identical across every codec, so the player is codec-agnostic.

### api (`src/api/`)

The Express service and **owner of the database**. It:

- owns the SQLite schema and every config/stream/job/schedule write;
- handles admin authentication (login/logout/me/change-password) over a
  server-side, revocable SQLite-backed session store (cookie `connect.sid`,
  about 7 days);
- handles **frontend-user** login for the player (see "Frontend login wall"
  below): local accounts, Google and Microsoft OIDC, an allow-list with pending
  approval, and the nginx `auth_request` check;
- deletes streams (`DELETE /api/streams/:id`, also while recording): rows and streams
  row in one transaction first, then the folders (video streams: `video/<folder>`,
  `audio/<folder>-audio`), then a 20 s delayed sweep removes a dir a start in flight
  recreated, unless a stream with that folder exists again (the timer is lost on an
  api restart). Rename still answers 409 while the stream records. The worker checks
  that the stream exists before writing rows or dirs in videofinalize, merge and
  peakfilegenerator;
- serves the stream list (`GET /api/settings`) and the recordings browse tree
  (`GET /api/settings2`), behind `requireUser` (open while the login switch is
  off), plus stream CRUD behind `requireAuth`;
- runs the advisory **Test** probe (`POST /api/streams/test-url`): it follows up to
  3 http(s) redirects and reads only the status and headers within 6 s; a 2xx that
  has an audio, Ogg or HLS-playlist content type (or ICY headers) counts as
  reachable. It then ffprobes the confirmed terminal 2xx for the source
  codec/bitrate and returns a `suggested` quality the admin Streams editor
  pre-fills (the detected codec snapped to its allowed bitrate, or an `mp3`/192
  fallback when the codec is unknown/undetected). The user can still override and
  the probe never persists anything. DASH manifests (`.mpd`, content type
  `application/dash+xml`) are rejected as "not an audio stream" on purpose:
  ffmpeg's DASH demuxer cannot follow a live edge, so use the HLS `.m3u8`
  variant;
- exposes the recordings analysis endpoints (`GET /api/analysis/summary`, `/gaps`,
  `/stream-health` and `/storage-estimate`, all `requireAuth`; the admin UI uses
  summary, stream-health and storage-estimate);
- exposes backup export/import (`/api/backup/*`, `requireAuth`);
- streams a live job feed over Server-Sent Events;
- hosts the DB-driven **scheduler** that enqueues jobs on each type's schedule;
- runs the **notifier** (`src/api/notify/`): a 60 s timer that evaluates stream
  down (no recording for more than 10 minutes, recovery within 2), missing hour
  (checked from :15), disk usage (alert at 85 %, clears below 80 %), failed jobs
  and the recorder heartbeat (stale after 5 minutes). Incident state lives in
  `notification_incidents` so a restart never re-sends; many simultaneous failures are
  grouped into one message, one problem gives one alert (a failing source is not also
  reported as down or as a missing hour), and what is still open after 24 hours gets a
  daily reminder outside the quiet hours. The Dutch messages go to an outbox
  (`outbox.js`, tables `notifications` and `notification_deliveries`) and from there to
  Pushover and Telegram, each on its own: a temporary failure is tried again after 1, 2,
  5, 15 and then every 30 minutes, for at most 24 hours; a refusal (HTTP 4xx) is not. In the quiet
  hours they are sent without sound (`priority: -1`, `disable_notification`). It never
  polls Telegram (`getUpdates`/webhook), see HANDOVER. After every good pass
  `healthchecks.js` pings the Healthchecks URL when the last ping is 5 minutes old, so a
  dead api, database or monitor makes Healthchecks raise the alarm;
- runs a one-time startup backfill that reconciles existing audio files into
  `recordings` rows.

It listens internally on port 3000 (`APP_PORT`) and is **not** published to the
host. OpenAPI docs are served at `/api/docs` (spec at `/api/docs.json`), admin
only.
App assembly lives in `src/api/app.js` (`createApp({db})`); `index.js` only does
the DB bootstrap, timers and `listen`. Every router is mounted through the
recording helper in `lib/mounter.js` so the route-classification test can walk
the real app.

### frontend (`src/frontend/`)

A React + Vite single-page app, built to static assets and served by nginx. The
same nginx config serves the recordings under `/audio` and `/video` (each request first
passes an `auth_request` subrequest to the api) and reverse-proxies `/api`,
`/util`, and `/auth` to the api service, so the whole app is **same-origin** (no
CORS). The admin screen lives at `/settings` and is never behind the player's
login wall. nginx sends `Cache-Control: no-cache` for `index.html` (and the SPA fallback), so
a browser picks up a new bundle right after a deploy, and long immutable caching
for the content-hashed `/assets/` files; an already-open tab needs one reload.
The player is wrapped in `UserAuthProvider` + `AuthGate`
(`src/frontend/src/auth/`): it shows the login page while login is required and
the visitor is not signed in, and an explicit error screen with Retry when the
auth bootstrap fails (never the player).

The admin screen has six tabs: Streams, Recordings & health, Jobs (schedules,
job feed, retention, worker status), Users & login, Notifications, and System
(branding, backup, admin password). Recordings & health lists the
streams in the same order as the Streams tab (manual `sort_order` within the
manual country order); the station up/down arrows clamp inside their country.
The player plays the live hour from the growing primary file (its length derived
from the Amsterdam wall clock, refreshed every 30 s) and gives past `.aac` hours
an explicit 3600 s duration, because raw ADTS has no reliable duration in the
browser.

UI styling is built on **Mantine** (`@mantine/core` + `@mantine/hooks`, plus
`@mantine/dates` for the player calendar and `@tabler/icons-react`), with a
Google-AI-Studio-inspired look configured through a `MantineProvider` +
`src/theme.ts` token set. The app **follows the device light/dark setting**
(`defaultColorScheme="auto"` with `ColorSchemeScript` to avoid a flash) and switches
live; there is no manual toggle. A small custom `systemColorSchemeManager` keeps
Mantine from pinning the scheme to a stale `localStorage` value so "follow the
browser" always wins. A thin shared `src/ui/` layer (`Panel`, `StatusBadge`,
`AsyncState`) carries the house conventions. The header brand name is driven by the
configured `app_title`. The player's stream picker groups stations under
non-selectable country `<optgroup>` headers in the configured country order.

## Video logger

Released on `main` on 2026-12-22. The isolated end-to-end run is described in [TESTING.md](TESTING.md). Video and audio loggers are
one product: same containers, same SQLite database, same UI.
- **Stream kind.** `streams.kind` is `audio` (default, all existing rows) or `video`.
  The kind can be changed later (see *Kind conversion*). `source_type` stays for
  compatibility (`hls` for new rows, `npo` rows keep the legacy NPO path); the UI no
  longer offers it, the URL resolver decides. `resolver_config` still holds the
  optional `profileName`/`drmType` of old rows. A video stream has
  no codec, bitrate or bit depth: the source is stream-copied and the probe result
  is stored in `probe_json` (shown read-only in Settings).
- **Multi-variant masters.** `detect-video.js` runs `ffprobe -show_programs`. When the
  source has more than one program (HLS variants), the recorder adds `-map 0:<video>
  -map 0:<audio of the same program>` to the video output and `-map 0:<audio>` to the
  audio companion. A single program keeps ffmpeg's own selection. The `npo` resolver
  returns a URL ending in `.m3u8` unchanged.
- **Derived audio stream.** Creating a video stream also creates a hidden audio
  stream `<folder>-audio` (`derived_from` = the video stream id, same URL, no own
  retention). It cannot be edited or deleted on its own (409). The player shows it
  as the audio version of the video stream.
- **File layout.** `./video/<folder>/<folder>-YYYY-MM-DD-HH[.partN].mp4` (or `.mkv`, see below) holds the
  video. `./audio/<folder>-audio/<folder>-audio-YYYY-MM-DD-HH[.partN].aac|mp3` holds
  the audio track, copied sample-exact from the same ffmpeg run (two outputs, one
  input, `-c copy`, `-map_metadata 0`, `-fflags +bitexact`). Container design: the
  recorder writes **fragmented MP4** (`+frag_keyframe+empty_moov+delay_moov+default_base_moof`),
  so a killed ffmpeg leaves a readable file; the worker's finalise pass makes it a
  **regular MP4** with one index (see *Indexing in place*). When the codecs cannot be muxed into MP4 the recorder and worker
  fall back to **MKV**. History may mix `.mkv` and `.mp4` hours; an existing `.mkv`
  is never converted. MP4 plays on phones, which was the reason for the switch
  (the earlier MKV decision is in [VIDEO-LOGGER-SPIKE.md](VIDEO-LOGGER-SPIKE.md)).
  **Metadata trade-off** (measured 2026-12-22, ffmpeg 5.1.9, stream copy): MP4 loses
  the stream-level custom tags `VARIANT_BITRATE`, the audio `COMMENT`, the video
  stream `title` and the audio `ENCODER`/`DURATION` tags. A 2-letter audio `language`
  (`nl`) becomes `und`; 3-letter codes (`nld`, `dut`) and the format `title` are kept.
  The MP4 muxer adds `handler_name`, `vendor_id`, `major_brand` and
  `compatible_brands`. Streams, codecs, timestamps and picture are identical.
  `-fflags +bitexact` never drops a source tag; it only removes the muxer-written
  format `encoder` tag from MP4.
  Peak files (`.json`) are made for the audio companion by the normal
  peakfilegenerator job.
- **Resolver.** See *URL resolver* below.
- **Recorder.** `video-recorder.js` runs for streams with `kind='video'`; the audio
  code path is unchanged. A failed probe or resolve spawns no ffmpeg and sets a
  start backoff of 1, 2, 5, then 10 minutes (in memory, per folder; shared code with
  the audio branch, see *Failure handling*). It writes a
  `recordings` row for both folders. Part numbers are aligned between video and
  audio.
- **videofinalize job** (worker, hourly at :06 by default). For a closed hour it
  trims the video to `KEEP_MINUTES` (+2 s tolerance) with `-c copy`, merges
  `.partN` files when codec, size and audio layout match (otherwise the parts
  stay and the run says so), measures `av_offset_ms`, writes width, height, codec
  and duration to the row, and restores a missing audio companion from the video.
  **Indexing in place** (`handlers/mp4-index.js`): a single fragmented `.mp4` is not
  rewritten. The media bytes already are in their final order, so the job reads the
  `moof` boxes, drops the fragments after the cut, appends one `moov` that points at
  the samples where they are, and turns the old `moov` at the start into the header of
  one `mdat` around all fragments. This costs a few MB of writes per hour instead of a
  full read and write of 1 to 3 GB, which an HDD cannot do for many streams within the
  hour. The steps are ordered and fsynced so that the file is readable after a stop at
  any point, and the next run finishes it. The result is probed; when that fails, or
  the layout is not the recorder's, the change is undone and ffmpeg remuxes the file
  as before (`moov` first). Merged parts, `.ts` and `.mkv` hours always take the ffmpeg
  route. With an in-place file the `moov` is at the end, so a player needs one extra
  Range request before it starts. A worker from before this change sees such a file as
  unfinished and remuxes it once: after a rollback expect one slow run per stored hour.
  Cuts land on keyframes (GOP about 1.9 s on 3FM), so an hour may be a few seconds
  longer or shorter than 60 minutes. A legacy `.ts` becomes `.mp4` when the codecs
  allow it, else `.mkv`.
- **`av_offset_ms`** is the start time of the audio stream in the final video file
  (>= 0). The player maps `video_time = audio_time + av_offset_ms / 1000` and back.
- **Retention.** The cleaner has a second pass over `./video`. A video stream uses
  its own `retention_hours` or the global one, and its derived audio follows the
  parent through `COALESCE(parent, own)`. The row of an hour is removed only when
  no segment file (`.mp4`/`.mkv`, `.partN.mp4`/`.partN.mkv`) of that hour is left in the folder. The log
  prints a summary per root (audio, video). `scripts/cleaner-dryrun.sh` is a
  read-only preview.
- **API additions.** `kind`, `source_type`, `resolver_config` on `/api/streams`;
  `POST /api/streams/test-url` accepts them and returns the detected video
  summary; `GET /api/video/hour?folder=&date=&hour=` (player route) returns
  availability, file, size, duration, codec, dimensions and `av_offset_ms`; job type
  `videofinalize`. Backup export holds video streams without codec fields and
  skips derived rows; import recreates them.
- **nginx.** `/video/` is served from the read-only `./video` mount with Range
  support and the same `auth_request` as `/audio/`.
- **Player.** A Mantine switch (Audio / Video) sits above the waveform; the Video
  option is enabled when `GET /api/video/hour` says the hour is final:
  the capture has ended, there is one file, and `videofinalize` has measured its
  duration (before that the MP4 is still fragmented and has no index). A Load click
  re-arms a default: once the video info of that load says final, the player
  switches to video itself (paused at 0, the waveform audio stays loaded and muted).
  Only Load does this; the 30 s re-poll that finalises an already loaded hour just
  enables the option. Switching
  sets the other media to the matching position, rate and volume and keeps
  playing if it was playing. `Download video` links to the file under `/video/`.
- **Known limits.** The next hour is not started late if the stream is down at the
  hour boundary (no fallback); a merged derived audio hour with several parts is
  capped at `KEEP_MINUTES` by `merge-parts.js`.

## Streams table, kind conversion and URL resolver
- **Type column.** The Streams table shows `Audio` or `Video + Audio` per stream.
  Video rows have the same layout and inline editing as audio rows. The derived
  `<folder>-audio` row is not listed in the Streams tab; Health folds its storage and
  hours into the parent; the Recordings picker only offers the parent (hours of the
  companion are read from its folder).
- **Kind conversion.** `PUT /api/streams/:id` accepts a changed `kind` (absent =
  unchanged). Audio to video first runs the same probe as Test and answers 422
  (`source has no video stream: ...`) when there is no video; on success the
  companion row is created or reused. Video to audio keeps the companion row dormant.
  The folder name stays the same, past hours are never moved, deleted or re-encoded.
  The response carries `conversion {from, to, effective: 'next_hour'}`. The recorder
  re-reads the stream row on restart (`restartFolder`); the running ffmpeg finishes its
  hour and the new kind starts at the next hour. A guard (`otherKindHasHour` in
  `supervise.js`) skips a start while the other kind's folder already holds that hour,
  so there is no part-file collision. `recordings.media_type` (additive migration,
  backfilled from the file extension) lets the player handle mixed history: the video
  toggle only appears for hours with a video file. Delete, deletion-impact and rename
  cover `audio/<f>`, `video/<f>` and the companion folder (`dirsForStream`).
- **URL resolver** (`src/api/lib/resolvers/`, copied byte for byte to
  `src/recorder/resolvers/`; a parity test compares every file). Files: `ssrf.js`,
  `playlist.js` (HLS parsing, `.pls/.m3u/.asx/.xspf`, DASH message), `scan.js`,
  `token.js`, `state.js`, `npo.js`, `index.js`. Chain: legacy `source_type=npo`, direct
  (`.m3u8` path or HLS response), site registry by hostname (NPO), playlist files
  (depth 2, loops cut, entries failing the SSRF guard skipped, always `dynamic`), then
  sniff and generic page scan. Variant selection keeps video and audio of the same HLS
  variant, prefers the highest resolution, ignores ad playlists; audio prefers the
  audio-only/lowest variant. Logs and API output only carry `safeUrlLabel` (host and
  short path, no query or token).
- **Token modes and `resolver_state`.** `streams.resolver_state` (additive
  migration, read-only through the API, not exported in backups) holds the strategy,
  the mode `direct | tokenless | dynamic`, the cached `tokenlessUrl`, the last
  verification time and the failure counter, tied to a hash of URL + kind so editing
  the URL drops it. A tokenised result is tested without its token (strip token
  params, then the whole query, then a token path segment, checked with playlist,
  variant and first segment). A passing variant is cached; otherwise the stream is
  `dynamic` and resolved again at every attempt and retry. The tokenless re-check runs
  at most once per 24 h (always in Test). A tokenised URL is never stored or logged.
- **SSRF guard** (`ssrf.js`, api and recorder): http/https only, no userinfo, every
  DNS answer vetted and the connection pinned to the vetted address (defeats DNS
  rebinding), blocked loopback, private, link-local, metadata and mapped/NAT64 IPv6
  ranges, manual redirects (max 5, each hop re-checked), 2 MB / 15 s / 30 s caps and a
  content-type filter. `ALLOW_PRIVATE_SOURCE_HOSTS` (comma-separated hostnames or IPv4 CIDRs) is
  read at call time; `docker-compose.yml` passes it from `.env`, empty by default, and
  `docker-compose.convtest.yml` sets it for the fixture servers. A directly typed `.m3u8` or audio
  extension URL is used without a request (documented exemption), and the older audio
  Test request (`probeOnce`) is not guarded (admin only).
- **Failure handling.** `src/recorder/start-attempt.js` (resolve with 3 tries 10 s
  apart, failure bookkeeping) and `backoff-helpers.js` (`createStartBackoff`: 1, 2, 5,
  10 minutes, reset after a run of at least 60 s) serve the audio and video branches.
  The reset happens while the recording runs (`stall-watch.js`: it still grows a minute
  after its start), because a previous-hour recording that is stopped past its window
  never ends cleanly. The failure counter lives in `resolver_state`. The notifier event `source_failing`
  opens once at 3 consecutive failures for the stream's current URL and sends one
  recovery message when the counter is 0 again.
- **Test.** `probe-stream-url.js` runs the chain and returns `resolution`: strategy,
  mode, tokenised, tokenless tried/works, redacted URL, rejected candidates, notes.
  Unsupported schemes and DASH get explicit messages.
- **Dockerfile.** `start-attempt.js` needs its `COPY` line in `Dockerfile.recorder`;
  `src/recorder/dockerfile-copy.test.js` checks the require graph against the COPY
  lines and `scripts/check-images.sh` builds the images and `require`s each module.

## Frontend login wall

Two separate identity systems:

| | Admin | Frontend user |
|---|---|---|
| Tables | `users`, `sessions` | `app_users`, `app_user_identities`, `app_user_sessions`, `app_oidc_flows` |
| Cookie | `connect.sid` (express-session) | `als_user` (opaque token; only its SHA-256 is stored) |
| Middleware | `requireAuth` | `requireUser` (`auth/require-user.js`) |
| Guards | `/settings`, all admin API routes | `GET /api/settings`, `GET /api/settings2`, `GET /api/video/hour`, `POST /util/selection-export`, everything under `/audio/` and `/video/` |

An admin session never opens the player and a user session never opens admin
routes. The authoritative route table is `src/api/auth/route-classes.js`
(`public`/`user`/`session`/`admin`/`internal`).

- **Master switch** `auth_require_login` (default off): while off,
  `requireUser` and the nginx check let everyone through, so an upgrade changes
  nothing until the admin turns it on.
- **nginx**: `location /audio/` (and `/video/`) runs `auth_request /_auth_check`, an internal
  location that proxies to `GET /internal/auth/check` (204 allow, 401 deny;
  api down => 500, fail closed). The static file is then served by nginx as
  before, so `Range`/206 and the growing current-hour file are unaffected.
  `location /internal/ { return 404; }` keeps the check unreachable from
  outside. The api is addressed through `set $api_upstream` + `resolver
  127.0.0.11`, so an api recreate does not leave nginx on a stale IP. Two
  `map`s keep a TLS proxy's `X-Forwarded-Proto`/`X-Forwarded-Host`.
- **Sign-in** (`routes/app-auth.js`): `POST /auth/app/login` (argon2id, constant
  time for unknown users, rate limits per IP and per (email, IP)),
  `GET /auth/app/oidc/:provider/start|callback` (`auth/oidc.js`: code flow +
  PKCE + state + nonce + browser binder cookie `als_oidc`, `jose` verification;
  provider claim policies in `auth/oidc-policy.js`), `GET /auth/app/config|me`,
  `POST /auth/app/logout|change-password`. Every new session gets a new token;
  sessions slide (at most one write per 5 minutes) up to the configured days,
  capped at 90 days.
- **Allow-list** (`auth/user-service.js`): admin-added emails are `active`;
  unknown verified Google/Microsoft accounts become `active` when their domain
  is allowed, else `pending` (max 200). The first sign-in links the identity
  `(provider, tenant, subject)`; afterwards that link, not the email, decides.
  Microsoft work/school tenants must be listed explicitly.
- **Admin API** `/api/admin/auth/*` (`routes/admin-auth.js`): settings (secrets
  write-only, reported as `secretConfigured`) and user management. All
  state-changing calls under `/auth/app/*` and `/api/admin/auth/*` pass the
  Origin guard (JSON body + matching `Origin`/`Referer`).
- **Settings UI**: tab "Users & login" (`settings/UsersLoginSettings.tsx`) plus
  a page-wide "Login is off" banner and a pending badge on the tab.

Setup for Google/Microsoft: [AUTH-SETUP.md](AUTH-SETUP.md).

## How the services communicate

```
            ┌───────────── browser ─────────────┐
            │  /  (player)      /settings (admin) │
            └───────────────────┬────────────────┘
                                 │  http (host PORT, default 9703)
                        ┌────────▼────────┐
                        │  frontend/nginx │  serves SPA + /audio,
                        │                 │  proxies /api,/util,/auth
                        └────────┬────────┘
                                 │  http://api:3000 (compose network)
                        ┌────────▼────────┐
                        │       api       │  owns app.db (schema/config/
                        │  + scheduler    │  streams/jobs/sessions)
                        └────────┬────────┘
                   enqueues jobs │ via the DB (no HTTP)
      ┌──────────────────────────┼──────────────────────────┐
      │                          │                           │
┌─────▼─────┐             ┌──────▼──────┐             ┌───────▼───────┐
│  recorder │             │   worker    │             │   ./data      │
│ writes    │  ◄────────► │ cleaner +   │  ◄────────► │  app.db       │
│ audio+rows│   shared    │ peakfiles + │   shared    │ (SQLite file) │
│           │   ./audio   │ reconcile   │   ./data    │               │
└───────────┘             └─────────────┘             └───────────────┘
```

The backend services never talk over HTTP; they coordinate through the shared
`./data/app.db` file and the shared `./audio` and `./video` volumes. `recorder`, `worker`, and
`api` all mount `./data` read-write — the api owns every schema/config write
while the worker and recorder each open a scoped read-write handle for job status
and `recordings` rows.

## Where configuration lives

**There is no `settings.json`** — it was removed entirely. All configuration is
in the SQLite database at `./data/app.db`:

- `streams` — the stream list (`country` as ISO alpha-2, `name`, `folder`
  (`^[a-z0-9_-]+$`), `url`), each with a per-stream codec (`mp3`/`opus`/`aac`/`flac`)
  + bitrate/bit-depth, an optional `retention_hours` (NULL = global), a `sort_order`,
  and the video/resolver columns `kind`, `source_type`, `derived_from`, `probe_json` and
  `resolver_state`.
- `recordings` — one row per (`stream_folder`, `date`, `hour`): `file_path`,
  `status` (`recording`/`complete`/`partial`/`missing`), `segment_count`,
  `size_bytes`, `duration_seconds`, and the legacy `gap_seconds`/`has_silence`
  (kept, no longer written), plus `media_type` and the video metadata
  (`av_offset_ms`, dimensions, codec). Written by the recorder (start/segment/complete),
  the worker (metadata, merge, cleaner delete, reconcile) and the api's one-time
  startup backfill.
- `jobs` / `schedules` — the job queue and, per job type (`cleaner`,
  `peakfilegenerator`, `videofinalize`, `reconcile`), the enable toggle + hourly/daily/weekly
  schedule.
- `app_config` — scalar key/value settings: `recorder_minute` (default 0; no
  Settings field, only changed via the DB or a backup import), the
  log-retention window `log_retention` (hours, default 2), `output_retention_count`
  (job-output rows kept, default 100), the page title (`app_title`), the
  `default_stream_folder` the player preselects, the `favicon`, the manual
  `country_order` (a JSON array of ISO alpha-2 codes the player and admin Streams
  table honour), and the worker's informational heartbeat/status rows (the
  recorder also writes `recorder_last_heartbeat`, and `recorder_handover` while a new
  version takes over), and the notification settings: per channel an
  `_enabled` key and its fields (`pushover_user_key`, `pushover_api_token`,
  `telegram_bot_token`, `telegram_chat_id`, `healthchecks_ping_url`; all but the chat id
  are secret, write-only and not in either backup download), `notify_rules` (JSON: events,
  quiet hours, reminders; `telegram_events` of older installs is read when it is absent)
  and `healthchecks_last_ping`, and the frontend-login settings:

  | Key | Meaning |
  |---|---|
  | `auth_require_login` | master switch, `true`/`false` (absent = off) |
  | `auth_public_base_url` | origin used for OIDC redirect URIs and the `Secure` cookie flag |
  | `auth_allowed_domains` | comma list; verified emails on these domains need no approval |
  | `auth_session_days` | 1..90, default 30 |
  | `auth_google_enabled` / `_client_id` / `_client_secret` | Google provider (secret write-only) |
  | `auth_microsoft_enabled` / `_client_id` / `_client_secret` / `_tenant` / `_allowed_tenants` | Microsoft provider |
  | `auth_*_discovery_override` | test-only, honoured only with `AUTH_ALLOW_DISCOVERY_OVERRIDE=1` |
- `app_users`, `app_user_identities`, `app_user_sessions`, `app_oidc_flows` —
  frontend users, their linked Google/Microsoft identities, their sessions
  (token hashes) and in-flight OIDC flows (single use, 10 minutes).
- `notification_incidents` — persisted de-duplication state for the notification
  monitor (`src/api/notify/`, runs in the api every 60 s).
- `notifications`, `notification_deliveries` — the messages of the last 30 days and, per
  channel, whether they were sent.

The database is created and seeded automatically on first start (a single admin
user `admin` / `admin`, and the default schedules/config). The `./data` directory
is bind-mounted so the DB survives rebuilds; only `data/.gitkeep` is tracked in
git.

Host-level configuration lives in `.env` (copied from `.env.example`): `PORT`
(published web port, default 9703), `SESSION_SECRET` (cookie signing secret;
if unset, the api makes a random one in `data/session-secret`), `ADMIN_PASSWORD`
(first admin password; with the default one, `requireAuth` answers 403 until it is
changed), `COOKIE_SECURE` (admin
cookie only), and `TRUST_PROXY_HOPS` (reverse proxies in front of the api:
1 = frontend nginx only, 2 with a TLS proxy in front; see AUTH-SETUP.md),
`RECORD_MINUTES`/`KEEP_MINUTES` (defaults 63/60) and `ALLOW_PRIVATE_SOURCE_HOSTS`
(empty).
`AUTH_ALLOW_DISCOVERY_OVERRIDE=1` is a test-only switch set solely by
`docker-compose.e2e.yml`; it is **off by default** and must never be set in
production. Inside the containers `DB_PATH`, `AUDIO_DIR` and `APP_PORT` have
working defaults and are normally left alone.

## Data volume & backup

- `./audio` — recordings under `audio/<folder>/<folder>-YYYY-MM-DD-HH.<ext>`
  (timezone `Europe/Amsterdam`), where `<ext>` is the stream's codec
  (`mp3`/`opus`/`aac`/`flac`). Completed hours carry a `.json` peak file for the waveform;
  the current in-progress hour is decoded client-side.
- `./video` — video hours under `video/<folder>/<folder>-YYYY-MM-DD-HH.mp4` (`.mkv` as
  fallback and for old hours).
- `./data/app.db` — the single SQLite database described above.

From the admin screen (all `requireAuth`, `/api/backup/*`): **export** a JSON
backup of streams (including codec and per-stream retention) + an allowlist of
safe config (`app_title`, `log_retention`, `recorder_minute`,
`output_retention_count`), or download the DB file; **import** a JSON backup
back. Import upserts streams by `folder` and applies only allowlisted config keys
— it **never** touches users, sessions, jobs or schedules.

The DB download is a **scrubbed copy**: `VACUUM INTO` a private temp dir, then
with `PRAGMA secure_delete = ON` delete frontend sessions, OIDC flows, admin
sessions, frontend-user password hashes, every `auth_*` key and the keys of
the notification channels, then `VACUUM`, then stream and delete it. The admin `users` hash is kept
so a restore can log in. After a restore, re-enter provider secrets, user
passwords and the notification keys. `backup-auth.test.js` byte-scans the download
for sentinel secrets.

## How to run

```sh
cp .env.example .env     # adjust PORT, SESSION_SECRET, ... if desired
docker compose up -d --build
```

Re-run the same command after every code change; rebuild the whole stack, not a
single service. The host has no Node: everything builds inside Docker.

Open `http://localhost:<PORT>` (default `http://localhost:9703`); the admin
screen is at `/settings`, seeded with `admin` / `admin` (change the password
after first login).

## How to run tests

See [TESTING.md](TESTING.md). In short: `node --test` per backend
service (`src/api`, `src/worker`, `src/recorder`) and `vitest` for the frontend;
the images install deps with `npm ci` against the committed lockfiles.

## Continuous integration & dependency updates

- `.github/workflows/ci.yml` runs on every pull request, and through `publish.yml` on
  every push to `main`:
  it installs and tests each backend service (matrix over api/worker/recorder on
  Node 26), builds + tests the frontend, and builds all four images. The `images`
  job then runs the worker suite inside the worker image, where ffmpeg and
  audiowaveform exist, and fails if any test is skipped. Last,
  `scripts/ci-smoke.sh` starts the whole stack on an empty database and checks it.
  Coverage runs report-only (non-blocking). The `images` job runs on Intel/AMD and on
  ARM.
- `.github/workflows/publish.yml` publishes the images of `main` to the GitHub
  Container Registry as `ghcr.io/denhoo4/audiostreamlogger-<service>:edge`, for both
  platforms, after all checks passed. Each image also has a tag made from the files
  that go into it (`scripts/image-lib.sh`). When those files did not change, `edge`
  stays the same image, so an update leaves that service, above all the recorder,
  running. With `rebuild` it builds the named images again from the same files.
- `.github/workflows/security.yml` runs every day (`scripts/security-update.sh`). It merges
  npm security updates of Dependabot when all checks are green (minor and patch only), and
  builds the images of `main` again when there is a newer base image or when Debian has
  security updates for what is in them (`scripts/security-check.sh`), but not within 3 days
  of the last build. The commit stays the same: installs on `edge` see the new images within
  an hour, installs on stable versions never do. After 3 days on `edge`, and at most once a
  week, it starts the next stable version. When that has only security updates
  (`scripts/security-only.sh`, checked again in `release.yml`) it needs no approval;
  with other new code it waits for approval. Nothing is started while a beta is out or
  while an issue with the label `release-hold` is open. GitHub does not
  know how the `edge` installs do: when `update.sh` puts a version back, it says so in the
  notification center of that install, and then someone has to open such an issue. Only when a person is needed it
  opens the issue "Security updates need attention":
  a failed check or build, a serious npm problem without an automatic fix, or a base image
  that is no longer updated. GitHub switches a daily workflow off after 60 days without
  activity in the repository, and says so by mail.
- `.github/workflows/release.yml` (run by hand with a version) tests an install in an
  empty directory and an upgrade of the previous versions (`scripts/ci-install.sh`),
  and then only tags the images of that commit. It builds nothing. `1.2.0-beta.1` gets
  the tag `beta` and appears as pre-release without approval. `1.2.0` waits for approval
  in the environment `release` and gets `1.2.0`, `1.2`, `latest` and `beta`; it is the
  commit of its last beta. Small fixes may skip the beta. With `fixes` a stable version
  needs no approval, but only when the last number goes up by one and every commit since
  the last stable version that changes an install is marked `fix:` (or `test:`, `docs:`,
  `ci:`, `style:`) or is a security update (`scripts/fixes-only.sh`). So mark a new
  function as `feat:`, never as `fix:`. While a beta is out, no version
  below it can be released, because `main` already holds the newer code. The rules are in
  `scripts/release-plan.sh`.
  Choose the lowest number that fits. Fixes and small improvements raise the last number
  (`1.2.0` → `1.2.1`), also when there are several. Raise the middle number only for a
  large new feature, and the first only when an install needs work by hand to upgrade.
- `scripts/update.sh` keeps an install up to date: stable versions by default,
  betas with `UPDATE_CHANNEL=beta`, every commit on `main` with `UPDATE_CHANNEL=edge`.
  It also writes the exact images to `docker-compose.override.yml`, so a plain
  `docker compose up -d` at boot starts the same version.
- `.github/dependabot.yml` opens weekly update PRs for the npm dependencies in
  each service and the GitHub Actions, and daily ones for a new major version of the Docker
  base images (for example `node:26` → `node:27`), to review. Newer images behind the same
  tag come in through `security.yml`. nginx follows the tag `stable-trixie`, because a
  numbered tag silently stops getting updates when the next line comes out. The
  `audiowaveform` download in `Dockerfile.worker` is not tracked at all.
- Workflow for dependency PRs: apply the bumps locally (pinned versions), verify
  with the Docker test/build commands from [TESTING.md](TESTING.md), then push to
  `main` so GitHub closes the Dependabot PRs itself.
