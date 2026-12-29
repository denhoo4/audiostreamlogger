#!/usr/bin/env bash
# Builds one image for the platform of this machine and pushes it, unless an image
# of exactly these files is already in the registry. Used by publish.yml.
#
#   SERVICE=api ARCH=amd64 [REBUILD=true] scripts/image-build.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
source scripts/image-lib.sh

ref="$(image "$SERVICE"):$(content_tag "$SERVICE")-$ARCH"
if [ "${REBUILD:-false}" != true ] && exists "$ref"; then
    echo "$ref exists, nothing to build"
    exit 0
fi
docker buildx build --platform "linux/$ARCH" --provenance=false --pull --push \
    -f "Dockerfile.$SERVICE" -t "$ref" \
    --label "org.opencontainers.image.source=https://github.com/$REPO" \
    --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
    --label "org.opencontainers.image.licenses=AGPL-3.0-only" .
