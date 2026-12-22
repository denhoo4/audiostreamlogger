#!/usr/bin/env bash
# Builds the recorder, api and worker images under throwaway tags and `require`s
# the modules that must be inside each image. Catches "new module not copied by
# the Dockerfile" before it takes a service down. Removes only its own tags.
#
#   bash scripts/check-images.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
TAGS=(asl-conv-recorder-check asl-conv-api-check asl-conv-worker-check)
cleanup() { for t in "${TAGS[@]}"; do docker rmi -f "$t" >/dev/null 2>&1 || true; done; }
trap cleanup EXIT

docker build -q -f Dockerfile.recorder -t asl-conv-recorder-check .
docker run --rm --entrypoint node asl-conv-recorder-check -e "
for (const m of ['./resolvers', './resolvers/ssrf', './resolvers/scan', './resolvers/token', './resolvers/playlist', './resolvers/state',
  './resolvers/npo', './resolvers/hls', './backoff-helpers', './start-attempt', './recordings-db', './streams-db', './video-recorder', './supervise',
  './video-options', './detect-video', './detect-source', './cleanup-attempt', './record-window', './reap-removed', './boot-cleanup', './encoding',
  './folder-utils', './time-helpers', './log']) require(m);
console.log('recorder ok');"

docker build -q -f Dockerfile.api -t asl-conv-api-check .
docker run --rm --entrypoint node asl-conv-api-check -e "
for (const m of ['./lib/resolvers', './lib/resolvers/ssrf', './lib/resolvers/scan', './lib/resolvers/token', './lib/resolvers/playlist',
  './lib/resolvers/state', './lib/probe-stream-url', './notify/monitor', './notify/evaluate', './notify/messages']) require(m);
console.log('api ok');"

docker build -q -f Dockerfile.worker -t asl-conv-worker-check .
docker run --rm --entrypoint node asl-conv-worker-check -e "
for (const m of ['./recordings-db', './handlers/mp4-layout', './handlers/videofinalize']) require(m);
console.log('worker ok');"
