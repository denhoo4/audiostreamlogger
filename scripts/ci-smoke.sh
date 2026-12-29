#!/usr/bin/env bash
# Starts the whole stack on an empty database, checks that every service becomes
# healthy and that the web UI, the api and the login wall answer, then removes it.
# Meant for CI, after `docker compose build`.
#
#   bash scripts/ci-smoke.sh
#
# Runs in its own compose project, on its own port and in a temporary directory,
# so it never touches a stack or recordings that are already on the machine.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

export PORT="${SMOKE_PORT:-19763}"
ROOT="$(mktemp -d)"
BASE="http://127.0.0.1:$PORT"
mkdir -p "$ROOT"/{audio,video,data}

# Same images as `docker compose build` made, but with throwaway volumes.
cat > "$ROOT/smoke.yml" <<YML
x-volumes: &volumes
  - $ROOT/audio:/usr/src/app/audio
  - $ROOT/video:/usr/src/app/video
  - $ROOT/data:/usr/src/app/data
services:
  recorder: {volumes: *volumes}
  worker: {volumes: *volumes}
  api: {volumes: *volumes}
  frontend:
    volumes:
      - $ROOT/audio:/usr/src/app/audio:ro
      - $ROOT/video:/usr/src/app/video:ro
YML
compose() { docker compose -p asl-smoke --env-file /dev/null -f docker-compose.yml -f "$ROOT/smoke.yml" "$@"; }

cleanup() {
    local status=$?
    if [ "$status" -ne 0 ]; then
        echo "--- smoke test failed, service state and logs:"
        compose ps -a || true
        compose logs --no-color --tail=100 || true
    fi
    compose down --remove-orphans >/dev/null 2>&1 || true
    # The containers write as root, so the files may not be ours to remove.
    rm -rf "$ROOT" 2>/dev/null || true
    exit "$status"
}
trap cleanup EXIT

# expect <status> <what> <curl args...>
expect() {
    local want=$1 what=$2 got
    shift 2
    got=$(curl -sS -o /dev/null -w '%{http_code}' "$@")
    [ "$got" = "$want" ] || { echo "FAIL $what: expected $want, got $got"; exit 1; }
    echo "ok   $what ($got)"
}

compose up -d --build --wait --wait-timeout 240
echo "ok   all services healthy"

expect 200 "web UI" "$BASE/"
expect 200 "public api config" "$BASE/api/app-config/public"
expect 401 "streams need a login" "$BASE/api/streams"
expect 200 "admin login on a new database" -c "$ROOT/cookies" -H 'Content-Type: application/json' \
    -d '{"username":"admin","password":"admin"}' "$BASE/auth/login"
expect 403 "nothing else with the default password" -b "$ROOT/cookies" "$BASE/api/streams"
expect 200 "choose a password" -b "$ROOT/cookies" -H 'Content-Type: application/json' \
    -d '{"currentPassword":"admin","newPassword":"ci-smoke-password"}' "$BASE/auth/change-password"
expect 200 "streams after that" -b "$ROOT/cookies" "$BASE/api/streams"
compose up -d --wait --force-recreate --no-deps api
expect 200 "still signed in with a new api container" --retry 5 -b "$ROOT/cookies" "$BASE/api/streams"

# A crash loop can look healthy for a moment, so nothing may have restarted.
for id in $(compose ps -q); do
    restarts=$(docker inspect -f '{{.RestartCount}}' "$id")
    [ "$restarts" = 0 ] || { echo "FAIL $(docker inspect -f '{{.Name}}' "$id") restarted $restarts times"; exit 1; }
done
echo "ok   no service restarted"
