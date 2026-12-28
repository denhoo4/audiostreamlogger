# Testing strategy

This project keeps its test tooling deliberately small: the three backend
services run Node's built-in test runner (`node --test`), and the frontend runs
`vitest`. No other runner is used. New tests should follow the patterns already
in each service rather than introducing a new framework.

## Unit vs integration

- **Unit tests** cover pure logic with no I/O: validators, transforms, helpers,
  and the backoff/time/filename utilities. They require no database and run in
  microseconds (for example `src/api/test/validate-stream.test.js`,
  `src/api/test/backup.test.js`, `src/worker/test/*`, `src/recorder/*.test.js`).
- **Integration tests** mount a real Express router over a **cold, temporary
  SQLite database** and drive it over HTTP. The temp DB is created per suite,
  the schema is applied, and the handle is injected into the module cache
  **before** the router/services are required, so the services bind to the temp
  DB instead of the production file. This is the pattern established in
  `src/api/test/jobs-routes.test.js` and reused by the new route suites.

## Where tests live

Counts at 2026-12-28 on `main` (`58695f7`), run inside Docker with `TZ=UTC`, all
passing: api 658, worker 208 (30 of them need ffmpeg/audiowaveform and are skipped in a
plain Node image; all 208 pass inside the worker image), recorder 196, frontend 256
(27 files).

| Service          | Location                          | Runner        |
| ---------------- | --------------------------------- | ------------- |
| api              | `src/api/test/*.test.js`          | `node --test` |
| worker           | `src/worker/test/*.test.js`       | `node --test` |
| recorder         | `src/recorder/*.test.js`          | `node --test` |
| frontend (React) | `src/frontend/src/**/*.test.{ts,tsx}` | `vitest`  |

## API HTTP test approach (why not supertest)

The api route tests spin up an **ephemeral `node:http` server** (`app.listen(0)`
on `127.0.0.1`) and drive it with the global `fetch`. A manual cookie jar (read
the `Set-Cookie` header, echo it on the next request) carries the session cookie
where auth is exercised end to end.

We chose this over `supertest` on purpose: the ephemeral-server + `fetch`
approach was already established in `jobs-routes.test.js`, it needs **no new
dependency**, and it keeps every `npm ci` lockfile untouched. Adding `supertest`
would have bought little over a few lines of `fetch` wiring.

Two flavours of session handling appear in the suites:

- **Real session stack** — `auth-routes.test.js` mounts the actual
  `express-session` middleware over the hand-rolled `SqliteSessionStore`
  (`src/api/auth/session-store.js`), so "login sets a cookie / logout
  invalidates / change-password" is covered against a genuine revocable
  server-side store. `index.js` auto-starts a server and `process.exit(1)`s on a
  DB error, so it is not requireable; the suite rebuilds the same **locked**
  session options (`resave:false`, `saveUninitialized:false`, `rolling:false`).
- **Fake-session toggle** — the route-authorization suites (`streams-routes`,
  `backup-routes`, `analysis-routes`, `jobs-routes`) only need to flip
  authenticated vs anonymous, so they mount a tiny middleware that sets
  `req.session` to `{ userId: 1 }` or `{}` per request.

### What the api integration suites cover

- `auth-routes.test.js` — login sets a cookie, `/auth/me` reports
  authenticated, logout invalidates, wrong password → 401, change-password
  happy path + wrong-current → 400 + unauthenticated → 401.
- `streams-routes.test.js` — stream CRUD behind `requireAuth` (401 when
  anonymous), create → 201, folder/country/url validation → 400 `{field}`,
  duplicate folder → 409, unknown id → 404.
- `settings-routes.test.js` — `GET /api/settings` (only
  `{country,name,folder,url}`) and `GET /api/settings2` (nested browse tree)
  respond 200 with no session while the login switch is off (the default).
- `backup-routes.test.js` — export/import behind `requireAuth`; the export
  carries **only** streams + allowlisted config and never users/sessions; import
  upserts streams by folder and applies only safe config.
- `analysis-routes.test.js` — `/summary` + `/gaps` behind `requireAuth`, the
  validation branches (missing folder, bad date, start > end), and the
  documented success shapes.

### Frontend login wall suites (api)
- `route-classification.test.js` — walks the assembled app (`createApp`,
  incl. `/healthz` and the docs mounts) and requires an exact match with
  `auth/route-classes.js`; user routes 401 without a cookie and with only an
  admin cookie, admin routes 401 with only a user cookie, docs assets admin-only,
  switch OFF opens user routes, `/internal/auth/check` 204/401 with
  `Cache-Control: no-store`, blocked user rejected on the next request.
  `walk-routes.test.js` proves the walker fails on a raw `app.get/app.use`.
- `user-service.test.js`, `pending-cap.test.js` — allow-list state machine,
  session revoke on block/delete, domain auto-active, identity linking (first
  login, then authoritative), same provider + other subject refused, blocked
  never links, 200-entry pending cap.
- `user-sessions.test.js` — create/lookup, token stored hashed, slide throttle,
  90-day cap, expiry, revoke, sweep.
- `local-login.test.js`, `csrf-origin.test.js`, `proxy-trust.test.js`,
  `rate-limit.test.js`, `next.test.js`, `normalize-email.test.js`,
  `dummy-hash.test.js` — local login (identical 401s, `account_disabled` only
  after the right password, pair lock vs other IP, fixation, logs without
  secrets), the Origin/415 guard incl. the `X-Forwarded-Host` fallback, `Secure`
  and redirect URIs from the base URL, `next` sanitising, argon2 dummy hash.
- `auth-config.test.js`, `auth-settings-routes.test.js` — settings validation
  matrix, write-only secrets (`secretConfigured`), no secret/hash in any
  response or log, override fields only with `AUTH_ALLOW_DISCOVERY_OVERRIDE=1`.
- `backup-auth.test.js` — `/api/backup/db` is a scrubbed copy: raw byte-scan for
  every sentinel secret, with a negative control on an unscrubbed copy.
- `oidc-flow.test.js` — the OIDC code flow against the in-process mock IdP
  (`test/helpers/mock-oidc.js`): Google and Microsoft happy paths and the
  negative matrix (wrong state/binder/provider, replay, wrong/missing nonce,
  wrong audience/issuer, expired, tampered signature, other key, unknown kid,
  `alg: none`, HS256 confusion, token endpoint failure, unverified email,
  Microsoft tenant rules, blocked/pending), discovery host pinning, override
  ignored without the env var, start rate limit.
- `nginx-conf.test.js` — smoke test of `src/frontend/nginx.conf` (maps,
  `auth_request`, internal-only check, `access_log off` on the OIDC block, no
  literal `proxy_pass http://api:3000`). The real proof is `nginx -t` and e2e.

Note: `node --test` treats every `.js` under `test/` as a test file, including
`test/helpers/`; helpers must not start servers at load time.

### End-to-end: `scripts/e2e-auth.sh`
Runs against a stack started with the e2e override (`docker-compose.e2e.yml`
adds the `mock-idp` service on `web-network` and sets
`AUTH_ALLOW_DISCOVERY_OVERRIDE=1`). Use a throwaway project so the 9703 stack
is not touched (the script stops and recreates the api):

```bash
cat > /tmp/e2e-paths.yml <<'YML'
services:
  api: {volumes: ["/tmp/e2e/audio:/usr/src/app/audio", "/tmp/e2e/data:/usr/src/app/data"]}
  frontend: {volumes: ["/tmp/e2e/audio:/usr/src/app/audio:ro"]}
YML
export PORT=9713 BASE=http://localhost:9713
export COMPOSE="docker compose -p asl-e2e -f docker-compose.yml -f docker-compose.e2e.yml -f /tmp/e2e-paths.yml"
$COMPOSE up -d --build --wait api frontend mock-idp
bash scripts/e2e-auth.sh
$COMPOSE down
```

It checks 401 without a cookie on audio, peaks, a hidden-folder path
(`.live/...`, just a fixture file: nginx serves any static path under `/audio/`),
`/api/settings*` and the selection export; local and mock-IdP login; `Range: bytes=0-1023` and
`bytes=1000-` with the exact `Content-Range`; a growing file; block -> 401 on
the next request; `/internal/auth/check` and `/_auth_check` 404; step `xfh`
(uses `curl -H 'Host: internal'` against the stack URL, with
`X-Forwarded-Host: logger.example` and `Origin: https://logger.example`, expects
200, and 403 for a foreign Origin); the backup byte-grep; api down -> audio 500
with the switch ON and OFF; `--force-recreate api` -> audio works without a
frontend restart; `nginx -t`. Host curls reach the mock IdP with
`--resolve mock-idp:9810:127.0.0.1`.

## Frontend tests

Vitest runs in a jsdom environment (`src/test/setup.ts` pulls in
`@testing-library/jest-dom`). Component tests either stub the global `fetch`
with a small permissive router (`App.test.tsx`, `SettingsPage.test.tsx`) or mock
the `../api` client module directly (`RecordingsAnalysis.test.tsx`,
`StreamTable.test.tsx`), whichever keeps the test focused.

Streams delete/video default: `StreamTable.test.tsx` (warning text, delete while recording), `App.video.test.tsx` (video is the default after Load, both switch directions, live hour stays audio). Recorder: `reap-removed.test.js`, `video-recorder.test.js` (removed streams). Worker: `stream-exists.test.js`, `videofinalize.test.js`.

Login wall: `src/auth/auth.test.tsx` (bootstrap error + Retry, no player on
failure, login page per config/status/errors/`next`, gate states, no loop on
repeated 401 events, `userFetch` debounce, user menu and change password),
`src/Root.test.tsx` (`/settings` renders without the gate),
`settings/UsersLoginSettings.test.tsx` (list, add, approve, block, set
password, secret never rendered, confirm before switching on with no active
users) and the banner/badge cases in `SettingsPage.test.tsx`.

WaveSurfer is mocked wherever it is on the render path because it cannot decode
audio under jsdom — see the `vi.mock("wavesurfer.js", …)` block in
`App.test.tsx`. For that reason there is **no** direct wavesurfer-control
integration test; the player transport wiring is covered through `App.test.tsx`
(buttons render/enable) and the pure `useWavesurfer` / `player-hours` helper
tests instead.

## How to run

The host has no Node installed; backend tests run inside the `node:26-bookworm`
image that the services already use. The frontend tests run the same way. The
commands below mirror exactly what CI runs.

Backend (per service; the worker has no dependencies, so `npm ci` is a no-op there):

```bash
cd src/api      && npm ci && npm test   # node --test
cd src/worker   && npm ci && npm test
cd src/recorder && npm ci && npm test
```

Frontend (`npm run build` is `tsc -b && vite build`):

```bash
cd src/frontend && npm ci && npm run build && npm run test -- --run
```

On the host (no Node), run the same thing inside a container, for example:

```bash
docker run --rm -v "$PWD/src/api":/app -w /app node:26-bookworm \
  bash -lc "npm ci && node --test"
docker run --rm -v "$PWD/src/frontend":/app -w /app node:26-bookworm \
  bash -lc "npm ci && npx tsc -b && npx vite build && npx vitest run"
```

`npm ci` writes `node_modules` (and the frontend `dist`) into the mounted
directory as root; delete them afterwards (also from inside a container). Both
are gitignored. The worker tests that need ffmpeg/audiowaveform run for real
inside the built worker image (`docker build -f Dockerfile.worker -t tmp-worker .`
then `docker run --rm tmp-worker node --test`).

(The `node:26-bookworm` image already carries `python3 make g++`, which the
`argon2` native addon needs during `npm ci`; `Dockerfile.api` installs them
explicitly.)

Image-level checks that `node --test` cannot give you: build each image
(`docker build -f Dockerfile.<service> -t tmp-<service> .`, never over the running
stack's tags), and for the frontend run `nginx -t` in the built image. A new
recorder module needs a matching `COPY` line in `Dockerfile.recorder`; a
`require` of every module inside the built recorder image proves it.

## Isolated video stack

The video logger is tested end to end in a throwaway compose project so a local
run can never touch the real `./audio`, `./video`, `./data` or `.env` and never
replaces the images of a running stack.
```bash
bash scripts/e2e-video.sh [--reset] [--keep] [--no-browser] [--fallback-url URL]
```
- Project name `asl-videotest` (images `asl-videotest-<service>`), override file
  `docker-compose.videotest.yml`, data under `/tmp/asl-videotest/{audio,video,data}`,
  a generated throwaway `.env` (random `SESSION_SECRET`), frontend on
  `127.0.0.1:19703..19799` (first free port). Nothing is published on 9703.
- The script runs `docker ps` first, refuses a non-empty `/tmp/asl-videotest`
  unless `--reset`, only deletes inside that directory, and always tears down
  (trap): `compose down -v`, remove the directory (unless `--keep`), and compare
  the ids of the `audiostreamlogger-*` images before and after.
- Test-only knobs of the override: recorder `VIDEO_TEST_SECS` (each video attempt
  ends after this many seconds, default 180, loud warning at boot), worker
  `TEST_TREAT_HOURS_CLOSED=1` (the current hour counts as finished) and
  `KEEP_MINUTES=1`. They are not in `docker-compose.yml` and must never be set in
  production.
- Before the stack starts, `scripts/e2e-seed-old-db.mjs` builds `data/app.db` with
  the pre-video schema (commit `848aeb5`) holding two audio streams, recordings, a
  job and schedules. The checks assert that every old row and column is unchanged
  after the migration and after an api restart (idempotent), and that old streams
  read `kind=audio`, `source_type=hls`.
- `scripts/e2e-video-checks.mjs` creates the 3FM stream (`source_type=npo`), forces
  a `.part2` by restarting the test recorder, stops the test recorder about 40 s
  later (its 60 s loop would otherwise start new test attempts), triggers
  `videofinalize` and then `peakfilegenerator` (after the 2-minute part age the
  audio merge needs), and checks: ffprobe codecs and tags, duration, the companion
  packet sequence against the video's audio track (same sizes apart from the 7-byte
  ADTS header, start offset under 25 ms, end within one GOP because the video is cut
  on a keyframe), `av_offset_ms` within 25 ms of the file, the peak file, nginx
  (206, `Content-Range`, open-ended ranges, `Accept-Ranges` and full download for
  `/video/` and `/audio/`), and 401 without a player session (the login wall is
  switched on in the throwaway DB for that check only). When 3FM is unreachable use
  `--fallback-url` with a local HLS stream (the override adds
  `host.docker.internal`); the evidence then says 3FM was not verified.
- `scripts/e2e-video-browser.mjs` drives `/snap/bin/chromium` through
  `playwright-core` (installed under `/tmp/asl-videotest/pw`), checks `canPlayType`
  for H.264, plays the audio at 1.5x, clicks Video and Audio once each, and asserts
  that the position at the `seeked` event matches within 0.1 s and that the play
  state and speed are carried over. Screenshots go to
  `.agents/tasks/video-logger-2026-10-23/screens/` (local, not in git).
- Set `ASL_AUDIO_URL` to an mp3 stream to add the audio regression check. It runs
  after the browser step (`e2e-video-checks.mjs --audio-regression`), because
  starting the recorder again also starts a new video attempt.

Unit suites: `node --test` in `src/api`, `src/recorder`, `src/worker` (the ffmpeg
tests need the worker image: `docker build -f Dockerfile.worker -t asl-videotest-worker-unit .`
then `docker run --rm --entrypoint node asl-videotest-worker-unit --test`), and
`npx vitest run` in `src/frontend`.

`src/api/test/notify-monitor.test.js` fails under a non-UTC time zone (9 of its 10 tests
in `Europe/Amsterdam` on 2026-12-28; the fixed UTC timestamps hit the "hour missing"
check). Run it with `TZ=UTC node --test`; then all api tests pass.

## Coverage

Coverage is **report-only** today — it is surfaced so we can see the baseline,
but there is **no failing threshold yet**. A threshold can be added later once
the baseline is understood.

- Backend: `npm run test:coverage` → `node --test --experimental-test-coverage`.
- Frontend: `npm run test:coverage` → `vitest run --coverage` (v8 provider,
  `text` + `lcov` reporters, configured in `vitest.config.ts`).

CI runs the frontend coverage step non-blocking so the numbers appear in the job
log without gating the build.
