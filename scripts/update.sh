#!/usr/bin/env bash
# Keeps an install up to date with the published images, without cutting recordings
# when that is not needed. Run it every five minutes from cron:
#
#   */5 * * * * /path/to/audiostreamlogger/scripts/update.sh >> /path/to/audiostreamlogger/.update/log 2>&1
#
#   scripts/update.sh            update what may be updated now
#   scripts/update.sh --now      the same, but do not wait for the recorder window or the worker
#   scripts/update.sh --check    only say what would change
#
# What it does:
#   1. Looks for a new version in the channel of this install. On "edge" also, once an
#      hour, for images of the same commit that were built again with security updates.
#   2. Copies the database to data/backups (the last five are kept).
#   3. Replaces only the services that changed: api, worker, frontend, recorder.
#      The worker waits for a moment between two jobs. The recorder waits for the start of
#      an hour: the new one starts that hour while the old one finishes the previous hour,
#      so no recording is cut. When the running recorder is too old for that, it is replaced
#      a few minutes after the hour, which costs every stream some seconds.
#   4. Checks that each service is healthy, and that recordings are written again.
#   5. If not, puts the last good version back and skips the bad one. The database
#      is not put back; the copy is there if you need it.
#
# Settings, all optional, in .env:
#   UPDATE_CHANNEL        "release" (default): stable versions only
#                         "beta": test versions too, and every stable version
#                         "edge": every commit on main ("main" means the same)
#   RECORDER_UPDATE_HOUR  hour (0-23, time of this machine) at which the recorder may
#                         be replaced, or "any". Default 4.
#   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID   send a message after an update or a failure.
#                         A failure is also in the notification center of the admin screen.
#   ASL_PLATFORM          for example linux/amd64, to run other images than this
#                         machine would pick
# Extra Compose settings for this machine go in docker-compose.local.yml.
#
# The images it runs are also written to docker-compose.override.yml, so a plain
# `docker compose up -d`, for example at boot, starts the same version. An override file
# of your own is left alone. Plain commands do not read docker-compose.local.yml.
#
# The install must be a git checkout without local changes. Works with the bash 3.2
# of macOS.
set -euo pipefail

SERVICES="api worker frontend recorder"
STATE=.update

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }

# setting <name> <default>: from the environment, else .env, else the default.
setting() {
    local v
    v=$(printenv "$1" || true)
    if [ -z "$v" ] && [ -f .env ]; then
        v=$(sed -n "s/^$1=//p" .env | tail -1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/")
    fi
    echo "${v:-$2}"
}

notify() {
    log "$1"
    local token chat
    token=$(setting TELEGRAM_BOT_TOKEN '')
    chat=$(setting TELEGRAM_CHAT_ID '')
    if [ -z "$token" ] || [ -z "$chat" ]; then return 0; fi
    # Through stdin, so the token does not show up in the process list.
    printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$token" \
        | curl -fsS -m 20 -o /dev/null -K - --data-urlencode "chat_id=$chat" \
            --data-urlencode "text=Audiostreamlogger op $(hostname -s): $1" \
        || log "could not send the Telegram message"
}

# alarm <text>: something went wrong. Also through the notification center, which has the
# channels of the admin screen, such as Pushover.
alarm() {
    notify "$1"
    compose "$STATE/target" exec -T api node -e "
        const { DatabaseSync } = require('node:sqlite');
        const { enqueue } = require('/usr/src/app/notify/outbox');
        const { readNotifyConfig } = require('/usr/src/app/notify/config');
        const db = new DatabaseSync('/usr/src/app/data/app.db');
        db.exec('PRAGMA busy_timeout = 10000');
        enqueue(db, readNotifyConfig(db), { kind: 'update', op: 'open', text: process.argv[1] }, Date.now());
    " "⚠️ Update op $(hostname -s): $1" >/dev/null 2>&1 || log "could not put this in the notification center"
}

# compose <pins file> <args...>
compose() {
    local pins=$1
    shift
    set -- --env-file "$pins" -f docker-compose.yml -f docker-compose.images.yml \
        $([ -f docker-compose.local.yml ] && echo '-f docker-compose.local.yml') "$@"
    if [ -f .env ]; then set -- --env-file .env "$@"; fi
    docker compose "$@"
}

container() { compose "$1" ps -a -q --no-trunc "$2" | head -1; }

# Does the running container differ from what <pins> says?
changed() {
    local id want
    id=$(container "$1" "$2")
    [ -n "$id" ] || return 0
    [ "$(docker inspect -f '{{.State.Running}}' "$id")" = true ] || return 0
    want=$(compose "$1" config --hash "$2" | awk '{print $2}')
    [ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$id")" != "$want" ]
}

# in_db <pins> <javascript with db>: runs in the api container.
in_db() {
    compose "$1" exec -T api node -e "
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync('/usr/src/app/data/app.db');
        db.exec('PRAGMA busy_timeout = 10000');
        $2" 2>/dev/null
}

backup_db() {
    local id
    id=$(container "$1" api)
    if [ -z "$id" ] || [ "$(docker inspect -f '{{.State.Running}}' "$id")" != true ]; then return 0; fi
    in_db "$1" "
        const fs = require('node:fs');
        const dir = '/usr/src/app/data/backups';
        fs.mkdirSync(dir, { recursive: true });
        const name = 'app-' + new Date().toISOString().replace(/[-:]|\\..*/g, '') + '.db';
        db.exec(\"VACUUM INTO '\" + dir + '/' + name + \"'\");
        const old = fs.readdirSync(dir).filter((f) => /^app-.*\\.db\$/.test(f)).sort().slice(0, -5);
        for (const f of old) fs.unlinkSync(dir + '/' + f);
        console.log(name);"
}

# Waits for a moment without a running job. On a busy machine that is only a few
# seconds between two jobs, so one process looks twice a second.
worker_idle() {
    local id
    id=$(container "$1" worker)
    if [ "$(docker inspect -f '{{.State.Running}}' "$id")" != true ]; then return 0; fi
    in_db "$1" "
        const running = db.prepare(\"SELECT count(*) n FROM jobs WHERE status = 'running'\");
        const end = Date.now() + 1000 * $(setting WORKER_WAIT 240);
        (function look() {
            if (running.get().n === 0) process.exit(0);
            if (Date.now() > end) process.exit(1);
            setTimeout(look, 500);
        })();"
}

# Was any recording written to in the last 30 seconds?
recording() {
    [ -n "$(compose "$1" exec -T recorder find /usr/src/app/audio /usr/src/app/video -type f -newermt '-30 seconds' -print -quit 2>/dev/null)" ]
}

in_recorder_window() {
    local hour first minute
    hour=$(setting RECORDER_UPDATE_HOUR 4)
    # Recordings run on for RECORD_MINUTES - 60 minutes after the hour.
    first=$(($(setting RECORD_MINUTES 63) - 60 + 1))
    minute=$((10#$(date +%M)))
    if [ "$hour" != any ] && [ "$((10#$(date +%H)))" != "$((10#$hour))" ]; then return 1; fi
    [ "$minute" -ge "$first" ] && [ "$minute" -lt $((first + 10)) ]
}

# The new recorder needs a few minutes to start before the hour in which it takes over.
in_handover_window() {
    local hour minute
    if [ -n "$(setting HANDOVER_TEST_SECONDS '')" ]; then return 0; fi
    hour=$(setting RECORDER_UPDATE_HOUR 4)
    minute=$((10#$(date +%M)))
    if [ "$hour" != any ] && [ $(((10#$(date +%H) + 1) % 24)) != "$((10#$hour))" ]; then return 1; fi
    [ "$minute" -ge 50 ] && [ "$minute" -lt 57 ]
}

# Does the running recorder know how to hand over (src/recorder/handover.js)?
can_hand_over() { compose "$1" exec -T recorder test -f handover.js 2>/dev/null; }

# handover <pins> <javascript>: runs with the shared row r, in the api container.
handover() {
    in_db "$1" "
        const key = 'recorder_handover';
        const found = db.prepare('SELECT value FROM app_config WHERE key = ?').get(key);
        const r = found ? JSON.parse(found.value) : null;
        const beat = (id) => (r && r.beats && r.beats[id]) || { t: 0, n: 0 };
        const alive = (id) => Date.now() - beat(id).t < 45000;
        $2"
}

# handover_until <pins> <time> <javascript condition>
handover_until() {
    while ! handover "$1" "process.exit($3 ? 0 : 1)"; do
        if [ "$(date +%s)" -ge "$2" ]; then return 1; fi
        sleep 5
    done
}

name_in_row() { docker inspect -f '{{.Config.Hostname}}' "$1"; }

# How many streams of the current hour were written to in the last 30 seconds?
# Prints a number for audio and one for video.
written() {
    docker exec "$1" sh -c 'for d in audio video; do
        find "/usr/src/app/$d" -type f -name "*-$(date +%Y-%m-%d-%H).*" ! -name "*.json" -newermt "-30 seconds" \
            | sed "s/\.part[0-9]*\././" | sort -u | wc -l
    done' | xargs
}

# Stops the new recorder. The old one sees that and records on.
undo_hand_over() {
    docker rm -f "$2" >/dev/null 2>&1 || true
    handover "$1" "db.prepare('DELETE FROM app_config WHERE key = ?').run(key)" \
        || log "could not remove the handover from the database"
}

# finish_hand_over <pins> <old> <new>: the new recorder records, wait for the old one.
finish_hand_over() {
    local from
    from=$(name_in_row "$2")
    # After the overlap it still checks its files, which takes a while for video.
    handover_until "$1" $(($(date +%s) + 2700)) "!alive('$from') || beat('$from').n === 0" \
        || log "the old recorder did not finish in time, stopping it"
    docker stop "$2" >/dev/null
    docker rm "$2" >/dev/null
    handover "$1" "db.prepare('DELETE FROM app_config WHERE key = ?').run(key)" \
        || log "could not remove the handover from the database"
}

# hand_over <pins> recorder: runs the new recorder next to the old one, which goes on
# until the new one has taken over at the start of the hour. Returns 2 when nothing was
# tried, and 1 when the new recorder is no good; the old one then simply records on.
hand_over() {
    local old new from to at before after test
    old=$(container "$1" recorder)
    from=$(name_in_row "$old")
    at=$((($(date +%s) / 3600 + 1) * 3600))
    test=$(setting HANDOVER_TEST_SECONDS '')
    if [ -n "$test" ]; then at=$(($(date +%s) + test)); fi
    handover "$1" "db.prepare('INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)')
        .run(key, JSON.stringify({ at: ${at}000, from: '$from', to: null, beats: {} }))" || return 2
    if ! handover_until "$1" $(($(date +%s) + 60)) "alive('$from')"; then
        log "the running recorder does not answer, not replacing it now"
        handover "$1" "db.prepare('DELETE FROM app_config WHERE key = ?').run(key)" || true
        return 2
    fi
    before=$(written "$old")

    compose "$1" up -d --no-build --no-deps --no-recreate --scale recorder=2 recorder || true
    new=$(compose "$1" ps -a -q --no-trunc recorder | grep -v "^$old" | head -1)
    if [ -z "$new" ]; then log "the new recorder could not be created"; undo_hand_over "$1" ''; return 1; fi
    to=$(name_in_row "$new")
    if ! handover_until "$1" $((at - 15)) "r && r.to === '$to' && alive('$to')"; then
        log "the new recorder was not ready before the hour"
        undo_hand_over "$1" "$new"
        return 1
    fi
    log "the new recorder is ready and takes over at $(date -d "@$at" +%H:%M 2>/dev/null || date -r "$at" +%H:%M)"

    # When it goes wrong, the old one starts the new hour late and the worker cuts the
    # overlap off, so decide soon: at once when nothing is written, and otherwise after
    # the time that a slow video stream needs.
    while [ "$(date +%s)" -lt $((at + 60)) ]; do sleep 5; done
    while :; do
        after=$(written "$new") || after='0 0'
        if enough "$before" "$after" && handover "$1" "process.exit(r && r.to === '$to' && alive('$to') ? 0 : 1)"; then break; fi
        if [ "$(date +%s)" -ge $((at + 140)) ] || { [ "$after" = '0 0' ] && [ "$before" != '0 0' ]; }; then
            log "the new recorder does not record well (audio and video streams before: $before, now: $after)"
            undo_hand_over "$1" "$new"
            return 1
        fi
        sleep 5
    done
    log "the new recorder records (audio and video streams before: $before, now: $after)"
    finish_hand_over "$1" "$old" "$new"
}

# enough '<audio> <video>' '<audio> <video>': at least half of the streams of each kind?
# Not all of them: a station can be off the air.
enough() {
    set -- $1 $2
    [ $(($3 * 2)) -ge "$1" ] && [ $(($4 * 2)) -ge "$2" ]
}

# An update that was interrupted halfway leaves two recorders.
settle_recorders() {
    local ids id from='' old='' new=''
    ids=$(compose "$1" ps -a -q --no-trunc recorder)
    if [ "$(echo "$ids" | wc -l)" -ne 2 ]; then return 0; fi
    from=$(handover "$1" "if (r) console.log(r.from)") || return 1
    for id in $ids; do
        if [ "$(name_in_row "$id")" = "$from" ]; then old=$id; else new=$id; fi
    done
    if [ -z "$old" ] || [ -z "$new" ]; then log "there are two recorders, stop one of them yourself"; return 1; fi
    log "finishing the interrupted replacement of the recorder"
    if handover "$1" "const to = '$(name_in_row "$new")'; process.exit(r.to === to && Date.now() > r.at && alive(to) ? 0 : 1)"; then
        finish_hand_over "$1" "$old" "$new"
    else
        undo_hand_over "$1" "$new"
    fi
}

# start <pins> <service>: replaces one service and checks it.
start() {
    local was_recording=0 i
    if [ "$2" = recorder ] && recording "$1"; then was_recording=1; fi
    compose "$1" up -d --no-build --no-deps --wait --wait-timeout "$(setting UPDATE_TIMEOUT 240)" "$2" || return 1
    if [ "$was_recording" = 1 ]; then
        for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
            sleep 10
            if recording "$1"; then return 0; fi
        done
        log "the recorder runs, but writes no recordings"
        return 1
    fi
}

# Images of versions that are neither running nor the last good one.
remove_old_images() {
    local s repo tag ref
    for s in $SERVICES; do
        repo=$(image_repo "$s")
        docker images --digests --format '{{.Tag}} {{.Repository}}@{{.Digest}}' "$repo" | while read -r tag ref; do
            case "$ref" in *'<none>') continue ;; esac
            grep -qF "$ref" "$STATE/good" "$STATE/target" 2>/dev/null && continue
            if [ "$tag" != '<none>' ]; then docker rmi "$repo:$tag" >/dev/null 2>&1 || true; fi
            docker rmi "$ref" >/dev/null 2>&1 || true
        done
    done
}

image_repo() { echo "$(setting ASL_REGISTRY ghcr.io/denhoo4/audiostreamlogger)-$1"; }
upper() { echo "$1" | tr '[:lower:]' '[:upper:]'; }
# The name people know a commit by: its release, else the short commit.
name_of() {
    local tag
    tag=$(git -c versionsort.suffix=-beta tag --points-at "$1" --sort=-v:refname 2>/dev/null | sed -n 1p)
    echo "${tag:-$(echo "$1" | cut -c1-7)}"
}

# The same for what is in <pins>. Two releases can have the same commit, when the second
# one only has newer system packages in its images.
name_in() {
    local from
    from=$(from_of "$1")
    case "$from" in '' | sha-*) name_of "$(commit_of "$1")" ;; *) echo "v$from" ;; esac
}

# Newest first. A stable version comes before its betas.
versions() { git -c versionsort.suffix=-beta tag -l 'v[0-9]*' --sort=-v:refname; }

# The commit to run and the tag of its images. Prints nothing when there is no release
# yet. The images of a release never change; those of a commit can be built again.
newest() {
    local tag
    git fetch -q --tags origin main
    case "$(setting UPDATE_CHANNEL release)" in
        edge | main) git rev-parse origin/main | sed 's/^\(.\{12\}\).*/& sha-\1/'; return ;;
        beta) tag=$(versions | sed -n 1p) ;;
        release) tag=$(versions | sed -n '/-/!p' | sed -n 1p) ;;
        *) log "UPDATE_CHANNEL must be release, beta or edge" >&2; return 1 ;;
    esac
    if [ -n "$tag" ]; then echo "$(git rev-parse "$tag^{commit}") ${tag#v}"; fi
}

# The commit that runs now, or nothing on a machine without containers.
current() {
    if [ -f "$STATE/good" ]; then commit_of "$STATE/good"; return; fi
    if [ -n "$(docker compose ps -aq 2>/dev/null)" ]; then git rev-parse HEAD; fi
}

commit_of() { sed -n 's/^# commit //p' "$1"; }
from_of() { sed -n 's/^# from //p' "$1"; }

# is_for <pins> <commit> <image tag>
is_for() { [ -f "$1" ] && [ "$(commit_of "$1") $(from_of "$1")" = "$2 $3" ]; }

# Writes the exact images of <commit>, found by <image tag>, to <file>. Fails when they
# are not published.
write_pins() {
    local s digest
    printf '# commit %s\n# from %s\n' "$1" "$2" > "$3.new"
    for s in $SERVICES; do
        # Not `docker buildx imagetools`: not every Docker has buildx.
        digest=$(docker pull "$(image_repo "$s"):$2" 2>/dev/null | sed -n 's/^Digest: //p')
        if [ -z "$digest" ]; then return 1; fi
        echo "ASL_IMAGE_$(upper "$s")=$(image_repo "$s")@$digest" >> "$3.new"
    done
    mv "$3.new" "$3"
}

# Makes plain `docker compose` commands use the images of <pins> too.
write_override() {
    local file=docker-compose.override.yml mark='# Written by scripts/update.sh, do not edit.' s
    if [ -f "$file" ] && [ "$(head -1 "$file")" != "$mark" ]; then return 0; fi
    {
        echo "$mark"
        echo '# Delete it to build your own images with `docker compose up -d --build`.'
        echo 'services:'
        for s in $SERVICES; do
            printf '  %s:\n    image: %s\n    build: !reset null\n' "$s" "$(sed -n "s/^ASL_IMAGE_$(upper "$s")=//p" "$1")"
        done
    } > "$STATE/override"
    mv "$STATE/override" "$file"
}

roll_back() {
    local failed=$1 bad s back
    cp "$STATE/target" "$STATE/failed"
    bad=$(name_in "$STATE/failed")
    if [ ! -f "$STATE/good" ]; then
        alarm "versie $bad start niet goed ($failed). Er is geen vorige versie om terug te zetten."
        return 1
    fi
    back=$(commit_of "$STATE/good")
    git checkout -q --detach "$back"
    cp "$STATE/good" "$STATE/target"
    write_override "$STATE/target"
    for s in $SERVICES; do
        if changed "$STATE/target" "$s" && ! start "$STATE/target" "$s"; then
            alarm "versie $bad ging fout ($failed) en terugzetten lukte niet voor $s. Kijk hier zelf naar."
            return 1
        fi
    done
    if [ "$back" = "$(commit_of "$STATE/failed")" ]; then
        alarm "de vernieuwde onderdelen van versie $bad gingen fout ($failed). De vorige draaien weer."
    else
        alarm "versie $bad ging fout ($failed). De vorige versie $(name_in "$STATE/good") draait weer."
    fi
    return 1
}

main() {
    local mode=${1:-} target tag looked say=notify s todo='' waiting='' done_now='' backup output now how result
    case "$mode" in '' | --now | --check) ;; *) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;; esac
    # cron has a short PATH; Docker Desktop and Homebrew live here.
    export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin"
    local platform
    platform=$(setting ASL_PLATFORM '')
    if [ -n "$platform" ]; then export DOCKER_DEFAULT_PLATFORM="$platform"; fi

    mkdir -p "$STATE"
    # One run at a time. A lock older than two hours is left over from a crash.
    find "$STATE/lock" -maxdepth 0 -mmin +120 -exec rmdir {} \; 2>/dev/null || true
    mkdir "$STATE/lock" 2>/dev/null || { log "another update is still running"; exit 0; }
    trap 'rmdir "$STATE/lock" 2>/dev/null || true' EXIT

    if [ "$mode" != --check ] && [ -f "$STATE/target" ]; then settle_recorders "$STATE/target" || exit 1; fi

    target=$(newest)
    tag=${target#* }
    target=${target% *}
    if [ -z "$target" ]; then log "there is no release yet"; exit 0; fi
    # An older version may not understand the database of a newer one.
    now=$(current)
    if [ -n "$now" ] && [ "$now" != "$target" ] && git merge-base --is-ancestor "$target" "$now"; then
        if [ "$mode" = --check ]; then log "running: $(name_of "$now"), newer than the newest release $(name_of "$target")"; fi
        exit 0
    fi
    if [ "$mode" = --check ]; then
        log "running: $([ -z "$now" ] || name_of "$now"), newest: $(name_of "$target")"
        exit 0
    fi

    # Only the images of a commit can be built again, and once an hour is enough for that.
    looked=1
    case "$tag" in sha-*) looked=$(find "$STATE/looked" -mmin -60 2>/dev/null || true) ;; esac
    if [ -z "$looked" ] || ! is_for "$STATE/target" "$target" "$tag"; then
        if [ -n "$looked" ] && is_for "$STATE/failed" "$target" "$tag"; then exit 0; fi
        if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
            log "this checkout has local changes, not updating"; exit 1
        fi
        write_pins "$target" "$tag" "$STATE/target.next" || { log "images of $(name_of "$target") are not published (yet)"; exit 0; }
        touch "$STATE/looked"
        if cmp -s "$STATE/target.next" "$STATE/failed"; then rm "$STATE/target.next"; exit 0; fi
        git checkout -q --detach "$target"
        mv "$STATE/target.next" "$STATE/target"
    fi
    write_override "$STATE/target"
    # The same version with newer system packages is not worth a message.
    if is_for "$STATE/good" "$target" "$tag"; then say=log; fi

    for s in $SERVICES; do
        if changed "$STATE/target" "$s"; then todo="$todo $s"; fi
    done
    if [ -n "$todo" ]; then
        # Everything first, so a service is down only for the restart itself. Without
        # output: a waiting recorder brings us here every five minutes.
        output=$(compose "$STATE/target" pull -q 2>&1) || { log "could not download the images: $output"; exit 1; }
        for s in $todo; do
            how=start
            if [ "$mode" != --now ] && [ -n "$(container "$STATE/target" "$s")" ]; then
                if [ "$s" = recorder ]; then
                    if can_hand_over "$STATE/target"; then
                        how=hand_over
                        if ! in_handover_window; then waiting="$waiting $s"; continue; fi
                    elif ! in_recorder_window; then
                        waiting="$waiting $s"; continue
                    fi
                fi
                if [ "$s" = worker ] && ! worker_idle "$STATE/target"; then waiting="$waiting $s"; continue; fi
            fi
            if [ -z "$done_now" ]; then
                backup=$(backup_db "$STATE/target") || { alarm "geen update: de kopie van de database mislukte."; exit 1; }
                if [ -n "$backup" ]; then log "database copied to data/backups/$backup"; fi
            fi
            log "updating $s"
            result=0
            "$how" "$STATE/target" "$s" || result=$?
            if [ "$result" = 2 ]; then waiting="$waiting $s"; continue; fi
            if [ "$result" != 0 ]; then roll_back "$s"; exit 1; fi
            done_now="$done_now $s"
        done
    fi

    if [ -n "$waiting" ]; then
        if [ -n "$done_now" ]; then "$say" "versie $(name_in "$STATE/target"):$done_now bijgewerkt. Wacht op een goed moment:$waiting."; fi
        exit 0
    fi
    if ! cmp -s "$STATE/target" "$STATE/good"; then
        if [ -z "$done_now" ] && [ -f "$STATE/good" ] && [ "$(commit_of "$STATE/good")" = "$target" ]; then say=log; fi
        cp "$STATE/target" "$STATE/good"
        rm -f "$STATE/failed"
        remove_old_images
        "$say" "versie $(name_in "$STATE/target") draait. Bijgewerkt:${done_now:- niets, alleen de versie}."
    fi
}

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# On one line: git replaces this file during an update, and bash must not read on in it.
main "$@"; exit
