#!/usr/bin/env bash
# Development stack and tests. Needs only Docker and curl.
#
#   scripts/dev.sh up               build and start the stack, with two test streams
#   scripts/dev.sh logs [service]   follow the logs
#   scripts/dev.sh down             stop it, keep its recordings and database
#   scripts/dev.sh reset            stop it and delete its recordings and database
#   scripts/dev.sh test [service]   run the tests: api, worker, recorder, frontend or all
#
# The stack runs beside a real install: own compose project, own port, own data in
# ./.dev. To run a second one (another checkout), give it its own name and port:
#
#   DEV_PROJECT=asl-dev2 DEV_PORT=9714 scripts/dev.sh up
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

PROJECT="${DEV_PROJECT:-asl-dev}"
export PORT="${DEV_PORT:-9713}"
BASE="http://127.0.0.1:$PORT"
NODE_IMAGE=node:26-bookworm

mkdir -p .dev/audio .dev/video .dev/data
# An own env file, so a real .env in this directory is never read.
[ -f .dev/env ] || echo 'SESSION_SECRET=local-development-only' > .dev/env

compose() { docker compose -p "$PROJECT" --env-file .dev/env -f docker-compose.yml -f docker-compose.dev.yml "$@"; }

usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; }

add_stream() {
    local code
    code=$(curl -sS -o /dev/null -w '%{http_code}' -b .dev/cookies -H 'Content-Type: application/json' \
        -d "{\"country\":\"NL\",\"name\":\"$1\",\"folder\":\"$2\",\"url\":\"$3\",\"codec\":\"mp3\",\"bitrate_kbps\":128}" \
        "$BASE/api/streams")
    [ "$code" = 201 ] || { echo "Could not add test stream $1 (HTTP $code)" >&2; return 1; }
}

# Only on a database that this script has not filled before.
seed_streams() {
    [ ! -f .dev/data/.seeded ] || return 0
    curl -fsS -o /dev/null -c .dev/cookies -H 'Content-Type: application/json' \
        -d '{"username":"admin","password":"developer"}' "$BASE/auth/login"
    add_stream "NPO 3FM" npo-3fm "https://www.npo3fm.nl/live"
    add_stream "Radio 538" radio-538 "https://playerservices.streamtheworld.com/api/livestream-redirect/RADIO538.mp3"
    rm -f .dev/cookies
    touch .dev/data/.seeded
}

# in_node <service> <command>: runs it in a clean Node container, on a copy of the
# code, so no node_modules or build output ends up in the checkout. Some tests
# read other files of the repo, hence the copy of more than one service.
in_node() {
    docker run --rm -v "$PWD:/repo:ro" -e TZ=UTC -e SESSION_SECRET=test "$NODE_IMAGE" sh -c "
        set -e
        mkdir /work && cd /repo
        tar -c --exclude=node_modules --exclude=dist src scripts Dockerfile.* | tar -x -C /work
        cd /work/src/$1
        npm ci --no-audit --no-fund
        $2"
}

run_tests() {
    case "$1" in
        # The worker tests need ffmpeg and audiowaveform, which its image has.
        worker)
            compose build worker
            compose run --rm --no-deps -T -e TZ=UTC worker npm test ;;
        api | recorder) in_node "$1" 'npm test' ;;
        frontend) in_node frontend 'npm run build && npm test -- --run' ;;
        *) usage >&2; exit 2 ;;
    esac
}

case "${1:-}" in
    up)
        compose up -d --build --wait --wait-timeout 300
        seed_streams
        echo "Running at $BASE (admin screen: $BASE/settings, admin / developer)" ;;
    logs) shift; compose logs -f --tail=100 "$@" ;;
    down) compose down --remove-orphans ;;
    reset)
        compose down --remove-orphans
        # The containers write as root, so let a container delete the files.
        docker run --rm -v "$PWD/.dev:/dev-data" "$NODE_IMAGE" \
            sh -c 'rm -rf /dev-data/audio /dev-data/video /dev-data/data'
        echo "Recordings and database of $PROJECT deleted." ;;
    test)
        if [ "${2:-all}" = all ]; then
            for s in api worker recorder frontend; do echo "== $s"; run_tests "$s"; done
        else
            run_tests "$2"
        fi ;;
    *) usage; [ -z "${1:-}" ] || exit 2 ;;
esac
