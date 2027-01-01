#!/usr/bin/env bash
# Keeps the published images free of known security problems. Runs every day in
# .github/workflows/security.yml, with GH_TOKEN and GITHUB_REPOSITORY set.
#
#   1. Merges the security updates of npm packages that Dependabot offers, when all
#      checks are green. Only minor and patch versions (see .github/dependabot.yml).
#   2. Builds the images on main (`edge`) again when there is a newer base image, or when
#      security updates of Debian are missing in them.
#      publish.yml first runs all checks on it.
#   3. Starts a stable version when the newest one misses any of that, at most once
#      every RELEASE_DAYS days. It waits for approval, like every stable version.
#
# What needs a person goes to the file ATTENTION, one line each.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

ATTENTION=${ATTENTION:?set ATTENTION to a file}
RELEASE_DAYS=${RELEASE_DAYS:-30}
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

# --- 2. images on main
# A base image that nobody builds any more never gets updates, and nothing else shows that.
for base in $(sed -n 's/^FROM \([^ ]*:[^ ]*\).*/\1/p' Dockerfile.* | sort -u); do
    docker pull -q "$base" >/dev/null
    age=$(days_since "$(docker inspect -f '{{.Created}}' "$base")")
    if [ "$age" -gt 90 ]; then attention "The base image \`$base\` was last updated $age days ago. Probably it gets no updates any more; choose a newer one."; fi
done

last=$(gh run list --workflow publish.yml --branch main --limit 1 --json status,conclusion,url --jq '.[0] | "\(.status) \(.conclusion) \(.url)"')
read -r status conclusion url <<<"$last"
if [ "$status" = completed ] && [ "$conclusion" != success ]; then attention "The last [Publish images]($url) did not succeed."; fi

check edge
rebuild=$(sed -n 's/:.*//p' <<<"$found" | xargs)
if [ "$status" != completed ]; then
    echo "Publish images is running, look again tomorrow"
    rebuild='' merged=0
fi
# A merge with the token of a workflow does not start publish.yml by itself.
if [ -n "$rebuild" ] || [ "$merged" = 1 ]; then
    gh workflow run publish.yml --ref main -f rebuild="$rebuild"
    echo "started Publish images, rebuild: ${rebuild:-nothing}"
    exit 0
fi

# --- 3. a stable version
git fetch -q --tags origin
newest=$(git -c versionsort.suffix=-beta tag -l 'v[0-9]*' --sort=-v:refname | head -n 1)
case "$newest" in
    '' | *-*) echo "no stable version, or a beta is out: nothing to start"; exit 0 ;;
esac
check "${newest#v}"
if [ -z "$found" ]; then exit 0; fi
age=$(days_since "$(gh release view "$newest" --json publishedAt --jq .publishedAt)")
if [ "$age" -lt "$RELEASE_DAYS" ]; then echo "$newest is $age days old, wait until $RELEASE_DAYS"; exit 0; fi
# Test installs on `edge` must have had the time to run exactly this.
built=$(for s in $SERVICES; do docker inspect -f '{{.Created}}' "ghcr.io/${GITHUB_REPOSITORY,,}-$s:edge"; done | sort | tail -n 1)
if [ "$(days_since "$built")" -lt 1 ] || [ "$(days_since "$(git log -1 --format=%cI)")" -lt 3 ]; then
    echo "main is too new for a stable version"; exit 0
fi
waiting=$(for st in waiting queued in_progress; do gh run list --workflow release.yml --status "$st" --json databaseId --jq '.[].databaseId'; done)
if [ -n "$waiting" ]; then echo "a release is already waiting"; exit 0; fi
version=${newest#v}
next="${version%.*}.$((${version##*.} + 1))"
gh workflow run release.yml --ref main -f version="$next"
echo "started $next, it waits for approval"
