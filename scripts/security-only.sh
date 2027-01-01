#!/usr/bin/env bash
# Is a stable version of this commit only a security update of the last stable version?
# Exits with 0 when it is. Then release.yml may publish it without approval.
#
# What goes into an install may differ in nothing but the security updates of npm packages
# that Dependabot made and security-update.sh merged. Newer base images and Debian packages
# are no difference in the code at all.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

no() { echo "not only a security update: $*"; exit 1; }
newest=$(git -c versionsort.suffix=-beta tag -l 'v[0-9]*' --sort=-v:refname | head -n 1)
case "$newest" in '' | *-*) no "the last version is not a stable one" ;; esac
git merge-base --is-ancestor "$newest" HEAD || no "$newest is not in this commit"

# Documentation and the workflows are not part of an install.
files=$(git diff --name-only "$newest" HEAD -- . ':!docs' ':!*.md' ':!.github' ':!.agents' ':!.kiro')
packages=0
while read -r file; do
    case "$file" in
        '') ;;
        src/api/package.json | src/worker/package.json | src/recorder/package.json | src/frontend/package.json) packages=1 ;;
        src/api/package-lock.json | src/worker/package-lock.json | src/recorder/package-lock.json | src/frontend/package-lock.json) packages=1 ;;
        *) no "$file changed since $newest" ;;
    esac
done <<<"$files"
if [ "$packages" = 1 ]; then
    for commit in $(git log --first-parent --format=%H "$newest..HEAD" -- 'src/*/package.json' 'src/*/package-lock.json'); do
        from=$(gh api "repos/$GITHUB_REPOSITORY/commits/$commit/pulls" --jq '[.[] | select(.merged_at != null) | "\(.user.login) \(.head.ref)"] | join(",")')
        [[ "$from" =~ ^"dependabot[bot] dependabot/npm_and_yarn/src/"(api|worker|recorder|frontend)/(api|worker|recorder|frontend)-security-[^,]*$ ]] \
            || no "the packages changed in ${commit::7}"
    done
fi
echo "only security updates since $newest"
