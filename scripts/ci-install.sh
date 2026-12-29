#!/usr/bin/env bash
# Installs published images the way a new user does: with only docker-compose.yml, in
# an empty directory. With a second argument it installs that release first, and then
# upgrades it.
#
#   scripts/ci-install.sh <image tag> [<previous release, for example 1.2.0>]
#
# In CI, `docker compose build` makes the images with the tag `latest`.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

NEW=${1:?usage: ci-install.sh <image tag> [<previous release>]}
OLD=${2:-}
ROOT=$(mktemp -d)
export COMPOSE_PROJECT_NAME=asl-install-test PORT=19783
BASE="http://127.0.0.1:$PORT"

cleanup() {
    local status=$?
    if [ "$status" -ne 0 ]; then
        docker compose ps -a || true
        docker compose logs --no-color --tail=100 || true
    fi
    docker compose down --remove-orphans >/dev/null 2>&1 || true
    docker run --rm -v "$ROOT:/r" node:26-bookworm sh -c 'rm -rf /r/*' || true
    exit "$status"
}

# start <tag>: like `docker compose up -d` of a user, with a fixed version.
start() {
    export ASL_VERSION=$1
    docker compose up -d --wait --wait-timeout 240
}
# request <expected status> <what> <curl args...>
request() {
    local want=$1 what=$2 got
    shift 2
    got=$(curl -sS --retry 5 -o body -w '%{http_code}' -b cookies -c cookies -H 'Content-Type: application/json' "$@")
    [ "$got" = "$want" ] || { echo "FAIL $what: expected $want, got $got: $(head -c 300 body)"; exit 1; }
    echo "ok   $what"
}

cp docker-compose.yml "$ROOT/new.yml"
if [ -n "$OLD" ]; then git show "v$OLD:docker-compose.yml" > "$ROOT/docker-compose.yml"; else cp docker-compose.yml "$ROOT/"; fi
cd "$ROOT"
trap cleanup EXIT

start "${OLD:-$NEW}"
echo "ok   ${OLD:-$NEW} installed"
request 200 "first login" -d '{"username":"admin","password":"admin"}' "$BASE/auth/login"
request 200 "choose a password" -d '{"currentPassword":"admin","newPassword":"ci-install-password"}' "$BASE/auth/change-password"
request 201 "add a stream" "$BASE/api/streams" \
    -d '{"country":"NL","name":"Test","folder":"test","url":"https://radio.invalid/live.mp3","codec":"mp3","bitrate_kbps":128}'

if [ -n "$OLD" ]; then
    mv new.yml docker-compose.yml
    start "$NEW"
    echo "ok   upgraded to $NEW"
fi
request 200 "web UI" "$BASE/"
request 200 "still signed in" "$BASE/api/streams"
grep -q '"folder":"test"' body || { echo "FAIL the stream is gone"; exit 1; }
echo "ok   the stream is there"

for id in $(docker compose ps -q); do
    [ "$(docker inspect -f '{{.RestartCount}}' "$id")" = 0 ] || { echo "FAIL $(docker inspect -f '{{.Name}}' "$id") restarted"; exit 1; }
done
echo "ok   no service restarted"
