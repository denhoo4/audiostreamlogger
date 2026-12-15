# Handover — audiostreamlogger

A briefing for the next developer (human or assistant) picking this up in a fresh
session. This file is about *how we work* — the user's preferences, the process,
and the environment gotchas. The factual history lives in
[HISTORY.md](HISTORY.md); the open and future work lives in [TODO.md](TODO.md); the
system design lives in [ARCHITECTURE.md](ARCHITECTURE.md).

## Current state

The modernization roadmap **and** the full frontend UI/UX overhaul (the Mantine
house style, auto light/dark, the admin content reworks, the player restyle and
fixes, manual country ordering, the peak-file model revert) are complete and merged
to `origin/main`. Working tree clean, no dangling worktrees/branches of ours. The
docs now live under `docs/` (this file, `HISTORY.md`, `ARCHITECTURE.md`, `TODO.md`,
`TESTING.md`); only `README.md` stays in the repo root by GitHub convention. For
what is still open, defer to [TODO.md](TODO.md) — don't track it here.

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

- **A live production stack runs on host port 9703.** Never bind 9703, and never
  touch repo-root `./audio` or `./data`. Smoke tests use a throwaway temp dir, an
  alternate port, and `-p <project>`, and tear down with `docker compose down`
  (no `-v`).
- `.env` is gitignored; `.env.example` is the committed template. The running stack
  needs a real `SESSION_SECRET` or it falls back to a dev secret with a warning.

## Docker gotchas

- The **recorder and worker images COPY source files individually**, so *any* new
  `src/recorder` or `src/worker` module needs a matching `COPY` line in its
  Dockerfile. Verify with a real `docker build`, not just `node --test` — a missing
  `COPY folder-utils.js` once crashed the recorder at boot in production.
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
changed, and bounce the recorder **only** when recorder source changed. Document
the snippet below is the one the user keeps in their crontab; it is **not** applied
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
- When the recorder *does* have to be recreated, `stop_grace_period: 15s` (above)
  plus the 60 s supervision loop means a recreate loses only the **brief down-window**
  (the next capture goes into a `.partN`), not the whole hour — you still get one
  60-minute file with a short gap rather than a split recording (any `.partN` is merged by the worker).
- Keep this snippet in the crontab, not in the repo. The repo documents the intent;
  the host owns the schedule.

## Notifications

The user is kept in the loop via a **Telegram bot** (token + chat id live in `.env`,
never committed). Convention: send a short message at **workflow START and
COMPLETION only** — not a running commentary.

**Telegram setup for the app itself.** In Settings -> System -> Notifications enter
the bot token (write-only, shown masked), the chat id, switch it on and use the
test button. Create the bot with @BotFather and get the chat id by messaging the bot
once. Events: stream down >10 min (+ recovery), missing hour, disk >85%, failed
worker job, stale recorder heartbeat.

**Never call `getUpdates` (or set a webhook) with this token.** The app is
send-only (`sendMessage`), because the same token is shared with another bot
program and a second poller would steal its updates (HTTP 409). This is enforced
by `src/api/test/telegram-no-polling.test.js`. So do not read the user's replies
through the API either; the user answers in the Kiro chat.

## Frontend login wall (branch `user-login`)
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
  for rate limiting and the `Secure` flag can be wrong without a base URL.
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
be surprised by an auto-edit there. (The hook was repointed to `docs/TODO.md` when
the docs moved into `docs/`; `README.md` stays at the root.)

## GitHub & git

- `gh` is authenticated as **`denhoo4`**.
- Its GraphQL endpoint has intermittently returned 401 while REST kept working —
  **prefer REST for PR operations when GraphQL fails**.
- **Never force-push. Never modify git config.**

## Known failure modes
- **A silent source used to block a stream forever (fixed 2026-12-14).** ffmpeg `-t` only counts media time, so a stalled input never ended and `running` kept the stream blocked. Inputs now carry `-rw_timeout` (20 s) and a previous-hour ffmpeg is killed at the next start.
- **The fragment model is gone (2026-10-23, branch `simple-recorder`).** The notes
  below about `.inprogress` fragments, `buildTimeline`, `finalize-*`, `.live` previews
  and silence padding describe a design that was replaced by an hourly start, a 60 s
  supervision loop writing `.partN`, and a worker-side merge before the waveform. Keep
  them only as background. Legacy `.partN` files are still read; `gap_seconds` /
  `has_silence` stay in the DB but are no longer written.

- **Recorder finalise crash-loop (fixed 2026-10-23, branch
  `recorder-finalise-hotfix`).** After the hour-resilience redesign shipped, the
  recorder crash-looped on boot: a pile of empty `.finalize.*` temp files, a
  leftover `.inprogress` dir, and no recordings. Four root causes, all fixed:
  (1) a floating `run.finally(cleanup)` in `finalizeIfNeeded`'s mutex left the
  finalise rejection unhandled, which crashed node v26 (default
  `--unhandled-rejections=throw`); (2) the `state.json` ledger referenced a
  fragment missing on disk (`956-0.mp3`) and ffmpeg exited 1 on it; (3) each
  crash leaked one `.finalize.*` temp; (4) the boot resume pass was `await`ed
  before the current-hour catch-up, so a boot crash also blocked the current
  hour. The fix: a fail-safe `finalize-sidecar.js` that validates every fragment
  against the disk and turns a missing/zero-byte one into silence (hour stays
  3600s), skips cleanly when nothing is usable, and removes its temp on failure;
  a handled mutex cleanup; process-level `unhandledRejection`/`uncaughtException`
  guards that log and keep running; a boot sweep of stale `.finalize.*` temps;
  and a re-ordered boot IIFE (current hour first, past-hour resume best-effort
  after). **Recovery:** the fixed recorder self-recovers on next boot — it sweeps
  the stale `.finalize.*` temps and treats the missing fragment as silence (or
  skips the hour if nothing is usable), no manual action required. If you want to
  clean up by hand instead, it is SAFE to delete the empty `.finalize.*` temp
  files under each `audio/<stream>/` folder (they are failed finalise temps,
  never a finished recording) and to delete a stale
  `audio/<stream>/.inprogress/<past-hour-stamp>/` dir whose referenced fragments
  are gone (the hour cannot be reconstructed). Do NOT delete the current hour's
  `.inprogress/<stamp>/` or any finished `<stream>-<stamp>.<ext>` primary file.

- **Fragment duration MUST be measured from the encoded file, never wall-clock;
  finalise/preview MUST exclude the open fragment (fixed 2026-10-23, branch
  `finalise-duration-fix`).** The recorder used to store each fragment's
  `actualDuration` as `(Date.now()-startedAtMs)/1000` — the WALL-CLOCK time
  ffmpeg ran. On a STALLING source ffmpeg stays alive far longer than the audio
  it captured, so that value overshot the real length by a VARIABLE factor
  (~3x-5.5x measured on the live stack: `joe_nl 40-0.aac` 158s stored vs 28.9s
  real; a healthy `ehr_fm` hour was 3600 vs 3595, correct — which is how you tell
  it apart from a bitrate constant). `buildTimeline` tiles each fragment by its
  stored duration, so an inflated value broke the concat and overran the live
  preview. **Lesson: the encoded file is the ONLY authority for a fragment's
  length.** `closeFragment` now calls `measure-duration.js` to probe the file
  when the fragment closes — ffprobe `format=duration` for mp3/opus/flac, and for
  raw ADTS `.aac` a frame count (`nb_read_frames*1024/sample_rate`, AAC-LC) since
  ADTS has no reliable container duration (the same ~16x trap the worker's
  `probeDurationSeconds` avoids). The probe returns `null` (never throws) on
  failure so capture falls back to the logged wall-clock estimate rather than
  crashing. Separately, `buildTimeline` now DROPS any `status:"open"` fragment
  (a missing `status` counts as closed for legacy sidecars) at the single pure
  choke point both the canonical finalise AND the live preview go through —
  feeding a still-growing file to ffmpeg previously hung it >120s. The open
  fragment's range simply becomes silence; it finalises correctly once ffmpeg
  closes it at the hour boundary and its measured duration is stored. The guard
  only fires if the fragment's `status` actually REACHES `buildTimeline`, so
  `finalize-sidecar.js`'s `rawFragments` projection MUST forward `status: f.status`
  (it is easy to drop when re-shaping fragments) — without it the canonical
  finalise silently tiles a crash-orphaned open fragment by its inflated
  `plannedDuration`, which is the exact regression that reaches a PAST hour the
  recorder was SIGKILLed on before `closeFragment` ran.
  **Temp hygiene:** `writeLivePreview` now removes its `.live-tmp.*` on any
  failure (mirroring `finalize-sidecar.js`'s `.finalize.*` cleanup), and the boot
  sweep (`sweep-temps.js`) ages out BOTH `.finalize.*` (under the folder) and
  `.live-tmp.*` (under the folder's `.live/`) backlogs — it only touches
  configured, contained stream folders, so orphan folders from an old naming
  scheme keep their stale temps (harmless, out of the sweep's scope). Note the
  live-preview tick does not guard against overlapping runs for the same stream,
  so a stream whose elapsed-window re-encode takes longer than the ~2.5min tick
  can show a few concurrent in-flight `.live-tmp.*` — these are active encodes
  that rename on completion, not leaks, and any genuine orphan is cleared on the
  next boot sweep.

- **The CANONICAL finalise must CLOSE+MEASURE the final open fragment, not
  exclude it — only a crash-orphaned open fragment is dropped (fixed 2026-10-23,
  branch `finalise-silence-fix`).** The `finalise-duration-fix` above added the
  `status:"open"` exclusion to `buildTimeline` as the shared choke point. But a
  HEALTHY stream records the WHOLE hour as ONE fragment that stays `status:"open"`
  right up until its ffmpeg ends and `closeFragment()` measures the real length —
  and the canonical hour-boundary / cron-backstop finalise can build its timeline
  while that final fragment is STILL open. Forwarding `status` into `buildTimeline`
  on the canonical path (commit `9375e53`) therefore made the exclusion fire on
  EVERY normal hour: the final fragment was dropped, nothing remained, and the
  whole hour was silence-padded to 3600 s (proven: `npo_radio_1-2026-11-07-15.mp3`
  mean/max volume -91.0 dB — pure digital silence — while the live source was fine).
  **Lesson: `open` does not mean "skip" on the canonical finalise; it means
  "close + measure it first".** The distinction is MEASURABILITY, not the status
  flag alone: a normal final fragment has a real, measurable encoded length on
  disk; a crash-orphaned one (a PAST hour SIGKILLed before `closeFragment` ran)
  does not. So `finalizeIfNeeded` now, BEFORE building the timeline, (1) stops +
  awaits this hour's live capture via the bounded `stopLiveCaptureForHour`
  (SIGTERM marked intentional so its `closeFragment()` runs and measures the real
  length), then (2) calls `closeOpenFragments(workDir)` (in `inprogress.js`),
  which measures each still-open fragment via `measureFragmentDuration`: a finite
  > 0 result flips it to `closed` + real `actualDuration` (→ INCLUDED); a `null`
  result LEAVES it open (→ still EXCLUDED → its range becomes silence). Both steps
  are bounded and best-effort (never throw, never hang) so the fail-safe contract
  holds. `buildTimeline` itself is UNCHANGED. (SUPERSEDED by the live-preview fix
  below: the LIVE PREVIEW no longer relies on `buildTimeline`'s open-exclusion —
  it measures-in-place and INCLUDES the open fragment. See the next note.)

- **The LIVE PREVIEW must MEASURE-IN-PLACE and INCLUDE the open fragment — it must
  NOT reuse `buildTimeline`'s open-exclusion (fixed 2026-10-23, branch
  `live-preview-silence-fix`).** The exact same healthy-stream shape that broke the
  canonical finalise ALSO broke the live preview, but it needs the OPPOSITE fix.
  Mid-hour a healthy stream's ONLY fragment is `status:"open"` (the one unbroken
  capture of the hour). `writeLivePreview` routed `state.fragments` straight through
  the shared `buildTimeline`, whose `!f.open` filter dropped that single open
  fragment, so the preview's whole elapsed span became silence (proven:
  `npo_radio_1/.live/2026-11-07-17.mp3` mean/max -91.0 dB while the open fragment
  `181-0.mp3` was -17.5 dB real audio). **Lesson: the open-exclusion in
  `buildTimeline` exists ONLY for the canonical crash-orphan case (a PAST hour's
  open fragment that can never be measured); it is WRONG for the live preview,
  where the open fragment is the current hour's real, measurable, growing audio.**
  Fix (in the live-preview path only, `buildTimeline` UNCHANGED): `writeLivePreview`
  now calls a new pure, exported `includeOpenFragments(fragments, measure, workDir,
  stateExt)` BEFORE `buildTimeline`. For each still-open fragment it stats the file
  (skipping missing/zero-byte) and MEASURES it IN PLACE to its CURRENT encoded
  length via `measureFragmentDuration`, then emits an IN-MEMORY CLONE flipped to
  `status:"closed"` with a rounded `actualDuration` so `buildTimeline` includes it.
  It does NOT close the fragment, flip the on-disk sidecar status, or disturb the
  ongoing ffmpeg capture — ONLY the canonical boundary finalise persists the close.
  A missing / zero-byte / unreadable / unmeasurable (`measure` → `null`) open
  fragment is LEFT OPEN → excluded → silence (the safe orphan fallback preserved).
  The measure is a BOUNDED, non-blocking read: `measureFragmentDuration` forwards a
  hard `timeout` + `maxBuffer` (`deps.execOptions`, default `{timeout:10000,
  maxBuffer:1MiB}`) to every `execFileSync`, so an ffprobe of the growing file reads
  only up to current EOF and can never hang/OOM the preview tick (the earlier >120s
  hang mode). So the CORRECTED rule is:
  **live preview = MEASURE-IN-PLACE + INCLUDE the open fragment (bounded read, never
  close it); canonical finalise = close + measure + include; only a genuinely
  crash-orphaned (unmeasurable) open fragment is dropped to silence; `buildTimeline`'s
  open-exclusion is for the canonical crash-orphan case ONLY.** When touching either
  path, keep the two semantics split in the CALLERS — never make the live preview
  wait for EOF, and never reintroduce a blanket open-exclusion on the canonical side.

## Tone & relationship

Direct and concise, in Dutch with the user. Offer a few options and a recommendation
before big decisions, then run autonomously through the task list and report via
Telegram. The user trusts the assistant to keep the repo in English and the
conversation in Dutch.

## What's next

See [TODO.md](TODO.md). In short: AAC stream support with a Test auto-detect of the
stream's native format (MP3 192 kbps fallback), the mobile player button layout, and
the mobile current-hour seek bug are the in-flight items; the shared
`loadSettings()`/`validateMinute()` nit is the remaining lower-priority tech debt.
