#!/usr/bin/env bash
# Installs a Space template into a running Mirabase: a new Space, the template's files, one limited key per agent, and
# a first question answered from the files.
#
#   templates/spaces/install.sh project-memory --starter          # the starter (compose.quickstart.yml)
#   templates/spaces/install.sh project-memory --self-host        # the one-machine stack (scripts/self-host.sh up)
#   templates/spaces/install.sh project-memory --container NAME   # the all-in-one image (docker run --name NAME)
#   templates/spaces/install.sh project-memory --cloud            # Mirabase Cloud, with the key in MIRABASE_API_KEY
#   templates/spaces/install.sh project-memory                    # any server: MIRABASE_API_URL and MIRABASE_API_KEY
#   templates/spaces/install.sh --list                            # the templates in this checkout
#
# The first argument is a template's name, or a path to a folder in the same format (./my-template). Options:
#   --space SPACE        the Space to use: ext:NAME (created when missing; ext:<template> by default), a Space id
#                        (col_...) or default. A Space that holds something else is refused
#   --add-to-existing    write into a Space that already holds something. The sample files never change a file that is
#                        there; with --folder, your folder and the Space take over each other's files
#   --folder DIR         your own notes instead of the sample files, in ext:<template>-notes unless --space says
#                        otherwise: runs `mirabase sync` and a merge (needs the CLI, newer than 0.11.8). New files
#                        of the Space come into the folder too
#   --empty              the template's empty structure instead of the sample files, for a project of your own; needs
#                        --space, and only templates with a folder empty/ have it
#   --agents A,B         only these of the template's agents
#   --access LEVEL       read, review or write for every agent, instead of what the template says
#   --no-agents          create no agent and no key
#   --ask "QUESTION"     ask this instead of the template's first question
#   --lang LANGUAGE      ask the first question in this language (zh-CN), when the template has one
#   --all-questions      ask every sample question and check its answer
#   --wait SECONDS       how long to wait for the files to be searchable, and for a large import (120)
#   --url URL            the server's address, when it differs from the one the stack reports
#   -p NAME              with --starter: the Compose project, as `docker compose -p NAME`
#   --dry-run            say what would happen; send nothing and write nothing
#
# Running it again is safe: it finds the Space and the keys it made, changes no file in the Space, and asks again. With
# --folder, it syncs again, and first merges what a run that stopped had left on its branch. Symbolic links in the folder
# are not synced: they are out of the folder while `mirabase sync` runs.
# Needs bash, curl, jq and tar. An agent's key goes to ~/.config/mirabase/agent-<space>-<agent>.env, which only you can
# read; no key is printed, and the key this script runs with is given to no agent. Exit status: 0 when the question was
# answered from the file the template names, 1 when something failed, 2 for a wrong command line.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
CLOUD_URL=https://api.mirabase.io

if [ -t 1 ]; then BOLD=$'\033[1m' DIM=$'\033[2m' RESET=$'\033[0m'; else BOLD="" DIM="" RESET=""; fi
say() { printf '%s\n' "$*"; }
# The width of the terminal, for breaking lines between words; 0 when the output goes elsewhere.
WIDTH=0
[ ! -t 1 ] || WIDTH=$(stty size </dev/tty 2>/dev/null | cut -d ' ' -f 2) || WIDTH=0
case "$WIDTH" in "" | *[!0-9]*) WIDTH=0 ;; esac
title() { printf '\n%s%s%s\n' "$BOLD" "$*" "$RESET"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
usage_die() { printf 'error: %s\n(templates/spaces/install.sh --help lists the options)\n' "$*" >&2; exit 2; }

# ---- the command line --------------------------------------------------------------------------------------------------

TEMPLATE="" TARGET=env CONTAINER="" SPACE="" ADD=no FOLDER="" ONLY_AGENTS="" AGENTS=yes ASK="" ALL=no WAIT=120
URL_ARG="" PROJECT="" DRY=no LIST=no EMPTY=no ACCESS="" LANGUAGE=""
set_target() { [ "$TARGET" = env ] || usage_die "choose one of --starter, --self-host, --container and --cloud"; TARGET=$1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --space | --folder | --agents | --access | --lang | --ask | --wait | --url | --container | -p | --project-name)
      [ $# -ge 2 ] && [ -n "$2" ] || usage_die "$1 needs a value" ;;
  esac
  case "$1" in
    -h | --help) sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; exit 0 ;;
    --list) LIST=yes ;;
    --starter) set_target starter ;;
    --self-host) set_target self-host ;;
    --container) set_target container; CONTAINER=$2; shift ;;
    --cloud) set_target cloud ;;
    --space) SPACE=$2; shift ;;
    --add-to-existing) ADD=yes ;;
    --folder) FOLDER=$2; shift ;;
    --empty) EMPTY=yes ;;
    --agents) ONLY_AGENTS=$2; shift ;;
    --access) ACCESS=$2; shift ;;
    --lang) LANGUAGE=$2; shift ;;
    --no-agents) AGENTS=no ;;
    --ask) ASK=$2; shift ;;
    --all-questions) ALL=yes ;;
    --wait) WAIT=$2; shift ;;
    --url) URL_ARG=$2; shift ;;
    -p | --project-name) PROJECT=$2; shift ;;
    --dry-run) DRY=yes ;;
    -*) usage_die "unknown option $1" ;;
    *) [ -z "$TEMPLATE" ] || usage_die "one template at a time: $TEMPLATE, then $1"; TEMPLATE=$1 ;;
  esac
  shift
done
for tool in curl jq tar; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed (macOS: 'brew install $tool'; Debian and Ubuntu: 'sudo apt-get install $tool')"
done

# Text from a template or a server is printed without control characters, so that it cannot drive the terminal.
manifest() { jq -r "$@" "$DIR/template.json" | LC_ALL=C tr -d '\000-\010\013-\037\177'; }

if [ "$LIST" = yes ]; then
  for DIR in "$HERE"/*/; do
    DIR=${DIR%/}
    case "${DIR##*/}" in _*) continue ;; esac
    [ ! -f "$DIR/template.json" ] || manifest '"\(.name)\t\(.title): \(.summary)"'
  done
  exit 0
fi
[ -n "$TEMPLATE" ] || usage_die "name a template; --list shows them"
case "$TEMPLATE" in
  */* | .*) DIR=$TEMPLATE ;;
  *) DIR="$HERE/$TEMPLATE" ;;
esac
[ -f "$DIR/template.json" ] && [ -d "$DIR/files" ] || die "there is no template '$TEMPLATE' (looked for $DIR/template.json and $DIR/files); --list shows the ones here"
DIR=$(cd "$DIR" && pwd)
# A link could lead to files that are not the template's.
[ ! -L "$DIR/files" ] && [ ! -L "$DIR/empty" ] || die "files/ and empty/ of a template must be folders, not links"
# The names go into file names and URL paths, and a template may come from anywhere: this is checked here too.
jq -e '
  def name: type == "string" and test("\\A[a-z0-9][a-z0-9-]{1,23}\\z");
  def inside: type == "string" and test("\\A[A-Za-z0-9_-][A-Za-z0-9._/-]*\\.md\\z") and (split("/") | index("..") == null);
  .format == 1 and (.name | name) and (.title | type == "string") and (.summary | type == "string")
  and (.agents | type == "array") and all(.agents[]; (.name | name) and (.instructions | inside)
    and (.access as $a | any("read", "review", "write"; . == $a)) and (.clients | type == "array") and (.prompt | type == "string"))
  and (.questions | type == "array" and length > 0) and all(.questions[]; all(.ask, .file, .answer; type == "string")
    and ((.also // []) | type == "array" and all(.[]; type == "string")))' \
  "$DIR/template.json" >/dev/null 2>&1 || die "$DIR/template.json is not a template of format 1: node templates/spaces/check.mjs $TEMPLATE says what is wrong"
for source in $(manifest '.agents[].instructions'); do
  [ -f "$DIR/$source" ] && [ ! -L "$DIR/$source" ] || die "there is no $source in $DIR"
done
case "$WAIT" in *[!0-9]*) usage_die "--wait takes a number of seconds" ;; esac
WAIT=$((10#$WAIT))
[ "$ALL" = no ] || { [ -z "$ASK$FOLDER" ] && [ "$EMPTY" = no ]; } || usage_die "--all-questions asks about the sample files: leave out --ask, --folder and --empty"
case "$ACCESS" in "" | read | review | write) ;; *) usage_die "--access takes read, review or write" ;; esac

NAME=$(manifest .name)
FILES="$DIR/files"
if [ "$EMPTY" = yes ]; then
  [ -z "$FOLDER" ] || usage_die "choose one of --empty and --folder"
  [ -d "$DIR/empty" ] || usage_die "the template $NAME has no empty structure"
  [ -n "$SPACE" ] || usage_die "--empty is for a project of your own: name its Space with --space ext:MY-PROJECT"
  FILES="$DIR/empty"
fi
# The sample question to start with: the first one, or the first in the language that was asked for.
FIRST=0
if [ -n "$LANGUAGE" ]; then
  FIRST=$(manifest --arg language "$LANGUAGE" '(.language // "en") as $own
    | [.questions | to_entries[] | select((.value.language // $own) == $language) | .key][0] // -1')
  [ "$FIRST" != -1 ] || { warn "the template $NAME has no question in '$LANGUAGE'; asking its first one"; FIRST=0; }
fi
# Someone's own notes get a Space of their own, apart from the sample files.
SPACE=${SPACE:-ext:$NAME${FOLDER:+-notes}}
# The Space goes into URL paths as it is.
[ "${#SPACE}" -le 260 ] && printf '%s' "$SPACE" | grep -Eq '^(default|col_[A-Za-z0-9_-]+|ext:[A-Za-z0-9._-]+)$' \
  || usage_die "--space takes default, a Space id (col_...) or ext:NAME with letters, digits, '.', '_' and '-', not '$SPACE'"
# Names files and the MCP server after the Space. The server's name is a prefix of every tool name, which clients limit
# to 64 characters, so it is kept short.
case "$SPACE" in ext:*) SLUG=$(printf '%s' "${SPACE#ext:}" | tr '._' '--') ;; *) SLUG="$NAME" ;; esac
SLUG=$(printf '%s' "$SLUG" | cut -c1-24 | sed -E 's/^-+//; s/-+$//')
[ -n "$SLUG" ] || SLUG=$NAME
SERVER="mirabase-$SLUG"
CONFIG="$HOME/.config/mirabase"

AGENT_NAMES=""
if [ "$AGENTS" = yes ]; then
  AGENT_NAMES=$(manifest '.agents[].name')
  if [ -n "$ONLY_AGENTS" ]; then
    for name in $(printf '%s' "$ONLY_AGENTS" | tr ',' ' '); do
      printf '%s\n' "$AGENT_NAMES" | grep -Fxq -- "$name" || usage_die "the template has no agent '$name' (it has: $(printf '%s' "$AGENT_NAMES" | tr '\n' ' '))"
    done
    AGENT_NAMES=$(printf '%s' "$ONLY_AGENTS" | tr ',' '\n')
  fi
fi
agent_field() { manifest --arg name "$1" '.agents[] | select(.name == $name) | '"$2"; }
agent_access() { if [ -n "$ACCESS" ]; then printf '%s\n' "$ACCESS"; else agent_field "$1" .access; fi; }
key_file() { printf '%s/agent-%s-%s.env' "$CONFIG" "$SLUG" "$1"; }
# Two files for each folder and the Space it is synced with. They are named by the Space's id: its name can be too long for
# a file name, and the Space can be given by either. folder- says that a run synced the two; branch- names the branch of a
# run until it is merged.
link_file() { printf '%s/%s-%s-%s.txt' "$CONFIG" "$1" "$SPACE_ID" "$(printf '%s' "$LINK" | cksum | cut -d ' ' -f 1)"; }
folder_file() { link_file folder; }
branch_file() { link_file branch; }
# The links of the folder while `sync` runs: see take_links.
links_file() { printf '%s/links-%s.txt' "$CONFIG" "$(printf '%s' "$FOLDER" | cksum | cut -d ' ' -f 1)"; }
instructions_file() { printf '%s/instructions-%s-%s.md' "$CONFIG" "$SLUG" "$1"; }
# What a file's path looks like in a command the reader copies.
short() { case "$1" in "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;; *) printf '%s' "$1" ;; esac; }
access_text() {
  case "$1" in
    read) echo "reads only" ;;
    review) echo "reads and adds files; its changes to files of others wait for a person" ;;
    *) echo "reads and writes" ;;
  esac
}
sample_files() { (cd "$FILES" && find . -type f ! -path '*/.*' | LC_ALL=C sort); }

if [ -n "$FOLDER" ]; then
  [ -d "$FOLDER" ] || die "there is no folder $FOLDER"
  # Without links in it, so that one folder is one folder, whatever way led to it.
  FOLDER=$(cd "$FOLDER" && pwd -P)
  # Links are out of the folder while it is synced, and without its rules `sync` would upload what they leave out.
  [ ! -L "$FOLDER/.mirabaseignore" ] || die "$FOLDER/.mirabaseignore is a symbolic link. Links are not in the folder while it is synced, so what
this file leaves out would be uploaded. Nothing was sent. Put the file itself there, then run this again:
  cd $(printf '%q' "$FOLDER") && cp -L .mirabaseignore .mirabaseignore.new && mv .mirabaseignore.new .mirabaseignore; cd -
If the link leads nowhere, that fails: write the file anew"
  [ "$DRY" = yes ] || command -v mirabase >/dev/null 2>&1 || die "--folder needs the mirabase CLI. Install it, then run this again:
  npm install -g @mirabase/cli
or
  brew tap mirabase/tap && brew trust --tap mirabase/tap && brew install mirabase/tap/mirabase"
  # `sync` of 0.11.8 and earlier deletes notes from the folder in several cases: a refused upload, two names the server
  # takes for one, an abandoned branch. It also leaves notes out without a word. There is no safe way around all of them.
  # Its help tells the versions apart; the version number does not, because every build of a checkout calls itself dev.
  if [ "$DRY" = no ]; then
    case "$(mirabase drain --help 2>&1 || true)" in
      *"sync keeps a file it could not upload"*) ;;
      *) die "--folder needs a mirabase CLI newer than 0.11.8, because 'mirabase sync' of that version can delete notes from your
folder. Nothing was sent. Update it (npm install -g @mirabase/cli@latest, or brew upgrade mirabase). While 0.11.8 is still
the newest release, build the one of this checkout with Go, then run this again:
  cd $(printf '%q' "$ROOT/clients/mirabase-cli") && go build -o bin/mirabase ./cmd/mirabase && export PATH=\"\$PWD/bin:\$PATH\" && cd -" ;;
    esac
    # A CLI that does not name what the rules leave out also misreads some of them, as every one with a letter outside
    # ASCII, and takes a note for deleted that iCloud Drive replaced with the placeholder .NAME.icloud.
    if [ -e "$FOLDER/.mirabaseignore" ] || [ -n "$(find "$FOLDER" -type f -name '.*.icloud' 2>/dev/null | head -n 1)" ]; then
      case "$(mirabase sync --help 2>&1 || true)" in
        *"left out by .mirabaseignore"*) ;;
        *) die "this folder needs a newer mirabase CLI. The one you have can upload notes that .mirabaseignore names, and delete notes in
the Space that are only in iCloud here. Nothing was sent. Install the newest release (npm install -g @mirabase/cli@latest,
or brew upgrade mirabase). If that one is refused too, build the CLI from the newest main, as the README of the template
second-brain shows" ;;
      esac
    fi
  fi
fi

# ---- --dry-run ---------------------------------------------------------------------------------------------------------

if [ "$DRY" = yes ]; then
  case "$TARGET" in
    starter) where="the starter${PROJECT:+ (Compose project $PROJECT)}" ;;
    self-host) where="the one-machine stack of this checkout" ;;
    container) where="the container $CONTAINER" ;;
    cloud) where="Mirabase Cloud ($CLOUD_URL)" ;;
    *) where="${MIRABASE_API_URL:-the server in MIRABASE_API_URL (not set)}" ;;
  esac
  title "$(manifest .title) (dry run: nothing is sent and nothing is written)"
  say "Server     ${URL_ARG:-$where}"
  say "Space      $SPACE, created when it does not exist; refused when it holds something else$([ "$ADD" = no ] || echo " (--add-to-existing: allowed)")"
  if [ -n "$FOLDER" ]; then
    say "Files      your folder $(short "$FOLDER"), with mirabase sync"
  else
    say "Files      $(sample_files | wc -l | tr -d ' ') from $(short "$FILES")"
    sample_files | sed 's|^\.|             |'
  fi
  for name in $AGENT_NAMES; do
    say "Agent      $name: $(access_text "$(agent_access "$name")")"
    say "             key           $(short "$(key_file "$name")")$([ ! -e "$(key_file "$name")" ] || echo " (exists: checked and kept)")"
    say "             instructions  $(short "$(instructions_file "$name")")"
  done
  if [ -n "$ASK" ]; then say "Question   $ASK"
  elif [ -z "$FOLDER" ] && [ "$EMPTY" = no ]; then
    manifest ".questions[$FIRST]"' | "Question   \(.ask)\n             must cite     \(.file)"'
  fi
  exit 0
fi

# ---- the server and its key --------------------------------------------------------------------------------------------

exported() { printf '%s\n' "$1" | sed -n "s/^export $2='\(.*\)'\$/\1/p" | tail -n 1; }
take_env() {
  # take_env <export lines> <what to do when they are missing>
  MIRABASE_API_URL=$(exported "$1" MIRABASE_API_URL)
  MIRABASE_API_KEY=$(exported "$1" MIRABASE_API_KEY)
  [ -n "$MIRABASE_API_URL" ] && [ -n "$MIRABASE_API_KEY" ] || die "$2"
}
case "$TARGET" in
  starter)
    command -v docker >/dev/null 2>&1 || die "docker is not installed"
    lines=$(cd "$ROOT" && docker compose -f compose.quickstart.yml ${PROJECT:+-p "$PROJECT"} exec -T engine node dist/starter/main.js env 2>&1 </dev/null) || lines="# $lines"
    take_env "$lines" "the starter does not answer ($(printf '%s' "$lines" | head -n 1)). Start it in $ROOT, then run this again:
  docker compose -f compose.quickstart.yml up -d --wait
(under another Compose project name: -p NAME)" ;;
  container)
    command -v docker >/dev/null 2>&1 || die "docker is not installed"
    lines=$(docker exec "$CONTAINER" /opt/mirabase/all-in-one/start.sh env 2>&1 </dev/null) || lines="# $lines"
    take_env "$lines" "no all-in-one container named '$CONTAINER' answers ($(printf '%s' "$lines" | head -n 1)): docs/self-hosting.md, \"The all-in-one image\", has the docker run line" ;;
  self-host)
    lines=$("$ROOT/scripts/self-host.sh" client-env 2>/dev/null) || lines=""
    take_env "$lines" "no root key of a one-machine stack in this checkout: run './scripts/self-host.sh up' first" ;;
  cloud)
    MIRABASE_API_URL=$CLOUD_URL
    [ -n "${MIRABASE_API_KEY:-}" ] || die "set MIRABASE_API_KEY to a key you create on the Agents page of https://console.mirabase.io, then run this again" ;;
  env)
    [ -n "${MIRABASE_API_URL:-}" ] && [ -n "${MIRABASE_API_KEY:-}" ] || die "say which Mirabase to use: --starter, --self-host, --container NAME or --cloud, or set MIRABASE_API_URL and MIRABASE_API_KEY" ;;
esac
API=${URL_ARG:-$MIRABASE_API_URL}
API=${API%/}
ADMIN_KEY=$MIRABASE_API_KEY
unset MIRABASE_API_KEY
printf '%s' "$API" | grep -Eq '^https?://[A-Za-z0-9._:-]+$|^https?://\[[0-9A-Fa-f:]+\](:[0-9]+)?$' || die "the address must be http(s)://HOST[:PORT], not '$API'"
# The key is not sent in the clear across the internet: the same rule as the Claude Code plugin's hooks.
host=${API#*://}; case "$host" in \[*) host=${host%%]*}; host=${host#[} ;; *) host=${host%%:*} ;; esac
case "$API" in
  http://*)
    printf '%s' "$host" | grep -Eq '^(localhost|127\.[0-9.]+|::1|10\.[0-9.]+|192\.168\.[0-9.]+|172\.(1[6-9]|2[0-9]|3[01])\.[0-9.]+|.+\.(local|internal|localhost))$' \
      || die "$API is not on this machine or a private network, and http would send the key unencrypted: use https" ;;
esac
printf '%s' "$ADMIN_KEY" | grep -Eq '^[A-Za-z0-9._~-]+$' || die "the key in MIRABASE_API_KEY does not look like a Mirabase key"

TMP=$(mktemp -d)
UPLOADED=""
cleanup() {
  local status=$?
  trap - EXIT
  put_links || warn "the next run tries again to put back the links in $(short "$(links_file)")"
  # The archive is only a carrier for the import: it goes to the Space's trash, also when a later step failed.
  [ -z "$UPLOADED" ] || api "$ADMIN_KEY" DELETE "/v2/spaces/$SPACE_ID/files?path=$UPLOADED" || true
  rm -rf "$TMP"
  exit "$status"
}
# Links in the folder of --folder are out of it while `sync` runs. `sync` would upload them to the branch, but a merge
# leaves links out, so the next `sync` would take them for deleted in the Space, or put the Space's old copy of a note
# in the place of the link that replaced it. The list is in a file, so that the run after one that was killed finds it.
take_links() {
  local link target
  put_links || die "the links of an earlier run could not be put back. $(short "$(links_file)") lists them. Nothing was synced"
  (cd "$FOLDER" && find . -type l -print0) >"$TMP/found" 2>/dev/null || true
  [ -s "$TMP/found" ] || return 0
  while IFS= read -r -d '' link; do
    target=$(readlink "$FOLDER/$link") || die "cannot read the link $FOLDER/$link. Nothing was synced"
    printf '%s\0%s\0' "$link" "$target"
  done <"$TMP/found" >"$TMP/links"
  cp "$TMP/links" "$(links_file).new" && mv "$(links_file).new" "$(links_file)" || die "cannot write $(links_file). Nothing was synced"
  say "Files      left out, because they are links: $(LC_ALL=C tr '\0' '\n' <"$TMP/found" | LC_ALL=C sed 's|^\./||' | LC_ALL=C tr -d '\000-\011\013-\037\177' \
    | LC_ALL=C awk 'NR <= 10 { list = list (NR > 1 ? ", " : "") $0 } END { print list (NR > 10 ? " and " NR - 10 " more" : "") }')"
  while IFS= read -r -d '' link; do
    rm -f "$FOLDER/$link" || die "cannot take the link $FOLDER/$link out of the folder for the sync. Nothing was synced"
  done <"$TMP/found"
}
put_links() {
  # Puts back what take_links took out. Fails, and keeps the list, when a link could not be put back.
  local link target place aside ending count failed=no
  [ -n "$FOLDER" ] && [ -s "$(links_file)" ] || return 0
  while IFS= read -r -d '' link && IFS= read -r -d '' target; do
    place="$FOLDER/${link#./}"
    [ ! -L "$place" ] || continue
    if [ -e "$place" ] && ! rmdir "$place" 2>/dev/null; then
      # From the Space, by `sync`, or from a person after a run was killed. It stays, under another name.
      ending="" aside=$place count=1
      case "${place##*/}" in ?*.*) ending=".${place##*.}" aside=${place%.*} ;; esac
      while [ -e "$aside (in place of a link$([ "$count" = 1 ] || printf ' %s' "$count"))$ending" ]; do count=$((count + 1)); done
      aside="$aside (in place of a link$([ "$count" = 1 ] || printf ' %s' "$count"))$ending"
      if mv "$place" "$aside"; then warn "something else was in the place of the link $place. It is now $aside"
      else failed=yes; continue; fi
    fi
    mkdir -p "$(dirname "$place")" && ln -s -- "$target" "$place" || { warn "could not put back the link $place to $target"; failed=yes; }
  done <"$(links_file)"
  [ "$failed" = no ] || return 1
  rm -f "$(links_file)"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

API_SECONDS=60
api() {
  # api <key> <method> <path> [JSON body | @file [header ...]]: sets RESPONSE and API_STATUS; fails unless the status is
  # 2xx. The key goes to curl on standard input, not on its command line. A 429 is retried after the time the server names.
  local key=$1 method=$2 path=$3 body=${4:-} try=0 wait header type="application/json" direct="127.0.0.1,localhost,::1"
  local -a args
  args=(-sS -X "$method" --noproxy "$direct" --max-time "$API_SECONDS" -D "$TMP/headers" -o "$TMP/body" -w '%{http_code}' --config -)
  if [ -n "$body" ]; then
    case "$body" in @*) type="application/x-tar" ;; esac
    args+=(-H "Content-Type: $type" --data-binary "$body")
    case "$body" in @*) args+=(-H "If-None-Match: *") ;; esac
  fi
  for header in "${@:5}"; do args+=(-H "$header"); done
  while :; do
    : >"$TMP/headers"; : >"$TMP/body"
    API_STATUS=$(printf 'header = "Authorization: Bearer %s"\n' "$key" | curl "${args[@]}" "$API$path" 2>"$TMP/curl-error") || API_STATUS=000
    RESPONSE=$(cat "$TMP/body")
    [ "$API_STATUS" = 429 ] && [ "$try" -lt 3 ] || break
    try=$((try + 1))
    wait=$(tr -d '\r' <"$TMP/headers" | sed -n 's/^[Rr]etry-[Aa]fter: *\([0-9][0-9]*\)$/\1/p' | tail -n 1)
    wait=${wait:-5}; [ "$wait" -le 60 ] || wait=60
    sleep "$wait"
  done
  [ "${API_STATUS:0:1}" = 2 ]
}
# field <jq arguments>: a value of the last response; fails when it is missing, null or false.
field() { printf '%s' "$RESPONSE" | jq -er "$@" 2>/dev/null; }
reason() {
  # Why the last request failed, in the server's words.
  if [ "$API_STATUS" = 000 ]; then printf 'no answer from %s: %s' "$API" "$(head -n 1 "$TMP/curl-error")"
  else printf 'HTTP %s: %s' "$API_STATUS" "$(field '"\(.error.code): \(.error.message)"' | LC_ALL=C tr -d '\000-\037\177' || true)"; fi
}

title "$(manifest .title)"
api "$ADMIN_KEY" GET /v2/whoami || {
  [ "$API_STATUS" != 401 ] || die "$API refused the key ($(reason))"
  die "$(reason). If the server listens on another port, name it with --url http://127.0.0.1:PORT"
}
say "Server     $API"

# ---- the Space ---------------------------------------------------------------------------------------------------------

# The Space's description says which template made it and whether that finished, so that a second run knows its own work.
SUMMARY=$(manifest .summary)
MADE_BY="$NAME"
[ "$EMPTY" = no ] || MADE_BY="$NAME, empty structure"
DONE_MARK="(Mirabase template: $MADE_BY)"
OPEN_MARK="(Mirabase template: $MADE_BY, installing)"
STATE=new
if api "$ADMIN_KEY" GET "/v2/spaces/$SPACE"; then
  case "$(field '.description // ""' || true)" in
    *"$DONE_MARK") STATE=installed ;;
    *"$OPEN_MARK") STATE=interrupted ;;
    *) STATE=other ;;
  esac
elif [ "$API_STATUS" = 404 ] && [ "${SPACE#ext:}" != "$SPACE" ]; then
  api "$ADMIN_KEY" PUT "/v2/spaces/$SPACE" "$(jq -nc --arg name "$(manifest .title)" --arg text "$SUMMARY $OPEN_MARK" '{name: $name, description: $text}')" \
    || die "cannot create the Space $SPACE ($(reason)). It needs a key that may manage Spaces; or create the Space in the console and pass its id with --space col_..."
else
  die "cannot read the Space $SPACE ($(reason))"
fi
SPACE_ID=$(field .id) && printf '%s' "$SPACE_ID" | grep -Eq '^[A-Za-z0-9_-]+$' || die "the server's answer names no Space id"
SPACE_NAME=$(field .external_id || true)

space_paths() {
  # Every file path of the Space, one per line. Stops after 10,000 nodes.
  local cursor="" pages=0
  while [ "$pages" -lt 100 ]; do
    api "$ADMIN_KEY" GET "/v2/spaces/$SPACE_ID/tree?path=/&recursive=true&limit=100${cursor:+&cursor=$cursor}" || return 1
    field '.data[] | select(.kind == "file") | .path' || true
    cursor=$(field '.next_cursor | @uri' || true)
    [ -n "$cursor" ] && [ "$cursor" != null ] || return 0
    pages=$((pages + 1))
  done
}
if [ "$STATE" = other ]; then
  space_paths >"$TMP/paths" || die "cannot list the files of $SPACE ($(reason))"
  api "$ADMIN_KEY" GET "/v2/entries?space_id=$SPACE_ID&limit=1" || die "cannot list what $SPACE holds ($(reason))"
  if [ -s "$TMP/paths" ] || [ "$(field '.data | length' || echo 1)" != 0 ]; then
    missing=$(sample_files | sed 's|^\.||' | grep -Fxv -f "$TMP/paths" || true)
    if [ -z "$missing" ] && [ -z "$FOLDER" ] && [ -s "$TMP/paths" ]; then STATE=installed
    elif [ "$ADD" = no ]; then
      die "the Space $SPACE already holds something else. Nothing was changed. Choose
another one (--space ext:NAME), or pass --add-to-existing to add the files next to what is there"
    fi
  else
    STATE=empty
  fi
fi

if [ -n "$FOLDER" ]; then
  # `sync` works in both directions. A folder that was never synced with this Space would get everything in it, such as
  # the notes of another vault, so only the folder of the earlier runs goes on without a question.
  LINK="$API $SPACE_ID $FOLDER"
  case "$STATE" in
    installed | interrupted)
      if [ "$ADD" = no ] && [ "$(cat "$(folder_file)" 2>/dev/null || true)" != "$LINK" ]; then
        # An earlier run can have merged its folder and stopped right after that.
        [ "$STATE" = installed ] || space_paths >"$TMP/paths" || die "cannot list the files of $SPACE ($(reason))"
        [ "$STATE" = interrupted ] && [ ! -s "$TMP/paths" ] || die "nothing on this computer says that the Space $SPACE was filled from $(short "$FOLDER"). Syncing would write
the Space's files into that folder. Nothing was changed. Choose another Space (--space ext:NAME), or pass --add-to-existing to bring both together"
      fi ;;
  esac
  mkdir -p "$CONFIG" && printf '%s\n' "$LINK" >"$(folder_file)" || die "cannot write $(folder_file)"
fi

# ---- the files ---------------------------------------------------------------------------------------------------------

STARTED=$SECONDS
follow_job() {
  # follow_job <id> <what it is>: waits for the job and sets JOB_STATUS to how it ended.
  local until=$((SECONDS + WAIT))
  while :; do
    api "$ADMIN_KEY" GET "/v2/jobs/$1" || die "cannot follow the $2 ($(reason))"
    JOB_STATUS=$(field .status || true)
    case "$JOB_STATUS" in queued | running) ;; *) return 0 ;; esac
    [ "$SECONDS" -lt "$until" ] || die "the $2 did not finish in $WAIT s (job $1). Run this again: it goes on where it stopped"
    sleep 1
  done
}
import_samples() {
  local entry job count
  # Pax headers carry names in any language; macOS would otherwise add its own metadata files.
  (cd "$FILES" && sample_files | COPYFILE_DISABLE=1 tar --format=pax -cf "$TMP/files.tar" -T -)
  local path="/template-$NAME-$$.tar"
  # Set before the upload, so that a stop in the middle of it leaves nothing behind either.
  UPLOADED=$path
  api "$ADMIN_KEY" PUT "/v2/spaces/$SPACE_ID/files?path=$path" "@$TMP/files.tar" || {
    [ "$API_STATUS" != 412 ] || UPLOADED=""
    die "cannot upload the files ($(reason))"
  }
  entry=$(field .entry.id) || die "the server's answer names no uploaded file"
  api "$ADMIN_KEY" POST "/v2/spaces/$SPACE_ID/imports" "$(jq -nc --arg id "$entry" '{source_entry_id: $id, path: "/", on_conflict: "skip"}')" \
    || die "cannot start the import ($(reason))"
  job=$(field .job_id) || die "the server's answer names no import job"
  follow_job "$job" import
  [ "$JOB_STATUS" = succeeded ] || die "the import ended as '$JOB_STATUS': $(field '.error.message // .error.code // "no reason given"' || true). Run this again: it goes on where it stopped"
  [ "$(field '.result.failed // 0' || echo 0)" = 0 ] || die "$(field .result.failed) files were not imported: $(field '[.result.failures[]?.code] | unique | join(", ")' || true)"
  count=$(field '.result | "\(.created) written, \(.skipped) already there"' || true)
  # `skip` counts the archive's own members only; the archive itself goes to the trash now.
  api "$ADMIN_KEY" DELETE "/v2/spaces/$SPACE_ID/files?path=$path" && UPLOADED="" || warn "could not remove $path from the Space ($(reason))"
  UPLOADED=""
  say "Files      $count"
}
cli_state() {
  # Prints the folder in which the CLI remembers what it synced between this folder and this Space; nothing if there is
  # none. The CLI has one for each spelling of the two: the Space by its name or its id, the folder with or without links
  # in its path. The one used last knows the folder as it is.
  local file dir last=""
  for file in "${MIRABASE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/mirabase}"/*/meta.json; do
    dir=$(jq -er --arg api "$API" --arg given "$SPACE" --arg id "$SPACE_ID" --arg name "ext:$SPACE_NAME" \
      'select(.api_url == $api and (.space == $given or .space == $id or .space == $name)) | .dir' "$file" 2>/dev/null) || continue
    [ "$(cd "$dir" 2>/dev/null && pwd -P)" = "$FOLDER" ] || continue
    [ -n "$last" ] && [ ! "$file" -nt "$last" ] || last=$file
  done
  [ -z "$last" ] || dirname "$last"
}
branch_state() {
  # branch_state <id or name>: sets FOUND to active, merged, abandoned (or expired) or gone, and FOUND_ID.
  FOUND_ID=""
  if api "$ADMIN_KEY" GET "/v2/spaces/$SPACE_ID/branches/$1"; then
    FOUND=$(field .state) && FOUND_ID=$(field .id) || die "the server's answer names no state or id of the branch $1"
  elif [ "$API_STATUS" = 404 ]; then FOUND=gone
  else die "cannot read the branch $1 of an earlier run ($(reason)). Nothing was synced"; fi
}
opened_after_sync() {
  # Whether the branch of the last answer was opened after the CLI last synced the folder, or that cannot be told.
  local opened synced
  opened=$(field '.created_at | sub("[.][0-9]+"; "") | fromdateiso8601') || return 0
  synced=$(date -r "$CLI_STATE/sync-manifest.json" +%s 2>/dev/null) || return 0
  [ "$opened" -gt "$synced" ]
}
cli_access() {
  # The lines that give the reader's shell the address and the key of this server, for a mirabase command. They show no key.
  local url=$URL_ARG
  case "$TARGET" in
    starter) printf '  eval "$(cd %q && docker compose -f compose.quickstart.yml%s exec -T engine node dist/starter/main.js env)"\n' "$ROOT" "${PROJECT:+ -p $(printf '%q' "$PROJECT")}" ;;
    container) printf '  eval "$(docker exec %q /opt/mirabase/all-in-one/start.sh env)"\n' "$CONTAINER" ;;
    self-host) printf '  eval "$(%q client-env)"\n' "$ROOT/scripts/self-host.sh" ;;
    *) url=$API ;;
  esac
  [ -z "$url" ] || printf '  export MIRABASE_API_URL=%s\n' "$API"
}
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d ' ' -f 1; }
differing_notes() {
  # differing_notes <branch id>: the notes of the folder that the branch deletes or has with another text, one per line.
  local cursor="" change sum path
  while :; do
    api "$ADMIN_KEY" GET "/v2/spaces/$SPACE_ID/branches/$1/diff?limit=100${cursor:+&cursor=$cursor}" || return 1
    cursor=$(field '.next_cursor | @uri' || true)
    field '.data[] | select(.change == "deleted" or .kind == "file") | .change, (.sha256 // ""), .path' \
      | while IFS= read -r change && IFS= read -r sum && IFS= read -r path; do
        # A link in the place of a note is not the note.
        [ ! -L "$FOLDER$path" ] || continue
        if [ "$change" = deleted ]; then
          # A folder counts when there is a file in it.
          [ -z "$(find "$FOLDER$path" -type f 2>/dev/null | head -n 1)" ] || printf '%s (deleted there)\n' "$path"
        elif [ -f "$FOLDER$path" ] && [ "$(sha256 2>/dev/null <"$FOLDER$path")" != "$sum" ]; then printf '%s (another text there)\n' "$path"
        fi
      done || true
    [ -n "$cursor" ] && [ "$cursor" != null ] || return 0
  done
}
find_unmerged() {
  # Sets BRANCH to the branch the folder is on when that one was never merged, or to nothing. What is only on such a
  # branch leaves the folder when `sync` moves to another one, so it is always merged first. The CLI knows which branch
  # the folder is on, also when someone ran `mirabase sync` by hand. The branch an earlier run recorded can be another
  # one: what it holds is then neither in the folder nor in the Space, and is merged before anything is synced.
  local recorded last
  BRANCH=""
  recorded=$(cat "$(branch_file)" 2>/dev/null) || recorded=""
  last=$(jq -r '[.branch_id, .branch] | map(select(. != null and . != ""))[0] // "" | @uri' "$CLI_STATE/meta.json" 2>/dev/null) || last=""
  if [ -n "$last" ]; then
    branch_state "$last"
    # The state of CLI 0.11.8 has only the branch's name, which can belong to a branch of somebody else by now.
    [ "$FOUND" = gone ] || [ "$FOUND_ID" = "$last" ] || ! opened_after_sync || FOUND=gone FOUND_ID=""
    # The CLI knows what to do with a branch that is merged, abandoned or gone.
    [ "$FOUND" != active ] || BRANCH=$FOUND_ID
    [ "$recorded" != "${FOUND_ID:-$last}" ] || return 0
  fi
  [ -n "$recorded" ] || return 0
  branch_state "$recorded"
  case "$FOUND" in
    active)
      [ -n "$last" ] || { BRANCH=$FOUND_ID; return 0; }
      differing_notes "$FOUND_ID" >"$TMP/differ" || die "cannot read what an earlier run left on the branch $FOUND_ID ($(reason)). Nothing was synced"
      if [ -s "$TMP/differ" ]; then
        warn "an earlier run left the branch $FOUND_ID, and these notes in your folder are not what it has:"
        LC_ALL=C tr -d '\000-\011\013-\037\177' <"$TMP/differ" | sed 's/^/  /' >&2
        die "nothing was merged and nothing was synced, because going on would put what the branch has in the place of your notes.
Move them out of the folder and run this again. Then put back those you want to keep, and run this once more"
      fi
      if ! merge_branch "$FOUND_ID" abort; then
        [ "$CONFLICTS" != "[]" ] || die "an earlier run left notes on the branch $FOUND_ID, and merging them failed ($MERGE_ERROR). Nothing was synced"
        warn "an earlier run left the branch $FOUND_ID, and these notes on it changed in the Space since:"
        list_conflicts . >&2
        die "nothing was merged and nothing was synced, because only you can say which text is right. To see the branch's texts,
with the key of this run in MIRABASE_API_KEY:
$(cli_access)
  mirabase branch diff $FOUND_ID --space $SPACE_ID
To keep the Space's texts of these notes (or the branch's, with keep_branch), then run this again:
  mirabase branch merge $FOUND_ID --space $SPACE_ID --on-conflict keep_main --message 'Import notes'"
      fi
      say "Files      merged the branch $FOUND_ID of an earlier run" ;;
    abandoned)
      warn "the branch $FOUND_ID of an earlier run was abandoned or has expired. Notes that were only there are not in your folder.
For some days this shows them, with the key of this run in MIRABASE_API_KEY:
$(cli_access)
  mirabase branch diff $FOUND_ID --space $SPACE_ID" ;;
  esac
}
merge_branch() {
  # merge_branch <branch id> <abort | keep_branch | keep_main> [JSON list of paths]: fails with MERGE_ERROR, and with
  # CONFLICTS, a JSON list, when the main line has changed the same paths. Up to 1,000 paths are merged at once; more
  # become a job of the server, up to 10,000.
  local body conflicts='map({path, deleted: (.branch_version_id == null)})'
  MERGE_ERROR="" CONFLICTS="[]" MERGE_JOB=no
  body=$(jq -nc --arg message "Import $(basename "$FOLDER")" --arg choice "$2" --argjson paths "${3:-null}" \
    '{message: $message, on_conflict: $choice} + if $paths then {paths: $paths} else {} end')
  API_SECONDS=300
  if api "$ADMIN_KEY" POST "/v2/spaces/$SPACE_ID/branches/$1/merge" "$body" "Prefer: respond-async" "Idempotency-Key: install-$1-$(date +%s)-$$-$RANDOM"; then
    API_SECONDS=60
    [ "$API_STATUS" = 202 ] || return 0
    MERGE_JOB=yes
    follow_job "$(field .job_id)" merge
    [ "$JOB_STATUS" != succeeded ] || return 0
    MERGE_ERROR="the merge ended as '$JOB_STATUS': $(field '.error.message // .error.code // "no reason given"' || true)"
    CONFLICTS=$(field -c "(.result.conflicts // []) | $conflicts") || CONFLICTS="[]"
  else
    API_SECONDS=60
    MERGE_ERROR=$(reason)
    CONFLICTS=$(field -c "(.error.conflicts // []) | $conflicts") || CONFLICTS="[]"
  fi
  return 1
}
# list_conflicts <jq filter>: the paths of the CONFLICTS it chooses, one per line.
list_conflicts() { printf '%s' "$CONFLICTS" | jq -r "map(select($1))[].path" | LC_ALL=C tr -d '\000-\011\013-\037\177' | sed 's/^/  /'; }
settle_conflicts() {
  # Merges BRANCH although the Space changed after the sync, as when an earlier run stopped before its merge. No text is
  # lost: yours goes over the Space's, which stays as a version; a note deleted here but changed there stays there.
  local mine
  while mine=$(printf '%s' "$CONFLICTS" | jq -c 'map(select(.deleted | not).path)') && [ "$mine" != "[]" ]; do
    warn "these notes changed in the Space after they were uploaded. Your text becomes the current one. The Space's text stays as
an earlier version of the note, or in the trash when the note was deleted there:"
    list_conflicts '.deleted | not' >&2
    merge_branch "$BRANCH" keep_branch "$mine" || return 1
    ! merge_branch "$BRANCH" abort || return 0
    [ "$CONFLICTS" != "[]" ] || return 1
  done
  # A job names the first 100 only, and what it does not name must not be decided unseen.
  if [ "$MERGE_JOB" = yes ] && [ "$(printf '%s' "$CONFLICTS" | jq length)" -ge 100 ]; then
    MERGE_ERROR="100 or more notes were deleted in your folder and changed in the Space since"
    return 1
  fi
  warn "these notes were deleted in your folder and changed in the Space after that. They stay in the Space, and the next run
brings them back into your folder:"
  list_conflicts . >&2
  merge_branch "$BRANCH" keep_main
}
cli_messages() {
  # What the CLI said, without its notice on the files it always leaves out.
  grep -v '^kept in the local cache only' "$TMP/cli" >&2 || true
}
sync_folder() {
  # `sync` leaves out app state such as .obsidian/ and likely secrets, and follows a .mirabaseignore (docs/sdks.md).
  local name there dir=$FOLDER space=$SPACE status=0
  export MIRABASE_API_URL=$API
  # What the CLI knows of the folder is under the spelling it was synced with, so this goes on with the same one.
  CLI_STATE=$(cli_state)
  if [ -n "$CLI_STATE" ]; then
    dir=$(jq -r .dir "$CLI_STATE/meta.json")
    space=$(jq -r .space "$CLI_STATE/meta.json")
  fi
  # A folder without one note, although notes of it were synced: a disk that is not there leaves such a folder behind. The
  # CLI keeps under `sent` what the last run uploaded, until the next one finds it on the server.
  if [ -z "$(cd "$FOLDER" && find . -type f ! -path '*/.*' | head -n 1)" ] \
    && jq -e 'any(to_entries[]; (.value.kind == "file" or .value.sent.kind == "file") and (.key | contains("/.") | not))' "$CLI_STATE/sync-manifest.json" >/dev/null 2>&1; then
    die "there is no note in $(short "$FOLDER") any more, and going on would delete the notes of the earlier runs in the Space too.
Nothing was synced. If the folder is on another disk, connect it. If its notes are only in iCloud, download them. If you did delete them all, delete them in the Space as
well, or put a new note into the folder first"
  fi
  find_unmerged
  if [ -n "$BRANCH" ]; then
    say "Files      going on with the branch $BRANCH of an earlier run"
  else
    name="import-$(date +%Y%m%d-%H%M%S)"
    MIRABASE_API_KEY=$ADMIN_KEY mirabase branch create "$name" --space "$SPACE_ID" >"$TMP/branch" 2>"$TMP/cli" \
      || { cat "$TMP/cli" >&2; die "could not make the branch $name; nothing in the Space changed"; }
    # By its id, not its name: a name can go to another branch later.
    BRANCH=$(jq -er .id "$TMP/branch" 2>/dev/null) || die "the mirabase CLI named no id for the branch $name; nothing on the main line of the Space changed"
  fi
  # Before the sync, so that a stop at any point after it is known to the next run.
  printf '%s\n' "$BRANCH" >"$(branch_file)" || die "cannot write $(branch_file); nothing was synced"
  take_links
  MIRABASE_API_KEY=$ADMIN_KEY mirabase sync "$dir" --space "$space" --branch "$BRANCH" --once >"$TMP/report" 2>"$TMP/cli" || status=$?
  put_links || die "the notes are on the branch $BRANCH and not merged. Correct what the lines above name, then run this again"
  case "$status" in
    0) cli_messages ;;
    3) # Everything is uploaded. `sync` kept both texts of a note, or names the one it replaced. The note can have changed on
      # one side only: the CLI cannot tell once the server has removed the merged branch.
      cli_messages
      warn "these notes differed between your folder and the Space:"
      grep -E '^  (conflict|overwritten) ' "$TMP/report" >&2 || cat "$TMP/report" >&2
      # Said once: without this, every later run would name them again.
      MIRABASE_API_KEY=$ADMIN_KEY mirabase drain "$dir" --ack >/dev/null 2>&1 || true ;;
    *) cat "$TMP/cli" "$TMP/report" >&2; die "mirabase sync failed; nothing on the main line of the Space changed. Correct what it names above, then
run this again: it goes on with the same branch, or with a new one when that has been merged" ;;
  esac
  sed -n 's/^  left out by/Files      left out by/p' "$TMP/report"
  there=$(sed -n 's/^  still on the server from before, and no longer synced: //p' "$TMP/report")
  [ -z "$there" ] || warn ".mirabaseignore names these, but an earlier run uploaded them, and they are still in the Space. Delete them there
if they should not be: $there"
  if ! merge_branch "$BRANCH" abort; then
    [ "$CONFLICTS" != "[]" ] && settle_conflicts || die "the notes are on the branch $BRANCH, and merging them failed ($MERGE_ERROR).
They are still in $(short "$FOLDER") too. Run this again: it goes on with the same branch"
  fi
  rm -f "$(branch_file)"
  say "Files      $(short "$FOLDER"), merged from the branch $BRANCH"
}
case "$STATE" in
  new) say "Space      $SPACE (new)" ;;
  empty) say "Space      $SPACE (it was empty)" ;;
  interrupted) say "Space      $SPACE (an earlier run stopped; going on)" ;;
  installed) say "Space      $SPACE (installed before)" ;;
  *) say "Space      $SPACE (it holds other things; files already there stay as they are)" ;;
esac
if [ -n "$FOLDER" ]; then sync_folder
elif [ "$STATE" = installed ]; then say "Files      left as they are"
else import_samples; fi
case "$STATE" in
  new | empty | interrupted)
    # A Space someone made by hand keeps its own description when the key may not change it.
    api "$ADMIN_KEY" PATCH "/v2/spaces/$SPACE_ID" "$(jq -nc --arg text "$SUMMARY $DONE_MARK" '{description: $text}')" \
      || warn "could not write the Space's description ($(reason))" ;;
esac

until=$((SECONDS + WAIT)) last=""
while :; do
  api "$ADMIN_KEY" GET "/v2/spaces/$SPACE_ID/processing" || die "cannot read the Space's progress ($(reason))"
  pending=$(field '.counts.queued + .counts.processing' || echo 0)
  [ "$pending" != 0 ] || break
  if [ "$SECONDS" -ge "$until" ]; then
    if [ "$ALL" = yes ]; then
      die "$pending files are still being indexed after $WAIT s; raise --wait to check all sample questions once indexing finishes"
    fi
    warn "$pending files are still being indexed after $WAIT s; they are found by their words now, and by meaning later"
    break
  fi
  if [ "$pending" != "$last" ] && [ -t 1 ]; then printf '%sIndexing   %s to go%s\n' "$DIM" "$pending" "$RESET"; fi
  last=$pending
  sleep 1
done
failed=$(field .counts.failed || echo 0)
[ "$failed" = 0 ] || warn "$failed files could not be indexed; the console's Files page says why"
[ "$STATE" = installed ] && [ -z "$FOLDER" ] || say "Searchable after $((SECONDS - STARTED)) s"

# ---- the agents --------------------------------------------------------------------------------------------------------

abandon_agent() {
  # Nothing half made can act: the key is revoked and the agent loses its capabilities.
  [ -z "${2:-}" ] || api "$ADMIN_KEY" DELETE "/v2/api-keys/$2" || warn "could not revoke the key $2 ($(reason)): revoke it on the console's Agents page"
  api "$ADMIN_KEY" PATCH "/v2/principals/$1" '{"grant_capabilities": []}' || warn "could not clear the capabilities of the agent $1 ($(reason)): clear them with PATCH /v2/principals/$1"
}
file_value() { sed -n -E "s/^export $2='(.*)'\$/\\1/p" "$1" | tail -n 1; }
FAILED=no READY_AGENTS="" QUESTION_KEY=$ADMIN_KEY
connect_agent() {
  # connect_agent <name>: the steps of docs/mcp.md, "Give the agent its own key" (scripts/self-host.sh agent does the
  # same for one agent), with the write mode the template asks for. Returns 1 when no key could be made.
  local name=$1 file access caps member agent_id key_id token other
  file=$(key_file "$name")
  access=$(agent_access "$name")
  case "$access" in
    read) caps='["knowledge:read"]' member='{"role": "viewer"}' ;;
    review) caps='["knowledge:read", "knowledge:write", "memory:candidate"]' member='{"role": "editor", "write_mode": "proposal"}' ;;
    *) caps='["knowledge:read", "knowledge:write", "memory:candidate", "memory:confirm"]' member='{"role": "editor", "write_mode": "direct"}' ;;
  esac
  if [ -e "$file" ]; then
    token=$(file_value "$file" AGENT_KEY)
    other=$(sed -n 's/^# Space: //p' "$file" | tail -n 1)
    if [ "$(file_value "$file" MIRABASE_API_URL)" != "$API" ]; then
      warn "$(short "$file") is for another server, so it was left alone. Move it away, or choose another Space name, and run this again"
      return 1
    fi
    if [ -n "$other" ] && [ "${other##* }" != "$SPACE_ID" ]; then
      warn "$(short "$file") belongs to the Space ${other% *}, so it was left alone. File names use the first 24 characters of a Space's name: choose a name that differs in them"
      return 1
    fi
    if ! printf '%s' "$token" | grep -Eq '^[A-Za-z0-9._~-]+$' || ! api "$token" GET "/v2/spaces/$SPACE_ID"; then
      warn "the key in $(short "$file") does not open this Space. If you revoked it, delete the file and run this again"
      return 1
    fi
    if [ -n "$ACCESS" ]; then say "Agent      $name (key kept, with the access it had: change that on the console's Spaces page, under Manage access)"
    else say "Agent      $name: $(access_text "$access") (key kept)"; fi
  else
    if ! api "$ADMIN_KEY" POST /v2/principals "$(jq -nc --arg name "$name ($SLUG)" --argjson caps "$caps" '{kind: "agent", display_name: $name, grant_capabilities: $caps}')" \
      || ! agent_id=$(field .id); then
      warn "could not create the agent $name ($(reason)). That needs an unrestricted administrator key"
      return 1
    fi
    if ! api "$ADMIN_KEY" POST /v2/api-keys "$(jq -nc --arg id "$agent_id" --arg name "$SLUG-$name" --arg space "$SPACE_ID" --argjson caps "$caps" \
      '{actor_id: $id, name: $name, grant_capabilities: $caps, allowed_space_ids: [$space]}')" || ! token=$(field .token); then
      warn "could not issue the key of $name ($(reason))"
      abandon_agent "$agent_id" "$(field .id || true)"
      return 1
    fi
    key_id=$(field .id || true)
    if ! api "$ADMIN_KEY" PUT "/v2/spaces/$SPACE_ID/members/$agent_id" "$member"; then
      warn "could not add $name to the Space ($(reason))"
      abandon_agent "$agent_id" "$key_id"
      return 1
    fi
    # AGENT_AUTH is a copy for Cursor, which does not pass a variable whose name ends in _KEY to MCP servers.
    if ! (
      umask 077
      mkdir -p "$CONFIG"
      {
        printf "export MIRABASE_API_URL='%s'\n" "$API"
        printf "export AGENT_KEY='%s'\n" "$token"
        printf 'export AGENT_AUTH="$AGENT_KEY"\n'
        [ "$access" != read ] || printf 'export MIRABASE_CAPTURE=off\n'
        printf '# Space: %s %s\n' "$SPACE" "$SPACE_ID"
      } >"$file"
    ); then
      abandon_agent "$agent_id" "$key_id"
      die "cannot write $file"
    fi
    say "Agent      $name: $(access_text "$access")"
  fi
  QUESTION_KEY=$token
}
write_instructions() {
  local name=$1 source text
  source=$(agent_field "$name" .instructions)
  text=$(cat "$DIR/$source") || die "cannot read $DIR/$source"
  mkdir -p "$CONFIG"
  printf '%s\n' "${text//\{\{space\}\}/$SPACE}" >"$(instructions_file "$name")" || die "cannot write $(instructions_file "$name")"
}
for name in $AGENT_NAMES; do
  # Without its key an agent gets no instructions: a file of that name may belong to another Space.
  if connect_agent "$name"; then READY_AGENTS="$READY_AGENTS $name"; write_instructions "$name"; else FAILED=yes; fi
done

# ---- the first question ------------------------------------------------------------------------------------------------

ask() {
  # ask <question> [file] [answer] [also]: a context pack for the question, asked with the agent's own key when there is one.
  # The engine finds and ranks the passages; no chat model is involved. With a file and an answer (a sample question),
  # it prints the passage of that file that holds the answer and the place it came in, and fails when no passage does.
  # `also` (a JSON list) names the other files the full answer needs; they must be among the passages too. Otherwise it
  # prints the first three passages.
  local question=$1 file=${2:-} answer=${3:-} also=${4:-[]} found=no missing
  api "$QUESTION_KEY" POST /v2/retrieval/context "$(jq -nc --arg task "$question" --arg space "$SPACE_ID" \
    '{task: $task, space_ids: [$space], render: "json", budget_tokens: 4000}')" || { warn "the question failed ($(reason))"; return 1; }
  title "$question"
  printf '%s' "$RESPONSE" | jq -r --arg file "$file" --arg answer "$answer" --arg question "$question" --argjson also "$also" --argjson width "$WIDTH" '
    def wrap: if $width < 40 then . else reduce split(" ")[] as $word ({done: [], line: ""};
        if .line == "" then .line = $word
        elif (.line | length) + 1 + ($word | length) > $width - 4 then .done += [.line] | .line = $word
        else .line += " " + $word end) | .done + [.line] | join("\n  ") end;
    def flat: gsub("\\p{Cc}+"; " ") | gsub(" +"; " ") | gsub("^ | $"; "");
    ($answer | flat) as $a
    | ($question | ascii_downcase | [scan("[\\p{L}\\p{N}]{4,}")] | unique) as $words
    | def hit: $a != "" and .path == $file and (.text | flat | contains($a));
    # Paragraphs, list items and table rows, each without the line breaks inside it.
    def blocks: gsub("\n(?=[ \t]*([-*+|#>]|[0-9]+[.)])[ \t|#])"; "\n\n") | split("\n\n")[] | flat | select(. != "");
    # What to print of a passage: the block that holds the answer; without an expected answer, the block with the most
    # words of the question. On a tie the longest one.
    def quote: .text as $t
      | if hit then first((($t | blocks), ($t | flat)) | select(contains($a)))
        else [$t | blocks]
        | (map(select(startswith("#") | not)) as $prose | if $prose != [] then $prose else . end)
        | (map(. as $p | {$p, score: [([$words[] | select(. as $w | $p | ascii_downcase | contains($w))] | length), ($p | length)]}) | max_by(.score) | .p) // "" end | sub("^[-*+] +"; "");
    def cut: (if hit and $a != "" then (quote | split($a)[0] | length) else 0 end) as $at
      | (if $at > 200 then $at - 120 else 0 end) as $from
      | (if $from > 0 then "... " else "" end) + quote[$from:$from + 420] + (if (quote | length) > $from + 420 then " ..." else "" end);
    def source: "[\(.citation_id)] \(.path // .url // .title | flat), version \(.version_id)";
    [.items[] | select(.text)] as $items
    | ([$items[] | select(hit)][:1]) as $hits
    | ((if $hits != [] then $hits else $items[:3] end)[] | "\n  \(cut | wrap)\n  \(source)"),
      ($also[] as $path | first($items[] | select(.path == $path)) | "  with \(source)")' \
    || { warn "the server's answer could not be read"; return 1; }
  if [ -n "$file" ] && field --arg file "$file" --arg answer "$answer" '
    def flat: gsub("\\p{Cc}+"; " ") | gsub(" +"; " ") | gsub("^ | $"; "");
    ($answer | flat) as $a | [.items[] | select(.text)] as $items
    | [range($items | length) | select($items[.] | .path == $file and (.text | flat | contains($a)))][0] | select(. != null) | . + 1' >"$TMP/rank"; then found=yes; fi
  local pack=""
  pack=$(field '[.items[] | select(.text)] | length | "\(.) passage\(if . == 1 then "" else "s" end)"' || true)
  pack="$pack, $(field .tokens_used || true) tokens"
  [ "$found" = no ] || pack="number $(cat "$TMP/rank") of $pack"
  printf '\n  %s%s, found by Mirabase without a chat model%s\n' "$DIM" "$pack" "$RESET"
  if [ "$found" = yes ]; then
    missing=$(field --argjson also "$also" '($also - [.items[] | select(.text) | .path]) | select(. != []) | join(", ")' || true)
    [ -n "$missing" ] || return 0
    warn "the full answer also needs $missing, which is not among the sources"
    return 1
  fi
  [ -n "$file" ] || return 0
  if field --arg file "$file" 'any(.items[]; .path == $file)' >/dev/null; then warn "$file was found, but not the passage that answers: \"$answer\""
  else warn "the answer should come from $file, which is not among the sources"; fi
  return 1
}

# A question of the template, asked again with --ask, still knows which file and passage should answer it.
if [ -n "$ASK" ] && [ -z "$FOLDER" ] && [ "$EMPTY" = no ]; then
  known=$(manifest --arg ask "$ASK" '[.questions[].ask] | index($ask) // empty' || true)
  [ -z "$known" ] || { FIRST=$known ASK=""; }
fi
if [ -n "$ASK" ]; then
  ask "$ASK" || FAILED=yes
elif [ -z "$FOLDER" ] && [ "$EMPTY" = no ]; then
  i=$FIRST end=$((FIRST + 1))
  [ "$ALL" = no ] || { i=0; end=$(manifest '.questions | length'); }
  while [ "$i" -lt "$end" ]; do
    ask "$(manifest ".questions[$i].ask")" "$(manifest ".questions[$i].file")" "$(manifest ".questions[$i].answer")" \
      "$(manifest -c ".questions[$i].also // []")" || {
      # The files of an installed template are its owner's to change, so a second run only says that the answer moved.
      if [ "$STATE" = installed ] && [ "$ALL" = no ]; then warn "the files may have changed since the template was installed"; else FAILED=yes; fi
    }
    i=$((i + 1))
  done
fi

# ---- how to connect ----------------------------------------------------------------------------------------------------

client_lines() {
  # client_lines <client> <key file> <instructions file>
  case "$1" in
    claude-code) cat <<OUT

  Claude Code, in your project's folder:
    . $(short "$2")
    claude mcp add --transport http --scope local $SERVER "\$MIRABASE_API_URL/mcp" --header "Authorization: Bearer \$AGENT_KEY"
    cat $(short "$3") >> CLAUDE.md
OUT
      ;;
    codex) cat <<OUT

  Codex, in your project's folder (start it from a shell that has loaded the key file):
    . $(short "$2")
    codex mcp add $SERVER --url "\$MIRABASE_API_URL/mcp" --bearer-token-env-var AGENT_KEY
    cat $(short "$3") >> AGENTS.md
OUT
      ;;
    cursor) cat <<OUT

  Cursor, in .cursor/mcp.json of your project (start it from a shell that has loaded the key file, with: cursor .):
    . $(short "$2")
    {"mcpServers": {"$SERVER": {"url": "$API/mcp", "headers": {"Authorization": "Bearer \${env:AGENT_AUTH}"}}}}
    cat $(short "$3") >> AGENTS.md
OUT
      ;;
  esac
}
case "$READY_AGENTS" in
  " "*" "*) printf '\nEach agent below gets a project folder of its own: the key and the instructions differ, and a client reads one set per folder.\n' ;;
esac
FILL_PROMPT="The files in the Space are empty forms. Read this repository, its docs and its git history. Show me what you would write into them, each point with where you found it. Write it when I agree."
for name in $READY_AGENTS; do
  title "Connect $name (the last line of each block gives it the template's instructions)"
  for client in $(agent_field "$name" '.clients[]'); do client_lines "$client" "$(key_file "$name")" "$(instructions_file "$name")"; done
  if [ -n "$FOLDER" ]; then printf '\n  Restart the client, then ask it something your notes answer.\n'
  elif [ "$EMPTY" = yes ]; then printf '\n  Restart the client, then say:\n    %s\n' "$FILL_PROMPT"
  else printf '\n  Restart the client, then say:\n    %s\n' "$(agent_field "$name" .prompt)"; fi
done
if [ -z "$READY_AGENTS" ] && [ "$API" = "$CLOUD_URL" ]; then
  cat <<OUT

${BOLD}Connect an agent by signing in${RESET} (no key; choose the Space $(manifest .title) when the browser asks)

  claude mcp add --transport http --scope local $SERVER $API/mcp/full     # then /mcp, Authenticate
  codex mcp add $SERVER --url $API/mcp/full && codex mcp login $SERVER
OUT
fi
[ "$FAILED" = no ] || { printf '\n' >&2; die "not everything worked: see the warnings above. Running this again is safe"; }
