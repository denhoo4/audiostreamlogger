# Video logger spike notes

Status: spike complete (2026-12-21), kept as a record of the measurements. The video
logger is released on `main`. The container decision below (`.mkv`) was reversed on
2026-12-22: video is now MP4 with MKV as fallback, see [ARCHITECTURE.md](ARCHITECTURE.md).

## 1. Baseline (before any video change, base commit 848aeb5)

Host Node 22.23.4 (the Docker images use Node 26), `npm ci` in every service.

| Suite | Result |
|---|---|
| `src/recorder` `node --test` | 121 pass, 0 fail |
| `src/worker` `node --test` | 114 pass, 22 skipped (need ffmpeg/audiowaveform, run in the worker image) |
| `src/api` `node --test` | 488 pass, 6 fail |
| `src/frontend` `npx vitest run` | 208 pass (20 files) |

The 6 api failures are all in `test/notify-monitor.test.js` and are pre-existing: they also fail in the
main checkout. The test fixes its clock at 2026-10-23 while the machine date is later, which is the likely
cause (not investigated further). They are unrelated to the video work.

## 2. Spike with the real NPO 3FM stream (2026-12-21)

Setup: the `npo` resolver logic (`src/api/lib/resolvers/npo.js`, Node `fetch`) resolved `https://www.npo3fm.nl/live`
to a tokenised HLS URL. ffmpeg/ffprobe ran in throwaway `jrottenberg/ffmpeg:5.1-alpine` containers (ffmpeg 5.1), output
in `/tmp/asl-spike`. The tokenised URL was never logged or stored. **3FM reachable: yes (verified).**

### Source
- Master playlist: HLS, 4 video renditions (480p 761 kbit/s, 540p 1344, 720p 1927, 1080p 3093, all h264 25 fps) and two
  identical AAC-LC 48 kHz stereo audio renditions (178 kbit/s, one tagged `language=nl`).
- Without `-map`, ffmpeg picks the 1080p rendition (h264 High) and one audio track. Both outputs of a two-output run
  get the same audio (first packet sizes 394/396 bytes identical, 8438 audio packets in both files).
- Segment timestamps start at a large offset (about 6818 s), so `start_time` of the source is not 0.
- GOP: a keyframe every 1.92 s (48 frames); the first video packet of a run is a keyframe.
  Trim granularity with `-c copy` is therefore up to about 2 s (accepted by the user).
- Fixtures (sanitized, no URL, no token): `src/recorder/test-fixtures/ffprobe-3fm-hls-master.json`,
  `src/recorder/test-fixtures/ffprobe-3fm-recorded-mkv.json`.

### Two-output command (3 minutes)
```
ffmpeg -nostdin -hide_banner -loglevel warning -rw_timeout 20000000 -fflags +bitexact -i <url> \
  -map_metadata 0 -c copy -t 180 spike.ts  -vn -c:a copy -map_metadata 0 -t 180 -f adts spike.aac
```
Result: no warnings. `spike.ts` 62 MB (2.8 Mbit/s), 180.2 s, h264 1920x1080 + aac. `spike.aac` 3.6 MB, same 8438 audio packets as the
audio in `spike.ts`, so the audio companion is sample-aligned with the video file's audio.

### -t placement
fluent-ffmpeg emits `-t` per output when `.duration(n)` is called after the output's options of each `.output()`
(verified with `_getArguments()`): `... -fflags +bitexact -t 180 v.mkv -vn -c:a copy ... -f adts -t 180 a.aac`.
Both outputs stop at the requested length (video 180.12 s, audio 180.0 s in ffprobe packets). Decision: `-t` as output option on both outputs.

### Capture container: .mkv, not .ts (decision)
| Capture | Source stream tags kept? |
|---|---|
| `.ts` | No. MPEG-TS drops `language=nl`, `variant_bitrate`, `comment`. A later remux to mp4 cannot bring them back. |
| `.mkv` (direct) | Yes: `language=nl`, `VARIANT_BITRATE`, `COMMENT`, `ID3V2_PRIV...` stream tags are kept. |
| `.mp4` (remux from ts) | Only generic `handler_name`/`language=und` tags written by the muxer. |

The user requires original metadata to be preserved, so capture goes straight to `.mkv` (the user's own bash script also records `.mkv`).
Matroska adds a `DURATION` tag per stream and `encoder=Lavf` (muxer bookkeeping, not source metadata).
Consequence for the plan: the `.ts` -> mp4/mkv remux in `videofinalize` becomes an mkv -> mkv trim/merge pass (`-c copy -map_metadata 0`).
A final `.mp4` conversion would lose the stream tags, so the recommendation is to keep `.mkv` as the final container
(Chromium plays h264+aac in Matroska; faststart is not needed because Matroska writes cues at the end of a clean run).
If mp4 is still wanted for Safari/Firefox compatibility, that is a product decision for later.
A run killed with SIGKILL leaves an mkv without cues, ffmpeg can still read and remux it.

### -fflags +bitexact
Without it ffmpeg writes `encoder=Lavf59.27.100` into the mp4 format tags; with it the mp4 carries no `encoder` tag and the mkv only
`encoder=Lavf`. Put `-fflags +bitexact` as an OUTPUT option (after the input), not before `-i`, so it applies to the muxer.
It does not change stream data or the source tags.

### A/V offset
In `spike.ts` the first audio packet is at 1.400 s and the first video packet at 1.480 s (the mpegts muxer adds a 1.4 s base).
After remux (`mkv`, `mp4`) the earliest stream starts at 0: audio 0.000 s, video 0.080 s. The audio companion (`spike.aac`)
starts at 0 with the same first packet as the audio stream in the video file.
Therefore the audio companion time `t` equals the video file time `t` of the same sound when audio starts first,
and the player position conversion is `video_pos = audio_pos + audio_start_in_video_file`. Recommended definition of
`recordings.av_offset_ms` for the later steps: the `start_time` of the audio stream in the FINAL video file in ms (here 0).
This is the value to add to the audio position, and it is never negative because remux shifts the earliest stream to 0.
The video starts 80 ms after the audio, which a browser handles on its own timeline.

### Test-hour fallbacks
Not needed, 3FM was reachable. The lavfi HLS fallback (plan section 11 item 8) was not used.
