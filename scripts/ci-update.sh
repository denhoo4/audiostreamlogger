#!/usr/bin/env bash
# Tests scripts/update.sh for real: an install in a temporary directory follows a
# local git remote and a local image registry through a first install, a normal
# update, a deferred recorder and a broken version. Meant for CI, after
# `docker compose build`.
#
#   bash scripts/ci-update.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

SOURCE=$PWD
ROOT=$(mktemp -d)
REGISTRY_PORT=${REGISTRY_PORT:-15000}
export ASL_REGISTRY="localhost:$REGISTRY_PORT/asl"
PROJECT=asl-update-test
SERVICES="api worker frontend recorder"

# The images that `docker compose build` made, whatever the directory is called.
built() { docker compose config --format json | docker run --rm -i node:26-bookworm node -e "
    const c = JSON.parse(require('fs').readFileSync(0));
    console.log(c.services['$1'].image || c.name + '-$1')"; }

cleanup() {
    local status=$?
    if [ "$status" -ne 0 ]; then
        echo "--- failed, state of the install:"
        docker ps -a --filter "label=com.docker.compose.project=$PROJECT" || true
        cat "$ROOT"/install/.update/{target,good,failed} 2>/dev/null || true
    fi
    docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" | xargs -r docker rm -f >/dev/null || true
    docker network ls -q --filter "label=com.docker.compose.project=$PROJECT" | xargs -r docker network rm >/dev/null || true
    docker rm -f asl-update-registry >/dev/null 2>&1 || true
    docker run --rm -v "$ROOT:/r" node:26-bookworm sh -c 'rm -rf /r/*' || true
    exit "$status"
}
trap cleanup EXIT

fail() { echo "FAIL $*"; exit 1; }
ok() { echo "ok   $*"; }
id() { docker ps -q --no-trunc --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$1"; }
update() { (cd "$ROOT/install" && scripts/update.sh "$@"); }
short() { git -C "$ROOT/work" rev-parse HEAD | cut -c1-12; }

# publish [service dockerfile-line]: a new commit on main with its images. Only the
# named service gets a new image, like publish.yml does.
publish() {
    local s
    git -C "$ROOT/work" commit -q --allow-empty -m "version for the test"
    for s in $SERVICES; do
        if [ "${1:-}" = "$s" ]; then
            printf 'FROM %s/%s-base\n%s\n' "$ROOT_TAG" "$s" "$2" | docker build -q -t "$ASL_REGISTRY-$s:next" - >/dev/null
        fi
        docker tag "$ASL_REGISTRY-$s:next" "$ASL_REGISTRY-$s:sha-$(short)"
        docker push -q "$ASL_REGISTRY-$s:sha-$(short)" >/dev/null
    done
    git -C "$ROOT/work" push -q origin HEAD:main
}

# release <version> [commit]: like release.yml does.
release() {
    local s
    for s in $SERVICES; do
        docker tag "$ASL_REGISTRY-$s:next" "$ASL_REGISTRY-$s:$1"
        docker push -q "$ASL_REGISTRY-$s:$1" >/dev/null
    done
    git -C "$ROOT/work" tag "v$1" "${2:-HEAD}"
    git -C "$ROOT/work" push -q origin "v$1"
}

# rebuild <service> <dockerfile-line>: other images for the same commit, like the
# security updates of security.yml.
rebuild() {
    printf 'FROM %s/%s-base\n%s\n' "$ROOT_TAG" "$1" "$2" | docker build -q -t "$ASL_REGISTRY-$1:next" - >/dev/null
    docker tag "$ASL_REGISTRY-$1:next" "$ASL_REGISTRY-$1:sha-$(short)"
    docker push -q "$ASL_REGISTRY-$1:sha-$(short)" >/dev/null
}

docker run -d --name asl-update-registry -p "127.0.0.1:$REGISTRY_PORT:5000" registry:2 >/dev/null
ROOT_TAG=asl-update-test
for s in $SERVICES; do
    docker tag "$(built "$s")" "$ROOT_TAG/$s-base"
    docker tag "$ROOT_TAG/$s-base" "$ASL_REGISTRY-$s:next"
done

# A repo with only what an install needs: the files as they are here, committed or not.
git init -q --bare -b main "$ROOT/remote.git"
git init -q -b main "$ROOT/work"
mkdir "$ROOT/work/scripts"
cp docker-compose.yml docker-compose.images.yml .gitignore "$ROOT/work/"
cp scripts/update.sh "$ROOT/work/scripts/"
cd "$ROOT/work"
git config user.name test
git config user.email test@example.invalid
git add -A
git remote add origin "$ROOT/remote.git"
publish
cd "$SOURCE"

git clone -q "$ROOT/remote.git" "$ROOT/install"
# No window can open during this test, unless --now is given.
cat > "$ROOT/install/.env" <<ENV
COMPOSE_PROJECT_NAME=$PROJECT
PORT=19773
SESSION_SECRET=ci-update-secret
UPDATE_CHANNEL=main
RECORDER_UPDATE_HOUR=$(((10#$(date +%H) + 12) % 24))
UPDATE_TIMEOUT=60
ENV

update
for s in $SERVICES; do [ -n "$(id $s)" ] || fail "$s does not run after the first install"; done
curl -fsS -o /dev/null http://127.0.0.1:19773/api/app-config/public || fail "the api does not answer"
ok "first install"

api=$(id api) recorder=$(id recorder) worker=$(id worker)
publish
update
[ "$(id api) $(id recorder) $(id worker)" = "$api $recorder $worker" ] || fail "a version without new images replaced a container"
ok "nothing changed, nothing restarted"

publish api 'LABEL test=two'
update
[ "$(id api)" != "$api" ] || fail "the api was not updated"
[ "$(id recorder) $(id worker)" = "$recorder $worker" ] || fail "an api update touched another service"
ls "$ROOT"/install/data/backups/app-*.db >/dev/null || fail "no copy of the database"
ok "only the changed service was replaced, after a database copy"

api=$(id api) good=$(short)
publish api 'CMD ["node", "-e", "process.exit(1)"]'
if update; then fail "a broken version was reported as fine"; fi
curl -fsS --retry 10 --retry-all-errors --retry-delay 2 -o /dev/null http://127.0.0.1:19773/api/app-config/public || fail "the api does not answer after the rollback"
[ "$(git -C "$ROOT/install" rev-parse HEAD | cut -c1-12)" = "$good" ] || fail "the checkout is not back on the good version"
[ "$(id recorder)" = "$recorder" ] || fail "the rollback touched the recorder"
docker exec "$(id api)" node -e "
    const db = new (require('node:sqlite').DatabaseSync)('/usr/src/app/data/app.db');
    const rows = db.prepare(\"SELECT text FROM notifications WHERE kind = 'update'\").all();
    console.log(rows);
    process.exit(rows.length === 1 && rows[0].text.includes('ging fout (api)') ? 0 : 1)" 2>/dev/null \
    || fail "the rollback is not in the notification center"
api=$(id api)
update
[ "$(id api)" = "$api" ] || fail "the broken version was tried again"
ok "a broken version was rolled back and is not tried again"

api=$(id api)
publish api 'LABEL test=security'
update
[ "$(id api)" != "$api" ] || fail "the api was not updated after a fix"
api=$(id api)
rebuild api 'LABEL test=security-two'
update
[ "$(id api)" = "$api" ] || fail "looked for rebuilt images within the hour"
rm "$ROOT/install/.update/looked"
update
[ "$(id api)" != "$api" ] || fail "rebuilt images of the same commit were not installed"
[ "$(id recorder)" = "$recorder" ] || fail "rebuilding the api touched the recorder"
ok "rebuilt images of the same commit are installed"
rebuild api 'CMD ["node", "-e", "process.exit(1)"]'
rm "$ROOT/install/.update/looked"
if update; then fail "broken rebuilt images were reported as fine"; fi
curl -fsS --retry 10 --retry-all-errors --retry-delay 2 -o /dev/null http://127.0.0.1:19773/api/app-config/public || fail "the api does not answer after the rollback"
api=$(id api)
update
rm "$ROOT/install/.update/looked"
update
[ "$(id api)" = "$api" ] || fail "the broken rebuilt images were tried again"
ok "broken rebuilt images were rolled back and are not tried again"

publish api 'LABEL test=three'
publish recorder 'LABEL test=four'
update
[ "$(id api)" != "$api" ] || fail "the api was not updated after a fix"
[ "$(id recorder)" = "$recorder" ] || fail "the recorder was replaced outside its window"
ok "the recorder waits for its window"
update --now
[ "$(id recorder)" != "$recorder" ] || fail "--now did not replace the recorder"
ok "--now replaces the recorder"

# The handover, with a moment close by instead of the start of the next hour.
export HANDOVER_TEST_SECONDS=45
recorder=$(id recorder)
publish recorder 'LABEL test=handover'
update
[ "$(id recorder | wc -l)" = 1 ] || fail "there is not exactly one recorder after the handover"
[ "$(id recorder)" != "$recorder" ] || fail "the handover did not replace the recorder"
ok "a new recorder took over from the running one"
recorder=$(id recorder)
publish recorder 'CMD ["node", "-e", "process.exit(1)"]'
if update; then fail "a recorder that does not start was reported as fine"; fi
[ "$(id recorder)" = "$recorder" ] || fail "a recorder that does not start replaced the running one"
[ "$(docker inspect -f '{{.RestartCount}}' "$recorder")" = 0 ] || fail "the running recorder was restarted"
ok "the running recorder stays when the new one does not start"
publish recorder 'LABEL test=interrupted'
(cd "$ROOT/install" && exec scripts/update.sh) & pid=$!
for _ in $(seq 30); do [ "$(id recorder | wc -l)" = 2 ] && break; sleep 1; done
[ "$(id recorder | wc -l)" = 2 ] || fail "the new recorder does not run next to the old one"
kill -9 "$pid"; wait "$pid" 2>/dev/null || true
rmdir "$ROOT/install/.update/lock"
update
[ "$(id recorder | wc -l)" = 1 ] || fail "an interrupted handover left two recorders"
[ "$(id recorder)" != "$recorder" ] || fail "the update after an interrupted handover did not finish"
ok "an interrupted handover is cleaned up"
unset HANDOVER_TEST_SECONDS

all() { id api; id recorder; id worker; id frontend; }
before=$(all)
(cd "$ROOT/install" && docker compose up -d --remove-orphans 2>/dev/null)
[ "$(all)" = "$before" ] || fail "a plain docker compose up -d replaced a container"
ok "a plain docker compose up -d keeps the same version"

jobs() { docker exec "$(id api)" node -e "
    const db = new (require('node:sqlite').DatabaseSync)('/usr/src/app/data/app.db');
    db.exec('PRAGMA busy_timeout = 10000');
    db.exec(process.argv[1])" "$1" 2>/dev/null; }
worker=$(id worker)
jobs "INSERT INTO jobs (type, trigger_source, status) VALUES ('cleaner', 'manual', 'running')"
publish worker 'LABEL test=busy'
WORKER_WAIT=3 update
[ "$(id worker)" = "$worker" ] || fail "the worker was replaced during a job"
(sleep 8; jobs "UPDATE jobs SET status = 'done' WHERE status = 'running'") &
WORKER_WAIT=60 update
[ "$(id worker)" != "$worker" ] || fail "the worker was not replaced after the job"
wait
ok "the worker waits for its job"

# The same install, now following releases.
sed -i 's/^UPDATE_CHANNEL=.*/UPDATE_CHANNEL=release/' "$ROOT/install/.env"
before=$(all)
update
[ "$(all)" = "$before" ] || fail "something was replaced while there is no release"
release 1.9.0 HEAD~1
update
[ "$(all)" = "$before" ] || fail "a release that is older than the running version was installed"
publish api 'LABEL test=five'
release 1.10.0-beta.1
update
[ "$(all)" = "$before" ] || fail "a beta was installed on the stable channel"
sed -i 's/^UPDATE_CHANNEL=.*/UPDATE_CHANNEL=beta/' "$ROOT/install/.env"
update
[ "$(git -C "$ROOT/install" describe --tags)" = v1.10.0-beta.1 ] || fail "the beta was not installed on the beta channel"
ok "only the beta channel gets a beta"

before=$(all)
sed -i 's/^UPDATE_CHANNEL=.*/UPDATE_CHANNEL=release/' "$ROOT/install/.env"
publish api 'LABEL test=six'
release 1.10.0
update
[ "$(git -C "$ROOT/install" describe --tags)" = v1.10.0 ] || fail "the new release was not installed"
[ "$(all)" != "$before" ] || fail "the api of the new release does not run"
ok "follows releases, and never goes back to an older one"

api=$(id api)
rebuild api 'LABEL test=seven'
rm "$ROOT/install/.update/looked"
update
[ "$(id api)" = "$api" ] || fail "rebuilt images were installed before they were released"
release 1.10.1
update
[ "$(id api)" != "$api" ] || fail "a release of the same commit with rebuilt images was not installed"
ok "a stable install gets rebuilt images only with a new version"
