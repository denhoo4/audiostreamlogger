# Handover — audiostreamlogger

A briefing for the next developer (human or assistant) picking this up in a fresh
session. This file is about *how we work* — the user's preferences, the process,
and the environment gotchas. The factual history lives in
[HISTORY.md](HISTORY.md); the open and future work lives in [TODO.md](TODO.md); the
system design lives in [ARCHITECTURE.md](ARCHITECTURE.md).

## Current state

The modernization roadmap, the frontend UI/UX overhaul, the simple recorder with
part merge, per-stream retention, the Telegram monitor and the frontend login wall
(local accounts, Google, Microsoft) are all merged to `origin/main`. Production
(https://logger.dennisflix.nl, behind Nginx Proxy Manager) pulls from it. The login
master switch is OFF after a deploy; the user still has to finish the Google and
Microsoft app setup and switch it on (see [AUTH-SETUP.md](AUTH-SETUP.md)). The docs
live under `docs/` (this file, `HISTORY.md`, `ARCHITECTURE.md`, `TODO.md`,
`TESTING.md`, `AUTH-SETUP.md`); only `README.md` stays in the repo root by GitHub
convention. For what is still open, defer to [TODO.md](TODO.md); don't track it
here.

## Video logger branch
`feature/video-logger` is a local branch that is **not pushed**: pushing deploys to
production. Run the isolated stack (`scripts/e2e-video.sh`, see
[TESTING.md](TESTING.md)) before anything else; it uses the compose project
`asl-videotest` and `/tmp/asl-videotest` only. Do not touch the real `./audio`,
`./data`, `.env`, port 9703 or the `audiostreamlogger-*` image tags during tests.
The first `docker compose up` on a host without `./video` makes that directory
root-owned; the recorder and worker run as root, but check it before production.

## Language

- The user converses in **Dutch**. Speak Dutch with the user.
- Everything committed to the repo stays in **English** — docs, code, comments,
  and commit messages. So: Dutch in chat, English in the repo. Keep that split
  clean.

## Process

- Each piece of work runs as a **workflow in its own git worktree/branch**, with a
  **semantic review gate**, then a **fast-forward merge to main + push**.
  Push-after-merge is pre-approved — you don't need to ask again.
- **Heavy, destructive, or race-sensitive features get a DESIGN phase first.** This
  has caught real safety bugs, not hypothetical ones:
  - A blind SQL `REPLACE` in the folder-rename would have corrupted the date stamp
    for numeric folder names (`100nl`, `z100`, `m2o`). The design caught it; the fix
    is stamp-anchored path rebuilding.
  - A tautological "is it recording right now" guard would have blocked *all*
    deletes. The design caught it; the fix is a concrete current-slot predicate.
- When a reviewed-design loop hits its iteration cap, don't abandon the work:
  resume by implementing from the soundest saved design, carrying the remaining
  review findings forward as explicit requirements.
- The user likes being offered **a few options plus a recommendation** before a big
  call, then trusts the assistant to run autonomously through the resulting task
  list.

## Environment

- **The host has no Node.** All node/npm/build/test runs happen inside the
  `node:26-bookworm` image and the service images (which carry ffmpeg and
  audiowaveform). Example:

  ```sh
  docker run --rm -v "$PWD/src/api":/app -w /app node:26-bookworm sh -c "npm ci && npm test"
  ```

- **The user's own stack runs from the repo root on host port 9703** (the local
  test stack, with its own `./audio` and `./data`; production is a separate remote
  server, never touched from here). Never bind 9703, never restart or rebuild that
  stack unasked, and never touch repo-root `./audio` or `./data`. Smoke tests use
  a throwaway temp dir, an alternate port, and `-p <project>`, and tear down with
  `docker compose down` (no `-v`).
- `.env` is gitignored; `.env.example` is the committed template. The running stack
  needs a real `SESSION_SECRET` or it falls back to a dev secret with a warning.
  Never print or paste `.env` contents or client secrets; refer to key names.

## Docker gotchas

- The **recorder image COPYs its source files individually** (`Dockerfile.recorder`
  lists them one by one), so *any* new `src/recorder` module needs a matching
  `COPY` line there. (`Dockerfile.worker` and `Dockerfile.api` copy the whole
  service directory.) Verify with a real `docker build -f Dockerfile.recorder`
  to a throwaway tag, not just `node --test` — a missing `COPY folder-utils.js`
  once crashed the recorder at boot in production.
- After a frontend or api change, **rebuild the whole stack**
  (`docker compose up -d --build`), not a single service. A stale image once
  rendered an "undefined" Stream Health panel.

## Deploy: selective restart cronjob

The user runs a cronjob (every 10 minutes, **in the user's crontab — outside this
repo**) that pulls new versions of the logger and recreates the stack. A blind
`docker compose up -d --build` on every pull recreates **every** service, including
the recorder, which means each unrelated frontend/api/worker deploy needlessly
bounces the capture process and punches a hole in the current hour.

To avoid that, the cronjob should only recreate services whose source actually
changed, and bounce the recorder **only** when recorder source changed. The snippet
below is the one the user keeps in their crontab; it is **not** applied
automatically by this repo:

```sh
# Run from the repo checkout after `git pull`. Compare the pulled range
# (HEAD@{1}..HEAD) and recreate only the services whose source changed.
changed=$(git diff --name-only 'HEAD@{1}' HEAD)

svc=""
echo "$changed" | grep -qE '^src/recorder/|^Dockerfile\.recorder' && svc="$svc recorder"
echo "$changed" | grep -qE '^src/api/|^Dockerfile\.api'           && svc="$svc api"
echo "$changed" | grep -qE '^src/worker/|^Dockerfile\.worker'     && svc="$svc worker"
echo "$changed" | grep -qE '^src/frontend/|^Dockerfile\.frontend' && svc="$svc frontend"

# Trim and only recreate if something actually changed.
svc=$(echo "$svc" | xargs)
[ -n "$svc" ] && docker compose up -d --build $svc
```

Why this matters:

- A **frontend/api/worker-only deploy never touches the recorder** — the capture
  process keeps running across the deploy, so no hour is interrupted.
- When the recorder *does* have to be recreated, `stop_grace_period: 15s` (set on
  the recorder service in `docker-compose.yml`, above the recorder's 8 s shutdown
  grace) lets ffmpeg close its file cleanly, and the 60 s supervision loop restarts
  the streams, so a recreate loses only the **brief down-window**: the next capture
  goes into a `.partN` and the worker merges it back into one file for the hour
  (the gap itself is not padded).
- Keep this snippet in the crontab, not in the repo. The repo documents the intent;
  the host owns the schedule.

## Notifications

**Workflow status messages.** The user is kept in the loop via a **Telegram bot**
(`TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`, never committed; the app
itself does not read these two variables). Convention: send a short message at
**workflow START and COMPLETION only** — not a running commentary.

**Telegram setup for the app itself.** In Settings -> System -> Notifications enter
the bot token (write-only, shown masked), the chat id, switch it on and use the
test button. Create the bot with @BotFather and get the chat id by messaging the bot
once. Events: stream down >10 min (+ recovery), missing hour, disk >85%, failed
worker job, stale recorder heartbeat. The monitor runs in the api and keeps its
incident state in `notification_incidents`.

**Never call `getUpdates` (or set a webhook) with this token.** The app is
send-only (`sendMessage`), because the same token is shared with another bot
program and a second poller would steal its updates (HTTP 409). This is enforced
by `src/api/test/telegram-no-polling.test.js`. So do not read the user's replies
through the API either; the user answers in the Kiro chat.

## Dependency updates (Dependabot)

Dependabot opens weekly PRs (`.github/dependabot.yml`). The working practice:
apply the bumps locally on a branch with **pinned versions**, run the Docker test
and build commands from [TESTING.md](TESTING.md) (and rebuild the images), merge
to `main` and push; Dependabot then closes its own PRs. Major bumps (Mantine 9,
TypeScript 7, wavesurfer 8, jsdom 31, jest-dom 7) were done this way. Check
`gh pr list` for what is still open.

## Frontend login wall
Setup steps for Google/Microsoft and the rollout order are in
[AUTH-SETUP.md](AUTH-SETUP.md); the design is in ARCHITECTURE.md ("Frontend login
wall"). Things to know when touching it:
- **Cookies**: `connect.sid` = admin (express-session, unchanged), `als_user` =
  frontend user (opaque token, SHA-256 in `app_user_sessions`), `als_oidc` = the
  OIDC flow's browser binder (path `/auth/app/oidc/`, 10 minutes). An admin
  cookie never opens the player and vice versa.
- **Master switch** `auth_require_login` defaults to off; turning it off is the
  rollback. Only the admin can change it (Settings -> Users & login).
- **Test-only env var `AUTH_ALLOW_DISCOVERY_OVERRIDE=1`**: lets the stored
  `auth_*_discovery_override` URLs redirect OIDC discovery to the mock IdP. It is
  read once at api start, logs a loud warning, and is set ONLY by
  `docker-compose.e2e.yml`. Never set it in production; without it the stored
  override values are ignored and cannot be saved.
- **`TRUST_PROXY_HOPS`** (compose env, default 1): production needs 2 (Nginx
  Proxy Manager -> frontend nginx -> api), otherwise all visitors share one IP
  for rate limiting and the `Secure` flag can be wrong without a base URL. The
  production `.env` already has it set.
- **Secrets**: provider client secrets and the Telegram token live in
  `app_config`, are write-only in the API and left out of the JSON export and the
  scrubbed `/api/backup/db` download; re-enter them after restoring a backup.
- **nginx notes** (`src/frontend/nginx.conf`): `/audio/` uses `auth_request
  /_auth_check` -> api `GET /internal/auth/check` (204/401; api down => 500, so
  audio fails closed even with the switch off). `location /internal/ { return
  404; }` must stay, otherwise the SPA fallback answers `/internal/*` with 200.
  Every `proxy_pass` uses `$api_upstream` with `resolver 127.0.0.11` so an api
  recreate is picked up without restarting the frontend; never add a literal
  `proxy_pass http://api:3000` (`nginx-conf.test.js` fails on it). `$fwd_host` /
  `$fwd_proto` maps keep a TLS proxy's `X-Forwarded-Host`/`-Proto`;
  `/auth/app/oidc/` has `access_log off` because the callback query carries the
  code and state. Run `nginx -t` in the built frontend image after any change.
- **Tests**: `node --test` loads every `.js` under `src/api/test/`, including
  `test/helpers/`. Helpers must not do work at load time;
  `mock-oidc-server.js` only listens with `--serve` (a listening helper once hung
  the whole suite).
- **e2e**: `scripts/e2e-auth.sh` needs the stack started with
  `docker-compose.e2e.yml` and the seeded admin (or `ADMIN_USER`/
  `ADMIN_PASSWORD`). Run it on a throwaway project (`-p asl-e2e`, other `PORT`,
  temp data/audio via an extra compose file), not on the 9703 stack: it stops
  and recreates the api.
- Real Google/Microsoft apps cannot be exercised by agents; use the manual
  checklist at the end of AUTH-SETUP.md.

## Docs hook

`.kiro/hooks/keep-docs-updated.json` keeps `docs/TODO.md` / `README.md` current (in
English) on each prompt — expect `docs/TODO.md` to get touched automatically. Don't
be surprised by an auto-edit there. The other docs are not covered by the hook;
update them with the change that makes them stale.

## GitHub & git

- `gh` is authenticated as **`denhoo4`**.
- Its GraphQL endpoint has intermittently returned 401 while REST kept working —
  **prefer REST for PR operations when GraphQL fails**.
- **Never force-push. Never modify git config.**

## Known failure modes

The current list (with open issues) lives in [TODO.md](TODO.md#known-failure-modes--environment-notes).
Lessons worth keeping in mind when touching the recorder:

- **A silent source used to block a stream forever (fixed 2026-12-14).** ffmpeg
  `-t` only counts media time, so a stalled input never ended and `running` kept the
  stream blocked. Inputs now carry `-rw_timeout` (20 s) and a previous-hour ffmpeg is
  killed at the next start. Do not remove either.
- **The fragment model is gone (branch `simple-recorder`).** `.inprogress`
  fragments, the `state.json` sidecar, `buildTimeline`/`finalize-*`, `.live`
  previews and silence padding were replaced by an hourly start, a 60 s supervision
  loop writing `.partN`, and a worker-side merge before the waveform. If a note
  elsewhere mentions them, it is history. The regressions that drove the
  decision, and the lessons (measure real audio, never trust wall-clock; "open"
  does not mean "skip"; do not reuse one exclusion rule for two different paths),
  are written up in [HISTORY.md](HISTORY.md#the-fragment-model-and-its-removal).
  Legacy `.partN` files are still read; `gap_seconds`/`has_silence` stay in the
  DB but are no longer written.
- **Do not add a recorder module without its `COPY` line** (see Docker gotchas).

## Tone & relationship

Direct and concise, in Dutch with the user. Offer a few options and a recommendation
before big decisions, then run autonomously through the task list and report via
Telegram. The user trusts the assistant to keep the repo in English and the
conversation in Dutch.

## What's next

See [TODO.md](TODO.md): production verification of the login rollout and the
Google/Microsoft app setup (user), per-user starred/long-term saved hours (needs a
design pass), the StuBru ~57 min hours and stale `recording` rows follow-ups, new
streams to add, and the queued tech debt.
