#!/usr/bin/env bash
# Keeps the published images free of known security problems. Runs every day in
# .github/workflows/security.yml, with GH_TOKEN and GITHUB_REPOSITORY set.
#
#   1. Merges the security updates of npm packages that Dependabot offers, when all
#      checks are green. Only minor and patch versions (see .github/dependabot.yml).
#   2. Starts a stable version when what is on main only has newer security updates than the
#      newest stable version (scripts/security-only.sh) and ran on `edge` for TEST_DAYS
#      days. It needs no approval. With other new code in it, it waits for approval like
#      every stable version. At most once every RELEASE_DAYS days.
#   3. Builds the images on main (`edge`) again when there is a newer base image, or when
#      security updates of Debian are missing in them. publish.yml first runs all checks.
#      Not within TEST_DAYS days of the last build, or that would never have been tested.
#
# An open issue with the label `release-hold` stops step 2, for example when an install on
# `edge` has a problem.
#
# What needs a person goes to the file ATTENTION, one line each.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

ATTENTION=${ATTENTION:?set ATTENTION to a file}
RELEASE_DAYS=${RELEASE_DAYS:-7}
TEST_DAYS=${TEST_DAYS:-3}
SERVICES="api worker recorder frontend"
: > "$ATTENTION"
attention() { echo "attention: $*"; echo "- $*" >> "$ATTENTION"; }
days_since() { echo $((($(date +%s) - $(date -d "$1" +%s)) / 86400)); }
# check <tag>: fills $found. Stops when the check itself does not work.
check() {
    local status=0
    found=$(bash scripts/security-check.sh "$1") || status=$?
    [ "$status" -le 1 ] || { echo "cannot check the images of $1" >&2; exit 1; }
    echo "$1: ${found:-up to date}"
}

# --- 1. npm packages
merged=0
prs=$(gh pr list --state open --app dependabot --limit 100 --json number,headRefName,headRefOid \
    --jq '.[] | select(.headRefName | test("^dependabot/npm_and_yarn/src/(api|worker|recorder|frontend)/(api|worker|recorder|frontend)-security-")) | "\(.number) \(.headRefOid) \(.headRefName)"')
while read -r number head _; do
    [ -n "$number" ] || continue
    # Nothing but commits of Dependabot itself.
    others=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$number/commits" --jq '[.[] | select(.author.login != "dependabot[bot]" or (.commit.verification.verified | not))] | length')
    # `gh pr checks` also fails when a check failed or still runs; the answer tells which.
    checks=$(gh pr checks "$number" --required --json bucket --jq '[.[].bucket] | unique | join(" ")' || true)
    if [ "$others" != 0 ]; then
        attention "Security update #$number has commits that are not from Dependabot, so it is not merged by itself."
    elif [ "$checks" = pass ]; then
        if gh pr merge "$number" --squash --match-head-commit "$head"; then merged=1
        else attention "Security update #$number is green but could not be merged."; fi
    else
        case " $checks " in
            *' fail '* | *' cancel '*) attention "Security update #$number does not pass the checks." ;;
            *) echo "#$number: checks are not finished" ;;
        esac
    fi
done <<<"$prs"

# What is serious and not on its way in such a pull request.
for s in $SERVICES; do
    status=0
    audit=$(cd "src/$s" && npm audit --omit=dev --package-lock-only --json) || status=$?
    high=$(jq -r 'if .metadata then .metadata.vulnerabilities | .high + .critical else error("no answer") end' <<<"$audit")
    if [ "$high" != 0 ] && [ "$merged" = 0 ] && [[ "$prs" != *"/$s-security-"* ]]; then
        attention "\`src/$s\` has $high npm packages with a serious problem that cannot be updated automatically. Run \`npm audit --omit=dev\` there."
    fi
done

# --- the base images and the last build
# A base image that nobody builds any more never gets updates, and nothing else shows that.
for base in $(sed -n 's/^FROM \([^ ]*:[^ ]*\).*/\1/p' Dockerfile.* | sort -u); do
    docker pull -q "$base" >/dev/null
    age=$(days_since "$(docker inspect -f '{{.Created}}' "$base")")
    if [ "$age" -gt 90 ]; then attention "The base image \`$base\` was last updated $age days ago. Probably it gets no updates any more; choose a newer one."; fi
done

last=$(gh run list --workflow publish.yml --branch main --limit 1 --json status,conclusion,url --jq '.[0] | "\(.status) \(.conclusion) \(.url)"')
read -r status conclusion url <<<"$last"
if [ "$status" = completed ] && [ "$conclusion" != success ]; then attention "The last [Publish images]($url) did not succeed."; fi

if [ "$status" != completed ]; then echo "Publish images is running, look again tomorrow"; exit 0; fi
publish() {
    gh workflow run publish.yml --ref main -f rebuild="$1"
    echo "started Publish images, rebuild: ${1:-nothing}"
}
# A merge with the token of a workflow does not start publish.yml by itself.
if [ "$merged" = 1 ]; then publish ''; exit 0; fi

check edge
rebuild=$(sed -n 's/:.*//p' <<<"$found" | xargs)
images() { for s in $SERVICES; do docker image inspect -f "$2" "ghcr.io/${GITHUB_REPOSITORY,,}-$s:$1"; done; }
built=$(days_since "$(images edge '{{.Created}}' | sort | tail -n 1)")
committed=$(days_since "$(git log -1 --format=%cI)")

# --- 2. a stable version
# Returns 1 when there is none to start.
stable() {
    local newest age version
    git fetch -q --tags origin
    newest=$(git -c versionsort.suffix=-beta tag -l 'v[0-9]*' --sort=-v:refname | head -n 1)
    case "$newest" in '' | *-*) echo "no stable version, or a beta is out"; return 1 ;; esac
    if [ "$built" -lt "$TEST_DAYS" ] || [ "$committed" -lt "$TEST_DAYS" ]; then echo "main is too new for a stable version"; return 1; fi
    age=$(days_since "$(gh release view "$newest" --json publishedAt --jq .publishedAt)")
    if [ "$age" -lt "$RELEASE_DAYS" ]; then echo "$newest is $age days old, wait until $RELEASE_DAYS"; return 1; fi
    check "${newest#v}"
    if [ "$(images edge '{{.Id}}')" = "$(images "${newest#v}" '{{.Id}}')" ]; then echo "$newest already has these images"; return 1; fi
    if [ -n "$(gh issue list --state open --label release-hold --json number --jq '.[].number')" ]; then echo "an issue with release-hold is open"; return 1; fi
    if [ -n "$(for st in waiting queued in_progress; do gh run list --workflow release.yml --status "$st" --json databaseId --jq '.[].databaseId'; done)" ]; then echo "a release is already waiting"; return 1; fi
    version=${newest#v}
    version="${version%.*}.$((${version##*.} + 1))"
    if bash scripts/security-only.sh; then
        gh workflow run release.yml --ref main -f version="$version" -f security=true
        echo "started $version"
    elif [ -n "$found" ]; then
        gh workflow run release.yml --ref main -f version="$version"
        echo "started $version, it waits for approval"
    else
        return 1
    fi
}
# The release takes the images as they are now, so do not build in the same run.
if stable; then exit 0; fi

# --- 3. images on main
if [ -z "$rebuild" ]; then exit 0; fi
if [ "$built" -lt "$TEST_DAYS" ]; then echo "the images are $built days old, build again after $TEST_DAYS"; exit 0; fi
publish "$rebuild"
