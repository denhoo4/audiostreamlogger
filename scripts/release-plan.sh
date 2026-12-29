#!/usr/bin/env bash
# Decides what a new version means. Used by .github/workflows/release.yml.
#
#   scripts/release-plan.sh 1.2.0-beta.1     a test version
#   scripts/release-plan.sh 1.2.0            a stable version
#
# Prints, as name=value lines:
#   channel   beta or release; also the name of the GitHub environment. Only `release`
#             waits for approval.
#   commit    the commit to release. A stable version is exactly the code of its last
#             beta, or HEAD when it had no beta.
#   tags      image tags to set
#   previous  versions from which the upgrade has to be tested
set -euo pipefail

VERSION=${1:?usage: release-plan.sh <version>}
fail() { echo "$*" >&2; exit 1; }
# Oldest first. A beta comes before its stable version.
versions() { git -c versionsort.suffix=-beta tag -l 'v[0-9]*' --sort=v:refname | sed 's/^v//'; }

NUMBER='(0|[1-9][0-9]*)'
if [[ "$VERSION" =~ ^$NUMBER\.$NUMBER\.$NUMBER$ ]]; then
    channel=release
elif [[ "$VERSION" =~ ^$NUMBER\.$NUMBER\.$NUMBER-beta\.$NUMBER$ ]]; then
    channel=beta
else
    fail "use a version such as 1.2.0 or 1.2.0-beta.1"
fi

newest=$(versions | tail -n 1)
if [ -n "$newest" ]; then
    # With ~ for -, sort -V also puts a beta before its stable version.
    highest=$(printf '%s\n' "$newest" "$VERSION" | tr - '~' | sort -V | tail -n 1 | tr '~' -)
    if [ "$newest" = "$VERSION" ] || [ "$highest" != "$VERSION" ]; then
        fail "$VERSION is not higher than the last version, $newest"
    fi
fi

commit=$(git rev-parse HEAD)
# Every version also moves `beta`, so that it is never older than `latest`.
tags="$VERSION beta"
if [ "$channel" = release ]; then
    tags="$tags ${VERSION%.*} latest"
    case "$newest" in "$VERSION"-beta.*) commit=$(git rev-parse "v$newest^{commit}") ;; esac
fi
stable=$(versions | sed '/-/d' | tail -n 1)
previous=$stable
if [ "$newest" != "$stable" ]; then previous="$stable $newest"; fi

echo "channel=$channel"
echo "commit=$commit"
echo "tags=$tags"
echo "previous=${previous# }"
