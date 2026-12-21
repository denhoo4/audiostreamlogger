# Proposal: video logger

Status: proposal, no code written. Date: 2026-10-23.
Related: [ARCHITECTURE.md](ARCHITECTURE.md), [TODO.md](TODO.md), [HISTORY.md](HISTORY.md).

This document describes how to record video from selected platforms inside the
existing audiostreamlogger stack, reusing the recorder, worker, API, frontend and
SQLite schema instead of building a second product. Module names below were taken
from the Graphify knowledge graph (`graphify-out/graph.json`) and checked against
`docs/ARCHITECTURE.md`.

## 1. Goals and assumptions

Goals:

- Record the live video of a chosen set of platforms hour by hour, with the same
  operator experience as audio: add a stream in Settings, it records, you browse
  and play it by date and hour, old hours are deleted by retention.
- Reuse existing services, DB, job queue, auth wall, Telegram monitor and backup.
- Keep audio untouched: a video problem must never stop an audio recording.

Assumptions (change them if wrong, see section 2):

- Volume is small: roughly 1 to 10 video streams, not hundreds.
- Streams are live HLS (`.m3u8`) or a platform page that a tool can resolve to HLS.
- Video is stored as it arrives (stream copy), not re-encoded, to keep CPU low.
- The audio hour model is being changed to "record 63 minutes with ffmpeg, trim
  to exactly 60 minutes in the peak file generator" (separate workstream). The
  proposal follows that model. Today `src/recorder/recorder.js` records
  `-t <seconds until the next hour>` and `merge-parts.js` caps at 3600 s.
- Single host with a bind-mounted `./audio` and `./data`, as today.

## 2. Open questions for the user

These decide the design and should be answered before phase 1.

1. **Which platforms?** Open HLS URLs (broadcasters, webcams) are simple. YouTube,
   Twitch, Kick or similar need a resolver (streamlink/yt-dlp) that breaks when the
   platform changes. Platforms with DRM (Widevine/FairPlay) cannot be recorded
   at all and must be excluded.
2. **Legal and terms of service.** Recording for personal archive differs from
   re-publishing. Many platforms forbid recording in their ToS; some content is
   copyrighted. Is access private (login wall stays on) and is the archive for you
   only? Any login-gated or paid platform needs credentials or cookies stored on the
   server, which is a security and ToS question of its own.
3. **Retention.** Video is 20 to 100 times larger than audio. How many hours or days
   per stream (the existing `streams.retention_hours` is per stream)? Is there a
   global disk budget?
4. **Quality.** Best available, a fixed cap (for example 720p), or the lowest
   variant that is readable? This sets the storage cost directly (section 7).
5. **Audio from the video.** Should the audio of a video stream also appear in the
   audio player (a waveform of the same hour)?
6. **Playback.** Browser playback of the stored file only, or also download? Is
   seeking inside an hour required (it is for audio)?
7. **Where does it run?** Same host and disk as the audio recorder, or a separate
   disk or machine for video?

## 3. Fit with the existing architecture

The current pipeline is: **recorder** (ffmpeg per stream per hour, writes
`audio/<folder>/<folder>-YYYY-MM-DD-HH.<ext>` and a `recordings` row) -> **worker**
(`peakfilegenerator` merges `.partN`, caps the hour, writes the `.json` peak file;
`cleaner` applies retention; `reconcile` syncs disk and DB) -> **api** (owns the
schema, serves browse and settings) -> **frontend** (nginx serves `/audio` behind
`auth_request`; React player with wavesurfer.js).

Video fits this pipeline with one new dimension: a stream has a **kind** (`audio`
or `video`). Everything else is a branch on that kind, not a new service.

### 3.1 Recorder (`src/recorder/recorder.js`, `recordings-db.js`)

- The hourly tick, the 60 s supervision loop (`startIfIdle`), the `.partN` naming,
  the `-rw_timeout 20000000` stall guard and the clean shutdown can be reused as is.
- `spawnFfmpeg()` currently builds audio options through `resolveEncoding()`,
  `isCopyEligible()`, `copyOutputOptions()` and `outputOptionsFor()`. Add a video
  branch with its own option builder: `-map 0:v:0 -map 0:a:0? -c copy`, container
  MPEG-TS or Matroska (see 5.3), no `-vn`, no resample.
- The source-detect probe (ffprobe, 8 s) gets a video variant that returns the video
  codec, resolution and frame rate, so unsupported sources (for example HEVC in a
  browser-incompatible container) are flagged at add time.
- A resolver step is needed when the configured URL is a platform page, not a
  manifest (5.2). It runs before `spawnFfmpeg()` and yields a manifest URL.
- Resource isolation: a separate container `recorder-video` built from the same code
  (`Dockerfile.recorder`) with an env switch `RECORDER_KIND=video`, so a runaway
  video capture cannot starve or restart the audio recorder. The two share the code
  and the DB, not the process. The recorder's `/tmp/heartbeat` and
  `app_config.recorder_last_heartbeat` get a per-kind key.

### 3.2 Worker (`src/worker/worker.js`, `handlers/`)

- `peakfilegenerator.js` (`runPeakfileGenerator()`), `merge-parts.js`
  (`runMerges()`, `planMerges()`, `mergeHour()`) and `filename-utils.js`
  (`parseRecordingParts()`, `extractFileDateTime()`) hard-code audio extensions and
  the `audiowaveform` step. Split them by kind: the merge and trim phases are reused,
  the "peak" phase becomes a pluggable "derive" phase (audio = peaks, video =
  thumbnails, section 6).
- Add a new job type `videoderive` rather than overloading `peakfilegenerator`, so
  the slow video work has its own schedule and does not delay the audio :05 run.
  Job types are constrained by `CHECK` in `jobs` and `schedules`; the existing
  `migrateJobTypeCheck` in `src/api/db/schema.js` already rebuilds those tables for a
  new type and is the pattern to follow.
- The worker runs one job at a time. A 60 minute video merge or trim can take
  minutes even with stream copy. Options: give video its own worker container
  (`WORKER_JOB_TYPES=videoderive`), or accept serialization. Recommendation: own
  container, same image, because the audio jobs have a tight `age<30s` healthcheck.
- `cleaner.js` already deletes by stream and retention. It needs to know the video
  extensions and also delete the thumbnail directory of an hour.
- `reconcile.js` and the `reconcile-planner.js` service need the video extensions so
  they do not flag video files as orphans.
- `async-exec.js` (`execFileAsync`, concurrency 2) is reused for ffprobe on video.

### 3.3 Database (`src/api/db/schema.js`, `applySchema()`)

`schema.js` is `CREATE TABLE IF NOT EXISTS` plus small guarded `ALTER TABLE`
migrations (see `sort_order` and the quality columns). Follow that pattern; nothing
here needs a new table for the first version.

`streams` (additive columns, default keeps existing rows as audio):

| Column | Type | Meaning |
|---|---|---|
| `kind` | TEXT NOT NULL DEFAULT 'audio' CHECK (kind IN ('audio','video')) | stream type |
| `source_type` | TEXT NOT NULL DEFAULT 'direct' CHECK (source_type IN ('direct','streamlink','ytdlp')) | how the URL is resolved |
| `video_max_height` | INTEGER NULL | cap, for example 720; NULL = best |
| `video_container` | TEXT NULL | `ts` or `mkv` (extension on disk) |
| `include_audio_peaks` | INTEGER NOT NULL DEFAULT 0 | derive an audio peak file from the video |

`recordings` (additive columns):

| Column | Type | Meaning |
|---|---|---|
| `kind` | TEXT NOT NULL DEFAULT 'audio' | copy of the stream kind, so queries need no join (the table deliberately does not FK `streams`) |
| `width`, `height` | INTEGER NULL | measured by ffprobe |
| `video_codec` | TEXT NULL | `h264`, `hevc`, `vp9` |
| `thumb_count` | INTEGER NULL | number of thumbnails generated |

The unique key `(stream_folder, date, hour)` stays. `stream_folder` is already
unique across `streams.folder` (`^[a-z0-9_-]+$`), so audio and video streams cannot
collide on disk or in the table.

Alternative considered: a separate `video_recordings` table. Rejected for v1: the
storage estimate, health analysis, reconcile, cleaner, notifier and backup all read
`recordings`, and duplicating them doubles the work.

### 3.4 API (`src/api/`)

- `services/streams.js`, `lib/validate-stream.js`, `routes/api.js`: accept and
  validate the new fields (kind, source type, max height, container). The existing
  `DEFAULT_QUALITY` (mp3 at 160 kbps) is audio-only and must not be applied to
  video.
- `lib/probe-stream-url.js` (the Test button, `POST /api/streams/test-url`): it
  accepts audio, Ogg and HLS content types and rejects DASH. For video, accept
  `video/*`, HLS playlists and `video/mp2t`, and return the video codec and
  resolution. DASH stays rejected: ffmpeg's DASH demuxer does not follow a live
  edge (existing decision in ARCHITECTURE.md).
- `services/storage-estimate.js` (`theoreticalBytesPerHour`): add a video branch from
  the configured cap and a default bitrate table, with the measured mean still
  preferred once complete hours exist.
- `services/stream-health.js` and `notify/evaluate.js`: the "stream down" and
  "missing hour" rules apply to video unchanged. Add a `kind` field to alert texts.
  Disk alert thresholds (85 percent, clears under 80 percent) become much more
  important (section 7).
- `services/browse.js` (`GET /api/settings2` tree) and `services/recordings.js`:
  expose `kind` so the frontend can choose a player.
- `routes/backup.js`, `lib/backup.js`: the JSON export must include the new stream
  fields; import already upserts streams by `folder`.
- Secrets for authenticated platforms (cookies, tokens) must be stored like
  `telegram_bot_token`: in `app_config`, write-only, excluded from both backup
  downloads, and byte-scanned in the backup test (`backup-auth.test.js` pattern).

### 3.5 Frontend (`src/frontend/`)

- Player: today `useWavesurfer.ts` plus the calendar and hour picker. For
  `kind = video`, render an HTML5 `<video>` with a thumbnail strip (section 6) instead of
  the waveform; the hour picker, calendar, country grouping and login wall stay.
  A stream picker filter "Audio / Video" avoids mixing them in one long list.
- Admin: `StreamTable.tsx` and the stream editor get a kind selector, source type,
  max height and container. `RecordingsHealth.tsx` shows hours for video streams the
  same way and the storage estimate panel (`getStorageEstimate()` in `api.ts`)
  shows audio and video separately.
- nginx (`src/frontend/nginx.conf`): `location /audio/` already serves files with an
  `auth_request` and private caching. Video needs HTTP range requests (nginx static
  files support them) and, depending on the container, the correct MIME type. Add a
  parallel `/video/` location or keep one volume and a sub-folder (section 3.6).

### 3.6 File layout

Keep one data volume and add a kind-level directory so audio paths stay stable:

```
audio/<folder>/<folder>-YYYY-MM-DD-HH.<ext>                 existing (audio)
video/<folder>/<folder>-YYYY-MM-DD-HH.<ts|mkv>              new (video hour)
video/<folder>/<folder>-YYYY-MM-DD-HH.part2.<ts|mkv>        parts, same rule as audio
video/<folder>/.thumbs/YYYY-MM-DD-HH/NNNN.jpg               thumbnails
video/<folder>/<folder>-YYYY-MM-DD-HH.json                  small metadata (optional)
```

`src/api/lib/audio-dir.js`, `recording-name.js` and the worker's `filename-utils.js`
need a `kind -> root directory` mapping. `./video` becomes a second bind mount in
`docker-compose.yml`, which also lets the operator put video on another disk (open
question 7).

### 3.7 Configuration and environment

- No settings file exists; all configuration is in SQLite (`app_config`, `streams`).
  New keys: `video_enabled` (master switch, default off), `video_default_max_height`,
  `video_disk_budget_gb`, `video_thumb_interval_s`.
- New env (in `.env.example`, compose): `VIDEO_DIR` (default `/usr/src/app/video`),
  `RECORDER_KIND`, `WORKER_JOB_TYPES`.
- Dockerfiles: `Dockerfile.recorder` additionally installs `streamlink` and/or
  `yt-dlp` only if section 5.1 option B or C is chosen. Pin versions; yt-dlp needs
  frequent updates, so prefer a rebuild-on-schedule or an update step at start.

## 4. Segmenting and hour handling (consistent with audio 63/60)

The audio model: ffmpeg records 63 minutes, the worker trims to exactly 60. The
extra 3 minutes cover start-up latency, the burst-on-connect overlap and the join
between hours. The same idea applies to video, with one video-specific constraint.

- **Capture:** each hour starts at `recorder_minute` and records for 63 minutes
  (`-t 3780`), so the capture of hour H overlaps the first 3 minutes of H+1. Because
  two ffmpeg processes for one stream would run during the overlap, the supervisor
  must key processes by (stream, hour) instead of stream only. This is a change for
  the audio recorder as well and should be implemented once for both kinds.
- **Trim:** the worker cuts the file to the first 3600 s. For video with
  `-c copy` the cut can only happen on a keyframe. Recommended: trim at the first
  keyframe at or after the hour boundary using `-ss <offset> -t 3600 -c copy` with
  `-avoid_negative_ts make_zero`, and accept an error of up to one GOP (typically
  2 to 6 s on live HLS). Re-encoding to get frame-exact cuts costs CPU and quality
  and is not recommended. Record the actual trimmed duration in
  `recordings.duration_seconds`.
- **Why the 3 minute margin matters more for video:** HLS players start at a
  segment boundary and many platforms start a few segments behind the live edge, so
  the real start of a video capture is later and more variable than audio. Make the
  margin configurable (`video_overlap_minutes`, default 3), not a constant.
- **Parts:** the `.partN` rule and the merge phase (`merge-parts.js`) carry over. For
  video, merging parts without re-encoding is possible with the concat demuxer only
  when codec, resolution and parameter sets match. If the source changes resolution
  (adaptive stream) the merge must fall back to keeping parts as separate playable
  files, so add a "multi-part hour" display to the player instead of re-encoding.
- **Timestamps:** use MPEG-TS or Matroska for capture. MP4 written by ffmpeg is
  unplayable if the process is killed before the trailer is written, which is exactly
  the failure mode of a container restart. Fragmented MP4
  (`-movflags +frag_keyframe+empty_moov`) is the alternative if browser playback of
  the original file matters (5.3).

## 5. Recording method options

### 5.1 Capture

| Option | How | Pros | Cons |
|---|---|---|---|
| A. ffmpeg on a manifest URL | `ffmpeg -i <m3u8> -c copy` (what the recorder does for audio) | no new dependency, same code path, CPU almost zero, same `-rw_timeout` guard | needs a direct manifest URL; no platform login; DASH live edge unsupported |
| B. streamlink | resolves a platform page to a stream and pipes or prints the URL | handles Twitch, many sites, ad and token handling, plugin updates | extra dependency, plugin breakage when platforms change, ToS risk |
| C. yt-dlp (`--live-from-start` off) | resolves and downloads many platforms | widest platform support, cookies support | heavy, frequent breakage, runs its own downloader (harder to put in the 63/60 model), more ToS risk |
| D. Headless browser capture | records the screen or intercepts the stream | works where nothing else does | fragile, CPU heavy, quality poor; not recommended |

Recommendation: **A as the default, B as the optional resolver for named platforms.**
Use B only to turn a page URL into a manifest URL, then hand that URL to the existing
ffmpeg path, so capture, `-rw_timeout`, `-t`, parts and trimming stay identical
for every source. Avoid C unless a platform has no other route.

### 5.2 Resolver step

A new `src/recorder/resolve-source.js` with `resolve(stream) -> { url, headers }`:
`direct` returns the URL unchanged; `streamlink` runs `streamlink --stream-url
<page> best` with a timeout and returns the URL; tokens expire, so resolve again on
every (re)start in `startIfIdle`, not once per hour.

### 5.3 Container

| Container | Crash-safe | Browser playback | Notes |
|---|---|---|---|
| MPEG-TS (`.ts`) | yes | no, needs hls.js/mux.js or remux | trivial append, parts concat by `cat`; best for capture |
| Matroska (`.mkv`) | yes | limited | good for capture of odd codecs |
| MP4 | no | yes | only after a clean close |
| fMP4 | mostly | yes | good compromise, slightly more overhead |

Recommendation: capture to MPEG-TS, then on completion the worker remuxes (no
re-encode) to MP4 with `-movflags +faststart` for playback. This costs a second pass
and temporary disk space of one hour per stream, so serialize it per stream.

## 6. Thumbnails and preview instead of peaks

Audio uses `audiowaveform` JSON peaks. Video has no equivalent, so the "derive" step
produces:

1. **Thumbnail strip:** one JPEG every 60 s (`video_thumb_interval_s`), width 320 px,
   about 15 to 25 KB each, so 60 per hour is about 1 to 1.5 MB. Command:
   `ffmpeg -i <file> -vf fps=1/60,scale=320:-1 -q:v 5 .thumbs/YYYY-MM-DD-HH/%04d.jpg`.
   The player shows the strip under the `<video>` element and seeks on click, which
   is the video equivalent of clicking the waveform.
2. **Poster:** the first or middle thumbnail, used by the browse tree.
3. **Optional audio peaks** (`include_audio_peaks`): run the existing
   `audiowaveform` or the aac decode-pipe path (`streamAacPeaks()`,
   `audiowaveformArgs()`) on the audio track so the player can show a waveform too.
   Cheap for stream-copied AAC, so it reuses existing code.
4. **Not recommended for v1:** sprite sheets, VTT thumbnail tracks and full proxies
   (low-resolution transcodes). Add proxies only if browser playback of the original
   is too heavy.

The in-progress hour: audio decodes the growing file in the browser. For video,
show the live hour as the growing MP4/TS only if the container supports it; otherwise
show "recording" with a periodic poster (generated every 5 minutes by a worker
timer). The earlier live-peaks experiment was reverted (see ARCHITECTURE.md), so keep
this simple and skip live thumbnails in v1.

## 7. Storage and bandwidth

Stream copy stores the source bitrate. Typical live bitrates (video plus audio):

| Quality | Bitrate | Per hour | Per day (24 h) |
|---|---|---|---|
| 480p | 1.0 Mbps | 0.45 GB | 10.8 GB |
| 720p30 | 2.5 Mbps | 1.1 GB | 27 GB |
| 1080p30 | 5 Mbps | 2.25 GB | 54 GB |
| 1080p60 (Twitch source) | 8 Mbps | 3.6 GB | 86 GB |

For comparison, audio at 160 kbps is 72 MB per hour, so one 720p video stream is
about 15 audio streams. The current `./audio` holds about 10 GB and the host disk
has about 26 GB free (`df` on 2026-10-23), so **one 720p stream with 24 h retention
(27 GB) already does not fit**. Examples:

- 3 streams at 720p, 24 h retention: about 81 GB.
- 5 streams at 720p, 7 days retention: about 925 GB.
- Transient extra during the 63 minute capture: +5 percent per stream, plus one
  hour of temporary space for the TS to MP4 remux per stream being processed.

Bandwidth: inbound equals the sum of the bitrates (3 streams at 720p = 7.5 Mbps
sustained). Outbound only occurs when you watch; one viewer of a 2.5 Mbps stream uses
2.5 Mbps, so remote viewing over a home uplink limits the number of viewers.

Disk-space risks and mitigations:

- A full disk breaks the SQLite DB (shared `./data` or host volume) and the audio
  recorder, not only video. Put `./video` on a **separate filesystem** if at all
  possible, or enforce a hard budget.
- `video_disk_budget_gb` in `app_config`: the recorder refuses to start a new hour
  when the used space of `video/` exceeds the budget, and the cleaner deletes oldest
  hours first (oldest-first beyond the retention rule, with a Telegram alert).
- Extend `notify/evaluate.js` disk rule with a separate threshold for the video
  mount and a "projected full within N hours" warning from `storage-estimate.js`.
- Show the video estimate in the Recordings & health panel before a stream is
  enabled, and require confirmation when it exceeds the budget.
- Default retention for video streams must be short (24 to 48 h), not the global
  `log_retention` default, and the stream editor should show the cost per day.

## 8. Resilience

Reuse what already works for audio: the 60 s supervision loop, `-rw_timeout`, part
files, clean SIGTERM handling (`SHUTDOWN_GRACE_MS`, compose `stop_grace_period`),
boot sweeps, and the Telegram monitor (stream down after 10 minutes, missing hour
from :15). Video-specific points:

- **Token expiry and resolver failure:** resolve on each start; on repeated failure
  back off (the TODO already notes the audio loop retries every minute without
  backoff; for resolvers that call external sites this would look like abuse, so
  implement backoff for video from the start: 1, 2, 5, 10 minutes).
- **Resolution or codec change mid-hour:** new part; the merge keeps separate parts
  if parameters differ (section 4).
- **Container restart:** TS/MKV survive a kill; MP4 does not (section 5.3).
- **Partial or corrupt file:** validate with `ffprobe -v error` before trimming; if it
  fails, keep the original, mark `partial`, alert.
- **Stale `recording` rows:** the known open issue (TODO item 2) applies to video
  too. Fix it first for audio so video does not inherit it.
- **Runaway process:** apply container limits to `recorder-video` (CPU shares,
  memory limit, `pids_limit`) so a bad stream cannot starve the audio recorder.
- **Backup:** never back up `./video`; the DB backup stays small. Document that video
  is disposable by design.
- **Network:** a flapping source produces many short parts; cap parts per hour (for
  example 20) and then alert instead of creating thousands of files.

## 9. Phased rollout and effort

Estimates are for one developer working with the existing test patterns
(`node --test` per backend service, Vitest for the frontend). One day is about six
focused hours.

| Phase | Scope | Effort |
|---|---|---|
| 0. Prerequisites | answer section 2; implement audio 63/60 and the (stream, hour) process key; fix stale `recording` rows (TODO item 2) | 2 to 3 days |
| 1. Data model and API | `streams.kind` and video columns, `recordings` columns, validation, probe for video, backup fields, storage-estimate video branch, tests | 3 days |
| 2. Recorder (direct HLS) | `RECORDER_KIND=video`, video option builder, probe, `recorder-video` container, `./video` mount, TS capture with 63 minute window | 3 days |
| 3. Worker | split derive phase, `videoderive` job type and schedule migration, trim at keyframe, remux to MP4, thumbnails, cleaner and reconcile awareness, own worker container | 4 to 5 days |
| 4. Frontend | kind selector in the stream editor, video player with thumbnail strip, filters, estimate panel, nginx `/video/` location with range requests, tests | 4 days |
| 5. Resilience and ops | disk budget and alerts, backoff, container limits, Telegram texts, docs (ARCHITECTURE, TESTING, README, HANDOVER) | 2 to 3 days |
| 6. Platform resolver (optional) | `resolve-source.js`, streamlink in the image, per-platform checks, credential storage, ToS review | 3 to 5 days |

Total: about 18 to 23 working days for phases 0 to 5; phase 6 is optional and the
most likely to need maintenance afterwards. A usable **minimum viable slice** is
phases 0 to 3 plus a bare `<video>` player: about 2 weeks, for direct HLS sources
only.

Each phase should leave the stack buildable and deployable with `docker compose up
-d --build` and a master switch (`video_enabled`, default off) so production audio is
unaffected until you enable it.

## 10. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Disk full | all services fail, DB corruption risk | separate mount, budget, alerts, short default retention |
| ToS or legal breach | account bans, legal exposure | answer section 2 first; restrict to sources you may record; keep login wall on |
| Platform breakage (streamlink or yt-dlp) | recordings silently stop | health alerts reuse "stream down", pinned versions, scheduled image rebuild, make resolvers optional |
| DRM sources | cannot record | detect at Test time and refuse |
| CPU or IO contention with audio | audio gaps | separate containers and limits; video never shares the audio worker |
| Keyframe-cut inaccuracy | hour boundaries off by seconds | accept up to one GOP, document, store actual duration |
| Browser cannot play captured codec (HEVC, VP9 in TS) | unplayable hours | detect at Test, remux to MP4, or restrict to H.264 in v1 |
| Credential leakage | account compromise | write-only `app_config` secrets, excluded from backups, byte-scan test |
| Scope creep (clips, search, transcoding) | long project | v1 is record, browse, play, delete only |
| Single-writer SQLite with more writers | busy errors | the existing `withBusyRetry()` in `recordings-db.js` already covers this; keep write batches small |

## 11. Recommendation

Start with direct HLS sources only (phases 0 to 3), on a separate disk or mount,
with a video disk budget and 24 h default retention. Add the platform resolver only
for the one or two platforms you actually want, after the legal question is
answered. Do not build a second application: the schema, the recorder loop, the job
queue, the auth wall and the monitoring already solve the hard parts, and the video
specific work is the option builder, keyframe trimming, thumbnails, the player and
disk governance.
