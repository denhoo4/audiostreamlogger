#!/usr/bin/env bash
# Isolated end-to-end run of the MP4 video change. TEST ONLY.
#
#   bash scripts/e2e-video-mp4.sh [--reset]
#
# Compose project asl-videotest-mp4 on /tmp/asl-videotest-mp4 mounts, fresh DB volume,
# throwaway .env, frontend on 127.0.0.1 in 19703..19799 (first free port; never 9703).
# Runs scripts/e2e-video-mp4.mjs (local HLS incl. a discontinuity, SIGKILL of ffmpeg,
# finalise, HEVC and MKV fallback, mixed history, real 3FM and Radio 538, metadata)
# and always tears down ONLY its own project, directory and images (trap).
# Environment: EVIDENCE_DIR (default: <repo>/.agents/tasks/video-mp4-2026-10-23/evidence)
# Never touches ./audio, ./video, ./data or .env of the checkout, never pushes.
set -euo pipefail
ROOT="/tmp/asl-videotest-mp4"
PROJECT="asl-videotest-mp4"
export VIDEOTEST_ROOT="$ROOT"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EVIDENCE_DIR="${EVIDENCE_DIR:-$REPO/.agents/tasks/video-mp4-2026-10-23/evidence}"
RESET=0
[ "${1:-}" = "--reset" ] && RESET=1
say() { echo "== $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
COMPOSE=(docker compose -p "$PROJECT" --env-file "$ROOT/.env"
    -f "$REPO/docker-compose.yml" -f "$REPO/docker-compose.videotest.yml")
image_ids() { docker images 'audiostreamlogger-*' --format '{{.Repository}}:{{.Tag}} {{.ID}}' | sort; }
rm_root() {
    docker run --rm -v "$ROOT:/t" --entrypoint sh "${PROJECT}-worker" -c 'find /t -mindepth 1 -delete' >/dev/null 2>&1 || true
    rm -rf -- "$ROOT"
}
say "pre-check: docker ps"
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}'
if docker ps -a --format '{{.Names}}' | grep -q "^${PROJECT}"; then fail "containers named ${PROJECT}* exist"; fi
IMAGES_BEFORE="$(image_ids)"
if [ -e "$ROOT" ] && [ -n "$(ls -A "$ROOT" 2>/dev/null)" ]; then
    [ "$RESET" = "1" ] && rm_root || fail "$ROOT is not empty; use --reset"
fi
mkdir -p "$ROOT/audio" "$ROOT/video" "$ROOT/data" "$ROOT/hls"
chmod -R a+rwX "$ROOT"
PORT=""
for p in $(seq 19703 19799); do
    if ! ss -ltn "( sport = :$p )" | grep -q ":$p"; then PORT="$p"; break; fi
done
[ -n "$PORT" ] || fail "no free port"
echo "frontend port $PORT"
SECRET="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
cat > "$ROOT/.env" <<ENV
PORT=$PORT
SESSION_SECRET=$SECRET
COOKIE_SECURE=false
RECORD_MINUTES=63
KEEP_MINUTES=3
VIDEO_TEST_SECS=180
ENV
chmod 600 "$ROOT/.env"
RESULT=1
teardown() {
    set +e
    if [ "${E2E_KEEP:-0}" = "1" ]; then echo "E2E_KEEP=1: stack left running (project $PROJECT, root $ROOT); remove with: docker compose -p $PROJECT down -v"; exit "$RESULT"; fi
    say "teardown"
    docker rm -f $(docker ps -aq --filter "name=${PROJECT}-prod") >/dev/null 2>&1
    "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1
    rm_root
    docker rmi $(docker images --format '{{.Repository}}:{{.Tag}}' | grep "^${PROJECT}-") >/dev/null 2>&1
    echo "leftover containers: $(docker ps -a --filter "name=${PROJECT}" --format '{{.Names}}')"
    echo "leftover images: $(docker images --format '{{.Repository}}' | grep "^${PROJECT}" | tr '\n' ' ')"
    echo "leftover volumes: $(docker volume ls --format '{{.Name}}' | grep "^${PROJECT}" | tr '\n' ' ')"
    if [ "$(image_ids)" = "$IMAGES_BEFORE" ]; then echo "audiostreamlogger-* image ids unchanged"; else echo "WARN: audiostreamlogger-* image ids CHANGED" >&2; RESULT=1; fi
    exit "$RESULT"
}
trap teardown EXIT
say "start the stack (project $PROJECT)"
"${COMPOSE[@]}" up -d --build --wait
export BASE="http://127.0.0.1:$PORT" ASL_ROOT="$ROOT" ASL_PROJECT="$PROJECT"
export ASL_COMPOSE_FILES="$REPO/docker-compose.yml:$REPO/docker-compose.videotest.yml"
export ASL_ENV_FILE="$ROOT/.env" ASL_EVIDENCE_DIR="$EVIDENCE_DIR" ASL_REPO="$REPO"
export ASL_ADMIN_USER="${ADMIN_USER:-admin}" ASL_ADMIN_PASSWORD="${ADMIN_PASSWORD:-test-admin-password}"
mkdir -p "$EVIDENCE_DIR/screens-mp4"
PW="$ROOT/pw"
mkdir -p "$PW" && (cd "$PW" && npm init -y >/dev/null && npm i playwright-core >/dev/null)
export NODE_PATH="$PW/node_modules"
set +e
node "$REPO/scripts/e2e-video-mp4.mjs" 2>&1 | tee "$EVIDENCE_DIR/e2e-mp4-run.log"
RC="${PIPESTATUS[0]}"
set -e
if [ "$RC" = "0" ]; then RESULT=0; fi
echo "E2E DONE (script exit $RC)"
