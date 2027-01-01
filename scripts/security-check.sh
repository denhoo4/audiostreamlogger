#!/usr/bin/env bash
# Looks which security updates are missing in the images. Used by security-update.sh and CI.
#
#   scripts/security-check.sh <tag>     the published images with this tag, such as edge
#   scripts/security-check.sh built     the images that `docker compose build` made
#
# Prints a line per service with something missing: <service>: <what>. Exits with 1 when
# there is any, and with 2 when it could not check. It counts what a new build of the
# image would fix: a newer base image (Node, nginx), and security updates of Debian, which
# include ffmpeg.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
trap 'exit 2' ERR

TAG=${1:?usage: security-check.sh <tag>|built}
REGISTRY=${ASL_REGISTRY:-ghcr.io/denhoo4/audiostreamlogger}
layers() { docker image inspect -f '{{join .RootFS.Layers " "}}' "$1"; }

missing=0
for s in api worker recorder frontend; do
    if [ "$TAG" = built ]; then
        image=$(docker compose config --format json | jq -r --arg s "$s" '.services[$s].image // "\(.name)-\($s)"')
    else
        image="$REGISTRY-$s:$TAG"
        docker pull -q "$image" >/dev/null
    fi
    # The image that is shipped comes last; an earlier one only builds.
    base=$(sed -n 's/^FROM \([^ ]*:[^ ]*\).*/\1/p' "Dockerfile.$s" | tail -n 1)
    docker pull -q "$base" >/dev/null

    what=
    # An image starts with all layers of the base image it was built on.
    has=$(layers "$image") newest=$(layers "$base")
    case "$has" in "$newest"*) ;; *) what="$base" ;; esac

    # Error-Mode: without it apt only warns when it cannot reach the server.
    simulated=$(docker run --rm -u 0 --entrypoint sh "$image" -c \
        'apt-get -o APT::Update::Error-Mode=any update -qq >&2 && apt-get -s upgrade --with-new-pkgs')
    what="$what $(sed -n '/Debian-Security/s/^Inst \([^ ]*\) .*/\1/p' <<<"$simulated" | xargs)"
    what=$(xargs <<<"$what")
    if [ -n "$what" ]; then echo "$s: $what"; missing=1; fi
done
exit "$missing"
