#!/bin/sh
# Copies or unpacks a volume and leaves the empty parts of large files as holes, so they take no disk. The vector index
# reserves files of 32 MiB that are mostly empty: 180 KB on disk can be 170 MB when every zero is written out.
#
#   copy FROM TO         every file of the directory FROM
#   unpack ARCHIVE TO    a .tgz of `self-host.sh backup`, also one made before this script (holes are zeros in it)
#
# TO is emptied first. scripts/self-host.sh runs this text in its helper container (`sh -c`). BusyBox has no option for
# holes (its cp, tar and dd write every zero), so this uses only what BusyBox and GNU both have. A file is handled here
# when it is 1 MiB or larger and, for `copy`, takes less disk than its size; cp or tar does all others.
set -eu
command=$1 from=$2 to=$3
BLOCK=1048576
tmp=$(mktemp -d -p /dev/shm 2>/dev/null || mktemp -d)
trap 'rm -rf "$tmp"' EXIT
stop() { echo "sparse-copy: $*" >&2; exit 1; }
dd if=/dev/zero of="$tmp/zero" bs="$BLOCK" count=1 2>/dev/null

# write_sparse <size> <file>: the next <size> bytes of standard input, without the blocks that are all zero.
write_sparse() {
  left=$1 at=0
  : > "$2"
  while [ "$left" -gt 0 ]; do
    want=$BLOCK
    [ "$left" -ge "$BLOCK" ] || want=$left
    dd of="$tmp/block" bs="$want" count=1 iflag=fullblock 2>/dev/null
    # Equal to a whole block of zeros: nothing to write. Anything else is written, once it is known to be all there.
    if ! cmp -s "$tmp/block" "$tmp/zero"; then
      [ "$(stat -c %s "$tmp/block")" = "$want" ] || stop "$2: the data ended early"
      dd if="$tmp/block" of="$2" bs="$BLOCK" seek="$at" conv=notrunc 2> "$tmp/error" || stop "$2: $(cat "$tmp/error")"
    fi
    left=$((left - want)) at=$((at + 1))
  done
  truncate -s "$1" "$2"
}

# Names go into lists that tar reads as patterns, one per line: a name with other characters is left to cp or tar.
SAFE='^[A-Za-z0-9._/@+-]+$'

find "$to" -mindepth 1 -delete
case "$command" in
  copy)
    cd "$from"
    find . -type f -size +2047 -exec stat -c '%s %b %n' {} + \
      | awk -v safe="$SAFE" 'NF == 3 && $2 * 512 < $1 && $3 ~ safe { print $1, $3 }' > "$tmp/large"
    if [ ! -s "$tmp/large" ]; then cp -a ./. "$to/"; exit 0; fi
    cut -d ' ' -f 2 "$tmp/large" > "$tmp/names"
    { tar cf - -X "$tmp/names" . || : > "$tmp/failed"; } | tar xf - -C "$to"
    [ ! -e "$tmp/failed" ] || stop "$from could not be read"
    while read -r size name; do
      write_sparse "$size" "$to/$name" < "$name"
      chown "$(stat -c %u:%g "$name")" "$to/$name"
      chmod "$(stat -c %a "$name")" "$to/$name"
      touch -r "$name" "$to/$name"
    done < "$tmp/large"
    ;;
  unpack)
    # GNU tar lists the time without seconds unless it is asked; BusyBox always has them.
    full_time=""
    if tar --version 2>/dev/null | grep -q GNU; then full_time=--full-time; fi
    # shellcheck disable=SC2086 # empty or one option
    tar tvzf "$from" --numeric-owner $full_time > "$tmp/list"
    # Hard links need their target to be there first, so an archive that has them is unpacked as it is.
    if ! grep -q -e '^h' -e '^-.* -> ' -e '^-.* link to ' "$tmp/list"; then
      awk -v safe="$SAFE" -v min="$BLOCK" '
        function bits(three, out) { out = three; gsub(/-/, "", out); return out }
        NF == 6 && $1 ~ /^-[r-][w-][x-][r-][w-][x-][r-][w-][x-]$/ && $3 >= min && $6 ~ safe {
          split($2, owner, "/")
          print $3, owner[1] ":" owner[2], "u=" bits(substr($1, 2, 3)) ",g=" bits(substr($1, 5, 3)) ",o=" bits(substr($1, 8, 3)), $4, $5, $6
        }' "$tmp/list" > "$tmp/large"
    else : > "$tmp/large"; fi
    if [ ! -s "$tmp/large" ]; then tar xzf "$from" -C "$to"; exit 0; fi
    cut -d ' ' -f 6 "$tmp/large" > "$tmp/names"
    tar xzf "$from" -C "$to" -X "$tmp/names"
    # The contents of the large files one after the other, in the order of the list.
    { tar xzOf "$from" -T "$tmp/names" || : > "$tmp/failed"; } | while read -r size owner mode day time name <&3; do
      write_sparse "$size" "$to/$name"
      chown "$owner" "$to/$name"
      chmod "$mode" "$to/$name"
      touch -d "$day $time" "$to/$name"
    done 3< "$tmp/large"
    [ ! -e "$tmp/failed" ] || stop "$from could not be read to the end"
    ;;
  *) stop "copy or unpack" ;;
esac
