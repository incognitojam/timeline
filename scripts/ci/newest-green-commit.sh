#!/usr/bin/env bash
# Prints the newest commit on origin/main's first-parent history whose push
# passed Trusted CI and whose build number is above the one given, or nothing.
# Build numbers rise along main, so the walk stops at the first one at or below it.
set -euo pipefail
floor="$1"
limit=50
inspected=0
# Read first: a failure inside a process substitution would end the loop quietly.
commits="$(git rev-list --first-parent "--max-count=$limit" origin/main)"
while read -r sha; do
  if [ "$(scripts/print-build-number.sh "$sha")" -le "$floor" ]; then exit 0; fi
  conclusion="$(gh api "repos/$GH_REPO/actions/workflows/trusted-ci.yml/runs?head_sha=$sha&event=push" \
    --jq '[.workflow_runs[]] | sort_by(.created_at) | last | .conclusion // ""')"
  if [ "$conclusion" = success ]; then
    echo "$sha"
    exit 0
  fi
  echo "Skipping $sha: Trusted CI ${conclusion:-has not finished}." >&2
  inspected=$(( inspected + 1 ))
done <<< "$commits"
if [ "$inspected" -eq "$limit" ]; then
  echo "The newest $limit commits on main are not green; older ones above build $floor were not checked." >&2
  exit 1
fi
