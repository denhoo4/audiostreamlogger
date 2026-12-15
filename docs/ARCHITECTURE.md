# Architecture

audiostreamlogger is a four-service Docker Compose application that records
internet audio streams hourly, generates waveform peak files, prunes old
recordings, and serves a web UI to browse, play, and download them. This
document describes how the services fit together, where configuration lives, and
how to run and test the stack. For day-to-day usage see [README.md](../README.md);
for the testing approach see [TESTING.md](TESTING.md).

## Services

All source lives under `src/`. Every service runs on `node:26-bookworm` (the
frontend builds on it and serves through `nginx:1.27-bookworm`).

### recorder (`src/recorder/`)

Records every configured stream with ffmpeg. One capture per stream starts at the
top of the hour (writing the primary `<folder>-<stamp>.<ext>`); a 60 s supervision
loop checks every stream and restarts any that is not running. If the primary file
already exists the restart writes `.part2`, `.part3`, ... Empty attempts (broken
URL) are deleted and consume no part number. It writes a `recordings` row per
captured hour-slot and shuts down cleanly on SIGTERM/SIGINT. There is no fragment
sidecar, silence padding or live-preview file any more: the live hour is simply the
growing primary file.
**Codec & copy-vs-transcode.** Each stream records in its configured codec
(`mp3`/`opus`/`aac`/`flac`; the on-disk extension equals the codec, and `aac` is
raw ADTS written with an explicit `-f adts` muxer). Before each hour the recorder
runs a bounded ffprobe source-detect (which resolves `null` on any failure and
never blocks startup): when the detected source codec equals the configured codec
**and** the container is copy-eligible (`mp3` in an `mp3` format, `aac` in an
`aac`/`adts` format), it records with `-c:a copy` — storing the source bytes
verbatim with no resample and **ignoring** the configured bitrate. Otherwise it
transcodes to the configured codec/bitrate (`opus`/`flac` always transcode). The
async probe window is SIGTERM-safe: a shutdown signal arriving mid-probe aborts the
stream without crashing the graceful-shutdown loop.

### worker (`src/worker/`)

A generic job runner. It polls the `jobs` table and executes **one job at a time**
across all types:

- **cleaner** — deletes recordings past the retention window and removes the
  matching `recordings` row. Retention is **per stream**: `streams.retention_hours`
  (set in the stream editor) wins; when empty the global `log_retention` applies.
- **peakfilegenerator** — first merges the previous hour's `.partN` files into the
  single primary file (concat; re-encode to the stream's DB codec only when the
  parts' codecs differ; the merged hour is capped at 3600 s because a source's
  burst-on-connect buffer can overlap the join), then generates `audiowaveform` peak files for the player. It
  peaks **only completed hours without parts** and skips the current in-progress
  hour: the browser decodes the live hour's waveform client-side (see the peak-file
  model below).
- **reconcile** — a two-way disk↔DB sync: inserts missing `recordings` rows, removes
  orphans, and fixes drifted status/segment counts. Schedulable like the others, with
  a Run-now control in the admin Jobs tab.

Probing is async (`async-exec.js`, concurrency 2) and **probe-only-changed**: a
`recordings` row is ffprobed only when its duration/size is missing or the file's
size/mtime changed, and metadata is written in batches of 25 short transactions,
so the hourly job takes about a second instead of minutes.
It replaces the old standalone `cleaner` + `peakfilegenerator` containers. It
also fills each `recordings` row's duration/size (ffprobe) after processing a
file. A job that would overlap a running one is skipped ("skipped, busy").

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
  server-side, revocable SQLite-backed session store;
- handles **frontend-user** login for the player (see "Frontend login wall"
  below): local accounts, Google and Microsoft OIDC, an allow-list with pending
  approval, and the nginx `auth_request` check;
- serves the stream list (`GET /api/settings`) and the recordings browse tree
  (`GET /api/settings2`), behind `requireUser` (open while the login switch is
  off), plus stream CRUD behind `requireAuth`;
- runs the advisory **Test** probe (`POST /api/streams/test-url`): besides
  reachability it ffprobes a confirmed terminal 2xx for the source codec/bitrate
  and returns a `suggested` quality the admin Streams editor pre-fills (the
  detected codec snapped to its allowed bitrate, or an `mp3`/192 fallback when the
  codec is unknown/undetected) — the user can still override and the probe never
  persists anything;
- exposes the recordings analysis endpoints (`GET /api/analysis/summary` and
  `/api/analysis/gaps`, both `requireAuth`);
- exposes backup export/import (`/api/backup/*`, `requireAuth`);
- streams a live job feed over Server-Sent Events;
- hosts the DB-driven **scheduler** that enqueues jobs on each type's schedule;
- runs the **notifier** (`src/api/notify/`): a 60 s timer that evaluates stream
  down, missing hour, disk usage, failed jobs and the recorder heartbeat, and sends
  Telegram `sendMessage` alerts. Incident state lives in `notification_incidents`
  so a restart never re-sends; many simultaneous failures are grouped into one
  message. It never polls Telegram (`getUpdates`/webhook), see HANDOVER;
- runs a one-time startup backfill that reconciles existing audio files into
  `recordings` rows.

It listens internally on port 3000 and is **not** published to the host.
App assembly lives in `src/api/app.js` (`createApp({db})`); `index.js` only does
the DB bootstrap, timers and `listen`. Every router is mounted through the
recording helper in `lib/mounter.js` so the route-classification test can walk
the real app.

### frontend (`src/frontend/`)

A React + Vite single-page app, built to static assets and served by nginx. The
same nginx config serves the recorded audio under `/audio` (each request first
passes an `auth_request` subrequest to the api) and reverse-proxies `/api`,
`/util`, and `/auth` to the api service, so the whole app is **same-origin** (no
CORS). The admin screen lives at `/settings` and is never behind the player's
login wall. The player is wrapped in `UserAuthProvider` + `AuthGate`
(`src/frontend/src/auth/`): it shows the login page while login is required and
the visitor is not signed in, and an explicit error screen with Retry when the
auth bootstrap fails (never the player).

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

## Frontend login wall

Two separate identity systems:

| | Admin | Frontend user |
|---|---|---|
| Tables | `users`, `sessions` | `app_users`, `app_user_identities`, `app_user_sessions`, `app_oidc_flows` |
| Cookie | `connect.sid` (express-session) | `als_user` (opaque token; only its SHA-256 is stored) |
| Middleware | `requireAuth` | `requireUser` (`auth/require-user.js`) |
| Guards | `/settings`, all admin API routes | `GET /api/settings`, `GET /api/settings2`, `POST /util/selection-export`, everything under `/audio/` |

An admin session never opens the player and a user session never opens admin
routes. The authoritative route table is `src/api/auth/route-classes.js`
(`public`/`user`/`session`/`admin`/`internal`).

- **Master switch** `auth_require_login` (default off): while off,
  `requireUser` and the nginx check let everyone through, so an upgrade changes
  nothing until the admin turns it on.
- **nginx**: `location /audio/` runs `auth_request /_auth_check`, an internal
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
`./data/app.db` file and the shared `./audio` volume. `recorder`, `worker`, and
`api` all mount `./data` read-write — the api owns every schema/config write
while the worker and recorder each open a scoped read-write handle for job status
and `recordings` rows.

## Where configuration lives

**There is no `settings.json`** — it was removed entirely. All configuration is
in the SQLite database at `./data/app.db`:

- `streams` — the stream list (`country`, `name`, `folder`, `url`), each with a
  per-stream codec (`mp3`/`opus`/`aac`/`flac`) + bitrate/bit-depth, a `sort_order`, and a
  `default_stream_folder` the player preselects.
- `schedules` — per job type (`cleaner`, `peakfilegenerator`, `reconcile`) enable
  toggle + hourly/daily/weekly schedule.
- `app_config` — scalar key/value settings: the recorder run minute, the
  log-retention window (`log_retention`), output-retention count, the page title
  (`app_title`), the `favicon`, the manual `country_order` (a JSON array of ISO
  alpha-2 codes the player and admin Streams table honour), and the worker's
  informational heartbeat/status rows (the recorder also writes
  `recorder_last_heartbeat`), and the Telegram settings (`telegram_enabled`,
  `telegram_bot_token` (secret, write-only, not in either backup download),
  `telegram_chat_id`, `telegram_events`), and the frontend-login settings:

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
- `notification_incidents` — persisted de-duplication state for the Telegram
  monitor (`src/api/notify/`, runs in the api every 60 s). It is send-only
  (`sendMessage`) and never polls Telegram.

The database is created and seeded automatically on first start (a single admin
user `admin` / `admin`, and the default schedules/config). The `./data` directory
is bind-mounted so the DB survives rebuilds; only `data/.gitkeep` is tracked in
git.

Host-level configuration lives in `.env` (copied from `.env.example`): `PORT`
(published web port, default 9703), `SESSION_SECRET` (cookie signing secret; an
insecure dev fallback is used with a warning if unset), `COOKIE_SECURE` (admin
cookie only), and `TRUST_PROXY_HOPS` (reverse proxies in front of the api:
1 = frontend nginx only, 2 with a TLS proxy in front; see AUTH-SETUP.md).

## Data volume & backup

- `./audio` — recordings under `audio/<folder>/<folder>-YYYY-MM-DD-HH.<ext>`
  (timezone `Europe/Amsterdam`), where `<ext>` is the stream's codec
  (`mp3`/`opus`/`aac`/`flac`). Completed hours carry a `.json` peak file for the waveform;
  the current in-progress hour is decoded client-side.
- `./data/app.db` — the single SQLite database described above.

From the admin screen (all `requireAuth`): **export** a JSON backup of streams +
an allowlist of safe config, or download the DB file; **import** a JSON
backup back. Import upserts streams by `folder` and applies only allowlisted
config keys — it **never** touches users or sessions.

The DB download is a **scrubbed copy**: `VACUUM INTO` a private temp dir, then
with `PRAGMA secure_delete = ON` delete frontend sessions, OIDC flows, admin
sessions, frontend-user password hashes, every `auth_*` key and the Telegram
token, then `VACUUM`, then stream and delete it. The admin `users` hash is kept
so a restore can log in. After a restore, re-enter provider secrets, user
passwords and the Telegram token. `backup-auth.test.js` byte-scans the download
for sentinel secrets.

## How to run

```sh
cp .env.example .env     # adjust PORT if desired
docker compose up --build
```

Open `http://localhost:<PORT>` (default `http://localhost:9703`); the admin
screen is at `/settings`, seeded with `admin` / `admin` (change the password
after first login).

## How to run tests

See [TESTING.md](TESTING.md). In short: `node --test` per backend
service (`src/api`, `src/worker`, `src/recorder`) and `vitest` for the frontend;
the images install deps with `npm ci` against the committed lockfiles.

## Continuous integration & dependency updates

- `.github/workflows/ci.yml` runs on every push and pull request: it installs
  and tests each backend service (matrix over api/worker/recorder on Node 26),
  builds + tests the frontend, and runs `docker compose build` of all four
  services. Coverage runs report-only (non-blocking).
- `.github/dependabot.yml` opens weekly update PRs for the npm dependencies in
  each service, the Docker base images, and the GitHub Actions. **Base-image
  updates arrive as PRs**: `node:26-bookworm` and `nginx:1.27-bookworm` get
  digest/minor bumps, and a major jump (for example `node:26` → `node:27`) also
  surfaces as a PR to review rather than being applied silently.
