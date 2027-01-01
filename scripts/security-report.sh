#!/usr/bin/env bash
# Keeps one issue open while security updates need a person. Used by security.yml.
set -euo pipefail

TITLE='Security updates need attention'
touch "$ATTENTION"
if [ "$FAILED" = true ]; then echo "- [The daily check]($RUN) did not finish." >> "$ATTENTION"; fi
issue=$(gh issue list --state open --app github-actions --limit 100 --json number,title \
    --jq "[.[] | select(.title == \"$TITLE\")][0].number // empty")

if [ ! -s "$ATTENTION" ]; then
    if [ -n "$issue" ]; then gh issue close "$issue" --comment 'Solved.'; fi
    exit 0
fi
body=$(cat "$ATTENTION")
# Without numbers and links, because those differ every day for the same problem.
same() { sed -E 's/\([^)]*\)//g; s/[0-9]+ days//g' | tr -d '\r'; }
if [ -z "$issue" ]; then
    gh issue create --title "$TITLE" --body "$body"
elif [ "$(gh issue view "$issue" --json body --jq .body | same)" != "$(same <<<"$body")" ]; then
    # Only a comment sends a message, so not on a day without news.
    gh issue edit "$issue" --body "$body"
    gh issue comment "$issue" --body "$body"
fi
