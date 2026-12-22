#!/usr/bin/env bash
# Isolated proof that the cleaner removes expired VIDEO files. TEST ONLY.
#
#   bash scripts/e2e-cleaner-video.sh [--keep]
#
# Starts compose project asl-videotest-clean (api, worker, frontend; no recorder)
# on its own /tmp/asl-videotest-clean mounts, a fresh DB volume and a throwaway
# .env, then runs scripts/e2e-cleaner-video.mjs: it plants expired and fresh
# video/companion files with old mtimes, runs the cleaner through the admin
# API ("Run now") and checks files and recordings rows. Tears down ONLY its own
# project and directory. Never touches ./audio, ./video, ./data, the project
# 'audiostreamlogger' or its images. Never pushes.
# Environment: EVIDENCE_FILE (default: <repo>/.agents/tasks/cleaner-video-proof.md)
set -euo pipefail
ROOT="/tmp/asl-videotest-clean"
PROJECT="asl-videotest-clean"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1
say() { echo "== $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
image_ids() { docker images 'audiostreamlogger-*' --format '{{.Repository}}:{{.Tag}} {{.ID}}' | sort; }
say "pre-check: docker ps"
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}'
docker ps -a --format '{{.Names}}' | grep -q "^${PROJECT}" && fail "containers named ${PROJECT}* exist"
[ -e "$ROOT" ] && fail "$ROOT exists; remove it first (only if it is yours)"
IMAGES_BEFORE="$(image_ids)"
mkdir -p "$ROOT/audio" "$ROOT/video" "$ROOT/data"
chmod -R a+rwX "$ROOT"
# Port: first free one in 19800..19899 (the other isolated stacks use 19703..19799).
PORT=""
for p in $(seq 19800 19899); do
    if ! ss -ltn "( sport = :$p )" | grep -q ":$p"; then PORT="$p"; break; fi
done
[ -n "$PORT" ] || fail "no free port"
SECRET="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
cat > "$ROOT/.env" <<ENV
PORT=$PORT
SESSION_SECRET=$SECRET
COOKIE_SECURE=false
RECORD_MINUTES=63
KEEP_MINUTES=1
ENV
chmod 600 "$ROOT/.env"
# Same override pattern as docker-compose.videotest.yml, with this project's paths.
sed -e "s#\${VIDEOTEST_ROOT:-/tmp/asl-videotest}/#/tmp/asl-videotest-clean/#g" "$REPO/docker-compose.videotest.yml" > "$ROOT/override.yml"
grep -q "asl-videotest}/" "$ROOT/override.yml" && fail "override still points at asl-videotest"
COMPOSE=(docker compose -p "$PROJECT" --env-file "$ROOT/.env" -f "$REPO/docker-compose.yml" -f "$ROOT/override.yml")
RESULT=1
teardown() {
    set +e
    say "teardown (project $PROJECT only)"
    "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1
    if [ "$KEEP" = "1" ]; then echo "keeping $ROOT"; else
        docker run --rm -v "$ROOT:/t" --entrypoint sh "${PROJECT}-worker" -c 'find /t -mindepth 1 -delete' >/dev/null 2>&1
        rm -rf -- "$ROOT"
    fi
    docker image rm "${PROJECT}-api" "${PROJECT}-worker" "${PROJECT}-frontend" "${PROJECT}-recorder" >/dev/null 2>&1
    [ -z "$(docker ps -a --filter "name=${PROJECT}" --format '{{.Names}}')" ] && echo "no leftover containers" || { echo "WARN: leftovers" >&2; RESULT=1; }
    [ "$(image_ids)" = "$IMAGES_BEFORE" ] && echo "audiostreamlogger-* image ids unchanged" || { echo "WARN: image ids changed" >&2; RESULT=1; }
    exit "$RESULT"
}
trap teardown EXIT
say "start api, worker, frontend (no recorder)"
"${COMPOSE[@]}" up -d --build --wait api worker frontend
export BASE="http://127.0.0.1:$PORT" ASL_ROOT="$ROOT" ASL_PROJECT="$PROJECT" ASL_ENV_FILE="$ROOT/.env"
export ASL_COMPOSE_FILES="$REPO/docker-compose.yml:$ROOT/override.yml"
export ASL_EVIDENCE_FILE="${EVIDENCE_FILE:-$REPO/.agents/tasks/cleaner-video-proof.md}"
mkdir -p "$(dirname "$ASL_EVIDENCE_FILE")"
node "$REPO/scripts/e2e-cleaner-video.mjs"
RESULT=0
echo "E2E CLEANER DONE"
