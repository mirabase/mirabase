#!/bin/sh
# Runs once before the `embeddings` service of compose.quickstart.yml and docker-compose.yml, and before the model
# server of the Helm chart (`embeddings.enabled`), in the curl image: downloads the bundled embedding model into the
# `models` volume (/models, or MODEL_DIR) and checks its SHA-256. A file that is already there and matches is kept,
# so later starts need no network; an interrupted download continues where it stopped.
#
# The bundled model is used only when the engine is configured for it (MIRABASE_EMBEDDING=local with
# MIRABASE_EMBED_URL on the `embeddings` service). With any other embedding setting nothing is downloaded and the
# `embeddings` container idles (`/models/.unused` tells it so). The Helm chart sets FETCH_ALWAYS=1 instead: its model
# server exists only when the engine uses it, under a Service name of its own (deploy/helm/mirabase/files/ holds a copy
# of this file, because a chart can only read files in its own folder).
#
# Sources: the pinned copies in MODEL_SOURCES (Hugging Face, then ModelScope), tried in order; when the first sends
# less than 10 MB/s, the faster of them by a short sample goes first. A source that fails, or
# that stays under 500 KiB/s for a minute while another is left to try, hands over to the next one, and the partial
# file carries over: every source serves the same bytes, and the checksum decides. When the last one fails too, a
# source that was only slow (it delivered bytes) finishes the file without the speed limit. MIRABASE_EMBED_MODEL_URL (MODEL_URL
# here) replaces the list with one address of your own, a mirror for example; the checksum is still enforced. Or copy
# the file into the volume yourself.
set -eu

dir=${MODEL_DIR:-/models}
file="$dir/$MODEL_FILE"

if [ "${FETCH_ALWAYS:-}" = 1 ]; then
  rm -f "$dir/.unused"
else
  case "${MIRABASE_EMBEDDING:-}|${MIRABASE_EMBED_URL:-}" in
    "local|http://embeddings:8080"*) rm -f "$dir/.unused" ;;
    *)
      : >"$dir/.unused"
      echo "the bundled embedding model is not used (MIRABASE_EMBEDDING=${MIRABASE_EMBEDDING:-unset}): nothing to download"
      exit 0
      ;;
  esac
fi

matches() { echo "$MODEL_SHA256  $1" | sha256sum -c - >/dev/null 2>&1; }

if [ -f "$file" ] && matches "$file"; then
  echo "embedding model $MODEL_FILE is in the volume"
  exit 0
fi
if [ -f "$file.part" ] && matches "$file.part"; then
  mv "$file.part" "$file"
  exit 0
fi

download() {
  # download URL RETRIES [curl option...]: fetches into $file.part. Sets `rc` to curl's exit code; the last HTTP status
  # is left in $dir/.status.
  from=$1
  tries=$2
  shift 2
  curl -fL -sS --connect-timeout 20 --retry "$tries" --retry-delay 5 --retry-all-errors "$@" \
    -o "$file.part" -w '%{http_code}' "$from" >"$dir/.status" &
  pid=$!
  seconds=0
  while kill -0 "$pid" 2>/dev/null; do
    sleep 1
    seconds=$((seconds + 1))
    if [ "$((seconds % 10))" -eq 0 ] && [ -f "$file.part" ]; then
      echo "  $(($(stat -c %s "$file.part") / 1048576)) of $((MODEL_BYTES / 1048576)) MiB"
    fi
  done
  rc=0
  wait "$pid" || rc=$?
}

fetch() {
  # fetch URL RETRIES [curl option...]: one source, continuing a partial file. Succeeds when $file.part is the model.
  from=$1
  tries=$2
  shift 2
  echo "downloading the embedding model $MODEL_FILE ($((MODEL_BYTES / 1048576)) MiB, once) from ${from%%\?*}"
  resumed=no
  [ -f "$file.part" ] && resumed=yes
  download "$from" "$tries" -C - "$@"
  # A partial file that cannot be continued would fail the same way on every start: the server has no byte ranges
  # (curl exits 33), or the file here is not shorter than the one there (HTTP 416, which curl takes for "complete") and
  # is not the model. Start once more from nothing.
  if [ "$resumed" = yes ] && [ -f "$file.part" ] && ! matches "$file.part" \
    && { [ "$rc" -eq 0 ] || [ "$rc" -eq 33 ] || [ "$(cat "$dir/.status" 2>/dev/null)" = 416 ]; }; then
    echo "the partial download cannot be continued; starting again from the beginning"
    rm -f "$file.part"
    download "$from" "$tries" "$@"
  fi
  rm -f "$dir/.status"
  [ "$rc" -eq 0 ] || return 1
  if ! matches "$file.part"; then
    rm -f "$file.part"
    echo "the file from ${from%%\?*} does not have SHA-256 $MODEL_SHA256; it was removed" >&2
    return 1
  fi
}

# Addresses never contain spaces; `set -f` keeps a `?` or `*` in one from matching file names.
set -f
# shellcheck disable=SC2086 # split on purpose: one address per word
set -- ${MODEL_URL:-${MODEL_SOURCES:-}}
set +f
part_size() { if [ -f "$file.part" ]; then stat -c %s "$file.part"; else echo 0; fi; }
slow=
if [ "$#" -eq 0 ]; then
  echo "no source for the embedding model: MODEL_SOURCES is empty" >&2
  exit 1
fi

speed() {
  # speed URL: bytes per second over the first 16 MiB or 5 seconds, 0 when it does not answer.
  rate=$(curl -fL -s --connect-timeout 5 --max-time 5 -r 0-16777215 -o /dev/null -w '%{http_code} %{speed_download}' "$1") || true
  case "$rate" in
    20[06]' '*) rate=${rate#* }; echo "${rate%%.*}" ;;
    *) echo 0 ;;
  esac
}
if [ "$#" -gt 1 ]; then
  # Which source is fast depends on where this machine is: 2 MB/s from the first and 9 MB/s from the second is five
  # minutes against one.
  echo "checking which source of the embedding model is faster from here"
  first=$1
  best=$1
  best_speed=$(speed "$1")
  if [ "$best_speed" -lt 10000000 ]; then
    for url in "$@"; do
      [ "$url" != "$first" ] || continue
      url_speed=$(speed "$url")
      # A small difference is chance; the order of the list stays then.
      if [ "$url_speed" -gt "$((best_speed * 3 / 2))" ]; then best=$url; best_speed=$url_speed; fi
    done
  fi
  if [ "$best" != "$first" ]; then
    rest=
    for url in "$@"; do [ "$url" = "$best" ] || rest="$rest $url"; done
    set -f
    # shellcheck disable=SC2086 # split on purpose, as above
    set -- "$best" $rest
    set +f
  fi
fi
while [ "$#" -gt 0 ]; do
  url=$1
  shift
  if [ "$#" -gt 0 ]; then
    # No retries while another source is left, and "slow" means under 500 KiB/s (the 609 MiB would take over 20
    # minutes): a source that is slow now stays slow, curl counts "too slow" as an error it retries, and the partial file
    # carries over. With two retries and 100 KiB/s, a first start in mainland China spent 7 minutes on Hugging Face at
    # about 100 KiB/s before ModelScope delivered the whole file in 34 seconds.
    before=$(part_size)
    fetch "$url" 0 --speed-limit 512000 --speed-time 60 && break
    # A source that delivered bytes, only slowly, is kept for the end: where it is the only one reachable, dropping it
    # for good would leave each start with a minute of progress.
    [ "$(part_size)" -gt "$before" ] && slow="$slow $url"
    echo "that source failed or was too slow; trying the next one"
  else
    fetch "$url" 5 && break
    finished=no
    set -f
    for again in $slow; do
      echo "trying ${again%%\?*} again, without the speed limit"
      if fetch "$again" 5; then
        finished=yes
        break
      fi
    done
    set +f
    [ "$finished" = yes ] && break
    if [ "${FETCH_ALWAYS:-}" = 1 ]; then
      # The Helm chart: Kubernetes starts this container again by itself, and the chart has settings of its own.
      echo "the download failed; the pod tries again by itself and continues the partial file in its volume claim. Without access to these addresses, set embeddings.modelUrl to a mirror of the same file, or turn embeddings.enabled off and name another embedder in config (docs/troubleshooting.md)" >&2
    else
      echo "the download failed; run 'up' again to continue it. Without access to these addresses, set MIRABASE_EMBED_MODEL_URL to a mirror, or MIRABASE_EMBEDDING=hash for the offline word-based ranking (docs/configuration.md, Models)" >&2
    fi
    exit 1
  fi
done
mv "$file.part" "$file"
echo "embedding model ready"
