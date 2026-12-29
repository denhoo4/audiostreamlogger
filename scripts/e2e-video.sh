#!/usr/bin/env bash
# Isolated end-to-end run of the video logger. TEST ONLY.
#
#   bash scripts/e2e-video.sh [--reset] [--keep] [--no-browser] [--fallback-url URL]
#
# What it does (see docs/TESTING.md, "Isolated video stack"):
#   1. docker ps pre-check, records the ids of the audiostreamlogger-* images.
#   2. Creates /tmp/asl-videotest/{audio,video,data} and a throwaway .env.
#   3. Starts the stack with the compose project name asl-videotest, frontend on
#      127.0.0.1 in 19703..19799.
#   4. Runs scripts/e2e-video-checks.mjs (API, ffprobe, nginx) and, unless
#      --no-browser, scripts/e2e-video-browser.mjs.
#   5. ALWAYS tears down (trap): compose down -v for asl-videotest only, removes
#      /tmp/asl-videotest and compares the audiostreamlogger-* image ids.
#
# Flags:
#   --reset          allow a non-empty /tmp/asl-videotest (it is deleted first)
#   --keep           keep /tmp/asl-videotest after teardown (containers still go)
#   --no-browser     skip the Playwright step
#   --fallback-url   HLS URL for the local fallback stream (used when 3FM is
#                    unreachable), e.g. http://host.docker.internal:8099/live.m3u8
# Environment:
#   VIDEOTEST_PROJECT / VIDEOTEST_ROOT  compose project and data root of this run
#                    (default asl-videotest, /tmp/asl-videotest); both must start with
#                    asl-videotest, e.g. asl-videotest-mp4 and /tmp/asl-videotest-mp4
#   VIDEO_TEST_SECS  length of each test recording in seconds (default 180)
#   KEEP_MINUTES     worker trim target in minutes (default 1)
#   EVIDENCE_DIR     where results and screenshots go
#                    (default .agents/tasks/video-logger-2026-10-23)
#
# Safety: this script never touches ./audio, ./video, ./data or .env of the
# checkout, never runs compose without -p asl-videotest, never pushes anything.
set -euo pipefail

ROOT="${VIDEOTEST_ROOT:-/tmp/asl-videotest}"
PROJECT="${VIDEOTEST_PROJECT:-asl-videotest}"
export VIDEOTEST_ROOT="$ROOT"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EVIDENCE_DIR="${EVIDENCE_DIR:-$REPO/.agents/tasks/video-logger-2026-10-23}"
RESET=0
KEEP=0
BROWSER=1
FALLBACK_URL=""
while [ $# -gt 0 ]; do
    case "$1" in
        --reset) RESET=1 ;;
        --keep) KEEP=1 ;;
        --no-browser) BROWSER=0 ;;
        --fallback-url) FALLBACK_URL="${2:?--fallback-url needs a value}"; shift ;;
        -h|--help) sed -n '2,34p' "$0"; exit 0 ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
    shift
done

say() { echo "== $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# Delete only /tmp/asl-videotest or /tmp/asl-videotest-<name>, never anything else.
safe_rm_root() {
    [[ "$ROOT" =~ ^/tmp/asl-videotest(-[a-z0-9]+)*$ ]] || fail "refusing to delete $ROOT"
    # Container-written files are owned by root: remove them with a throwaway container
    # that only mounts /tmp/asl-videotest, then remove what is left.
    docker run --rm -v "$ROOT:/t" --entrypoint sh jrottenberg/ffmpeg:5.1-alpine \
        -c 'find /t -mindepth 1 -delete' >/dev/null 2>&1 || true
    rm -rf -- "$ROOT"
}

COMPOSE=(docker compose -p "$PROJECT" --env-file "$ROOT/.env"
    -f "$REPO/docker-compose.yml" -f "$REPO/docker-compose.videotest.yml")
image_ids() { docker images 'audiostreamlogger-*' --format '{{.Repository}}:{{.Tag}} {{.ID}}' | sort; }

[[ "$PROJECT" =~ ^asl-videotest(-[a-z0-9]+)*$ ]] || fail "VIDEOTEST_PROJECT must look like asl-videotest[-name]"
say "pre-check: docker ps"
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}'
if docker ps -a --format '{{.Names}}' | grep -q "^${PROJECT}"; then
    fail "containers named ${PROJECT}* already exist; remove them with: docker compose -p $PROJECT down -v"
fi
IMAGES_BEFORE="$(image_ids)"
echo "audiostreamlogger-* images before:"; echo "${IMAGES_BEFORE:-<none>}"

say "test directories under $ROOT"
if [ -e "$ROOT" ] && [ -n "$(ls -A "$ROOT" 2>/dev/null)" ]; then
    if [ "$RESET" = "1" ]; then
        safe_rm_root
    else
        fail "$ROOT is not empty; use --reset to delete it first"
    fi
fi
mkdir -p "$ROOT/audio" "$ROOT/video" "$ROOT/data"
say "seed a pre-change (848aeb5) database for the migration proof"
node "$REPO/scripts/e2e-seed-old-db.mjs" "$ROOT"
chmod -R a+rwX "$ROOT/data"

say "pick a free port in 19703..19799"
PORT=""
for p in $(seq 19703 19799); do
    if ! ss -ltn "( sport = :$p )" | grep -q ":$p"; then PORT="$p"; break; fi
done
[ -n "$PORT" ] || fail "no free port in 19703..19799"
echo "port $PORT"

SECRET="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
cat > "$ROOT/.env" <<ENV
PORT=$PORT
SESSION_SECRET=$SECRET
COOKIE_SECURE=false
RECORD_MINUTES=63
KEEP_MINUTES=${KEEP_MINUTES:-1}
VIDEO_TEST_SECS=${VIDEO_TEST_SECS:-180}
ENV
chmod 600 "$ROOT/.env"

RESULT=1
teardown() {
    set +e
    say "teardown"
    "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1
    if [ "$KEEP" = "1" ]; then
        echo "keeping $ROOT (--keep)"
    else
        safe_rm_root
    fi
    leftovers="$(docker ps -a --filter "name=${PROJECT}" --format '{{.Names}}')"
    if [ -n "$leftovers" ]; then echo "WARN: leftover containers: $leftovers" >&2; RESULT=1; fi
    after="$(image_ids)"
    if [ "$after" = "$IMAGES_BEFORE" ]; then
        echo "audiostreamlogger-* image ids unchanged"
    else
        echo "WARN: audiostreamlogger-* image ids CHANGED" >&2
        diff <(echo "$IMAGES_BEFORE") <(echo "$after") >&2
        RESULT=1
    fi
    exit "$RESULT"
}
trap teardown EXIT

say "start the stack (project $PROJECT)"
"${COMPOSE[@]}" up -d --build --wait

export BASE="http://127.0.0.1:$PORT"
export ASL_ROOT="$ROOT"
export ASL_PROJECT="$PROJECT"
export ASL_COMPOSE_FILES="$REPO/docker-compose.yml:$REPO/docker-compose.videotest.yml"
export ASL_ENV_FILE="$ROOT/.env"
export ASL_FALLBACK_URL="$FALLBACK_URL"
export ASL_EVIDENCE_DIR="$EVIDENCE_DIR"
export ASL_ADMIN_USER="${ADMIN_USER:-admin}"
export ASL_ADMIN_PASSWORD="${ADMIN_PASSWORD:-test-admin-password}"
mkdir -p "$EVIDENCE_DIR/screens"

say "API, ffprobe and nginx checks"
node "$REPO/scripts/e2e-video-checks.mjs" | tee "$EVIDENCE_DIR/e2e-checks.log"

if [ "$BROWSER" = "1" ]; then
    say "browser checks"
    PW="$ROOT/pw"
    if [ ! -d "$PW/node_modules/playwright-core" ]; then
        mkdir -p "$PW"
        (cd "$PW" && npm init -y >/dev/null && npm i playwright-core >/dev/null)
    fi
    NODE_PATH="$PW/node_modules" node "$REPO/scripts/e2e-video-browser.mjs" | tee "$EVIDENCE_DIR/e2e-browser.log"
fi
say "existing audio regression"
node "$REPO/scripts/e2e-video-checks.mjs" --audio-regression | tee "$EVIDENCE_DIR/e2e-audio-regression.log"
RESULT=0
echo "E2E DONE"
