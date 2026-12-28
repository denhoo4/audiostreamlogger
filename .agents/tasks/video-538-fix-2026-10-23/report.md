# Radio 538 video stream: investigation and fix (2026-12-22)

## Result
The 538 URL could NOT be made to fail with "Direct HLS" on current main. The whole path
worked in the isolated stack (add, Test, record, finalise, ffprobe, peaks, Range, browser switch).
I found one real defect that the 538 stream exposes and one probable cause of the user's failure.

## Source (real ffprobe, recorder container's ffmpeg)
`index.m3u8` is an HLS master with 5 variants (1080p, 720p, 432p, 360p, 252p; H.264 + AAC 48 kHz,
25 fps, MPEG-TS segments of 2 s) plus 2 JPEG image streams. Every variant is its own program
with video, audio, `scte_35` and `timed_id3` data streams (20 streams). No UA/Referer headers
needed (curl and ffmpeg default UA both get 200), no geo block from this machine.

## Findings
1. Probable cause of the user's failure (not provable): the frontend log shows the user's Test at
   18:06:00 answered 200 with 214 bytes. Exactly 214 bytes is the answer for this URL with source type
   "NPO radio page": `could not resolve the stream: page: no play URL found`. The same URL with
   "Direct HLS" gives 447 bytes and "reachable video stream: 1080p25 h264 + aac". No stream with this URL was
   ever created in the user's DB (SELECT only; the only recent POST /api/streams was "NPO Radio 2 TV").
   The 3 earlier 400s (`invalid url`) were three malformed inputs.
2. Real defect: without `-map`, ffmpeg took the 1080p video from one variant and the audio from the
   FIRST variant (720p): the recorded mkv had the 1080p video with audio tagged VARIANT_BITRATE 5420795
   (720p) and the two variants were downloaded in parallel. The probe also reported the first
   audio (sample rate sometimes 0, channels null) and 8 duplicate data streams.

## Fix (commit 93cf636, on `main` since 2026-12-22)
- `detect-video.js` and `api/lib/probe-video.js`: `ffprobe -show_programs`; audio of the chosen
  video's program; data streams of that program only; new fields videoIndex, audioIndex, programCount.
- `video-options.js`: when programCount > 1 add `-map 0:<video> -map 0:<audio>` (video file) and
  `-map 0:<audio>` (audio companion). Single-program sources (3FM) keep the old options (unit test).
- `resolvers/npo.js` (api + recorder, parity kept): a URL ending in `.m3u8` is returned unchanged,
  so a direct playlist works even when "NPO radio page" is selected.
- Tests: recorder 155 pass; worker 149 pass; api 540 pass / 6 fail. The 6 failures are the Telegram alert
  tests, identical before my change (538 pass / 6 fail on a clean stash). Frontend untouched (not run).
- No per-stream HTTP header/user-agent setting was added: not needed.
- Docs: README, ARCHITECTURE, TODO updated.

## Verified in the isolated stack (project asl-videotest, /tmp data, port 19703)
Real URL, `VIDEO_TEST_SECS=150`, run on the fixed images:
- Test button path: Direct HLS and (new) NPO-selected both report 1080p25 h264 + aac, sampleRate 48000,
  otherStreams scte_35 + timed_id3 once.
- Create (201, derived `radio538_video-audio`), recorder wrote mkv + aac, videofinalize trimmed the mkv to
  60.08 s, peakfilegenerator trimmed the aac to 59.66 s and wrote the peaks json.
- ffprobe mkv: h264 1920x1080 + aac 48 kHz, tags kept; video and audio now both carry
  VARIANT_BITRATE 10701570 (same variant). av_offset_ms 15.
- `/api/video/hour`: final=true, 1920x1080. nginx Range on mkv and aac: 206 with correct Content-Range.
- Headless Chromium (scripts/e2e-video-browser.mjs, log `e2e-browser-538.log`): 17/17 checks, audio<->video switch
  within 0.0001 s and 0.0038 s, rate and play state carried.
- An audio-kind stream with the same URL also records (plain aac).
- Real 3FM page via the Test button (npo): still 1080p25 h264 + aac; 3FM options unchanged.
- Teardown: `down -v`, /tmp/asl-videotest removed. Images of the user's stack were not touched during tests.

## Real local stack
`docker compose up -d --build api recorder` (no down, no volumes). The recorder restarted, so running
recordings were interrupted and resumed as new parts. The 538 stream was NOT added to the user's DB.

## Not verified
- What the user actually did in the UI. Finding 1 is inferred from log sizes.
- A full 63-minute real-time hour; only 150 s test recordings.
- Frontend suites (no frontend change).
- Note: other containers `asl-videotest-del-*` exist that I did not create; I left them alone.

## What the user must do
Add the stream in Settings > Streams: Kind = Video, Source type = **Direct HLS**, URL = the m3u8 URL,
click Test (expect "reachable video stream: 1080p25 h264 + aac"), Save. If it still fails, send the
Test message and the time.
