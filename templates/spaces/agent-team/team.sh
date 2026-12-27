#!/usr/bin/env bash
# The agent team, from a terminal. Install the template first: templates/spaces/install.sh agent-team --starter
#
#   templates/spaces/agent-team/team.sh play               # one hand-off, played with both agents' own keys: the
#                                                          # researcher leaves findings, the writer proposes a change
#   templates/spaces/agent-team/team.sh review --starter   # you: see each waiting change, approve it or send it back
#
# `play` runs no model: the two agents' texts are in play/. The requests, the permissions and the proposal are real.
# `review` works for every change that waits in the Space, whoever proposed it. It needs your key, which it takes from
# --starter [-p PROJECT], --self-host or --container NAME, as install.sh does, or from MIRABASE_API_URL and
# MIRABASE_API_KEY. For each decision it adds a file to /reviewer/, so that the writer can read the reason.
#
# --space ext:NAME names the Space when it is not ext:agent-team; --url URL is the server's address when it differs from
# the one the stack reports. Needs bash, curl and jq. No key is printed.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
if [ -t 1 ]; then BOLD=$'\033[1m' RED=$'\033[31m' GREEN=$'\033[32m' RESET=$'\033[0m'; else BOLD="" RED="" GREEN="" RESET=""; fi
WIDTH=0
[ ! -t 1 ] || WIDTH=$(stty size </dev/tty 2>/dev/null | cut -d ' ' -f 2) || WIDTH=0
case "$WIDTH" in "" | *[!0-9]*) WIDTH=0 ;; esac
title() { printf '\n%s%s%s\n' "$BOLD" "$*" "$RESET"; }
# In a terminal, a short stop between the steps leaves time to read them.
pause() { [ ! -t 1 ] || sleep 2; }
say() { printf '  %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
usage_die() { printf 'error: %s\n(team.sh --help lists the options)\n' "$*" >&2; exit 2; }
# Text from the Space is printed without control characters, so that it cannot drive the terminal.
plain() { LC_ALL=C tr -d '\000-\010\013-\037\177'; }

COMMAND="" TARGET=env TARGET_ARGS="" CONTAINER="" PROJECT="" SPACE=ext:agent-team URL_ARG=""
set_target() { [ "$TARGET" = env ] || usage_die "choose one of --starter, --self-host and --container"; TARGET=$1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --container | -p | --space | --url) [ $# -ge 2 ] && [ -n "$2" ] || usage_die "$1 needs a value" ;;
  esac
  case "$1" in
    -h | --help) sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; exit 0 ;;
    play | review) [ -z "$COMMAND" ] || usage_die "one of play and review"; COMMAND=$1 ;;
    --starter) set_target starter; TARGET_ARGS="$TARGET_ARGS --starter" ;;
    --self-host) set_target self-host; TARGET_ARGS="$TARGET_ARGS --self-host" ;;
    --container) set_target container; CONTAINER=$2; TARGET_ARGS="$TARGET_ARGS --container $2"; shift ;;
    -p) PROJECT=$2; TARGET_ARGS="$TARGET_ARGS -p $2"; shift ;;
    --space) SPACE=$2; TARGET_ARGS="$TARGET_ARGS --space $2"; shift ;;
    --url) URL_ARG=$2; TARGET_ARGS="$TARGET_ARGS --url $2"; shift ;;
    *) usage_die "unknown argument $1" ;;
  esac
  shift
done
[ -n "$COMMAND" ] || usage_die "say play or review"
for tool in curl jq; do command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed"; done
printf '%s' "$SPACE" | grep -Eq '^(col_[A-Za-z0-9_-]+|ext:[A-Za-z0-9._-]+)$' || usage_die "--space takes ext:NAME or a Space id (col_...)"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
api() {
  # api <key> <method> <path> [JSON | @file] [header ...]: sets RESPONSE and STATUS; fails unless the status is 2xx.
  # The key goes to curl on standard input, not on its command line.
  local key=$1 method=$2 path=$3 body=${4:-} header type="application/json"
  local -a args
  args=(-sS -X "$method" --noproxy "127.0.0.1,localhost,::1" --max-time 60 -D "$TMP/headers" -o "$TMP/body" -w '%{http_code}' --config -)
  [ $# -lt 4 ] || shift 4
  if [ -n "$body" ]; then
    case "$body" in @*) type="text/markdown" ;; esac
    args+=(-H "Content-Type: $type" --data-binary "$body")
    for header in "$@"; do args+=(-H "$header"); done
  fi
  : >"$TMP/headers"; : >"$TMP/body"
  STATUS=$(printf 'header = "Authorization: Bearer %s"\n' "$key" | curl "${args[@]}" "$API$path" 2>"$TMP/error") || STATUS=000
  RESPONSE=$(cat "$TMP/body")
  [ "${STATUS:0:1}" = 2 ]
}
field() { printf '%s' "$RESPONSE" | jq -er "$@" 2>/dev/null; }
reason() {
  if [ "$STATUS" = 000 ]; then printf 'no answer from %s: %s' "$API" "$(head -n 1 "$TMP/error")"
  else printf 'HTTP %s, %s' "$STATUS" "$(field '"\(.error.code): \(.error.message)"' | plain || true)"; fi
}
etag() { tr -d '\r' <"$TMP/headers" | sed -n 's/^[Ee][Tt][Aa][Gg]: *//p' | tail -n 1; }
file_url() { printf '/v2/spaces/%s/files?path=%s' "$SPACE" "$(jq -rn --arg path "$1" '$path | @uri')"; }
show_diff() {
  # The changed lines of the last response, a diff.
  field '.unified_diff // "(no text difference to show)"' | plain | sed -e '/^--- /d' -e '/^+++ /d' -e '/^@@/d' \
    -e "s/^-.*/$RED&$RESET/" -e "s/^+.*/$GREEN&$RESET/" -e 's/^/    /'
}

# ---- play: both agents, each with its own key --------------------------------------------------------------------------

value() { sed -n -E "s/^export $2='(.*)'\$/\\1/p" "$1" | tail -n 1; }
agent_key() {
  # agent_key <agent>: sets KEY and API from the file install.sh wrote.
  local slug file
  case "$SPACE" in ext:*) slug=$(printf '%s' "${SPACE#ext:}" | tr '._' '--') ;; *) slug=agent-team ;; esac
  slug=$(printf '%s' "$slug" | cut -c1-24 | sed -E 's/^-+//; s/-+$//')
  file="$HOME/.config/mirabase/agent-$slug-$1.env"
  [ -f "$file" ] || die "there is no key of the $1 (~${file#"$HOME"}). Install the template first:
  templates/spaces/install.sh agent-team --starter"
  KEY=$(value "$file" AGENT_KEY)
  API=${URL_ARG:-$(value "$file" MIRABASE_API_URL)}
  API=${API%/}
  printf '%s' "$KEY" | grep -Eq '^[A-Za-z0-9._~-]+$' && [ -n "$API" ] || die "the key file of the $1 cannot be read"
}
add_file() {
  # add_file <key> <path> <text file>: a new file, which needs no review. One that exists is left as it is.
  if api "$1" PUT "$(file_url "$2")" "@$3" "If-None-Match: *"; then say "$2  saved at once: a new file needs no review"
  elif [ "$STATUS" = 412 ]; then say "$2  is there already, left as it is"
  else die "cannot write $2 ($(reason))"; fi
}
play() {
  local researcher writer page=/guide/battery-in-winter.md question match waiting="" tries=0 hint=$TARGET_ARGS
  agent_key researcher; researcher=$KEY
  agent_key writer; writer=$KEY

  say "No model runs here: the two texts are prepared (play/). The requests are real."
  title "Researcher: takes T-02, leaves findings for the writer"
  add_file "$researcher" /researcher/T-02.md "$HERE/play/findings.md"

  # Its words can be found at once; the passages are cut a moment later.
  while api "$writer" GET "/v2/spaces/$SPACE/processing" && [ "$(field '.counts.queued + .counts.processing' || true)" != 0 ] && [ "$tries" -lt 60 ]; do
    tries=$((tries + 1)); sleep 1
  done

  question="How much capacity did batteries lose that were stored full?"
  pause
  title "Writer: asks the Space \"$question\""
  api "$writer" POST /v2/retrieval/context "$(jq -nc --arg task "$question" --arg space "$SPACE" \
    '{task: $task, space_ids: [$space], render: "json", budget_tokens: 4000}')" || die "the question failed ($(reason))"
  field --argjson width "$WIDTH" 'def wrap: if $width < 40 then . else reduce split(" ")[] as $word ({done: [], line: ""};
        if .line == "" then .line = $word
        elif (.line | length) + 1 + ($word | length) > $width - 4 then .done += [.line] | .line = $word
        else .line += " " + $word end) | .done + [.line] | join("\n") end;
    [.items[] | select(.path == "/researcher/T-02.md" and .text)][0]
    | (.text | ([split("\n- ")[] | select(test("stored full"))][0] // .) | gsub("\\s+"; " ") | .[:300] | wrap), "\(.path), version \(.version_id)"' \
    | plain | sed 's/^/  /' || die "the findings were not found yet; run this again in a few seconds"

  pause
  title "Writer: changes $page"
  api "$writer" GET "$(file_url "$page")" || die "cannot read $page ($(reason))"
  match=$(etag)
  if cmp -s "$TMP/body" "$HERE/play/page.md"; then
    say "The page already has the new text: the change was approved earlier."
    return 0
  fi
  api "$writer" GET "/v2/spaces/$SPACE/proposals?status=open&limit=100" || die "cannot list the proposals ($(reason))"
  waiting=$(field --arg path "$page" '[.data[] | select(.path == $path) | .id][0] // empty' || true)
  if [ -n "$waiting" ]; then
    say "A change to this page is waiting already: $waiting"
  else
    api "$writer" PUT "$(file_url "$page")" "@$HERE/play/page.md" "If-Match: $match" "Prefer: handling=proposal" \
      || die "cannot propose the change ($(reason))"
    waiting=$(field .proposal_id) || die "the page was changed directly: the writer's key should only propose. Install the template again in a new Space"
    say "Not saved: it is a change to someone else's file. It waits as $waiting"
  fi
  api "$writer" GET "/v2/proposals/$waiting/diff" || die "cannot read the difference ($(reason))"
  show_diff
  add_file "$writer" /writer/T-02.md "$HERE/play/note.md"

  pause
  title "Writer: tries to approve its own change"
  if api "$writer" POST "/v2/proposals/$waiting/approve" '{}'; then die "the writer could approve its own change; that should not be possible"; fi
  say "Refused: $(reason)"

  [ "$TARGET" != env ] || [ -n "${MIRABASE_API_KEY:-}" ] || hint="$hint --starter   (or the option you installed with)"
  pause
  title "Your turn"
  say "The page is unchanged until you decide:"
  say "  templates/spaces/agent-team/team.sh review$hint"
}

# ---- review: a person, with their own key ------------------------------------------------------------------------------

exported() { printf '%s\n' "$1" | sed -n "s/^export $2='\(.*\)'\$/\1/p" | tail -n 1; }
person_key() {
  local lines=""
  case "$TARGET" in
    starter) lines=$(cd "$ROOT" && docker compose -f compose.quickstart.yml ${PROJECT:+-p "$PROJECT"} exec -T engine node dist/starter/main.js env 2>/dev/null </dev/null) || true ;;
    container) lines=$(docker exec "$CONTAINER" /opt/mirabase/all-in-one/start.sh env 2>/dev/null </dev/null) || true ;;
    self-host) lines=$("$ROOT/scripts/self-host.sh" client-env 2>/dev/null) || true ;;
  esac
  if [ "$TARGET" != env ]; then
    MIRABASE_API_URL=$(exported "$lines" MIRABASE_API_URL)
    MIRABASE_API_KEY=$(exported "$lines" MIRABASE_API_KEY)
    [ -n "$MIRABASE_API_URL" ] && [ -n "$MIRABASE_API_KEY" ] || die "that Mirabase does not answer; is it running?"
  fi
  [ -n "${MIRABASE_API_URL:-}" ] && [ -n "${MIRABASE_API_KEY:-}" ] || die "say which Mirabase to use: --starter, --self-host or --container NAME, or set MIRABASE_API_URL and MIRABASE_API_KEY"
  API=${URL_ARG:-$MIRABASE_API_URL}
  API=${API%/}
  KEY=$MIRABASE_API_KEY
  unset MIRABASE_API_KEY
  printf '%s' "$KEY" | grep -Eq '^[A-Za-z0-9._~-]+$' || die "the key in MIRABASE_API_KEY does not look like a Mirabase key"
  # As in install.sh: the key is not sent in the clear across the internet.
  printf '%s' "$API" | grep -Eq '^https://|^http://(localhost|127\.[0-9.]+|\[::1\]|10\.[0-9.]+|192\.168\.[0-9.]+|172\.(1[6-9]|2[0-9]|3[01])\.[0-9.]+|[A-Za-z0-9.-]+\.(local|internal|localhost))(:[0-9]+)?$' \
    || die "$API is not on this machine or a private network: use https"
}
task_of() {
  # task_of <page>: the task (T-02) whose file on the board names the page, or nothing.
  local file
  api "$KEY" GET "/v2/spaces/$SPACE/tree?path=/board&recursive=true&limit=100" || return 0
  for file in $(field '.data[] | select(.kind == "file") | .path | select(test("^/board/T-[0-9]+-[A-Za-z0-9._-]+$"))' || true); do
    api "$KEY" GET "$(file_url "$file")" || continue
    if grep -Fq "Page: \`$1\`" "$TMP/body"; then printf '%s' "$file" | sed -E 's|^/board/(T-[0-9]+)-.*|\1|'; return 0; fi
  done
}
leave_decision() {
  # leave_decision <page> <approved | sent back> <reason>: a new file in /reviewer/ that the agents read.
  local task name path round=1
  task=$(task_of "$1")
  name=${task:-$(basename "$1" .md)}
  printf '# %s: %s\n\nFor: the writer\nPage: `%s`\nDecided on %s.\n\n%s\n' "$name" "$2" "$1" "$(date +%Y-%m-%d)" "$3" >"$TMP/decision.md"
  path="/reviewer/$name.md"
  while ! api "$KEY" PUT "$(file_url "$path")" "@$TMP/decision.md" "If-None-Match: *"; do
    [ "$STATUS" = 412 ] && [ "$round" -lt 50 ] || die "the decision counts, but its reason could not be written to $path ($(reason))"
    round=$((round + 1))
    path="/reviewer/$name-round-$round.md"
  done
  say "The decision is in $path, where the agents read it."
}
review() {
  local ids id path answer why count
  person_key
  api "$KEY" GET "/v2/spaces/$SPACE/proposals?status=open&limit=100" || die "cannot list what waits in $SPACE ($(reason))"
  ids=$(field '.data[].id' || true)
  count=$(field '.data | length' || echo 0)
  title "$count waiting for you in $SPACE"
  for id in $ids; do
    api "$KEY" GET "/v2/proposals/$id" || die "cannot read $id ($(reason))"
    path=$(field .path || true)
    [ -n "$path" ] || { say "$id is about a file in the trash; skipped"; continue; }
    title "$(printf '%s' "$path" | plain)"
    api "$KEY" GET "/v2/proposals/$id/diff" || die "cannot read the difference ($(reason))"
    show_diff
    printf '\n  [a] approve   [s] send back   [Enter] decide later: '
    read -r answer || answer=""
    case "$answer" in
      a | A)
        if ! api "$KEY" POST "/v2/proposals/$id/approve" '{}'; then
          say "Not approved: $(reason)"
          [ "$STATUS" != 409 ] || say "The page changed while this waited. Send it back, and the writer makes it again."
          continue
        fi
        say "Approved. $path is now version $(field .approved_version_id || true)"
        leave_decision "$path" approved "Approved as proposed."
        ;;
      s | S)
        why=""
        while [ -z "$why" ]; do
          printf '  Why? One line for the writer: '
          read -r why || die "nothing was decided"
        done
        api "$KEY" POST "/v2/proposals/$id/reject" '{}' || { say "Not sent back: $(reason)"; continue; }
        say "Sent back. $path keeps its text."
        leave_decision "$path" "sent back" "$why"
        ;;
      *) printf '\n'; say "Left waiting." ;;
    esac
  done
}

"$COMMAND"
