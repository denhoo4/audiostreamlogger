#!/usr/bin/env bash
# Builds one image for the platform of this machine and pushes it, unless an image
# of exactly these files is already in the registry. Used by publish.yml.
#
#   SERVICE=api ARCH=amd64 [REBUILD="api worker"] scripts/image-build.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
source scripts/image-lib.sh

ref="$(image "$SERVICE"):$(content_tag "$SERVICE")-$ARCH"
case " ${REBUILD:-} " in *" $SERVICE "* | *' all '*) rebuild=1 ;; *) rebuild= ;; esac
if [ -z "$rebuild" ] && exists "$ref"; then
    echo "$ref exists, nothing to build"
    exit 0
fi
# A push can get stuck. What was built and pushed before is reused on the next try.
for try in 1 2 3; do
    timeout 420 docker buildx build --platform "linux/$ARCH" --provenance=false --pull --push \
        -f "Dockerfile.$SERVICE" -t "$ref" \
        --label "org.opencontainers.image.source=https://github.com/$REPO" \
        --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
        --label "org.opencontainers.image.licenses=AGPL-3.0-only" . && exit 0
    echo "attempt $try failed" >&2
done
exit 1
