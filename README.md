# audiostreamlogger

Records internet radio streams (and their video, when they have it) every hour, draws their waveforms, tidies up after
itself, and serves a web UI to browse, play, and download the lot. It is a
four-service Docker Compose stack, so your laptop fan does the worrying, not you.

- **What it is:** a radio DVR for the internet. Point it at a list of stream URLs,
  and every hour it captures each one, generates a waveform peak file, prunes
  recordings past your retention window, and shows it all in a browser.
- **What runs it:** four services under `src/` — see the table below.

For the why and how see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); for running
the tests see [docs/TESTING.md](docs/TESTING.md).

## The services

| Service | Role |
| --- | --- |
| `recorder` | Records every stream with ffmpeg. At the hourly tick (minute `recorder_minute`, default `:00`) it starts one ffmpeg per stream that records until the end of the hour into `<folder>-<YYYY-MM-DD-HH>.<ext>`. A 60 s supervision loop starts any stream that is not running; a stream deleted in Settings has its running ffmpeg stopped within about 5 s; when the hour's primary file already exists the restart goes into `<folder>-<stamp>.part2.<ext>`, `.part3`, ... which the worker merges back into one hour file. A recording that stops writing for 2 minutes is restarted the same way. An attempt that captures no audio leaves no file. |
| `worker` | Runs one job at a time: **cleaner** (prune old recordings), **peakfilegenerator** (merges the parts of past hours, trims them to 60 minutes, then generates waveforms), **videofinalize** (merges and trims video hours), **reconcile** (sync disk ↔ DB). |
| `api` | Express backend; owns the SQLite database, admin and player auth, the admin screen's endpoints, the job scheduler, the notification monitor, and OpenAPI docs. Internal only (not published). |
| `frontend` | React + Vite SPA served by nginx, which also serves `/audio` and `/video` (behind an `auth_request` check) and proxies the api (same-origin, no CORS). |

All configuration lives in a SQLite database at `./data/app.db`. There is no
`settings.json` — it went to a better place, which is to say the database.

## Requirements

- Docker
- Docker Compose v2 (the `docker compose` subcommand)

That's the whole list. No Node, no ffmpeg, no audiowaveform on the host — the
images bring their own (Node 26 on Debian bookworm; the frontend is served by
nginx, stable line).

## Install and run

You need Docker with Compose v2, on a 64-bit Intel/AMD or ARM machine.

1. Make a directory with the compose file of the newest release:

   ```sh
   mkdir audiostreamlogger && cd audiostreamlogger
   curl -fLO https://github.com/denhoo4/audiostreamlogger/releases/latest/download/docker-compose.yml
   ```

   A clone of this repository works too, and you need one for automatic updates.

2. Optional: put settings in a file `.env` in that directory.

   Variables read by Docker Compose (`.env` is gitignored):

   | Variable | Default | Meaning |
   | --- | --- | --- |
   | `ASL_VERSION` | `latest` | Version to run: `latest`, `beta`, `edge` or a number such as `1.2.0`. See *Stable, beta and edge*. |
   | `PORT` | `9703` | Host port the web UI is published on. |
   | `SESSION_SECRET` | random | Signs the admin session cookie. Without it the api makes a random secret on its first start, in `data/session-secret`. |
   | `ADMIN_PASSWORD` | `admin` | Password of the admin account on a new install. Not read after that. |
   | `COOKIE_SECURE` | `false` | Set to `true` once you serve over HTTPS (admin cookie only; the player cookie follows the configured public base URL). |
   | `RECORD_MINUTES` | `63` | Minutes the recorder runs ffmpeg per hourly file (60-70). The 3 extra minutes overlap into the next hour; the worker's peakfile job cuts every file back to `KEEP_MINUTES`. `60` turns the overlap off. |
   | `KEEP_MINUTES` | `60` | Minutes kept per file after the trim (worker). Shorter hours are never padded. |
   | `TRUST_PROXY_HOPS` | `1` | Reverse proxies in front of the api: `1` = just the bundled nginx, `2` = behind a TLS proxy such as Nginx Proxy Manager. Needed for correct client IPs (rate limits) with the player login. |

   `AUTH_ALLOW_DISCOVERY_OVERRIDE` exists for the automated login e2e test only
   (`docker-compose.e2e.yml`). It is **off by default and must never be set in
   production**.

3. Start it:

   ```sh
   docker compose up -d
   ```

4. Open the web UI at `http://localhost:9703` (or whatever `PORT` you set).

5. The admin screen is at `/settings`. On a fresh database it is seeded with a
   single admin account: username `admin`, password `admin` (or your
   `ADMIN_PASSWORD`). With the default password you can only choose a new one, so
   do that right after the first start, before someone else does it for you.

Stop the stack with `docker compose down`. Recordings and the database live in
bind mounts (`./audio`, `./video`, `./data`) and stay put.

### Updating

```sh
docker compose pull
docker compose up -d
```

This replaces only the services whose image changed. If that includes the recorder,
the recording of the current hour is cut, so do it just after the hour. Copy
`data/app.db` first if you want to be able to go back.

In a clone, `scripts/update.sh` does all of that by itself: it follows the releases,
copies the database, lets a new recorder take over at the start of an hour without
cutting a recording, and puts the old version back when the new one does not work. Run it every five minutes from cron; the
top of the script lists the settings.

To run your own changes, see [CONTRIBUTING.md](CONTRIBUTING.md), or build the images in
a clone with `docker compose up -d --build`.

### Stable, beta and edge

| `ASL_VERSION` | `UPDATE_CHANNEL` | What you get | For |
| --- | --- | --- | --- |
| `latest` (default) | `release` (default) | Stable versions, such as `1.2.0`. | Everyone |
| `beta` | `beta` | Test versions, such as `1.2.0-beta.1`, and every stable version. | Who wants to try new things early and report problems |
| `edge` | `edge` | Every change on `main`, right after the automatic tests. | Developers and test installs |

A stable version is exactly the code of its last beta. Set `ASL_VERSION` in `.env` when
you update with `docker compose pull`, or `UPDATE_CHANNEL` when you use
`scripts/update.sh`.

Going back from edge or beta to stable is not supported on the same data, because an
older version may not understand a newer database. After you change the channel,
`scripts/update.sh` waits for a stable version that is newer than what you run; with
`docker compose pull`, wait for it yourself. Keep a test install apart from the
recordings that matter to you.

### Running on a server

The same compose file runs on a server. Put a TLS-terminating reverse proxy in
front of the `frontend` port, set `COOKIE_SECURE=true`, and set
`TRUST_PROXY_HOPS=2` when that proxy is one extra hop (for example Nginx Proxy
Manager). Keep proxy caching of assets off: audio and video are login-gated. Disk use
depends on the number of streams, their codecs and the retention window;
Settings -> Recordings & health shows a storage estimate. Recreating the
recorder container by hand cuts the current hour, so redeploy it only when its source
changed, or let `scripts/update.sh` do it without a gap: see the selective-restart snippet in [docs/HANDOVER.md](docs/HANDOVER.md).

## Adding streams

In `/settings` -> **Streams** add a stream: country, display name, one URL field,
the type (**Audio** or **Video + Audio**) and, for audio, the recording codec (`mp3`, `opus`, `aac`, `flac`, with a bitrate or bit
depth). The folder name is derived from the display name for new streams. Use the
**Test** button first: it checks that the URL answers like audio and, when it
can, detects the source codec and suggests a matching setting. Optionally give
the stream its own retention in hours (empty = the global retention). The
recorder picks the stream up within a minute.
A stream can be deleted while it is recording: the recording in progress is stopped
and the current hour is lost (the dialog warns about it; renaming a running stream
is still refused).

The Streams table has a **Type** column (`Audio` or `Video + Audio`). A video stream
uses the same row layout and inline editing as an audio stream; its derived audio
version (`<folder>-audio`) is not listed as a separate row, but stays available in
the Recordings browser and player.

Whatever you type in the URL field is resolved at the start of every recording
attempt (and by **Test**), so there is no source-type choice in the UI:

| Source | Supported |
| --- | --- |
| Direct audio streams (Icecast/Shoutcast mp3, aac, opus) | yes |
| HLS audio or video (`.m3u8`, master or media playlist) | yes |
| Playlist files (`.pls`, `.m3u`, `.asx`, `.xspf`), re-read at every attempt | yes |
| Web pages with a stream in the HTML (generic scan) | yes |
| NPO radio pages (e.g. `https://www.npo3fm.nl/live`) | yes |
| DASH (`.mpd`) | no, reported as "DASH is not supported, use the HLS (.m3u8) variant" |
| DRM streams | no |
| Sites that build the stream URL only in JavaScript (needs a headless browser) | no |
| `rtmp://`, `rtsp://`, `mms://`, `rtp://` | no, only http and https are accepted |

Resolver order: a direct `.m3u8` or HLS response is used as is; then the site
resolver for the host (NPO); then playlist files; then a scan of the page for stream
URLs (video/source tags, `data-*` attributes, `og:video`, JSON-LD, script JSON, one
level of iframes and player scripts). Audio streams also accept `.mp3`/`.aac`
candidates found on a page. **Test** shows which strategy matched, the redacted
stream URL, whether it is tokenised and whether it works without the token, codecs,
resolution and the rejected candidates.

Tokens: when the found URL carries a token (query parameters such as `token`, `hdnts`,
`exp`, `sig`, a JWT-like path segment), the resolver tests the URL without it. If it
works, the stable tokenless URL is cached (`tokenless` mode, re-verified once a day).
If not, the stream is `dynamic`: the page is resolved again at every attempt and
every retry, so a fresh token is always used. The mode and last verification are kept
per stream in `resolver_state`.

Page URLs you enter are fetched through an SSRF guard (http/https only, no
credentials in the URL, loopback, private, link-local and metadata addresses
blocked after DNS resolution and on every redirect, at most 5 redirects, size and
time caps). `ALLOW_PRIVATE_SOURCE_HOSTS` (comma-separated hosts, empty by default)
lifts the block for named hosts and exists for the isolated test stack only; never
set it in production.
URLs that already end in `.m3u8` or an audio extension skip the page fetch and go straight to ffmpeg (and the audio Test probe), so they are not covered by this guard; only authenticated admins can enter them.

A source that fails to start is retried with a backoff of 1, 2, 5 and 10 minutes
(reset after a run of at least a minute), for audio and video. After 3 failed
attempts in a row you get one `source_failing` notification, and one message when the
stream recovers (the event can be switched off in Settings).

Tips:

- Prefer a provider's stable redirect URL over a resolved server URL, for
  example `https://playerservices.streamtheworld.com/api/livestream-redirect/<MOUNT>`
  or iHeart's `https://stream.revma.ihrhls.com/zc<id>`.
- When the source codec equals the chosen codec the recorder stores the source
  bytes unchanged (no re-encode); otherwise it transcodes.

## Retention

The cleaner deletes recordings older than the retention window. The default
global window is **2 hours** (a fresh install does not keep much), changeable in
`/settings` -> Jobs (hours, 1 to 8760). Each stream can override it with its own
"retention (hours)" field. Raise it before you rely on recordings overnight.

## Player login (optional)

The player can sit behind its own login, separate from the admin account:
email + password accounts that the admin creates, Google, and Microsoft
(personal and allowed work/school accounts). The admin adds email addresses or
whole domains in advance, approves people who are waiting, and can block
someone at any time. It is configured in `/settings` -> **Users & login** and is
**off** until you switch on "Require login for the player". The admin screen is
never behind this wall. Step-by-step setup (Google Cloud, Microsoft Entra,
redirect URIs, rollout order): [docs/AUTH-SETUP.md](docs/AUTH-SETUP.md).

## What you can do from `/settings`

Six tabs: **Streams** (add/edit/remove streams with per-stream codec and
retention, manual stream and country ordering, a default stream), **Recordings &
health** (per-stream analysis, stream health, storage estimate), **Jobs**
(schedules, run now, live job feed, retention, worker status), **Users & login** (who may open
the player), **Notifications** (see below), and **System** (title and favicon, JSON/DB
backup and import, admin password). Full detail lives in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Notifications

`/settings` -> **Notifications** shows what is wrong now and the messages of the last 30
days. It can also send them to you. Each service has its own switch, a test button and
the steps to set it up:

- **Pushover**: your user key and the API token of an application you make there.
- **Telegram**: the token of your own bot and your chat id.
- **Healthchecks.io** (or your own Healthchecks server): the logger calls a ping URL every
  5 minutes, and Healthchecks warns you when that stops. That covers what the logger
  cannot report itself: the server is down or has no internet. Use Period 5 minutes and
  Grace Time 10 minutes.

You choose the events: a stream that stopped recording, a failing source, a missing
hour, a disk that is more than 85% full, a failed job and a recorder that does not
respond. There is one message per problem, one when it is solved, and at most one
reminder a day while it lasts. Messages make a sound day and night; switch on the quiet
hours to get them without sound at night. The message texts are in Dutch.

The keys are stored in the database, never shown again, and left out of both backup
downloads.

## Video streams

Besides audio, a stream can be a **video** stream: an HLS URL, an NPO radio page or
any web page that contains an HLS stream (see the table under *Adding streams*; the
URL is resolved for each recording). On an HLS
master playlist with several variants the recorder maps the best video and the audio
of that same variant. The video is stored as it arrives (stream copy, no re-encoding) in
`./video/<folder>/`, with its original metadata. Each video stream also gets an
audio version (the audio track of the same recording, listed as `<folder>-audio`)
that plays in the normal player with a waveform. After Load a video stream opens in
the video view when the hour is finalised (live and unfinished hours open in audio).
A switch changes between audio and video at the same position, and `Download video`
saves the file.
Retention follows the global setting or the stream's own value; the audio version
follows its video stream. The video hour is processed by the `videofinalize` job
(hourly at :06). An hour may be a few seconds longer or shorter than 60 minutes
because cuts are made on keyframes. Details and limits:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). The isolated end-to-end run
(`scripts/e2e-video.sh`) is described in [docs/TESTING.md](docs/TESTING.md).

An existing stream can be converted between **Audio** and **Video + Audio** in the
Streams tab (Type select in the inline editor). Audio to video first checks that the
source has video and is refused otherwise. The folder name stays the same, no past
recording is moved, deleted or re-encoded, and the new kind is recorded from the
next hour. The player and the recordings browser handle a history with both kinds.

The compose file mounts `./video` for all services. `VIDEO_TEST_SECS` and
`TEST_TREAT_HOURS_CLOSED` exist for the isolated test stack only; never set them
in production.

## Data on disk

- `./audio/<folder>/<folder>-YYYY-MM-DD-HH.<ext>` — recordings (timezone
  `Europe/Amsterdam`), each completed hour with a `.json` peak file. `<ext>` is the
  stream's codec (`mp3`/`opus`/`aac`/`flac`). The recorder writes straight into
  this file; if a capture drops mid-hour the next one goes into
  `<folder>-<stamp>.partN.<ext>`, and the worker merges the parts into the single
  file (hourly, before the waveform is made, capped at 3600 s). An hour is
  therefore about 60 minutes minus a few start-up seconds; a gap is not padded.
- `./video/<folder>/<folder>-YYYY-MM-DD-HH.mp4` — video recordings (only with video
  streams, see above). The recorder writes fragmented MP4 so a killed ffmpeg still
  leaves a readable file; the worker turns finished hours into regular MP4 (without rewriting the video) and
  merges `.partN` files. Falls back to `.mkv` when the codecs cannot be muxed into
  MP4. Old `.mkv` hours stay as they are (never converted); history may mix both.
- `./data/app.db` — the one SQLite database. Bind-mounted, so it survives rebuilds.
  Only `data/.gitkeep` is tracked in git.

## Documentation

The longer-form docs live in [`docs/`](docs/):

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — how the four services fit
  together, where configuration lives, and how to run it.
- [docs/AUTH-SETUP.md](docs/AUTH-SETUP.md) — setting up the player login
  (Google, Microsoft, local accounts).
- [docs/TESTING.md](docs/TESTING.md) — the testing strategy and the exact
  commands CI runs.
- [docs/HANDOVER.md](docs/HANDOVER.md) — working style, preferences, deploy and
  environment gotchas for the next developer.
- [docs/TODO.md](docs/TODO.md) — what is open right now and known failure modes.
- [docs/HISTORY.md](docs/HISTORY.md) — the story of what was built and why the
  big decisions went the way they did.
- [docs/VIDEO-LOGGER-PROPOSAL.md](docs/VIDEO-LOGGER-PROPOSAL.md) and
  [docs/VIDEO-LOGGER-SPIKE.md](docs/VIDEO-LOGGER-SPIKE.md) — the original design and
  measurements of the video logger (background, not kept up to date).

## Development & tests

You only need Docker. This starts a separate stack with two test streams on
<http://127.0.0.1:9713>, next to any real install:

```sh
scripts/dev.sh up
```

`scripts/dev.sh test` runs all tests. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to
send a change and [docs/TESTING.md](docs/TESTING.md) for the test strategy. CI (`.github/workflows/ci.yml`) runs the same on every PR and every push to `main`,
builds all four images, runs the worker suite inside its image and starts the whole
stack once (`scripts/ci-smoke.sh`).

## License

Copyright (C) Dennis Hoogeveen. Licensed under the GNU Affero General Public
License, version 3 only ([LICENSE](LICENSE)). In short: you may run, change and
share it, but if you distribute a changed version, or let others use one over a
network, you must offer them its source under the same license.

The npm dependencies keep their own licenses. The images also contain separate
programs with their own licenses, such as ffmpeg and
[audiowaveform](https://github.com/bbc/audiowaveform) (GPL-3.0).

Good luck!
