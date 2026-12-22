#!/usr/bin/env bash
# Whether a commit may be released as a version. `verify` in release.yml and preflight.sh ask here:
#
#   scripts/publish/release-commit.sh vX.Y.Z[-rc.N] <commit> <owner>/<repository>
#
# Yes when the commit is on main, or when it is the tip of release/X.Y.Z, the branch of exactly this version: a fix
# release without the unreleased work on main (docs/releasing.md, "A fix release from its own branch"). A commit further
# down that branch, or the branch of another version, does not count. Needs `gh` with read access; changes nothing.
set -euo pipefail

tag=$1 commit=$2 repository=$3
version=${tag#v}
branch="release/${version%%-*}"

status=$(gh api "repos/$repository/compare/main...$commit" --jq .status 2>/dev/null) || status=
case "$status" in
  identical | behind)
    echo "$commit is on main"
    exit 0
    ;;
esac

tip=$(gh api "repos/$repository/git/ref/heads/$branch" --jq .object.sha 2>/dev/null) || tip=
if [ -n "$tip" ] && [ "$tip" = "$commit" ]; then
  echo "$commit is the tip of $branch"
  exit 0
fi

echo "$commit is neither on main (${status:-not on $repository, or GitHub did not answer}) nor the tip of $branch (${tip:-no such branch, or GitHub did not answer})" >&2
exit 1
