#!/usr/bin/env bash
# Print what the cleaner would remove from the real ./audio, ./video and ./data
# without deleting anything: throwaway worker container, :ro bind mounts, DB
# copied to /tmp. Usage: scripts/cleaner-dryrun.sh [repo-root-with-media] [image]
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
MEDIA="${1:-$HERE}"
IMAGE="${2:-asl-worker-cleanervideo-test}"
docker run --rm --network none -e TZ="${TZ:-Europe/Amsterdam}" \
  -v "$MEDIA/audio:/usr/src/app/audio:ro" \
  -v "$MEDIA/video:/usr/src/app/video:ro" \
  -v "$MEDIA/data:/usr/src/app/data:ro" \
  -v "$HERE/scripts/cleaner-dryrun.js:/dryrun.js:ro" \
  --entrypoint node "$IMAGE" /dryrun.js
