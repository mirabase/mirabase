#!/usr/bin/env bash
# Run with bash deploy/embeddings/fetch-model.test.sh. Runs fetch-model.sh with a stand-in `curl` in a temporary
# directory (no network): which source it downloads from, by what a sample of each says.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"
# The stand-in answers a sample (-r) with the speed in $tmp/speed.<host>, and any other request with the model.
cat >"$tmp/bin/curl" <<'MOCK'
#!/usr/bin/env bash
root=$(dirname "$0")/..
sample=no out=""
args=("$@")
url=${args[${#args[@]}-1]}
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[$i]}" in -r) sample=yes ;; -o) out=${args[$((i + 1))]} ;; http*) url=${args[$i]} ;; esac
done
host=${url#https://}; host=${host%%/*}
speed=$(cat "$root/speed.$host" 2>/dev/null || echo 0)
if [ "$sample" = yes ]; then
  echo "sample $host" >>"$root/calls"
  if [ "$speed" = 0 ]; then printf '000 0'; exit 28; fi
  printf '206 %s' "$speed"
  exit 0
fi
echo "get $host" >>"$root/calls"
[ "$speed" != 0 ] || exit 28
printf model >"$out"
printf 200
MOCK
printf '#!/bin/sh\nread -r sum name; name=${name%% *}; [ "$(cat "$name")" = model ]\n' >"$tmp/bin/sha256sum"
printf '#!/bin/sh\necho 5\n' >"$tmp/bin/stat"
chmod +x "$tmp/bin/"*

failures=0
# check <label> <speed of one> <speed of two> <calls, in order> [NAME=VALUE]
check() {
  rm -rf "$tmp/models" "$tmp/calls"
  mkdir "$tmp/models"
  echo "$2" >"$tmp/speed.one.test"
  echo "$3" >"$tmp/speed.two.test"
  env PATH="$tmp/bin:$PATH" MODEL_DIR="$tmp/models" FETCH_ALWAYS=1 MODEL_FILE=m MODEL_SHA256=x MODEL_BYTES=5 \
    MODEL_SOURCES="https://one.test/m https://two.test/m" ${5:+"$5"} sh "$here/fetch-model.sh" >"$tmp/out" 2>&1 \
    || { echo "FAIL: $1: $(cat "$tmp/out")" >&2; failures=$((failures + 1)); return 0; }
  got=$(paste -sd' ' - <"$tmp/calls")
  [ "$got" = "$4" ] || { echo "FAIL: $1: '$got', expected '$4'" >&2; failures=$((failures + 1)); }
}
check "the first is fast" 20000000 90000000 "sample one.test get one.test"
check "the second is faster" 2000000 9000000 "sample one.test sample two.test get two.test"
check "nearly as fast" 4000000 5000000 "sample one.test sample two.test get one.test"
check "the first does not answer" 0 3000000 "sample one.test sample two.test get two.test"
check "an address of one's own" 0 3000000 "get two.test" MODEL_URL=https://two.test/m

cmp "$here/fetch-model.sh" "$here/../helm/mirabase/files/fetch-model.sh" || failures=$((failures + 1))
[ "$failures" -eq 0 ] || { echo "$failures check(s) failed" >&2; exit 1; }
echo "fetch-model.test.sh: all checks passed"
