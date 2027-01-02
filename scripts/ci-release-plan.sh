#!/usr/bin/env bash
# Tests scripts/release-plan.sh and scripts/fixes-only.sh in a temporary repository.
set -euo pipefail
PLAN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/release-plan.sh"
FIXES="$(dirname "$PLAN")/fixes-only.sh"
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

# fixes-only.sh: what may be published without approval.
gh() { echo "${PR:-}"; } # stands in for the pull request a commit came from
export -f gh
export GITHUB_REPOSITORY=test/test
change() { mkdir -p "$(dirname "$2")"; echo "$1 $RANDOM" >>"$2"; git add -A; git commit -q -m "$1" ${3:+-m "$3"}; }
free() { bash "$FIXES" "$1" >/dev/null || { echo "FAIL $2"; bash "$FIXES" "$1"; exit 1; }; echo "ok   $2"; }
held() {
    local said
    if said=$(bash "$FIXES" "$1"); then echo "FAIL $2 needs no approval"; exit 1; fi
    [[ "$said" = 'needs approval: '* ]] || { echo "FAIL $2: $said"; exit 1; }
    echo "ok   $2 needs approval"
}
git tag v1.1.1
change 'fix(worker): a bug' src/worker/a.js
change 'feat: a workflow' .github/workflows/x.yml
free 1.1.2 "fixes and a workflow"
for v in 1.1.3 1.2.0 2.0.0 1.1.1 1.1.2-beta.1; do held "$v" "$v after 1.1.1"; done
for subject in 'feat(api): new' 'build: other base' 'chore(deps): bump x' 'Fix a thing' 'fix!: other settings' 'TEMPORARY: x'; do
    change "$subject" src/api/a.js
    held 1.1.2 "$subject"
    git reset -q --hard HEAD~1
done
change 'fix: x' src/api/a.js 'BREAKING CHANGE: y'
held 1.1.2 "a breaking change"
git reset -q --hard HEAD~1
change 'chore(deps): bump y' src/api/package.json
export PR='dependabot[bot] dependabot/npm_and_yarn/src/api/api-security-1'
free 1.1.2 "a security update"
export PR='someone dependabot/npm_and_yarn/src/api/api-security-1'
held 1.1.2 "a security update by someone else"
git reset -q --hard HEAD~1
git checkout -q -b side
change 'feat: in a branch' src/api/b.js
git checkout -q main
git merge -q --no-ff -m 'fix: looks fine' side
held 1.1.2 "a new function in a merged branch"
git tag v1.2.0-beta.1
held 1.2.0 "a version after a beta"
