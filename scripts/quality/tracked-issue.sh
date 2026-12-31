#!/usr/bin/env bash
# Keeps one open issue per subject for the scheduled jobs that watch the registries and the package pins:
#
#   scripts/quality/tracked-issue.sh open <key> <title> <body file>   opens it, or updates the one that is open
#   scripts/quality/tracked-issue.sh close <key> <comment>            closes it, when there is one
#
# The issue is found by the marker `<!-- <key> -->` that this script puts on its first line, among the open issues that
# GitHub Actions opened (nobody else's issue is ever touched). It reads the REST list: `gh issue list --app` without a
# search asks GitHub's GraphQL API for an author it does not know, finds nothing, and the daily check opened a new issue
# every day. When several are open, the oldest stays and the others are closed as duplicates.
#
# Needs `gh` with issues: write, and GITHUB_REPOSITORY.
set -euo pipefail

usage() { echo "usage: tracked-issue.sh open <key> <title> <body file> | close <key> <comment>" >&2; exit 2; }
action=${1:-} key=${2:-}
printf '%s' "$key" | grep -Eq '^[a-z][a-z-]*$' || usage
marker="<!-- $key -->"
export GH_REPO=$GITHUB_REPOSITORY

found=$(gh api --paginate "repos/$GITHUB_REPOSITORY/issues?state=open&creator=github-actions%5Bbot%5D&sort=created&direction=asc&per_page=100" \
  --jq ".[] | select(.pull_request == null and ((.body // \"\") | startswith(\"$marker\"))) | .number")
read -r -d '' -a numbers <<<"$found" || true

case "$action/$#" in
  open/4)
    title=$3
    body=$(mktemp)
    trap 'rm -f "$body"' EXIT
    { printf '%s\n' "$marker"; cat "$4"; } >"$body"
    if [ "${#numbers[@]}" = 0 ]; then
      gh issue create --title "$title" --body-file "$body"
      exit 0
    fi
    gh issue edit "${numbers[0]}" --title "$title" --body-file "$body"
    for number in "${numbers[@]:1}"; do
      gh issue close "$number" --reason "not planned" --comment "Duplicate of #${numbers[0]}, which is kept up to date."
    done
    ;;
  close/3)
    for number in ${numbers[@]+"${numbers[@]}"}; do gh issue close "$number" --comment "$3"; done
    ;;
  *) usage ;;
esac
