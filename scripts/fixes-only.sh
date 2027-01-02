#!/usr/bin/env bash
# May a stable version of this commit be published without approval, because it only has bug
# fixes and security updates? Exits with 0 when it may. Used by release.yml.
#
#   scripts/fixes-only.sh 1.2.3
#
# Only the last number may go up, by one. And every commit since the last stable version
# that changes an install must be marked as a fix (`fix: ...`) or as a change that adds
# nothing for users (test, docs, ci, style), or come from a security update of Dependabot.
# Everything else, such as `feat`, `build` and a commit without a mark, needs approval.
set -euo pipefail

VERSION=${1:?usage: fixes-only.sh <version>}
no() { echo "needs approval: $*"; exit 1; }

newest=$(git -c versionsort.suffix=-beta tag -l 'v[0-9]*' --sort=-v:refname | head -n 1)
case "$newest" in '' | *-*) no "the last version is not a stable one" ;; esac
git merge-base --is-ancestor "$newest" HEAD || no "$newest is not in this commit"
last=${newest##*.}
[ "$VERSION" = "$(echo "${newest%.*}.$((last + 1))" | sed 's/^v//')" ] || no "$VERSION is not the next small version after $newest"

security_update() {
    local from
    from=$(gh api "repos/$GITHUB_REPOSITORY/commits/$1/pulls" --jq '[.[] | select(.merged_at != null) | "\(.user.login) \(.head.ref)"] | join(",")')
    [[ "$from" =~ ^"dependabot[bot] dependabot/npm_and_yarn/src/"(api|worker|recorder|frontend)/(api|worker|recorder|frontend)-security-[^,]*$ ]]
}

# Documentation and the workflows are not part of an install.
commits=$(git log --no-merges --format='%H %s' "$newest..HEAD" -- . ':!docs' ':!*.md' ':!.github' ':!.agents' ':!.kiro')
mark='^(fix|test|docs|ci|style)(\([^)]*\))?: '
while read -r commit subject; do
    [ -n "$commit" ] || continue
    if [[ "$subject" =~ $mark ]]; then
        if git log -1 --format=%b "$commit" | grep -q '^BREAKING[ -]CHANGE'; then no "${commit::7} $subject"; fi
    else
        security_update "$commit" || no "${commit::7} $subject"
    fi
done <<<"$commits"
echo "only bug fixes and security updates since $newest"
