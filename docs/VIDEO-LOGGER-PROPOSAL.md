# Proposal: video logger

Status: implemented and released on `main` (2026-12-22). This is the original design,
kept as background; [ARCHITECTURE.md](ARCHITECTURE.md) describes what was built and wins
where the two differ. Date: 2026-12-21. Revised after the user answered the open
questions (section 2).
Deviations in the implementation: the database is the existing SQLite file (no other
database); there is no separate master switch or disk budget for video; video runs in
the existing recorder and worker containers (no new services); the capture is
fragmented MP4 instead of `.ts` and the final container faststart MP4, with `.mkv` as
fallback (the first version used `.mkv`, see [VIDEO-LOGGER-SPIKE.md](VIDEO-LOGGER-SPIKE.md));
sources go through a generic URL resolver instead of a source-type choice;
a stream that is down when the next hour starts has no late-start fallback.
Related: [ARCHITECTURE.md](ARCHITECTURE.md), [TODO.md](TODO.md), [HISTORY.md](HISTORY.md).

This document describes how to record video from HLS streams (for example Radio 2 and
NPO 3FM) inside the existing audiostreamlogger stack. Video and audio loggers become
one product: same Docker stack, same database, same UI. Module names below were
taken from the Graphify knowledge graph (`graphify-out/graph.json`) and checked
against the code on `main` (including the 63/60 commits `0482a26` and `50332b6`).

## 1. Goals and assumptions

Goals:

- Record the live video of a chosen set of HLS streams hour by hour, with the same
  operator experience as audio: add a stream in Settings, it records, you browse and
  play it by date and hour, old hours are deleted by retention.
- Every video stream also has an **audio version** (the audio track of the video
  recording) that plays in the existing audio player with a waveform, and a one
  click switch to the video at exactly the same playback position.
- Store everything in the source format and keep the original metadata (decision 7 in
  section 2).
- Reuse the existing services, DB, job queue, auth wall, Telegram monitor and
  backup. A video problem must never stop an audio recording.

Assumptions:

- Volume is small: roughly 1 to 10 video streams.
- Sources are direct HLS (`.m3u8`) video URLs, normally MPEG-TS segments with H.264
  and AAC. This must be confirmed on the real Radio 2 and 3FM URLs in the phase 0 spike.
- Single host with bind-mounted `./audio`, `./data` and a new `./video`.
- The hour model is already "record 63 minutes, trim to 60" for audio: the recorder
  (`src/recorder/recorder.js`, `RECORD_MINUTES`, default 63, with a `tails` map for
  the overlapping previous-hour ffmpeg) and the worker (`trim-hour.js`, called from
  `peakfilegenerator.js`, `KEEP_MINUTES`, default 60). Video follows it (section 4).

## 2. Decisions

The user answered the open questions. These are fixed input for the design.

| # | Topic | Decision | Consequence in this proposal |
|---|---|---|---|
| 1 | Sources | HLS video streams of broadcasters such as Radio 2 and NPO 3FM. A direct HLS URL goes to ffmpeg. No streamlink, no yt-dlp, no platform logins or cookies. | One capture path (5.1). No resolver step, no stored credentials. |
| 2 | Use | Private, single user. | The existing login wall stays as it is. Nothing else is added. |
| 3 | Retention | Video follows the global retention, or a separate per-stream retention. | Reuse `streams.retention_hours` (3.2). No new retention setting. |
| 4 | Quality and codec | Always stream copy (`-c copy`) of the source as supplied. The user gives only the URL; the app probes with ffprobe and picks the container. | No bitrate, height or codec fields. The editor shows the detected result read-only (5.3). |
| 5 | Product | One Docker application, one UI, one DB. A `kind` field on streams. | No separate service. At most a second container of the same image for isolation (3.1). |
| 6 | Download and seek | Video is downloadable and seekable. | nginx serves it behind `auth_request` with range support (3.5). The file must be seekable, so MP4 with `faststart` or Matroska (5.3). |
| 7 | Source format and metadata | Everything is stored in the source format unless stated otherwise. Keep the original metadata. Add no new metadata to recorded media files while recording. | See 2.1. |
| 8 | Audio version | Each video stream has an audio version made from the audio track of the video recording (`-c:a copy`), shown in the audio player with waveform, and a one click switch to the video at the same position. | Section 6. |
| 9 | 63/60 for video | The 63 minute recording and the trim to 60 minutes apply to video too. | Section 4.2. |

### 2.1 Source format and metadata: how the audio recorder behaves today

Checked in `src/recorder/` and `src/worker/handlers/` (Graphify `explain` on
`spawnFfmpeg()`, `outputOptionsFor()`, `copyOutputOptions()`, then the files):

- No code adds metadata. There is no `-metadata`, no `-map_metadata` and no
  `-fflags +bitexact` anywhere. The `-user_agent` option is an HTTP request header,
  not metadata.
- Deviation 1, **default is a transcode**. `isCopyEligible()` (`detect-source.js`)
  allows a stream copy only when the detected source codec equals the configured
  codec and the container is eligible (mp3 to mp3, aac to ADTS). The default stream
  quality is mp3 160 kbps, and opus and flac always transcode
  (`outputOptionsFor()`, `-ar 44100` or `48000`). That is not "source format".
  This is existing audio behaviour and out of scope here, but it is a decision for
  the user (see 12, item 6).
- Deviation 2, **ffmpeg writes its own tag**. Even with `-c copy`, ffmpeg's muxers add
  an `encoder=Lavf<version>` tag, an ID3v2 header with an encoder frame for mp3, a
  Xing/Info frame for libmp3lame output, and `-f adts` raw AAC has no tag space at all
  (so container-level tags of the source are lost). Trim (`ffmpegTrimArgs()`) and merge
  rewrite the file again with the same defaults.
- Not a deviation: ffmpeg copies global and per-stream metadata of the input by default
  (the effect of `-map_metadata 0`), so tags that the source has are carried into
  containers that can hold them.

Rules for video (and recommended for audio as a follow-up):

1. `-c copy` for every stream, never `-c:v libx264` and no `-vf`, `-r`, `-s`, `-ar`.
2. Pass `-map_metadata 0` explicitly (and `-map_metadata:s:v 0:s:v`,
   `-map_metadata:s:a 0:s:a`), so the behaviour is stated in code and not a default.
3. Pass no `-metadata`, `-metadata:s` or `-disposition` options.
4. Pass `-fflags +bitexact` (and `-flags:v +bitexact -flags:a +bitexact`) on every
   output of the recorder and the worker, so the muxer does not write its own
   `encoder` tag or statistics tags. A residual muxer identification string in
   Matroska or MP4 (`Lavf`) may remain; the spike checks this with `ffprobe -show_format
   -show_streams` on the source and on the stored file and diffs the tags.
5. Map explicitly: `-map 0:v -map 0:a` plus subtitle and data streams that the target
   container can hold. If the source has a stream the MP4 muxer cannot hold, use
   Matroska for that stream instead of dropping it (5.3).
6. Sidecar `.json` peak files are existing behaviour and stay outside the media file.

## 3. Fit with the existing architecture

The current pipeline is: **recorder** (ffmpeg per stream per hour, writes
`audio/<folder>/<folder>-YYYY-MM-DD-HH.<ext>` and a `recordings` row) -> **worker**
(`peakfilegenerator` merges `.partN`, trims to 60 minutes, writes the `.json` peak
file; `cleaner` applies retention; `reconcile` syncs disk and DB) -> **api** (owns the
schema, serves browse and settings) -> **frontend** (nginx serves `/audio` behind
`auth_request`; React player with wavesurfer.js).

Video fits this pipeline with one new dimension: a stream has a **kind** (`audio` or
`video`). A video stream **spawns a derived audio stream** that holds the audio version.
The derived stream is an ordinary audio stream for the worker, the cleaner, the browse
tree and the player, so the whole audio pipeline is reused without changes.

```mermaid
flowchart LR
    SRC[HLS video URL] -->|"ffmpeg -c copy, one process, two outputs"| REC[recorder]
    REC -->|"video hour .ts"| VID[(video/folder/)]
    REC -->|"audio hour .aac or .mp3, -vn -c:a copy"| AUD[(audio/folder-audio/)]
    REC -->|rows| DB[(SQLite)]
    VID --> W[worker]
    AUD --> W
    W -->|"trim to 60 min, remux to mp4 or mkv, offset"| VID
    W -->|"trim to 60 min, peaks .json"| AUD
    W --> DB
    CL[cleaner] -->|"retention per stream"| VID
    CL --> AUD
    VID -->|"/video, auth_request, range"| NGX[nginx]
    AUD -->|"/audio, auth_request, range"| NGX
    NGX --> UI["player: wavesurfer audio <-> video element"]
    DB --> API[api] --> UI
```

### 3.1 Recorder (`src/recorder/recorder.js`, `recordings-db.js`)

- The hourly tick, the 60 s supervision loop (`startIfIdle`), the `.partN` naming, the
  `-rw_timeout 20000000` stall guard, the clean shutdown, and the overlapping tail
  (`tails`, `RECORD_MINUTES`) are reused as they are. The (stream, hour) process key
  problem that the first draft listed as a prerequisite is already solved by the
  `running` and `tails` maps.
- `spawnFfmpeg()` currently builds audio options through `resolveEncoding()`,
  `isCopyEligible()`, `copyOutputOptions()` and `outputOptionsFor()` and sets
  `.audioFrequency(44100)` for transcodes. Add a video branch with its own option
  builder (`src/recorder/video-options.js`): two outputs from one input,
  `-map 0:v -map 0:a? -c copy -map_metadata 0 -fflags +bitexact` to the video file and
  `-map 0:a:0 -vn -c:a copy` (with `-f adts` for AAC, like `copyOutputOptions()`) to the audio file.
  fluent-ffmpeg supports several `.output()` calls on one command.
- `detect-source.js` (ffprobe, 8 s) gets a video variant. It returns video codec,
  profile, resolution, frame rate, audio codec, sample rate and the list of other
  streams, and from that the container and the audio extension (5.3, 6.3). It runs at
  add time (Test button) and again at every recording start.
- Resource isolation: an optional second container `recorder-video` built from the same
  code (`Dockerfile.recorder`) with an env switch `RECORDER_KIND=video`, so a runaway
  video capture cannot starve or restart the audio recorder. It shares code and DB,
  not the process. `/tmp/heartbeat` and `app_config.recorder_last_heartbeat` get a
  per-kind key.
- `syncRow()` runs for both outputs: one `recordings` row for the video stream folder
  and one for the derived audio stream folder.

### 3.2 Worker (`src/worker/worker.js`, `handlers/`)

- `peakfilegenerator.js` (`runPeakfileGenerator()`), `merge-parts.js`, `trim-hour.js`
  (`trimToHour()`, `ffmpegTrimArgs()` in `exec-args.js`), `filename-utils.js`
  (`parseRecordingParts()` accepts only `mp3|opus|flac|aac`) and `paths.js` (one
  `AUDIO_DIR`) hard-code audio. The derived audio stream needs no change at all. The
  video side gets a new job type `videofinalize` (merge parts, trim, remux, measure
  offset), so the slow video work has its own schedule and does not delay the audio
  :05 run. Job types are constrained by `CHECK` in `jobs` and `schedules`; the existing
  `migrateJobTypeCheck` in `src/api/db/schema.js` rebuilds those tables for a new type.
- Video trim must not reuse the audio trim: `ffmpegTrimArgs()` uses `-map 0:a`, which
  would drop the video. The video variant maps all streams with `-c copy` (4.2).
- The worker runs one job at a time. Video finalise of a 60 minute file with stream
  copy takes seconds to minutes of I/O. Recommendation: own worker container
  (`WORKER_JOB_TYPES=videofinalize`), same image, because the audio jobs have a tight
  `age<30s` healthcheck.
- **Retention in the cleaner today.** `resolveRetentionHours(db)` reads
  `app_config.log_retention` (default 2 hours, validated by `validateRetentionHours`).
  `resolveStreamOverrides(db)` reads `streams.retention_hours` where it is not NULL into
  a Map `folder -> hours`. `runCleaner()` turns both into mtime thresholds and
  `deleteOldFilesPerStream()` applies `overrideThresholds.get(folderName) ??
  globalThreshold` per top-level folder of `AUDIO_DIR`. `deleteIfOld()` unlinks files
  older than the threshold by mtime and `removeRecordingRow()` deletes the row by
  folder and stamp.
- **Minimal extension for video** (three small changes, no new setting):
  1. `paths.js` gets `VIDEO_DIR` (env, default `/usr/src/app/video`) and `runCleaner()`
     calls `deleteOldFilesPerStream()` a second time for it. The folder-name lookup works
     unchanged, because video folders are rows in `streams` too.
  2. The derived audio stream must have the same retention as its video, otherwise the
     audio hour could be deleted before the video hour and the switch would break.
     `resolveStreamOverrides()` selects `COALESCE(s.retention_hours, parent.retention_hours)`
     with a join on `streams.derived_from`. The global fallback is unchanged.
  3. `.thumbs` and other dotfile entries are already skipped by `isIgnoredEntry()`;
     thumbnails (if built, 6.6) live in a visible `thumbs/` folder so they expire with the hour.
- `reconcile.js` and `reconcile-planner.js` need the video extensions and `VIDEO_DIR` so
  that video files are not flagged as orphans, and a rule for the rename `.ts` to
  `.mp4`/`.mkv` (the row key is (folder, date, hour), not the file name).
- `async-exec.js` (`execFileAsync`, concurrency 2) is reused for ffprobe and ffmpeg on video.

### 3.3 Database (`src/api/db/schema.js`, `applySchema()`)

`schema.js` is `CREATE TABLE IF NOT EXISTS` plus small guarded `ALTER TABLE` migrations
(see `sort_order`, the quality columns, and `retention_hours`, which is a nullable
INTEGER with NULL = use the global `log_retention`). Follow that pattern; no new table.

`streams` (additive columns, defaults keep existing rows as audio):

| Column | Type | Meaning |
|---|---|---|
| `kind` | TEXT NOT NULL DEFAULT 'audio' CHECK (kind IN ('audio','video')) | stream type |
| `derived_from` | INTEGER NULL | for the auto-created audio version: `streams.id` of the video stream; NULL otherwise |
| `video_container` | TEXT NULL | detected `mp4` or `mkv` (final extension on disk) |
| `probe_json` | TEXT NULL | last ffprobe summary (codecs, resolution, fps) shown read-only in the editor |

The existing `url`, `retention_hours`, `country`, `name`, `folder`, `sort_order` are
reused. The audio quality columns (codec, bitrate, bit depth) are not used for video;
the audio version is always a stream copy, so the derived stream stores the detected
audio codec only. `DEFAULT_QUALITY` (mp3 160 kbps) must never be applied to video.

`recordings` (additive columns, nullable, only used by the video row):

| Column | Type | Meaning |
|---|---|---|
| `width`, `height` | INTEGER NULL | measured by ffprobe |
| `video_codec` | TEXT NULL | `h264`, `hevc`, ... |
| `av_offset_ms` | INTEGER NULL | audio start minus video start in the final file (6.2) |

**One row or two.** The unique key `(stream_folder, date, hour)` is used by the
recorder, worker and API upserts, and the row is created and deleted by file stem.

| Option | For | Against |
|---|---|---|
| A. One row with both files | one hour is one thing | every `recordings` reader (cleaner, reconcile, peak generator, health, storage estimate) assumes one file per row; two sizes, two durations, two statuses in one row |
| B. Two rows, linked through `streams.derived_from` | no change to the unique key or to any audio code; each file has its own size, duration, status; retention and cleanup work per file | one hour is two rows; the UI has to join them (it does that by stream, not by row) |

Recommendation: **B.** The audio row is the existing audio model; the video row is the
same table with a few extra nullable columns. The link is on the stream, and both rows
have the same (date, hour), so the player finds the counterpart by
`derived_from` + date + hour without a new key. A separate `video_recordings` table
was rejected: storage estimate, health, reconcile, cleaner, notifier and backup all
read `recordings`.

### 3.4 API (`src/api/`)

- `services/streams.js`, `lib/validate-stream.js`, `routes/api.js`: accept `kind` on
  create. For `kind = video` the body needs only `name`, `country`, `folder`, `url` and
  optionally `retention_hours` (same fields as audio, no codec or bitrate). Creating a
  video stream also creates the derived audio stream `<folder>-audio` in one
  transaction (`derived_from` set, same `retention_hours` rule); deleting or renaming
  the video stream does the same for the derived stream, using today's delete
  semantics for files. Derived streams cannot be edited or deleted on their own.
- `lib/probe-stream-url.js` (Test button, `POST /api/streams/test-url`): it accepts
  audio, Ogg and HLS content types and rejects DASH. For `kind = video` it also accepts
  HLS video playlists, runs the video `detectSource()`, and returns the detected video
  codec, resolution, audio codec, other streams, the chosen container and the audio
  extension. DASH stays rejected (existing decision in ARCHITECTURE.md; see item 5 in 12).
- `services/storage-estimate.js` (`theoreticalBytesPerHour`): video has no configured
  bitrate. Use the probed `bit_rate` of the source or, once complete hours exist, the
  measured mean (already preferred for audio). Add the audio version's bytes.
- `services/stream-health.js` and `notify/evaluate.js`: the "stream down" and "missing
  hour" rules apply to video unchanged; add `kind` to alert texts. The disk alert
  thresholds (85 percent, clears under 80 percent) become much more important (7).
- `services/browse.js` (`GET /api/settings2` tree) and `services/recordings.js`: expose
  `kind`, the derived audio folder, `video_container`, and per hour the `av_offset_ms`
  and whether the video file is final (`.mp4`/`.mkv`) or still `.ts` (processing).
- `routes/backup.js`, `lib/backup.js`: the JSON export includes `kind` and
  `derived_from` mapped by folder; import upserts by `folder`. No secrets are added.

### 3.5 Frontend (`src/frontend/`)

- Player: today `useWavesurfer.ts` plus the calendar and hour picker in `App.tsx`. A
  video stream appears in the stream picker once; selecting it opens the audio version
  in the existing wavesurfer player, plus a **Video** toggle (6.4). Hour picker,
  calendar, country grouping, the download button and the login wall stay.
- Admin: `StreamTable.tsx` and the stream editor get a kind selector. For video, the
  editor shows the URL, a Test button, the read-only detected codecs and container, the
  retention field (empty = global), and the estimated cost per day. No codec or bitrate
  inputs. `RecordingsHealth.tsx` shows hours for video streams like audio streams, and
  the storage estimate panel (`getStorageEstimate()` in `api.ts`) shows audio and video
  separately.
- nginx (`src/frontend/nginx.conf`): `location /audio/` serves static files with
  `auth_request /_auth_check` (204 allow, 401 deny, api down fails closed),
  `autoindex off` and `Cache-Control private`. Add the same block for `/video/` with
  `alias /usr/src/app/video/`. Range requests (206) work for static files, which is what
  makes seeking and resumable download possible. nginx's default `mime.types` already
  maps `.mp4` and `.mkv`. Today the player downloads through an `<a download="...">`
  attribute (the `#downloadbutton` anchor in `App.tsx`); nginx sends no
  `Content-Disposition` for `/audio/`. Video uses the same mechanism, so no nginx header
  is required; add `Content-Disposition` only if a plain link download must keep the
  stream name.
- Selection export (the fragment download API) stays audio only in v1; the Video view
  hides the selection tools.

### 3.6 File layout

```
video/<folder>/<folder>-YYYY-MM-DD-HH.ts                  while capturing (crash-safe)
video/<folder>/<folder>-YYYY-MM-DD-HH.<mp4|mkv>           final, after the worker pass
video/<folder>/<folder>-YYYY-MM-DD-HH.part2.<ts|mp4|mkv>  parts, same rule as audio
audio/<folder>-audio/<folder>-audio-YYYY-MM-DD-HH.<aac|mp3>   audio version
audio/<folder>-audio/<folder>-audio-YYYY-MM-DD-HH.json        waveform peaks (existing)
```

The audio version lives in the audio tree under its own folder, so `scanHour()`,
`parseRecordingParts()`, the peak generator and the browse tree work unchanged and no
hour ever has two files with different extensions in one folder. `./video` becomes a
second bind mount in `docker-compose.yml`, which also lets the operator put video on
another disk.

### 3.7 Configuration and environment

- No settings file exists; configuration is in SQLite (`app_config`, `streams`). New
  keys: `video_enabled` (master switch, default off) and `video_disk_budget_gb`.
- New env (`.env.example`, compose): `VIDEO_DIR` (default `/usr/src/app/video`),
  `RECORDER_KIND`, `WORKER_JOB_TYPES`.
- Dockerfiles: no new packages. Debian's ffmpeg already provides the HLS demuxer, the
  MP4 and Matroska muxers and `ffprobe`.

## 4. Segmenting and hour handling (63/60)

### 4.1 What exists

The recorder starts one ffmpeg per stream at the hour with `-t` set to 63 minutes. The
previous hour's ffmpeg keeps running for the 3 overlap minutes as a tail. The worker
cuts a finished file back to 60 minutes (`trimToHour()`, only when the duration is
longer than the limit plus 2 s, stream copy, written to a dot temp file and renamed).
`parseWindow()` reads `RECORD_MINUTES` (60 to 70) and `KEEP_MINUTES`.

### 4.2 What accuracy is achievable with `-c copy` on HLS

The cut that the 63/60 principle needs is the **end cut**: keep the first 3600 s of the
file. That is different from cutting the start.

- **End cut needs no keyframe.** With `-c copy -t 3600` ffmpeg stops writing packets
  after the limit, per stream. Dropping the tail of a GOP does not break the frames
  before it, so the file stays decodable. Accuracy: within one video frame (20 to 40 ms
  at 50 to 25 fps; with B-frames a few frames in decode order, still well below 0.2 s)
  and within one AAC frame for audio (21 ms at 48 kHz). The video and audio end of the
  hour differ by at most that.
- **The start of the file is already a keyframe.** The recorder starts at an HLS
  segment boundary, and HLS video segments start with an IDR frame for TS output
  (to be confirmed on the real streams in the spike). So the file is decodable from its
  first packet and no start trim is needed. Where the first frame lies relative to the
  wall clock hour is decided by the HLS demuxer (it starts a few segments behind the live
  edge), exactly as for HLS audio today; this is the "hour starts at +8 s" effect in
  TODO item 3.
- **Where keyframes would matter**: only if the hour had to start exactly on
  `:00:00` by cutting the start (`-ss`). Then the cut moves to the next keyframe and the
  error is up to one GOP, typically 2 to 6 s on broadcaster HLS (the real GOP is
  measured in the spike). Not recommended (open question 1).
- **Discontinuities.** TODO item 3 shows an HLS source with a playlist discontinuity
  (StuBru, hours of about 3410 s). A video source may also change parameters at an ad
  or programme boundary. ffmpeg `-t` counts media time, so an hour with a discontinuity
  ends late or short; a changed resolution or codec starts a new part (section 8).
- **Effect on the audio/video switch.** None from the end cut. The switch accuracy is
  decided by the start offset between the audio and video stream in the final file
  (6.2): after the offset is applied, the remaining error is at most one video frame plus
  one audio frame (under 80 ms), below what is noticeable as lip-sync error. A browser
  seeks a video to an exact `currentTime` by decoding from the previous keyframe, so
  GOP length costs switch latency (tens to a few hundred ms), not accuracy.

Recommendation: **trim the end to 3600 s with `-c copy` and do not trim the start.**
The video file will be 3600 s plus or minus one frame, like the audio file. Store the
real duration in `recordings.duration_seconds` (probed). This is not a real trade-off
unless the user wants exact `:00:00` starts, which is open question 1.

Video trim command (worker, `ffmpegVideoTrimArgs()` next to `ffmpegTrimArgs()`):
`ffmpeg -y -v error -i <in.ts> -map 0 -c copy -map_metadata 0 -fflags +bitexact -t 3600
-movflags +faststart <tmp.mp4>`. The trim already rewrites the file to a temp name and
renames it, so remuxing to the final container in the same pass costs no extra I/O.

### 4.3 Other points

- **Overlap and bandwidth.** During the 3 overlap minutes two ffmpeg processes pull the
  same stream, so inbound doubles for 3 minutes per hour (5 Mbps for a 2.5 Mbps stream).
- **Margin.** `RECORD_MINUTES` stays configurable (60 to 70); the same env applies to
  video.
- **Parts.** The `.partN` rule and the merge phase carry over. Video parts are merged
  without re-encoding with the concat demuxer only when codec, resolution and parameter
  sets match. If they differ (adaptive stream, discontinuity), the parts stay separate
  files and the player lists them as a multi-part hour; the audio version of those
  parts is merged as usual because audio parameters rarely change.
- **Container while capturing.** MPEG-TS and Matroska survive a kill; MP4 does not
  (5.3). Capture to `.ts`.

## 5. Recording method

### 5.1 Capture

A single method: **ffmpeg on the HLS manifest URL**, `ffmpeg -i <m3u8> -c copy ...`,
the same code path as audio (`-rw_timeout`, `-t`, parts, tails). No new dependency,
CPU close to zero. Not supported by design: platform pages, login-gated or cookie
sources, DASH (the live edge problem in TODO item 10 applies to video too: use the HLS
variant). Considered and dropped: streamlink, yt-dlp, headless browser capture.

### 5.2 Source probe

`ffprobe` on the URL (video variant of `detect-source.js`) returns the list of streams.
The app derives from it, without user input:

- the container (5.3),
- the audio file extension for the audio version (6.3),
- a warning when the source has a stream the chosen container cannot hold, or when the
  video codec is not browser-playable (for example HEVC in Firefox), shown in the Test
  result. The recording still proceeds, because the source is stored as supplied; only
  browser playback is affected, and download still works.

### 5.3 Container

| Container | Crash-safe | Browser playback and seeking | Holds |
|---|---|---|---|
| MPEG-TS (`.ts`) | yes | no | everything HLS carries, same packaging as the source |
| Matroska (`.mkv`) | yes | Chrome and Edge only, partly | nearly any codec and any extra stream, free-form tags |
| MP4 (`.mp4`, `+faststart`) | only after a clean close | yes, with range requests | H.264, HEVC, AAC, MP3, AC-3, E-AC-3, Opus; no teletext or data streams |
| fMP4 | mostly | yes, but seeking depends on the browser | same as MP4 |

Recommendation: **capture to `.ts`; the worker's trim pass remuxes (no re-encode) to
the final container: `.mp4` with `-movflags +faststart` when every stream of the source
is MP4-compatible and a browser can play it (H.264 or HEVC with AAC, MP3, AC-3, E-AC-3),
otherwise `.mkv`.** MPEG-TS is the source packaging of HLS, is crash-safe and accepts every
codec; the remux only changes the box around the same packets. MP4 `faststart` puts the
index at the start of the file, so the browser can seek with range requests without
downloading the file. This is the choice the user asked for: no re-encode, browser
playable when possible, and a container that holds the source codecs. The spike checks
that the remux keeps the source tags (`ffprobe` diff, 2.1).

Consequence: the current hour is recorded as `.ts`, which a browser cannot play. The
**live hour has no video playback** (the audio version does play live, 6.3); the video
becomes playable when the worker has finalised the hour (a few minutes after :03).

## 6. Audio version of a video stream and the one-click switch

### 6.1 How the audio file is produced

| Option | Pros | Cons |
|---|---|---|
| A. Recorder second output: one ffmpeg, `-map 0:a -vn -c:a copy` into the audio file next to the video file | the audio hour grows live, so the current hour is listenable with the existing live-hour path; both files come from the same packets; no post pass for audio | recorder complexity (two outputs, two part sequences); an audio output failure must not kill the video output |
| B. Worker step after finalise: `ffmpeg -i <final video> -vn -c:a copy` | audio and video are guaranteed to come from the identical final file; recorder unchanged; can be regenerated | no live audio for the current hour; one extra pass per hour; the audio file appears minutes later |

Recommendation: **A for the recording, with B as the repair path** (the worker
regenerates a missing or inconsistent audio file from the final video file). Option A is
what keeps the audio logger feel (listen to the current hour) for a video stream, and the
timeline is identical because both outputs consume the same demuxed packets. The spike
verifies that two outputs and `-t` behave on the real HLS source; if not, fall back to B
alone, and the live hour of a video stream then has no audio.

### 6.2 Shared timeline and start offsets

Both files are cut from the same input, so one clock applies: position `t` in the hour
means `t` seconds after the first packet of the file. Two things can move the clocks:

- **Stream start offset.** In a TS source the first video and the first audio packet
  rarely have the same PTS (the audio often starts 20 to 100 ms or more after the video
  keyframe). The video file keeps that gap. The audio file starts at its own first packet,
  so audio `t=0` is the audio start and video `t=0` is the video start.
- **Container start time.** TS PTS often start at a non-zero value (for example 1.4 s).
  ffmpeg shifts a remuxed MP4 to start at zero; browsers apply MP4 edit lists.

Define `av_offset_ms = audio_start - video_start` in the **final video file**, measured
once with `ffprobe -show_entries stream=codec_type,start_time` after the remux
(`-avoid_negative_ts make_zero` is applied equally to all streams, so the difference is
preserved). It is stored on the video row (3.3). The conversion is:

`video_position = audio_position + av_offset`, `audio_position = video_position - av_offset`.

With both from the same hour this is exact to one frame. The end cut (4.2) does not
change the start of either file, so the offset stays valid. Keyframes and the 63/60 trim
do not add error (4.2). Parts: an hour with several parts gets one offset per part; the
player uses the offset of the part that contains the position.

### 6.3 Audio file format

The audio version is the source audio codec copied with `-c:a copy`, in a container the
existing audio pipeline supports: **AAC in ADTS (`.aac`)** or **MP3 (`.mp3`)**, chosen by
the probe. These are the extensions that the player, the peak generator
(`streamAacPeaks()` for `.aac`), `trim-hour.js`, merge and `parseRecordingParts()`
already handle, and they are the common radio codecs. The cost: `.aac` ADTS carries no
tags, so container-level metadata of the source is only kept in the video file, not in the
audio file. For other audio codecs (AC-3, E-AC-3, MP2) there is no supported extension;
a copy into Matroska audio would need a new extension in the pipeline and browsers
cannot decode AC-3 reliably, so those sources get a Test warning "no listenable audio
version without a transcode" and are out of scope until the user asks for it.

### 6.4 Player switch

One component owns the logical state `{ stream, date, hour, position, playing, rate,
volume }` and two views over it:

- **Audio view**: the existing wavesurfer player (`useWavesurfer.ts`) on the audio file
  and its `.json` peaks, with selection and export.
- **Video view**: an HTML5 `<video controls>` on `/video/<folder>/<file>`, no waveform.
  The waveform of the audio file can stay visible under it as a seek bar (open question 2).

```mermaid
sequenceDiagram
    participant U as User
    participant P as Player component
    participant A as Audio view (wavesurfer)
    participant V as Video element
    U->>P: click "Video"
    P->>A: read currentTime, paused, playbackRate, volume
    P->>A: pause()
    P->>V: set src (if needed), wait for loadedmetadata
    P->>V: currentTime = audio time + av_offset, playbackRate, volume
    V-->>P: seeked
    P->>V: play() if it was playing (inside the click gesture)
    P->>A: mute, keep loaded
```

Rules:

1. The switch handler runs inside the click, so `play()` is allowed without extra user
   action. The counterpart element is created on first use with `preload="metadata"`
   (and warmed on hover or focus of the toggle) so the switch is fast; no video bytes
   are fetched while the user only listens.
2. Position is carried as seconds in the hour, converted with `av_offset`, and applied
   after `loadedmetadata`; wait for `seeked` before `play()` so no frames from the old
   position are shown.
3. Play state, `playbackRate` (the speed control) and volume are copied both ways. Only one
   element plays at a time; the other is paused, not unloaded, so switching back is instant.
4. Switching back (Video to Audio) is symmetrical and uses `-av_offset`.
5. Keyboard shortcuts, the calendar and the hour picker act on the logical state, so
   changing the hour reloads whichever view is active and keeps the mode.
6. If the video of that hour is not final yet (`.ts`, the live hour), the toggle is
   disabled with the text "video available after processing". If the hour has parts that
   could not be merged, the toggle selects the part that contains the position.
7. Unit tests (Vitest, like `useWavesurfer.test.ts`) cover the pure conversion (position,
   offset, part selection) in a helper module `media-switch.ts`, and the component test
   mocks both media elements.

### 6.5 Storage cost and the no-extra-file alternative

The audio file duplicates the audio bytes of the video file. For AAC at 128 kbps that is
57.6 MB per hour, against 1.1 GB per hour for a 2.5 Mbps video (about 5 percent) or 2.25
GB for 5 Mbps (about 2.6 percent). With 7 days of retention for one 720p stream this is
about 10 GB extra on 185 GB.

Alternative: **no separate audio file.** Generate the peaks directly from the video file
(`ffmpeg -i video -vn -f wav - | audiowaveform`, like `streamAacPeaks()`), and play audio
through wavesurfer attached to the `<video>` element (wavesurfer v7 accepts a `media`
element). Pros: no duplication and perfect sync by construction, because it is the same
element. Cons: listening means downloading the muxed video bytes (20 to 40 times more
traffic than the audio file, a problem on mobile or a home uplink), no live-hour listening,
the audio version cannot be downloaded or kept as a separate file, and it needs a new
player path instead of the existing audio player.

Recommendation: **keep a separate audio file.** The user wants an audio version that is
listenable, and 3 to 5 percent extra storage buys cheap listening, the live hour, the
existing player, existing peaks and a separate audio download. The sync risk of two files
is handled by `av_offset` (6.2). Revisit the media-element alternative only if disk is
tight, since it is a localized change in the player and the worker.

### 6.6 Optional: thumbnails

Not part of the decisions and not required for v1. If wanted later: one JPEG per minute
(`-vf fps=1/60,scale=320:-1`, about 1 MB per hour) in `video/<folder>/thumbs/YYYY-MM-DD-HH/`
as a strip under the video, and a poster for the hour picker. These files are separate
from the media files, so the metadata rule (2.1) is not affected. The cleaner removes them
with the hour (3.2).

## 7. Storage and bandwidth

Stream copy stores the source bitrate. Typical live bitrates (video plus audio):

| Quality | Bitrate | Per hour | Per day (24 h) |
|---|---|---|---|
| 480p | 1.0 Mbps | 0.45 GB | 10.8 GB |
| 720p30 | 2.5 Mbps | 1.1 GB | 27 GB |
| 1080p30 | 5 Mbps | 2.25 GB | 54 GB |
| 1080p60 | 8 Mbps | 3.6 GB | 86 GB |

The real bitrate of Radio 2 and 3FM is measured in the spike and replaces these figures.
For comparison, audio at 160 kbps is 72 MB per hour, so one 720p video stream is about 15
audio streams. The current `./audio` holds about 10 GB and the host disk had about 26 GB
free (`df` on 2026-12-21), so **one 720p stream with 24 h retention (27 GB plus the audio
version) does not fit** on that disk. Examples:

- 3 streams at 720p, 24 h retention: about 81 GB plus about 4 GB audio versions.
- 5 streams at 720p, 7 days retention: about 925 GB plus about 50 GB audio versions.
- Transient extra: +5 percent per stream for the overlap, and with the `.ts` to `.mp4`
  remux one extra hour of temporary space per stream being processed.

Bandwidth: inbound is the sum of the bitrates (3 streams at 720p = 7.5 Mbps sustained),
doubled for 3 minutes per hour during the overlap. Outbound only occurs while you watch
or download.

Disk-space risks and mitigations:

- A full disk breaks the SQLite DB (shared `./data` or host volume) and the audio
  recorder, not only video. Put `./video` on a **separate filesystem** if at all possible,
  or enforce a hard budget.
- `video_disk_budget_gb` in `app_config`: the recorder refuses to start a new video hour
  when `video/` exceeds the budget, with a Telegram alert. Retention itself stays as
  decided (global or per stream); the budget is a safety stop, not a second retention.
- Extend the `notify/evaluate.js` disk rule with a threshold for the video mount.
- Show the estimate in the stream editor before a stream is enabled, and the cost per day
  next to the retention field. Because video follows the global retention by default, a
  global value of days (set for audio) multiplies the video cost; the editor must make
  that visible.

## 8. Resilience

Reuse what already works for audio: the 60 s supervision loop, `-rw_timeout`, part files,
clean SIGTERM handling (`SHUTDOWN_GRACE_MS`, compose `stop_grace_period`), boot sweeps and
the Telegram monitor (stream down after 10 minutes, missing hour from :15). Video-specific
points:

- **Failing source.** The audio loop retries a failing source every minute without
  backoff (TODO item 2, open point); the same applies to video. See item 4 in 12.
- **Resolution or codec change mid-hour:** a new part; the video merge keeps separate
  parts if parameters differ (4.3).
- **Container restart:** `.ts` survives a kill; MP4 does not, which is why capture is
  `.ts` and MP4 is only written by the worker (5.3).
- **Partial or corrupt file:** validate with `ffprobe -v error` before trimming; if it
  fails, keep the original, mark `partial`, alert.
- **Stale `recording` rows:** fixed on 2026-12-21 (reconcile drops past-hour rows
  without a file), so video does not inherit the problem.
- **Failed finalise:** the `.ts` stays and remains downloadable; the retry runs at the
  next schedule. The cleaner deletes by mtime, so a `.ts` that was never finalised still
  expires with its retention.
- **Runaway process:** container limits on `recorder-video` (CPU shares, memory limit,
  `pids_limit`) so a bad stream cannot starve the audio recorder.
- **Backup:** never back up `./video`; the DB backup stays small.
- **Network:** a flapping source produces many short parts; cap parts per hour (for
  example 20) and then alert instead of creating thousands of files.

## 9. Phased rollout and effort

Estimates are for one developer working with the existing test patterns (`node --test`
per backend service, Vitest for the frontend). One day is about six focused hours.

| Phase | Scope | Effort |
|---|---|---|
| 0. Spike | 10 to 20 minute capture of the real Radio 2 and 3FM HLS URLs: codecs, segment length, GOP, discontinuities, `.ts` to `.mp4` remux, tag diff with `-map_metadata 0` and `bitexact`, two outputs in one ffmpeg, measured `av_offset`, 63 to 60 end cut; browser seek test | 1 to 2 days |
| 1. Data model and API | `streams.kind`, `derived_from`, `video_container`, `probe_json`; `recordings` video columns; create/delete of the derived stream; validation; video probe in Test; backup fields; storage-estimate; cleaner retention join (3.2); tests | 3 days |
| 2. Recorder | `RECORDER_KIND=video`, `video-options.js`, `detect-source.js` video variant, two outputs and two rows, `recorder-video` container, `./video` mount, explicit metadata options | 4 days |
| 3. Worker | `videofinalize` job type and schedule migration, video trim and remux, container choice, `av_offset_ms`, video merge or multi-part, cleaner and reconcile awareness for `VIDEO_DIR`, own worker container, audio-version repair path | 4 to 5 days |
| 4. Frontend | kind selector and read-only detection in the editor, `media-switch.ts` and the Audio/Video switch with position carry-over, video view, nginx `/video/` location, download, filters, estimate panel, tests | 5 days |
| 5. Resilience and ops | disk budget and alerts, backoff (if chosen), container limits, Telegram texts, docs (ARCHITECTURE, TESTING, README, HANDOVER) | 2 to 3 days |
| 6. Optional | thumbnails (6.6); `-fflags +bitexact` and explicit `-map_metadata` for the existing audio recorder (2.1) | 2 days |

Total: about 19 to 23 working days for phases 0 to 5. The minimum viable slice is phases
0 to 3 plus a bare `<video>` page and the audio player on the derived stream: about 3
weeks, without the one-click switch; the switch is the main part of phase 4.

Each phase leaves the stack buildable and deployable with `docker compose up -d --build`,
with the master switch `video_enabled` (default off), so production audio is unaffected
until the user enables it.

## 10. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Disk full | all services fail, DB corruption risk | separate mount, budget, alerts, estimate in the editor |
| Global retention of days applied to video | very large disk use | per-stream override, estimate and cost per day in the editor |
| Audio and video out of sync after the switch | the main requirement is not met | one hourly source, `av_offset_ms` measured on the final file, spike test, unit tests on the conversion |
| Source packaging surprises (no IDR at segment start, discontinuities, changing parameters) | undecodable start, short hours | spike on the real streams, new part on parameter change, ffprobe check before trim |
| MP4 cannot hold a source stream, or the remux drops tags | metadata or streams lost against the "keep original" rule | choose Matroska for such sources, tag diff in the spike and in tests, keep the `.ts` when in doubt |
| Muxer writes its own tags | conflicts with "no new metadata" | explicit `-map_metadata 0`, `bitexact` flags, tag diff test |
| CPU or IO contention with audio | audio gaps | separate containers and limits; video never shares the audio worker |
| Browser cannot play the source codec (HEVC, AC-3) | video not viewable in the UI | Test warning; file stays downloadable; audio version only for codecs the pipeline supports |
| Two ffmpeg outputs fail together | both files lost | spike; fall back to worker extraction (6.1, option B) |
| Single-writer SQLite with more writers | busy errors | `withBusyRetry()` in `recordings-db.js` already covers this; keep write batches small |
| Scope creep (clips, search, transcoding) | long project | v1 is record, browse, play, switch, download, delete |

## 11. Recommendation

Build it as part of the existing product, in this order: the spike (phase 0), then the
data model, the recorder, the worker and the frontend with the Audio/Video switch. Direct
HLS URLs only, stream copy with `-map_metadata 0` and `bitexact`, capture to `.ts` and
remux to `.mp4` (or `.mkv`) in the worker's trim pass, a separate derived audio stream with
the source audio codec copied, two `recordings` rows linked through
`streams.derived_from`, `av_offset_ms` for the same-position switch, retention through the
existing `streams.retention_hours` with the derived audio following its video, and
`./video` on its own disk or with a hard budget. Do not build a second application: the
schema, the recorder loop, the job queue, the auth wall and the monitoring already solve
the hard parts.

## 12. Remaining open questions

Short list, each with a recommendation.

**Decided on 2026-12-21:** item 1 (an hour a few seconds longer or shorter is fine, so
the keyframe-bound cut with stream copy is accepted, option (a) is used), item 2 (yes,
waveform for video streams from the extracted audio) and item 3 (left to the
maintainer: discard as designed, with the fallback of keeping the full 63 minutes when
the next hour's file is missing). Items 4 to 6 still need a decision.

1. **Trim accuracy for video.** Options: (a) keep the first 3600 s and do not touch the
   start (error under one frame at the end, hour start follows the HLS segment), (b) also
   cut the start to the first keyframe on or after `:00:00` (start error up to one GOP,
   2 to 6 s, and the audio start must be cut at the same instant), (c) re-encode for
   frame accuracy. Recommendation: **(a)**. It is the same behaviour as the audio hours,
   needs no keyframe search and keeps the switch exact. Choose (b) only if hours must
   start on the exact second.
2. **Waveform for video streams.** Recommendation: **yes**, from the extracted audio
   file, shown as seek bar in the audio view and, optionally, under the video element. It
   costs nothing extra because the audio file and its peaks already exist.
3. **The 3 minute overlap of the previous hour.** The trim discards the 3 minutes after
   `:00` of hour H, which are also the start of hour H+1. Recommendation: **discard as
   designed**, but let the worker keep the full 63 minutes when the H+1 file is missing or
   starts late, so a failed start of the next hour does not become a gap. Cost: up to 5
   percent extra storage in the failure case only.
4. **Backoff for failing sources (chore).** The recorder retries every minute without
   backoff (TODO item 2). Recommendation: **add a backoff for video from the start**
   (1, 2, 5, 10 minutes, reset on a successful run of at least one minute), then
   optionally for audio. It needs no new setting.
5. **DASH message (chore, TODO item 10).** Recommendation: **yes**, make the Test say
   "DASH is not supported, use the HLS (.m3u8) variant" for `.mpd` or
   `application/dash+xml`. It is a text change in `lib/probe-stream-url.js` and helps for
   video URLs, which often come as both.
6. **Source format for the existing audio streams (note from 2.1).** The default audio
   stream is a transcode to mp3 160 kbps, which goes against "everything in the source
   format". Recommendation: **keep the audio default unchanged for now**, and decide
   separately whether new audio streams should default to a stream copy of the detected
   source and whether `-map_metadata 0` and `bitexact` are added to the audio recorder
   (phase 6).
