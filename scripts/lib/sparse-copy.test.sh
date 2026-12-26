#!/usr/bin/env bash
# Run with bash scripts/lib/sparse-copy.test.sh. Copies and unpacks a small tree with sparse files and compares content,
# owner, mode, time and the disk it takes. Runs in the helper image of self-host.sh (BusyBox), whose tools the script is
# written for; MIRABASE_HELPER_IMAGE names another one. Needs Docker; writes about 100 MB for a moment.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
if [ "${1:-}" != --inside ]; then
  image=${MIRABASE_HELPER_IMAGE:-$(sed -n 's/^HELPER_IMAGE=\${MIRABASE_HELPER_IMAGE:-\(.*\)}$/\1/p' "$here/../self-host.sh")}
  # The image has no bash: this file keeps to what its sh knows too.
  exec docker run --rm --name "${SPARSE_TEST_CONTAINER:-mirabase-sparse-copy-test}" --network none --user 0 --tmpfs /full:size=1m \
    -v "$here":/lib-under-test:ro --entrypoint "${SPARSE_TEST_SHELL:-sh}" "$image" /lib-under-test/sparse-copy.test.sh --inside
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }
used_kb() { du -sk "$1" | cut -f 1; }
facts() { (cd "$1" && find . -exec stat -c '%n %a %u:%g %F' {} + | sort; find . -type f -exec stat -c '%n %s %Y' {} + | sort; find . -type f -exec sha256sum {} + | sort -k 2); }
put() { printf '%s' "$1" | dd of="$2" bs=1 seek="$3" conv=notrunc 2>/dev/null; }

mkdir -p "$work/from/deep/empty dir"
cd "$work/from"
truncate -s 33554432 page_0.dat; put start page_0.dat 0; put middle page_0.dat 20000000
truncate -s 33554432 deep/never-written.mmap
truncate -s 5000001 deep/odd-size; put end deep/odd-size 4999998
truncate -s 3145728 'deep/a [name] with spaces'
dd if=/dev/urandom of=deep/dense bs=1048576 count=2 2>/dev/null
echo small > small; ln -s small link; : > none
chmod 750 .; chmod 640 page_0.dat; chmod 700 deep/dense; touch -d '2026-01-02 03:04:05' page_0.dat deep/dense small
chown 70:71 page_0.dat small
tar czf "$work/plain.tgz" .   # as `backup` writes it, with every hole as zeros
facts . > "$work/want"
[ "$(du -sk --apparent-size . 2>/dev/null | cut -f 1 || du -sb . | cut -f 1)" -gt 70000 ] || fail "the test tree is not large"
[ "$(used_kb .)" -lt 5000 ] || fail "this file system keeps no holes, so the test says nothing"

check() { # check <label> <directory> <most KB it may take>
  facts "$2" > "$work/got"
  diff "$work/want" "$work/got" >&2 || fail "$1: the files differ"
  [ "$(used_kb "$2")" -le "$3" ] || fail "$1: takes $(used_kb "$2") KB of disk"
}
mkdir "$work/copy" "$work/unpacked"
echo "from before" > "$work/unpacked/old"
sh "$here/sparse-copy.sh" copy "$work/from" "$work/copy" || fail "copy exited $?"
check copy "$work/copy" 10000
sh "$here/sparse-copy.sh" unpack "$work/plain.tgz" "$work/unpacked" || fail "unpack exited $?"
check unpack "$work/unpacked" 10000

# An archive with a hard link is unpacked whole.
ln page_0.dat second-name
tar czf "$work/linked.tgz" .
facts . > "$work/want"
sh "$here/sparse-copy.sh" unpack "$work/linked.tgz" "$work/unpacked" || fail "unpack with a hard link exited $?"
check "hard link" "$work/unpacked" 100000

# A damaged archive and a full disk are errors, not short files.
head -c 1500000 "$work/plain.tgz" > "$work/cut.tgz"
if sh "$here/sparse-copy.sh" unpack "$work/cut.tgz" "$work/unpacked" 2>/dev/null; then fail "a cut archive was accepted"; fi
if sh "$here/sparse-copy.sh" unpack "$work/plain.tgz" /full 2>/dev/null; then fail "unpack: a full disk was not reported"; fi
if sh "$here/sparse-copy.sh" copy "$work/from" /full 2>/dev/null; then fail "copy: a full disk was not reported"; fi
# The same for a large file alone, whose blocks this script writes itself.
mkdir "$work/one"
dd if=/dev/urandom of="$work/one/half-empty" bs=1048576 count=2 2>/dev/null
truncate -s 33554432 "$work/one/half-empty"
tar czf "$work/one.tgz" -C "$work/one" .
if sh "$here/sparse-copy.sh" unpack "$work/one.tgz" /full 2>/dev/null; then fail "unpack: a full disk was not reported for a large file"; fi
if sh "$here/sparse-copy.sh" copy "$work/one" /full 2>/dev/null; then fail "copy: a full disk was not reported for a large file"; fi

[ "$failures" = 0 ] || { echo "$failures check(s) failed" >&2; exit 1; }
echo "sparse-copy.test.sh: all checks passed"
