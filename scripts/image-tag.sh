#!/usr/bin/env bash
# Gives the images of the checked out commit the given tags, for both platforms.
# Builds nothing, so it fails when image-build.sh has not run for these files.
#
#   scripts/image-tag.sh edge sha-0123456789ab
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
source scripts/image-lib.sh
[ $# -gt 0 ] || { echo "usage: image-tag.sh <tag>..." >&2; exit 2; }

# First check that every image is there, so the tags never move halfway.
for s in "${SERVICES[@]}"; do
    for arch in amd64 arm64; do
        ref="$(image "$s"):$(content_tag "$s")-$arch"
        exists "$ref" || { echo "missing $ref" >&2; exit 1; }
    done
done
for s in "${SERVICES[@]}"; do
    base="$(image "$s"):$(content_tag "$s")"
    tags=()
    for t in "$@"; do tags+=(-t "$(image "$s"):$t"); done
    docker buildx imagetools create "${tags[@]}" "$base-amd64" "$base-arm64"
done
