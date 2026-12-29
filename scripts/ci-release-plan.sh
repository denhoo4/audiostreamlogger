#!/usr/bin/env bash
# Tests scripts/release-plan.sh in a temporary repository.
set -euo pipefail
PLAN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/release-plan.sh"
ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT
cd "$ROOT"
git init -q -b main .
git config user.name test
git config user.email test@example.invalid
commit() { git commit -q --allow-empty -m "$1"; }

# expect <version> <channel> <commit> <tags> <previous>
expect() {
    local want
    want=$(printf 'channel=%s\ncommit=%s\ntags=%s\nprevious=%s' "$2" "$(git rev-parse "$3^{commit}")" "$4" "$5")
    [ "$(bash "$PLAN" "$1")" = "$want" ] || { echo "FAIL $1:"; bash "$PLAN" "$1"; echo "expected:"; echo "$want"; exit 1; }
    echo "ok   $1"
}
refuse() {
    if bash "$PLAN" "$1" >/dev/null 2>&1; then echo "FAIL $1 was accepted"; exit 1; fi
    echo "ok   $1 is refused"
}

commit one
for v in 1.0 v1.0.0 1.0.0-rc.1 1.0.0-beta 1.0.0-beta.1.2 01.0.0 '1.0.0;id' ''; do refuse "$v"; done
expect 1.0.0 release HEAD "1.0.0 beta 1.0 latest" ""
git tag v1.0.0
commit two
expect 1.0.1 release HEAD "1.0.1 beta 1.0 latest" "1.0.0"
expect 1.1.0-beta.1 beta HEAD "1.1.0-beta.1 beta" "1.0.0"
git tag v1.1.0-beta.1
commit three
for v in 1.0.0 1.0.1 1.1.0-beta.1; do refuse "$v"; done
git tag v1.1.0-beta.2
git tag v1.1.0-beta.10
commit four
refuse 1.1.0-beta.9
expect 1.1.0-beta.11 beta HEAD "1.1.0-beta.11 beta" "1.0.0 1.1.0-beta.10"
# Not `four`: that was never in a beta.
expect 1.1.0 release v1.1.0-beta.10 "1.1.0 beta 1.1 latest" "1.0.0 1.1.0-beta.10"
git tag v1.1.0 v1.1.0-beta.10
refuse 1.1.0-beta.11
expect 1.1.1 release HEAD "1.1.1 beta 1.1 latest" "1.1.0"
