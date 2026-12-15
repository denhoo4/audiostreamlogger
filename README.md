# audiostreamlogger

Records internet radio streams every hour, draws their waveforms, tidies up after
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
| `recorder` | Records every stream with ffmpeg: one capture per stream starts at the top of the hour and a 60 s supervision loop restarts any stream that stopped. A restart writes `<folder>-<stamp>.part2`, `.part3`, ... which the worker merges back into the single hour file. |
| `worker` | Runs one job at a time: cleaner (prune old recordings), peakfilegenerator (merges the previous hour's parts, then generates waveforms), reconcile (sync disk ↔ DB). |
| `api` | Express backend; owns the SQLite database, auth, the admin screen's endpoints, the scheduler, and OpenAPI docs. Internal only. |
| `frontend` | React + Vite SPA served by nginx, which also serves `/audio` and proxies the api (same-origin, no CORS). |

All configuration lives in a SQLite database at `./data/app.db`. There is no
`settings.json` — it went to a better place, which is to say the database.

## Requirements

- Docker
- Docker Compose v2 (the `docker compose` subcommand)

That's the whole list. No Node, no ffmpeg, no audiowaveform on the host — the
images bring their own.

## Install and run

1. Clone the repo:

   ```sh
   git clone https://github.com/denhoo4/audiostreamlogger.git
   cd audiostreamlogger
   ```

2. Copy the env template and adjust it:

   ```sh
   cp .env.example .env
   ```

   These keys matter:

   - `PORT` — host port the web UI is published on (default `9703`).
   - `SESSION_SECRET` — signs session cookies. Set a real value; if you leave it
     empty the api falls back to an insecure dev secret and tells you so, loudly.
   - `COOKIE_SECURE` — set to `true` only once you serve over HTTPS; leave `false`
     for plain-http development (admin cookie only).
   - `TRUST_PROXY_HOPS` — how many reverse proxies sit in front of the api:
     `1` (default, just the bundled nginx) or `2` behind a TLS proxy such as
     Nginx Proxy Manager. Needed for the player login, see below.

3. Build and start the stack:

   ```sh
   docker compose up --build
   ```

4. Open the web UI at `http://localhost:9703` (or whatever `PORT` you set).

5. The admin screen is at `/settings`. On a fresh database it is seeded with a
   single admin account — username `admin`, password `admin`. Change that password
   immediately, before someone with better taste in passwords does it for you.

## Player login (optional)

The player can sit behind its own login, separate from the admin account:
email + password accounts that the admin creates, Google, and Microsoft
(personal and allowed work/school accounts). The admin adds email addresses or
whole domains in advance, approves people who are waiting, and can block
someone at any time. It is configured in `/settings` -> **Users & login** and is
**off** until you switch on "Require login for the player". Step-by-step setup
(Google Cloud, Microsoft Entra, redirect URIs, rollout order):
[docs/AUTH-SETUP.md](docs/AUTH-SETUP.md).

## Stopping

`Ctrl+C` in the terminal running `docker compose up`, or:

```sh
docker compose down
```

## What you can do from `/settings`

Add/edit/remove streams (with per-stream codec and retention, manual stream and country
ordering, and a default stream), set branding, schedule and run jobs, watch a
live job feed, review recording analysis and stream health, see a storage
estimate, export/import a backup, and set up Telegram notifications (stream down,
missing hour, full disk, failed job, unhealthy recorder), and manage who may
open the player (Users & login).
Full detail lives in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Documentation

The longer-form docs live in [`docs/`](docs/):

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — how the four services fit
  together, where configuration lives, and how to run it.
- [docs/HISTORY.md](docs/HISTORY.md) — the story of what was built and why the
  big decisions went the way they did.
- [docs/TODO.md](docs/TODO.md) — what is still open right now.
- [docs/HANDOVER.md](docs/HANDOVER.md) — working style, preferences, and
  environment gotchas for the next developer.
- [docs/TESTING.md](docs/TESTING.md) — the testing strategy and the exact
  commands CI runs.
- [docs/AUTH-SETUP.md](docs/AUTH-SETUP.md) — setting up the player login
  (Google, Microsoft, local accounts).

## Data on disk

- `./audio/<folder>/<folder>-YYYY-MM-DD-HH.<ext>` — recordings (timezone
  `Europe/Amsterdam`), each with a `.json` peak file. `<ext>` is the stream's codec
  (`mp3`/`opus`/`aac`/`flac`). The recorder writes straight into this file; if a
  stream drops mid-hour the next capture goes into `<folder>-<stamp>.partN`, and the
  worker merges the parts into the single file (hourly, before the waveform is made).
  An hour with an unrecoverable gap is simply shorter.
- `./data/app.db` — the one SQLite database. Bind-mounted, so it survives rebuilds.
  Only `data/.gitkeep` is tracked in git.

## Development & tests

Run the suites with `node --test` per backend service and `vitest` for the
frontend — inside Docker, since the host has no Node. See
[docs/TESTING.md](docs/TESTING.md) for the exact commands and the unit-vs-integration
split. CI (`.github/workflows/ci.yml`) runs the same on every push and PR and builds
all four images.

Good luck!
