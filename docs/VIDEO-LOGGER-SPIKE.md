# Video logger spike notes

Status: work in progress (FEAT-001). Branch `feature/video-logger`.

## 1. Baseline (before any video change, base commit 848aeb5)

Host Node 22.23.4 (the Docker images use Node 26), `npm ci` in every service.

| Suite | Result |
|---|---|
| `src/recorder` `node --test` | 121 pass, 0 fail |
| `src/worker` `node --test` | 114 pass, 22 skipped (need ffmpeg/audiowaveform, run in the worker image) |
| `src/api` `node --test` | 488 pass, 6 fail |
| `src/frontend` `npx vitest run` | 208 pass (20 files) |

The 6 api failures are all in `test/notify-monitor.test.js` and are pre-existing: they also fail in the
main checkout. The test uses a fixed `T0` (2026-10-23) but the monitor code reads the real wall clock
(the machine date is later), so the "one alert" assertions see two alerts. They are unrelated to the video work.
