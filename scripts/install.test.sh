#!/usr/bin/env bash
# Run with bash scripts/install.test.sh. Runs scripts/install.sh against a stand-in `docker` that fails if it is called:
# no container, no network, and nothing outside a temporary directory is touched. Checks --help and -h (also piped into
# `sh`), an unknown option, and that no file or directory is created; then, with a `docker` whose `up` fails, which
# Compose project the installer has `doctor` check; then, with a `docker` that works, which engine image and port an
# upgrade and a later start use, which upgrades are refused, and how the root key reaches curl.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/home" "$tmp/work"

# The stand-in Docker: records the call and fails.
cat >"$tmp/bin/docker" <<'MOCK'
#!/usr/bin/env bash
echo "docker $*" >> "$(dirname "$0")/docker.called"
exit 1
MOCK
chmod +x "$tmp/bin/docker"

failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }
# run <label> <expected exit code> <command…>: runs in a fresh working directory and home with the stand-in docker first
# on PATH; sets OUT and ERR, and fails if docker ran or anything was created.
run() {
  label=$1 want=$2
  shift 2
  rm -rf "${tmp:?}/work" "${tmp:?}/home" "${tmp:?}/bin/docker.called"
  mkdir -p "$tmp/work" "$tmp/home"
  RC=0
  OUT=$(cd "$tmp/work" && env -u MIRABASE_DIR -u MIRABASE_PORT HOME="$tmp/home" PATH="$tmp/bin:$PATH" "$@" 2>"$tmp/stderr") || RC=$?
  ERR=$(cat "$tmp/stderr")
  [ "$RC" = "$want" ] || fail "$label: exited $RC, expected $want: $OUT$ERR"
  [ ! -e "$tmp/bin/docker.called" ] || fail "$label: ran docker: $(cat "$tmp/bin/docker.called")"
  [ -z "$(ls -A "$tmp/work")" ] || fail "$label: created in the working directory: $(ls -A "$tmp/work")"
  [ -z "$(ls -A "$tmp/home")" ] || fail "$label: created in HOME: $(ls -A "$tmp/home")"
}
expect() { # expect <label> <text that OUT contains>
  case "$OUT" in *"$2"*) ;; *) fail "$1: expected '$2' in: $OUT" ;; esac
}

# 1. --help prints the usage on standard output and exits 0.
run "--help" 0 sh "$here/install.sh" --help
expect "--help" "Usage: sh install.sh"
expect "--help" "MIRABASE_DIR"
expect "--help" "MIRABASE_ALLOW_DOWNGRADE=yes"
expect "--help" "MIRABASE_SETUP_MODELS=no"
expect "--help" "MIRABASE_INSTALL_SKILLS=yes"
expect "--help" "curl -fsSL"
[ -z "$ERR" ] || fail "--help: wrote to stderr: $ERR"

# 2. -h is the same.
run "-h" 0 sh "$here/install.sh" -h
expect "-h" "Usage: sh install.sh"

# 3. Piped into `sh`, the usage is in the script itself, not read back from $0.
run "piped --help" 0 sh -c 'sh -s -- --help < "$1"' sh "$here/install.sh"
expect "piped --help" "Usage: sh install.sh"
expect "piped --help" "MIRABASE_INSTALL_SKILLS=no"
[ -z "$ERR" ] || fail "piped --help: wrote to stderr: $ERR"

# 4. Any other argument prints unknown option and the usage on standard error and exits 2.
run "unknown option" 2 sh "$here/install.sh" --nope
case "$ERR" in *"unknown option: --nope"*) ;; *) fail "unknown option: expected 'unknown option: --nope' in stderr: $ERR" ;; esac
case "$ERR" in *"Usage: sh install.sh"*) ;; *) fail "unknown option: expected usage in stderr: $ERR" ;; esac
[ -z "$OUT" ] || fail "unknown option: wrote to stdout: $OUT"

# 5. When the starter does not start, `doctor` is told which starter to check, because another one may run on this
# machine; a project named in the shell or in the install's `.env` is left to self-host.sh, which reads both.
mkdir -p "$tmp/failing"
cat >"$tmp/failing/docker" <<'MOCK'
#!/usr/bin/env bash
case "$*" in
  "info --format {{.ServerVersion}}") echo 28.0.0 ;;
  "info --format {{.MemTotal}}") echo 16000000000 ;;
  "compose version --short") echo 2.40.0 ;;
  *" up "*) exit 1 ;;
esac
MOCK
printf '#!/bin/sh\nexit 7\n' >"$tmp/failing/curl" # nothing listens on the port
chmod +x "$tmp/failing/docker" "$tmp/failing/curl"
# failed_start <label> <arguments doctor must get> <line in .env, or ""> [NAME=VALUE]
failed_start() {
  rm -rf "${tmp:?}/install"
  mkdir -p "$tmp/install/scripts"
  : >"$tmp/install/compose.quickstart.yml"
  [ -z "$3" ] || printf '%s\n' "$3" >"$tmp/install/.env"
  # shellcheck disable=SC2016  # the $* is the stand-in's
  echo 'echo "$*" >doctor.args' >"$tmp/install/scripts/self-host.sh"
  RC=0
  env -u MIRABASE_PORT -u MIRABASE_VERSION -u COMPOSE_PROJECT_NAME HOME="$tmp/home" MIRABASE_DIR="$tmp/install" \
    PATH="$tmp/failing:$PATH" ${4:+"$4"} sh "$here/install.sh" </dev/null >"$tmp/stdout" 2>&1 || RC=$?
  [ "$RC" = 1 ] || fail "$1: exited $RC, expected 1: $(cat "$tmp/stdout")"
  got=$(cat "$tmp/install/doctor.args" 2>/dev/null || echo "not run")
  [ "$got" = "$2" ] || fail "$1: self-host.sh got '$got', expected '$2'"
}
failed_start "failed start" "doctor --starter -p mirabase-quickstart" ""
failed_start "failed start, project in the shell" "doctor --starter" "" COMPOSE_PROJECT_NAME=mine
failed_start "failed start, project in .env" "doctor --starter" "COMPOSE_PROJECT_NAME=mine"

# 6. An upgrade starts the engine it names, or stops before it changes anything and says which line pins another one.
# The stand-in Docker writes the image Compose would start (the shell's MIRABASE_IMAGE, else `.env`, else the Compose
# file's default) and the port it would publish to engine.started.
mkdir -p "$tmp/working"
cat >"$tmp/working/docker" <<'MOCK'
#!/usr/bin/env bash
dotenv() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -n 1; }
echo "$*" >>"$CALLS"
case "$*" in
  "info --format {{.ServerVersion}}") echo 28.0.0 ;;
  "info --format {{.MemTotal}}") echo 16000000000 ;;
  "compose version --short") echo 2.40.0 ;;
  *" ps -aq engine") echo engine-container ;;
  "inspect --format {{.Config.Image}} engine-container") echo registry.example/mirabase-engine:0.11.8 ;;
  "image inspect "*) exit 1 ;;
  *" up -d --wait"*)
    image=${MIRABASE_IMAGE:-$(dotenv MIRABASE_IMAGE)}
    port=${MIRABASE_PORT:-$(dotenv MIRABASE_PORT)}
    echo "${image:-$(sed -n 's/^ *image: ${MIRABASE_IMAGE:-\(.*\)}$/\1/p' compose.quickstart.yml)} ${port:-4010}" >engine.started
    ;;
esac
MOCK
cp "$tmp/failing/curl" "$tmp/working/curl"
printf '#!/bin/sh\necho; echo "disk 99999999 1 99999998 1%% /"\n' >"$tmp/working/df" # room enough, whatever this machine has
chmod +x "$tmp/working/docker" "$tmp/working/df"
published=ghcr.io/mirabase/mirabase-engine
# release <directory> <version>: the files of a release, as far as the installer reads them.
release() {
  mkdir -p "$1/scripts"
  # shellcheck disable=SC2016  # Compose's variable
  printf 'x-engine:\n  image: ${MIRABASE_IMAGE:-%s:%s@sha256:abc}\n' "$published" "$2" >"$1/compose.quickstart.yml"
  # As the real one: COMPLETE comes after the copies, and the release is started again on exit, also when a copy failed.
  # BACKUP=no-copy: a copy fails. BACKUP=no-restart: the copies are whole and the start after them fails.
  # BACKUP=interrupted: Ctrl-C during that start.
  cat >"$1/scripts/self-host.sh" <<'SCRIPT'
set -eu
echo "$* ${MIRABASE_IMAGE:-}" >backup.args
restart() { case "${BACKUP:-}" in no-restart) return 1 ;; interrupted) return 130 ;; esac; }
mkdir -p backup/mirabase-quickstart-20261224T120000Z
trap restart EXIT
[ "${BACKUP:-}" != no-copy ]
touch backup/mirabase-quickstart-20261224T120000Z/COMPLETE
SCRIPT
}
release "$tmp/new/mirabase-0.12.0" 0.12.0
tar -czf "$tmp/new.tar.gz" -C "$tmp/new" mirabase-0.12.0
# install <expected exit code> <lines of .env, or ""> [NAME=VALUE…]: runs the installer where $INSTALLED is installed,
# with an empty file at the path $THERE in it when that is set.
INSTALLED=0.11.8
THERE=
install() {
  want=$1 lines=$2
  shift 2
  rm -rf "${tmp:?}/there" "$tmp/calls"
  mkdir -p "$tmp/there"
  release "$tmp/there/mirabase" "$INSTALLED"
  echo "$INSTALLED" >"$tmp/there/mirabase/.mirabase-version"
  [ -z "$lines" ] || printf '%s\n' "$lines" >"$tmp/there/mirabase/.env"
  if [ -n "$THERE" ]; then mkdir -p "$(dirname "$tmp/there/mirabase/$THERE")"; : >"$tmp/there/mirabase/$THERE"; fi
  RC=0
  env -u MIRABASE_PORT -u MIRABASE_VERSION -u MIRABASE_IMAGE -u COMPOSE_PROJECT_NAME HOME="$tmp/home" CALLS="$tmp/calls" \
    MIRABASE_DIR="$tmp/there/mirabase" MIRABASE_SOURCE="$tmp/new.tar.gz" MIRABASE_INSTALL_SKILLS=no PATH="$tmp/working:$PATH" "$@" \
    sh "$here/install.sh" </dev/null >"$tmp/stdout" 2>&1 || RC=$?
  OUT=$(cat "$tmp/stdout")
  [ "$RC" = "$want" ] || fail "install ($lines $*): exited $RC, expected $want: $OUT"
  STARTED=$(cat "$tmp/there/mirabase/engine.started" 2>/dev/null || echo nothing)
}
# started <label> <image and port the engine must have started with>
started() { [ "$STARTED" = "$2" ] || fail "$1: started '$STARTED', expected '$2'"; }
# refused <label>: no backup, no new files, no start.
refused() {
  started "$1" nothing
  [ "$(ls "$tmp/there")" = mirabase ] || fail "$1: left $(ls "$tmp/there")"
  [ "$(cat "$tmp/there/mirabase/.mirabase-version")" = "$INSTALLED" ] || fail "$1: the files were replaced"
  [ ! -e "$tmp/there/mirabase/backup.args" ] || fail "$1: made a backup"
  expect "$1" "Nothing was changed"
}

install 0 "" MIRABASE_VERSION=0.12.0
started "upgrade" "$published:0.12.0@sha256:abc 4010"

hub=docker.io/mirabase/mirabase-engine
install 1 "LLM_MODEL=mine
MIRABASE_IMAGE=$hub:0.11.8" MIRABASE_VERSION=0.12.0
refused "upgrade, old image in .env"
expect "upgrade, old image in .env" "$hub:0.11.8"
expect "upgrade, old image in .env" "  MIRABASE_IMAGE=$hub:0.12.0"

# A quoted value, a digest, a tag that moves and an image built here pin the engine as well.
install 1 "export MIRABASE_IMAGE=\"localhost:5000/mirabase-engine:0.11.8@sha256:abc\" # ours" MIRABASE_VERSION=0.12.0
refused "upgrade, old image by digest"
expect "upgrade, old image by digest" "  MIRABASE_IMAGE=localhost:5000/mirabase-engine:0.12.0"
install 1 "MIRABASE_IMAGE=$hub:latest" MIRABASE_VERSION=0.12.0
refused "upgrade, latest"
install 1 "MIRABASE_IMAGE=mirabase-engine:local" MIRABASE_VERSION=0.12.0
refused "upgrade, local image"
expect "upgrade, local image" "  MIRABASE_IMAGE=$published:0.12.0"
install 1 "" MIRABASE_VERSION=0.12.0 MIRABASE_IMAGE="$hub:0.11.8"
refused "upgrade, old image in the shell"

# With the line changed, that image is pulled and started, and the backup before it runs on the engine that was there.
install 0 "MIRABASE_IMAGE=$hub:0.12.0" MIRABASE_VERSION=0.12.0
started "upgrade, new image in .env" "$hub:0.12.0 4010"
grep -qx "pull $hub:0.12.0" "$tmp/calls" || fail "upgrade, new image in .env: did not pull it: $(cat "$tmp/calls")"
if grep -q "^pull $published" "$tmp/calls"; then fail "upgrade, new image in .env: also pulled the image it does not start"; fi
case "$OUT" in *"$published"*) fail "upgrade, new image in .env: names an engine that does not run: $OUT" ;; esac
got=$(cat "$tmp/there/mirabase.previous-0.11.8/backup.args")
[ "$got" = "backup --starter registry.example/mirabase-engine:0.11.8" ] || fail "upgrade, new image in .env: the backup ran as '$got'"

# An install whose files and engine differ is started as it is, and told so.
install 0 "MIRABASE_IMAGE=$hub:0.11.7"
started "start, other image" "$hub:0.11.7 4010"
expect "start, other image" "$hub:0.11.7"
expect "start, other image" "  MIRABASE_IMAGE=$hub:0.11.8"
install 0 "MIRABASE_IMAGE=$hub:0.11.8"
case "$OUT" in *"  MIRABASE_IMAGE="*) fail "start, same version: $OUT" ;; esac

# A release that does not start again after its backup is upgraded all the same: the backup is whole, and the new release
# is what repairs it. Without a complete backup made by this run, nothing is upgraded.
install 0 "" MIRABASE_VERSION=0.12.0 BACKUP=no-restart
started "upgrade, no restart after the backup" "$published:0.12.0@sha256:abc 4010"
expect "upgrade, no restart after the backup" "The backup is complete ($tmp/there/mirabase/backup/mirabase-quickstart-20261224T120000Z)"
expect "upgrade, no restart after the backup" "0.11.8 did not start again"
[ -f "$tmp/there/mirabase.previous-0.11.8/backup/mirabase-quickstart-20261224T120000Z/COMPLETE" ] || fail "upgrade, no restart after the backup: the backup is gone"
# not_upgraded <label>: the backup ran, and the installed release is as it was.
not_upgraded() {
  started "$1" nothing
  expect "$1" "the backup failed; nothing was upgraded"
  [ "$(ls "$tmp/there")" = mirabase ] || fail "$1: left $(ls "$tmp/there")"
  [ "$(cat "$tmp/there/mirabase/.mirabase-version")" = 0.11.8 ] || fail "$1: the files were replaced"
}
install 1 "" MIRABASE_VERSION=0.12.0 BACKUP=no-copy
not_upgraded "upgrade, a copy failed"
THERE=backup/mirabase-quickstart-20261201T120000Z/COMPLETE
install 1 "" MIRABASE_VERSION=0.12.0 BACKUP=no-copy
not_upgraded "upgrade, a copy failed, older backup there"
THERE=
install 1 "" MIRABASE_VERSION=0.12.0 BACKUP=interrupted
not_upgraded "upgrade, interrupted"

# The secrets of a one-machine stack in the same directory are not left behind: the upgrade is refused, with the way out.
THERE=.self-host/secrets.env
install 1 "LLM_MODEL=mine" MIRABASE_VERSION=0.12.0
refused "upgrade, one-machine stack there"
[ -f "$tmp/there/mirabase/.self-host/secrets.env" ] || fail "upgrade, one-machine stack there: .self-host/ is gone"
expect "upgrade, one-machine stack there" "  git clone --branch v0.11.8 https://github.com/mirabase/mirabase.git $tmp/there/mirabase-self-host"
expect "upgrade, one-machine stack there" "  mv $tmp/there/mirabase/.self-host $tmp/there/mirabase-self-host/"
expect "upgrade, one-machine stack there" "  cp -p $tmp/there/mirabase/.env $tmp/there/mirabase-self-host/"
expect "upgrade, one-machine stack there" "set another MIRABASE_PORT"
case "$OUT" in *override*) fail "upgrade, one-machine stack there: names an override file that is not there: $OUT" ;; esac
install 0 ""
started "start, one-machine stack there" "$published:0.11.8@sha256:abc 4010"
THERE=

# An older release than the installed one is refused, with the way back, unless it is asked for once more. An installed
# version that cannot be read holds nothing back.
INSTALLED=0.13.0
install 1 "" MIRABASE_VERSION=0.12.0
refused "downgrade"
expect "downgrade" "0.12.0 is older than the installed 0.13.0"
expect "downgrade" "There is no backup made by 0.12.0 here"
case "$OUT" in *restore*) fail "downgrade: names a directory that is not there: $OUT" ;; esac
expect "downgrade" "MIRABASE_ALLOW_DOWNGRADE=yes"
THERE=../mirabase.previous-0.12.0/backup/COMPLETE
install 1 "" MIRABASE_VERSION=0.12.0
expect "downgrade, earlier release there" "  cd $tmp/there/mirabase.previous-0.12.0 && ./scripts/self-host.sh restore --starter backup/<name>"
THERE=
install 0 "" MIRABASE_VERSION=0.12.0 MIRABASE_ALLOW_DOWNGRADE=yes
started "downgrade, allowed" "$published:0.12.0@sha256:abc 4010"
expect "downgrade, allowed" "Downgrading Mirabase in $tmp/there/mirabase from 0.13.0 to 0.12.0"
INSTALLED=0.12.0
install 1 "" MIRABASE_VERSION=0.12.0-rc.3
refused "downgrade to a release candidate"
INSTALLED=0.12.0-rc.3
install 0 "" MIRABASE_VERSION=0.12.0
expect "upgrade from a release candidate" "Upgrading Mirabase"
for INSTALLED in "" main; do
  install 0 "" MIRABASE_VERSION=0.12.0
  started "upgrade from '$INSTALLED'" "$published:0.12.0@sha256:abc 4010"
done
INSTALLED=0.11.8
# older alone: in each pair the first comes before the second, and not the other way round; a version is not older than
# itself, and one that cannot be read is neither older nor newer.
sed -n '/^older()/,/^}/p' "$here/install.sh" >"$tmp/older.sh"
older() { sh -euc '. "$1"; if older "$2" "$3"; then echo yes; else echo no; fi' _ "$tmp/older.sh" "$1" "$2"; }
for pair in "0.9.0 0.11.8" "0.11.8 0.12.0" "0.11.9 0.11.10" "0.99.9 1.0.0" "0.12.0-rc.2 0.12.0-rc.10" "0.12.0-rc.10 0.12.0" "0.11.8 0.12.0-rc.1"; do
  first=${pair% *} second=${pair#* }
  [ "$(older "$first" "$second")$(older "$second" "$first")$(older "$first" "$first")" = yesnono ] || fail "older: $pair"
done
for unknown in "" main v0.99.0 0.99; do
  [ "$(older 0.12.0 "$unknown")$(older "$unknown" 0.12.0)" = nono ] || fail "older: '$unknown'"
done

# 7. The port given to the installer is the one later starts use, also when `.env` names another; the rest of the file
# and its mode stay.
install 0 "LLM_API_KEY=secret
MIRABASE_PORT=4010
LLM_MODEL=mine" MIRABASE_PORT=4020
started "port, other in .env" "$published:0.11.8@sha256:abc 4020"
[ "$(cat "$tmp/there/mirabase/.env")" = "LLM_API_KEY=secret
MIRABASE_PORT=4020
LLM_MODEL=mine" ] || fail "port, other in .env: .env is $(cat "$tmp/there/mirabase/.env")"
expect "port, other in .env" "it was 4010"
[ "$(ls -A "$tmp/there/mirabase")" = "$(printf '%s\n' .env .mirabase-version compose.quickstart.yml engine.started scripts)" ] || fail "port, other in .env: left $(ls -A "$tmp/there/mirabase")"
install 0 "LLM_MODEL=mine" MIRABASE_PORT=4020
[ "$(cat "$tmp/there/mirabase/.env")" = "LLM_MODEL=mine
MIRABASE_PORT=4020" ] || fail "port, none in .env: .env is $(cat "$tmp/there/mirabase/.env")"
# keep_port alone, on a `.env` whose last line has no line end, and on one that is a link to a file kept elsewhere.
keep_port() {
  sed -n '/^say()/p; /^dotenv_value()/,/^}/p; /^keep_port()/,/^}/p' "$here/install.sh" >"$tmp/keep_port.sh"
  sh -euc '. "$1"; dir=$2; MIRABASE_PORT=4020; keep_port' _ "$tmp/keep_port.sh" "$1" >/dev/null || fail "keep_port $1: exited $?"
}
mkdir "$tmp/unended" "$tmp/linked"
printf 'LLM_MODEL=mine' >"$tmp/unended/.env"
keep_port "$tmp/unended"
[ "$(cat "$tmp/unended/.env")" = "LLM_MODEL=mine
MIRABASE_PORT=4020" ] || fail "port, last line without an end: .env is $(cat "$tmp/unended/.env")"
echo MIRABASE_PORT=4010 >"$tmp/settings"
ln -s ../settings "$tmp/linked/.env"
keep_port "$tmp/linked"
[ -L "$tmp/linked/.env" ] || fail "port, .env is a link: it was replaced by a file"
[ "$(cat "$tmp/settings")" = MIRABASE_PORT=4020 ] || fail "port, .env is a link: the file it names is $(cat "$tmp/settings")"
[ "$(ls -A "$tmp/linked")" = .env ] || fail "port, .env is a link: left $(ls -A "$tmp/linked")"

# 8. The agent's key is issued with the root key, which other users of the machine could read on curl's command line: it
# goes to curl on standard input. The stand-in curl refuses a request without it there, as the engine would.
mkdir -p "$tmp/agent"
cat >"$tmp/agent/docker" <<'MOCK'
#!/usr/bin/env bash
case "$*" in
  *" exec -T engine node dist/starter/main.js env") printf 'export MIRABASE_API_URL=http://127.0.0.1:4010\nexport MIRABASE_API_KEY=root-key\n' ;;
  *) exec "$(dirname "$0")/../working/docker" "$@" ;;
esac
MOCK
cat >"$tmp/agent/curl" <<'MOCK'
#!/usr/bin/env bash
case "$*" in *:4010/v2/*) ;; *) exit 7 ;; esac
echo "$*" >>"$CALLS.curl"
[ "$(cat)" = 'header = "Authorization: Bearer root-key"' ] || exit 22
case "$*" in
  */v2/spaces/default*) echo '{"id":"col_1"}' ;;
  */v2/principals*) echo '{"id":"agent_1"}' ;;
  */v2/api-keys*) echo '{"token":"agent-key"}' ;;
esac
MOCK
# shellcheck disable=SC2016  # the stand-in's: `jq -er .FIELD` on one flat object
printf '#!/bin/sh\nsed -n "s/.*\\"${2#.}\\":\\"\\([^\\"]*\\)\\".*/\\1/p"\n' >"$tmp/agent/jq"
printf '#!/bin/sh\n' >"$tmp/agent/claude"
chmod +x "$tmp"/agent/*
rm -rf "${tmp:?}/home" "$tmp/calls.curl"
mkdir "$tmp/home"
install 0 "" MIRABASE_INSTALL_SKILLS=yes PATH="$tmp/agent:$tmp/working:$PATH"
[ "$(cat "$tmp/home/.config/mirabase/agent.env" 2>/dev/null)" = "export MIRABASE_API_URL='http://127.0.0.1:4010'
export AGENT_KEY='agent-key'" ] || fail "agent key: agent.env is $(cat "$tmp/home/.config/mirabase/agent.env" 2>&1); $OUT"
[ "$(grep -c . "$tmp/calls.curl")" = 4 ] || fail "agent key: the requests were $(cat "$tmp/calls.curl")"
if grep -q root-key "$tmp/calls.curl"; then fail "agent key: the root key is on curl's command line: $(cat "$tmp/calls.curl")"; fi
grep -q '^-fsS .*--config - -X PUT http://127.0.0.1:4010/v2/spaces/col_1/members/agent_1 ' "$tmp/calls.curl" || fail "agent key: no membership: $(cat "$tmp/calls.curl")"

# 9. The last lines name what the installed release has: a question to a file of one's own, or the demo before that.
last_lines() { # last_lines <self-host.sh of the release> <models>: sets OUT
  sed -n '/^COMPOSE_FILE=/p; /^say()/p; /^next_steps()/,/^}/p' "$here/install.sh" >"$tmp/next_steps.sh"
  mkdir -p "$tmp/release/scripts"
  printf '%s\n' "$1" >"$tmp/release/scripts/self-host.sh"
  OUT=$(sh -euc '. "$1"; dir=$2; models=$3; next_steps' _ "$tmp/next_steps.sh" "$tmp/release" "$2") || fail "next_steps exited $?"
}
last_lines "$(grep -E '^  (try|agent)\) ' "$here/self-host.sh")" none
expect "last lines" './scripts/self-host.sh try FILE "QUESTION"'
expect "last lines" "./scripts/self-host.sh agent --starter"
expect "last lines" "./scripts/setup-models.sh"
last_lines "  agent) agent ;;" chosen
expect "last lines, 0.12.0" "dist/starter/main.js demo"
case "$OUT" in *"self-host.sh try"* | *setup-models.sh*) fail "last lines, 0.12.0: names what is not there or is done: $OUT" ;; esac

if [ "$failures" -ne 0 ]; then echo "$failures check(s) failed" >&2; exit 1; fi
echo "install.test.sh: all checks passed"
