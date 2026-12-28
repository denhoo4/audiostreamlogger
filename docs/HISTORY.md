# History — audiostreamlogger

The story of how this project got to where it is: what was built, in roughly the
order it happened, and — more usefully for a future reader — *why* the big
decisions went the way they did. For how the system fits together today see
[ARCHITECTURE.md](ARCHITECTURE.md); for what is still open see [TODO.md](TODO.md);
for working style and preferences see [HANDOVER.md](HANDOVER.md).

This file absorbs the completed-work log that used to bloat `TODO.md`. Nothing
here is a live task — it is the record of finished work.

## Where it started

audiostreamlogger began as a small set of plain Node scripts that recorded a few
internet radio streams on a cron-like minute, generated waveform peak files, and
cleaned up old recordings, with a webpack-bundled frontend to browse and play
them. Configuration lived in a gitignored `settings.json` that was bind-mounted
into every container. It worked, but it had the usual rough edges of a project
that grew organically: no tests, no restart policy, duplicated settings-reading
logic across services, `execSync` with shell-interpolated paths, and a handful of
latent crashes (a `/settings2` route that called `.map()` on the wrong object; a
peak-file parser that threw on any filename without a date pattern; a retention
threshold computed once at boot so the window silently grew with uptime).

The modernization effort set out to fix that foundation and then build features
on top of it.

## The big architectural decisions

These are the choices worth understanding before touching the code.

**`settings.json` → SQLite database.** The single biggest shift. The gitignored
JSON file mounted into every container was fragile (a fresh clone had no file, so
every service exited) and had no good story for a web-based admin screen. All
configuration moved into a SQLite database at `./data/app.db`: streams,
per-job-type schedules, the recorder run minute, retention window, branding, and
worker status. There is no `settings.json` any more — it was removed entirely.

**Four-service split, with a generic worker.** The stack settled on four services:
`recorder`, `worker`, `api`, and `frontend` (nginx). The old standalone `cleaner`
and `peakfilegenerator` containers were folded into one generic `worker` that runs
one job at a time across all job types. This consolidation removed duplicated
container plumbing and gave a single place to reason about the "only one heavy job
at a time" invariant.

**`node:sqlite` over `better-sqlite3`.** The DB layer uses Node's built-in
`node:sqlite` (`DatabaseSync`) rather than the `better-sqlite3` native addon. That
avoids a native build step in every image and ties the project to the Node 26
baseline it already targets.

**`journal_mode=DELETE` over WAL.** The database is bind-mounted and shared by
three services (api owns schema/config/stream/job writes; worker and recorder each
open their own scoped read-write handle). DELETE journal mode was chosen over WAL
for predictable behavior across that shared-file, multi-process access pattern.

**argon2id for auth, server-side sessions.** Authentication uses argon2id password
hashing with a server-side, revocable session store backed by SQLite (not a
stateless JWT). The admin screen is same-origin behind nginx, so the session
cookie needs no CORS dance.

**Same-origin frontend.** nginx serves the built SPA, serves recorded audio under
`/audio`, and reverse-proxies `/api`, `/util`, and `/auth` to the api. The whole
app is same-origin, which keeps auth simple and avoids CORS entirely.

**Per-stream codecs, and de-`.mp3`-ification.** Recording quality became
per-stream: codec (`mp3`/`opus`/`flac`) with a bitrate for the lossy codecs or a
bit-depth for flac. This required removing the assumption, baked in all over the
recorder/worker/api, that every recording is a `.mp3` — filenames now carry the
real extension and every parser/scanner handles all three.

**The two-signal stream-health redesign.** The first stream-health admin panel was
wrong in practice: it read the clock in UTC while the recorder stamps slots in
`Europe/Amsterdam`, and its single ok/degraded/down/never model made a
perfectly-healthy recording-in-progress read as "0 streams OK". It was rebuilt
around two independent signals — a **Now** green check (is there a `recording` row
for the current Amsterdam hour-slot?) and a separate, purely informational
**Last 24h** gap summary — with the timezone bug fixed by a dedicated
Amsterdam-slot helper using `Intl.DateTimeFormat`. The lesson stuck: "recording
right now" and "had gaps yesterday" are different questions and deserve different
signals.

## Recorder resilience

The recorder earned several hardening passes that are worth knowing about. The
first generation (per-stream ffmpeg supervision with capped backoff and `.partN`
restarts, a boot/~30 s catch-up poll for the current hour, graceful SIGTERM
shutdown, greppable per-stream error lines) was later redesigned twice: first into
the fragment model and then into today's simple recorder. Both stories are told in
[The fragment model and its removal](#the-fragment-model-and-its-removal) and
[The simple recorder](#the-simple-recorder-and-what-followed). What survives from
this era: independent ffmpeg per stream, graceful shutdown, and greppable log lines.

## The job queue and scheduler

The worker polls a `jobs` table and runs one job at a time across all types
(`cleaner`, `peakfilegenerator`, and later `reconcile`). A DB-driven scheduler in
the api enqueues jobs on each type's hourly/daily/weekly schedule; a global
single-job busy lock means a job that would overlap a running one is skipped
("skipped, busy"). The admin screen shows a live job feed over Server-Sent Events
plus a "Run now" button for one-off manual jobs. The worker also backfills each
`recordings` row's duration/size via ffprobe and removes the row when the cleaner
unlinks its file.

## The recordings table and analysis

A `recordings` table tracks every captured hour-slot (status
`recording` → `complete`/`partial`, plus size). A one-time startup backfill in the
api reconciles existing audio files into rows. On top of it sit the analysis
endpoints (`/api/analysis/summary`, `/api/analysis/gaps`, and later
`stream-health` and `storage-estimate`) and the admin analysis view.

## Code-quality and testing foundation

A deliberate sweep replaced `execSync`/shell interpolation with `execFileSync` and
array args (removing the quoting/injection risk), added a tiny dependency-free
per-service `log` helper with levels and ISO timestamps, switched all Dockerfiles
from `npm install` to `npm ci` against committed lockfiles, and cleaned up
placeholder package metadata.

The testing strategy landed as its own step: `node --test` per backend service
(api/worker/recorder) and `vitest` for the frontend, a CI workflow
(`.github/workflows/ci.yml`) that tests each service and builds all four images on
every push and PR, `.github/dependabot.yml` for weekly dependency PRs, and the
`ARCHITECTURE.md` + `docs/TESTING.md` docs. Coverage runs report-only
(non-blocking).

## The feature items (roughly chronological)

The bulk of the later work came as numbered feature items, most of them user
wishes. Grouped by theme:

**Admin & branding**
- Editable page title + favicon upload from the admin screen.
- Worker status (alive/stale, last-seen age, current job).
- Existing-hours selector for the analysis view.
- DB backup/export (streams + an allowlist of safe config) + raw-DB download +
  JSON import that upserts streams by folder and never touches users/sessions.
- Stream names shown verbatim — the historical `_`→space display substitution was
  removed (names store and display exactly as entered).

**Streams**
- Non-blocking **Test** reachability probe (item 14): format validation stays the
  only hard save-gate; reachability is a separate admin-triggered HTTP(S) header
  probe, so a transient outage never blocks saving.
- Stream ordering + a default stream + a country-grouped admin view (item 17):
  additive `sort_order` column, reorder controls, and a `default_stream_folder`
  the player preselects.
- Per-stream recording quality (item 22): codec/bitrate/bit-depth, plus the full
  de-`.mp3`-ification across recorder/worker/api. (Integration caught a real bug:
  libopus rejects 44100 Hz, so opus is pinned to 48000 Hz.)
- Stream-folder lifecycle (items 25/26): deleting a stream removes its folder +
  `recordings` rows behind a typed-folder confirmation; renaming a folder moves
  the files and re-points the rows. The rename is **stamp-anchored** (parse the
  filename, rebuild the canonical path) rather than a blind SQL `REPLACE` — a blind
  replace would have corrupted the date stamp for numeric folder names like
  `100nl`, `z100`, and `m2o`. Both operations refused (409) when a stream was
  recording in the current Amsterdam slot (delete no longer refuses since 2026-12-22), using a concrete current-slot predicate
  so a purely historical row never blocks.

**Analysis & health**
- Stream-health admin panel, then its two-signal redesign with the UTC→Amsterdam
  timezone fix (item 21, described above under decisions).
- Reconcile worker job (item 18): a two-way disk↔DB sync, schedulable daily,
  inserting missing rows, removing orphans, and fixing drifted status/segment
  counts.
- Storage-estimate panel (item 23): a projected steady-state disk total and
  per-stream breakdown over the retention window, using each stream's measured
  bytes/hour when available or a codec/bitrate estimate otherwise (marked
  measured/estimated), plus actual bytes on disk.

**Player**
- Live auto-refresh of the currently-recording hour (item 24): a worker timer
  (default 30s, decoupled from the job queue) regenerates the current hour's peak
  file while it is still growing, and the frontend polls a cache-busted reload for
  the live hour plus a manual "Ververs" button — with a graceful
  `ws.load(mediaUrl)` fallback when the peak file is briefly missing/partial.

**API docs**
- OpenAPI 3 docs (item 20): schema-first via `zod` + `zod-to-openapi`, served
  through swagger-ui-express at `/api/docs` (raw spec at `/api/docs.json`), both
  behind `requireAuth` since the API is admin-only. A FastAPI rewrite was
  considered and rejected — it would rewrite one service in another language for no
  functional gain.

**Admin layout**
- The admin `/settings` screen reorganized into four tabs — Streams; Recordings &
  health; Jobs; System (item 27). Pure frontend reorganization: no panel added or
  removed, no behavior/API/schema change. Styling was kept intentionally minimal
  pending the deferred full UI/UX overhaul.

## Notable fixes

- A recorder folder-containment tech-debt fix plus graceful shutdown in the worker
  and api (`f71c038`).
- A recorder `Dockerfile` hotfix (`926c0dd`): a missing `COPY folder-utils.js` had
  crashed the recorder at boot in production. This is the origin of a standing
  gotcha — the recorder/worker images COPY source files individually, so every new
  module needs a matching COPY line (see [HANDOVER.md](HANDOVER.md)).
- A stale image once rendered an "undefined" Stream Health panel because only one
  service was rebuilt; the fix in practice is to rebuild the whole stack after a
  frontend/api change.

## Dependency triage

Dependabot's first run opened ten PRs. Four green, independent ones (nginx base
image, jsdom, github-actions, argon2) were merged directly. The remaining six were
interdependent frontend-toolchain bumps, so they were bundled into a single
coordinated upgrade — React 19, Vite 8, Vitest 5, `@vitejs/plugin-react` 6 — with
the two real breaking changes fixed (React 19's ref typing widened
`containerRef` to `RefObject<HTMLDivElement | null>`; `@testing-library/jest-dom`
v6 needed its `/vitest` entrypoint for the Vitest-5 assertion augmentation). That
toolchain upgrade is done and merged; the UI overhaul below built on top of it.

## The frontend UI/UX overhaul

With the foundation solid, the whole frontend got a deliberate, phased redesign.
The styling was kept intentionally minimal until this point; the overhaul turned it
into a coherent house style. It ran as a sequence of workflows (not parallel, since
they all share the styling layer), and it is now complete and on `main`.

**Design direction.** The chosen component library is **Mantine** (`@mantine/core`
+ `@mantine/hooks`, pinned at `8.3.18` at the time for its looser React-19 peer
range; since upgraded to 9.x together with `@mantine/dates`), with a
visual language inspired by Google AI Studio: a deep near-black background, panels a
shade lighter with soft 1px borders over heavy shadows, one blue accent for primary
actions, restrained typography, generous spacing, and rounded corners. Dark remained
the design anchor, but a matching light theme was added too.

**Foundation and shell.** Phase 1 wired in the `MantineProvider` + a `theme.ts`
token set. Phase 2 added a shared `AppLayout` shell (the dark header bar, a centered
max-width `Container`) wrapped around both routes, and converted the admin tab nav
from a hand-rolled tablist to Mantine `Tabs`. Phase 3 introduced a thin shared
`src/ui/` layer — `Panel` (the AI-Studio card surface), `StatusBadge` (the single
state→colour map), and later `AsyncState` (one shared loading/empty/error vocabulary)
— and proved the style out on the Streams tab first.

**Auto light/dark.** Phase 3.5 made the app follow the device `prefers-color-scheme`
on first paint and switch live, adding the light theme via CSS `light-dark()` on the
custom surfaces. A header toggle was added at this point and then **removed again in
Phase 5.7** — the app now always follows the browser with no manual override. That
removal left a subtle bug (see below) that Phase 6 fixed structurally.

**Streams tab.** Beyond the reskin, the Streams tab gained real functional polish:
inline row editing (clicking the pencil turns that row into inputs in place, no
separate form), a derived folder for new streams only (existing streams keep their
stored folder so recordings never move), stacked reorder controls, and a compact
star toggle for the default stream. Country group headers were added, indented over
their stream rows.

**Manual country ordering.** An admin-chosen country order is persisted as an
additive `app_config` key `country_order` (a JSON array of ISO alpha-2 codes, no
schema migration), exposed on the public config endpoint and set via a new
`requireAuth` endpoint. Shared framework-free helpers order the countries (listed
ones first in the chosen order, the rest alphabetically by name) and both the admin
Streams table and the player honour it.

**Admin tabs restyle and content reworks.** The remaining three admin tabs
(Recordings & health, Jobs, System) were restyled to the house style, then reworked
in content:

- **Recordings & health** merged its three separate panels (analysis summary,
  stream-health, storage-estimate) into a single per-stream table built client-side
  from the existing endpoints, with two summary lines above it. The old gaps &
  coverage panel was removed (its endpoint left intact, now unused).
- **Jobs** folded the cleaner log-retention field into the cleaner card (and later
  onto the card's single shared Save, removing the standalone Save button), switched
  the job feed to show only the latest job per type, and exposed reconcile as a
  first-class scheduler peer with enable/save/run-now.
- **System** wired the configured `app_title` into the `AppLayout` header brand on
  both routes, falling back to a shared default when empty.

**The player.** The public `/` screen was restyled and reworked while preserving
behaviour: the plain date input became a real Mantine calendar (`@mantine/dates`,
Monday-first) that only enables days with recordings for the selected stream; the
controls were laid out into transport / selection / source zones with `NativeSelect`
pickers; and the stream picker gained non-selectable country group headers via
`<optgroup>`, with the stations indented one step beneath each country.

A batch of player fixes followed (Phase 5.7): every remaining Dutch UI string was
translated to English; the fragment-download filename became
`<streamname>_<start>_<end>.<ext>` with absolute wall-clock stamps; switching stream
now keeps the current date + hour when both still exist for the new stream;
waveform loading got explicit loading/error feedback; and "play selection" now plays
only the selected region and auto-pauses at its end.

**The peak-file model revert.** Item 24 had added live current-hour peak
regeneration — a worker timer that rebuilt the growing hour's peak file every ~30s.
In practice it produced a short peak file (the mp3 was only a few minutes long) that
the frontend stretched across the full hour, so the current-hour waveform looked
wrong. The decision was to go back to the original model: the worker peaks **only
completed hours** (the normal post-hour run, current-hour skip kept), and the
**browser decodes the current in-progress hour client-side** from the audio. This
reverted the worker's `currenthourpeaks` handler and its timer, and folded the
player's live reload into Load (which cache-busts and client-decodes the current
hour). The now-redundant player **Refresh button was removed** — Load does the same
thing.

**Polish.** Phase 6 closed it out: a structural color-scheme fix (a custom
`systemColorSchemeManager` so a stale `localStorage` key left by the removed toggle
no longer overrides "follow the browser"), the shared `AsyncState` vocabulary across
the admin, reduced-motion-aware mount fades, and a responsive/accessibility pass
(no horizontal overflow, aria-labels on every icon-only control, no focus-ring
suppression).

## AAC support and the Test auto-detect

AAC became a first-class codec next to mp3/opus/flac (raw ADTS `.aac`, bitrate set
96-320). The api owns a pure `lib/codec-detect.js` (copy-eligibility, bitrate snap,
suggestion) and the stream Test probe ffprobes a confirmed 2xx to return the
detected codec and a `suggested` setting (mp3/192 fallback). The recorder
stream-copies the source bytes when the detected source codec equals the configured
codec and the container is copy-eligible, and transcodes otherwise. The worker peaks
`.aac` through a decode-to-WAV pipe because audiowaveform 1.10.2 cannot read raw
ADTS. Raw ADTS has no container duration, so `ffprobe format=duration` overshot
~16x for 44.1 kHz AAC: the worker now counts decoded frames (1024 samples per frame,
2048 for HE-AAC) and the player forces 3600 s for a past `.aac` hour.

## The fragment model and its removal

In 2026-10 the user wanted one file per hour, always exactly 3600 s, with silence
for real gaps, surviving restarts and deploys, and a playable current hour. The
"hour completeness" design answered with a **fragment model**: capture into hidden
`audio/<folder>/.inprogress/<stamp>/` fragments (`<offset>-<attempt>.<ext>`) with a
`state.json` sidecar ledger, an idempotent finalise step that tiled the fragments on
a 3600 s timeline (`buildTimeline`) and inserted silence for gaps (`finalizeHour`),
a periodic `.live/` preview for the current hour, `gap_seconds`/`has_silence`
columns and a Gaps column in Recordings & health. Four consecutive regressions
came out of it, each traced to the "open fragment" concept:

1. **Finalise crash-loop in production** (fixed by 2026-11-07): a floating
   `run.finally(cleanup)` left an unhandled rejection that crashed Node 26; a
   sidecar referenced a fragment missing on disk; failed finalises leaked
   `.finalize.*` temp files; and the boot resume pass blocked the current hour.
   Fixed with a fail-safe finalise, process-level guards and a boot sweep.
2. **Wall-clock durations**: a fragment's stored length was the time ffmpeg ran, not
   the audio captured (3x to 5x too long on a stalling source), which broke the
   timeline. *Lesson: the encoded file is the only authority for its length.*
3. **Every normal hour finalised to pure silence**, and then **the live preview did
   too**: excluding "open" fragments was right for a crash-orphaned past hour but
   wrong for the healthy final fragment of the hour (canonical finalise must close
   and measure it) and wrong again for the live preview (measure in place and
   include). *Lesson: "open" does not mean "skip", and one exclusion rule must not
   serve two paths with opposite needs.*
4. **Overlapping open fragments and premature finalise** (2026-11-07 and after a
   2 h local run): a recorder restart left earlier fragments open, so overlapping
   spans tiled into garbage; a clean ffmpeg exit mid-hour finalised the hour at
   once and blocked the correct finalise; the recorder was CPU-starved (255 %,
   host load ~40) by live-preview re-encodes plus finalise concats.

Verdict (user): the model was over-engineered. The firm requirement of an exact
3600 s file was dropped in favour of a simple logger.

## The simple recorder and what followed

The replacement (branch `simple-recorder`, committed 2026-12-07 and pushed to origin on 2026-12-14, after which production pulled it) is
described in [ARCHITECTURE.md](ARCHITECTURE.md): an hourly start with
`-t <seconds left>` writing straight to the final file name, a 60 s supervision loop
that starts anything not running (into `.partN` when the primary exists), no part
left behind by an empty attempt, and a worker-side merge before the waveform. It
kept the independent good parts of the earlier work (AAC, copy-when-matching, AAC
frame-count duration, player explicit durations, `stop_grace_period`, the
selective-restart cronjob). Measured afterwards: mp3 and AAC hours 3598-3600 s,
recorder CPU ~13 % (was ~255 %), host load ~2 (was ~40). Follow-ups found while
verifying it:

- **Merged hours could exceed 60 min** (m2o 3630 s: a source re-sends buffered media
  on reconnect): the merge now caps at 3600 s.
- **The hourly waveform job blocked the worker for minutes**: probing became async
  with concurrency 2 and only for new or changed rows (about 1 s per run).
- **A stale frontend bundle after a rebuild** requested the removed `.live/` preview:
  nginx now sends `Cache-Control: no-cache` for `index.html` and long immutable
  caching for `/assets/`.
- **A hung ffmpeg blocked a stream forever** (found 2026-12-14): after a burst of
  three recorder restarts in seven minutes from the deploy cronjob, 7 of 25 streams
  got an ffmpeg that never received a byte and `-t` (media time) never ended it,
  so they recorded nothing for 33 h. Fix (commit `246323c`): `-rw_timeout` 20 s on
  every input and a kill of a previous-hour ffmpeg at the next start. The http
  `-timeout` option was rejected because it does not cover HLS segment fetches.
- **Old databases lacked the `reconcile` job type** (the `CHECK` was never migrated
  and `INSERT OR IGNORE` hid it): fixed by the guarded table-rebuild migration
  `migrateJobTypeCheck`.

## Config, notifications and housekeeping (2026-10 to 2026-12)

- **Per-stream retention**: `streams.retention_hours` (empty = global
  `log_retention`), per-folder cleaner window, editor field, backup export/import.
- **Telegram notifications**: a send-only monitor in the api (never polling, so the
  same bot token can serve another program), with incident state in
  `notification_incidents`.
- **UI**: Recordings & health follows the Streams tab order; station up/down arrows
  clamp inside their country; the mobile player controls form three centred zones;
  the mobile current-hour seek bug was fixed with a client-derived live-hour length.
- **Dependencies**: Mantine 9, TypeScript 7 (the native `tsgo` compiler; `tsc -b`
  works unchanged), wavesurfer.js 8, jsdom 31, jest-dom 7 and a Dependabot
  minor/patch batch, each applied locally and verified before pushing.
- **DB**: `EXPLAIN QUERY PLAN` on a copy of the live database showed every hot query
  under about 1 ms and every filtered query using an index, so no index was added.
- **Dropped**: schedulable recording periods per stream.

## Stream sources: lessons

- **streamtheworld** numbered hosts (`<id>.live.streamtheworld.com/...`) are
  individual servers that can go down or be blocked (four mounts returned 503 on
  2026-12-14, and Radio538's URL died). Use the stable redirect endpoint
  `https://playerservices.streamtheworld.com/api/livestream-redirect/<MOUNT>`.
- **iHeart / revma**: Z100 New York's old `cloud.revma.ihrhls.com/zc1469?rj-org=...`
  is a stale redirect target (HTTP 502); the stable entry point is
  `https://stream.revma.ihrhls.com/zc1469`.
- **DASH (`.mpd`) cannot be recorded**: ffmpeg 5.1's DASH demuxer records ~15 s of
  catch-up segments and then loops on HTTP 404 at the live edge, and `-rw_timeout`
  does not apply. BBC Radio 1 works through the HLS variant of the same path
  (`.../hls/nonuk/pc_hd_abr_v2/aks/bbc_radio_one.m3u8`).

## The frontend login wall

Built 2026-12-15 on branch `user-login` and merged and pushed with the master switch
OFF. Decisions: frontend users are a separate concept from the admin (own tables,
cookie `als_user` and middleware); everything but the admin screen and the
login/callback/health/branding endpoints sits behind the wall, including `/audio/`
through nginx `auth_request`; sign-in by local account, Google or Microsoft;
allow-list with pending approval and allowed domains; secrets in `app_config`, never
in a backup. A security review led to requiring the `exp` claim in the OIDC id_token.
Setup and rollout: [AUTH-SETUP.md](AUTH-SETUP.md).

## 63-minute recording, trimmed to 60 (2026-12-21)
Decision: every hourly ffmpeg records `RECORD_MINUTES` (default 63) and the
peakfilegenerator job cuts the finished file back to `KEEP_MINUTES` (default 60).
Why: with `-t` ending exactly at the hour boundary, the next hour's ffmpeg always
started a few seconds late (probe, start-up), so each hour lost its first seconds,
and HLS sources that deliver back-filled media made m2o produce a `.part2`. The
3 minute overlap gives every hour a full 60 minutes of material to cut from.
Consequences: two ffmpeg per stream for ~3 minutes per hour (a `tails` map in the
recorder, a `rollover` cron at :00), a worker hour-closed guard, and a trim step
in phase 2. Alternatives rejected: a separate trim job phase (the duration would
be probed twice), re-encoding the cut (lossy and slow; only FLAC is re-encoded,
because it is lossless and stream copy keeps a stale header length), and padding
short hours (a gap stays a gap). `RECORD_MINUTES=60` is the rollback switch.
Existing recordings are not touched.

## Video logger (2026-12-21, released on main 2026-12-22)
The user asked for video loggers of HLS streams (Radio 2, NPO 3FM) in the same
application: audio version from the video's own track, one-click switch at the same
position, download, source format and original metadata kept, global or per-stream
retention. The work ran in phases on a local branch first (production deployed on push):
- Spike with the real 3FM stream: master playlist with four H.264 renditions and
  AAC; ffmpeg without `-map` picks 1080p. Capturing straight to `.mkv` keeps the
  source stream tags that `.ts` drops, so `.mkv` was first the capture and final container
  ([VIDEO-LOGGER-SPIKE.md](VIDEO-LOGGER-SPIKE.md)); superseded, see the MP4 section below.
- Data model and API: `kind`, derived audio stream, resolvers (`hls`, `npo`), probe,
  `/api/video/hour`, backup and lifecycle support, nginx `/video/`.
- Recorder: one ffmpeg, two outputs (video and audio companion), start backoff,
  part files aligned between both folders.
- Worker: `videofinalize` job (trim on keyframes, merge parts, `av_offset_ms`,
  audio repair), cleaner and reconcile passes over `./video`.
- Frontend: Kind and Source type in Settings (Source type was removed a day later), Audio/Video switch, video download.
- Decisions made without a user answer: an hour may be a few seconds longer or
  shorter because cuts are on keyframes (accepted by the user); `.mkv` instead of
  `.mp4` (later reversed); `av_offset_ms` measured on the audio stream of the final file.
- Isolated-stack tooling (`scripts/e2e-video*.{sh,mjs}`, `docker-compose.videotest.yml`).

## Video as MP4 (2026-12-22)
The user asked to record only MP4 and drop MKV, for phone playback. Decision, agreed
with the user: the recorder writes fragmented MP4 so a killed ffmpeg leaves a readable
file; the worker finalise pass outputs faststart MP4; MKV stays as a fallback when the
codecs cannot be muxed into MP4. Mixed `.mkv`/`.mp4` history is supported and existing
`.mkv` files are never converted. Measured price: MP4 loses stream-level custom tags
(`VARIANT_BITRATE`, audio `COMMENT`, video stream `title`, audio `ENCODER`/`DURATION`)
and 2-letter `language` codes; see the metadata trade-off in
[ARCHITECTURE.md](ARCHITECTURE.md). The clip export container (TODO 8b) became MP4.

## Delete a running stream, video default (2026-12-22)
- **Why the 409 existed.** The recorder never stopped an ffmpeg whose stream was
  removed, so deleting a recording stream would have left the process running to the
  end of the hour. The api refused instead of fixing that.
- **What replaced it.** The recorder got a 5 s reaper keyed on the `streams` row (the
  only channel between the two containers), a start guard against deleted streams and
  a fail-safe read. The api deletes rows first, then dirs, then sweeps once more after
  20 s. The worker re-checks the stream before it writes. Rename keeps its 409.
- **Rejected.** A new "enabled/deleted" DB column (a second state to keep consistent),
  the api waiting for the recorder (cross-container call, blocks the request), and
  deleting the files first (the recorder would recreate the dir).
- **Player default.** After Load a video stream opens in video when the hour is final,
  because audio first and a click was the complaint. Live and unfinished hours stay in
  audio. Only a Load click arms this, so the 30 s re-poll never pulls a user out of
  audio they are listening to.

## Type column, kind conversion, generic URL resolver (2026-12-22)
The user did not want a source-type distinction in the dashboard (NPO needed a
special type), wanted to turn a stream from audio into video and back without
delete and re-add, wanted video rows laid out like audio rows with a Type column,
and wanted the system to find the stream URL on a page itself, check whether a token
is really needed, and otherwise fetch a fresh URL every hour.
- **Type column and unified rows.** `Audio` / `Video + Audio`; the derived
  audio sub-row is gone from the Streams table (Health folds it into its parent).
- **Kind conversion.** A mutation in the inline editor. Audio to video is refused
  unless the Test probe finds video. Past hours stay untouched, the folder stays,
  the new kind starts at the next hour; `recordings.media_type` makes mixed history
  work in the player. Rejected: moving or re-encoding history, a second stream row
  per conversion.
- **One resolver instead of source types.** Chain: direct, NPO registry, playlist
  files, generic page scan; token test with a cached tokenless URL or a dynamic
  re-resolve at every attempt; `source_type` kept for old rows. Decisions from the
  research report: keep the Radio 538 direct URL, BBC audio only (no BBC video
  resolver), no headless browser, alert after 3 failures. The DASH message and the
  failing-source backoff chores were closed on the way.
- **SSRF guard.** The resolver fetches user-supplied pages, so it got a guard in api
  and recorder (DNS vetting, pinned connect, redirect re-check, caps), and
  `ALLOW_PRIVATE_SOURCE_HOSTS` so the isolated e2e can use local fixture servers.
- **Backoff and alert.** 1, 2, 5, 10 minute start backoff for audio and video and a
  Telegram `source_failing` alert after 3 failures plus a recovery message.
- **Verification state.** Unit suites and image builds passed; real-network
  checks (NPO 3FM, Radio 538, 538.nl, radio1.hu) and the isolated-stack run are
  reported in `.agents/tasks/streams-convert-resolver-2026-10-23/`. That
  directory is local to the development machine, not in git.

## First production week of video (2026-12-28)
- **Complete video hours disappeared.** After each attempt the recorder probes the file
  and removes it when it cannot be decoded. A finished hour (~1.1 GB) on HDD storage
  took ~24 s to probe, the limit was 5 s, and a timeout counted as "undecodable". The
  limit is now 120 s (`68c9ff2`). *Lesson: a check that deletes data must tell "bad"
  apart from "could not check"*; that part is still open in [TODO.md](TODO.md) (1b).
- **The login wall is on** in production, with Google and Microsoft.
- **The 63/60 recording solved StuBru's short hours and m2o's `.part2`**: both now give
  hours of 3600 s.

See [TODO.md](TODO.md) for what remains open after all of this.
