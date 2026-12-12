#!/bin/sh
# Entry point of the all-in-one image (deploy/all-in-one/Dockerfile): PostgreSQL, the embedding model and the engine in
# one container, for trying Mirabase out with a single `docker run`. Not for production: there the database and the
# model run as their own services (compose.quickstart.yml, deploy/helm).
#
#   start.sh serve       (default) PostgreSQL, the embedding model and the engine on port 4010
#   start.sh mcp-stdio   the same engine, with the MCP server on standard input and output instead of a port, for MCP
#                        clients and directories that start a local process. Every log goes to standard error.
#   start.sh env         print `export MIRABASE_API_URL=… MIRABASE_API_KEY=…` for the running container
#
# Everything is kept under $MIRABASE_STORAGE_ROOT (/var/lib/mirabase, the image's volume): the database, the files,
# the model and the database passwords, which are generated on the first start.
#
# Started as root (the default), it runs PostgreSQL as `postgres` and everything else as `node`. Started as another
# user (`docker run --user 1000`, or a platform that never runs containers as root), every process runs as that user,
# which must be able to write $MIRABASE_STORAGE_ROOT; the image's volume belongs to `node` (1000).
set -eu

DATA=${MIRABASE_STORAGE_ROOT:-/var/lib/mirabase}
HERE=/opt/mirabase/all-in-one
PGROOT=$DATA/postgres
PGDATA=$PGROOT/data
STATE=$DATA/all-in-one
MODE=${1:-serve}

log() { echo "mirabase: $*" >&2; }

# run_as USER COMMAND…: as USER when started as root, else as the current user.
# mkdirs OWNER MODE DIR…: creates the folders, owned by OWNER when started as root.
if [ "$(id -u)" = 0 ]; then
  run_as() { u=$1; shift; su-exec "$u" "$@"; }
  mkdirs() { o=$1; m=$2; shift 2; install -d -o "$o" -g "$o" -m "$m" "$@"; }
else
  run_as() { shift; "$@"; }
  mkdirs() { m=$2; shift 2; install -d -m "$m" "$@"; }
fi

case "$MODE" in
  serve | mcp-stdio) ;;
  env)
    [ "$(id -u)" = 0 ] && exec su-exec node node /app/dist/starter/main.js env
    exec node /app/dist/starter/main.js env
    ;;
  *) log "unknown command \"$MODE\"; expected serve, mcp-stdio or env"; exit 2 ;;
esac

# 0711: the engine (node) owns the volume; PostgreSQL (postgres) may pass through it to its own folder only.
mkdirs node 0711 "$DATA"
mkdirs postgres 0700 "$PGROOT"
mkdirs root 0700 "$STATE"
# PostgreSQL's socket folder: the usual one as root, one in the volume otherwise (/run is root's).
if [ "$(id -u)" = 0 ]; then PGSOCKET=/run/postgresql; else PGSOCKET=$PGROOT/run; fi
mkdirs postgres 0755 "$PGSOCKET"
export PGHOST="$PGSOCKET"

# Database passwords: random, written once, readable only by the user that started the container.
if [ ! -s "$STATE/db.env" ]; then
  (
    umask 077
    echo "OWNER_PASSWORD=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    echo "RUNTIME_PASSWORD=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  ) > "$STATE/db.env"
  chmod 0600 "$STATE/db.env"
fi
# shellcheck disable=SC1091 # written above, on the first start
. "$STATE/db.env"

# PostgreSQL, on 127.0.0.1 only. The roles are the starter's (deploy/quickstart/initdb/01-roles.sh): the engine refuses
# to run as a superuser.
fresh=0
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  run_as postgres initdb -D "$PGDATA" -U postgres -E UTF8 --locale=C --auth-local=trust --auth-host=scram-sha-256 \
    > "$PGROOT/init.log" 2>&1 || { log "could not create the database:"; cat "$PGROOT/init.log" >&2; exit 1; }
  fresh=1
fi
run_as postgres pg_ctl -D "$PGDATA" -l "$PGROOT/postgres.log" -w -t 60 \
  -o "-c listen_addresses=127.0.0.1 -c port=5432 -c unix_socket_directories=$PGSOCKET" start > /dev/null \
  || { log "PostgreSQL did not start:"; tail -20 "$PGROOT/postgres.log" >&2; exit 1; }
if [ "$fresh" = 1 ]; then
  run_as postgres createdb -U postgres mirabase
  run_as postgres env POSTGRES_USER=postgres POSTGRES_DB=mirabase \
    MIRABASE_OWNER_PASSWORD="$OWNER_PASSWORD" MIRABASE_RUNTIME_PASSWORD="$RUNTIME_PASSWORD" \
    sh "$HERE/01-roles.sh" > /dev/null
  log "created the database in $PGDATA"
fi

DB="127.0.0.1:5432/mirabase?sslmode=disable"
export MIRABASE_DEVELOPER_API=on
export MIRABASE_DATABASE_URL="postgres://mirabase_runtime:$RUNTIME_PASSWORD@$DB"
export MIRABASE_JOB_NOTIFY_DATABASE_URL="$MIRABASE_DATABASE_URL"
export MIRABASE_MIGRATION_DATABASE_URL="postgres://mirabase_owner:$OWNER_PASSWORD@$DB"

# The quickstart's settings (compose.quickstart.yml, service `engine`); any of them can be overridden with `docker run -e`.
set_default() { eval "[ -n \"\${$1:-}\" ] || $1=\$2"; export "${1?}"; }
set_default MIRABASE_PORT 4010
set_default MIRABASE_PUBLIC_BASE_URL "http://127.0.0.1:$MIRABASE_PORT"
set_default MIRABASE_OBJECT_STORE_DRIVER local
set_default MIRABASE_OBJECT_STORE_LOCAL_DIR "$DATA/objects"
set_default MIRABASE_CAPTURE_ORIGIN_STORE object
set_default MIRABASE_SEARCH_PROJECTION_STORE pg
set_default MIRABASE_PG_DENSE_SEARCH on
set_default MIRABASE_EMBED_BATCH_LIMIT 8
set_default MIRABASE_EMBED_MAX_INFLIGHT 2
set_default MIRABASE_QUERY_EMBED_WAIT_MS 2500
set_default MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS 3600
set_default MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE 100
set_default MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE 100
set_default MIRABASE_WORKERS 2
set_default MIRABASE_DB_POOL_SIZE 12
set_default MIRABASE_MEMORY_EVIDENCE on
set_default MIRABASE_KNOWLEDGE_MAP on
set_default MIRABASE_MEMORY_LINKING on
set_default MIRABASE_MEMORY_PROFILE on
set_default MIRABASE_EXPERIENCE on
set_default MIRABASE_MEMORY_DREAMING on

# The embedding model. By default the image runs one itself (Ollama, on 127.0.0.1); MIRABASE_EMBED_URL or another
# MIRABASE_EMBEDDING uses yours instead, and `hash` uses none (word matches only, for checks and demos).
ollama_pid=""
if [ "${MIRABASE_EMBEDDING:-local}" = local ] && [ -z "${MIRABASE_EMBED_URL:-}" ]; then
  . "$HERE/embeddings.sh"
  start_bundled_embeddings
fi

engine_pid=""
stop() {
  [ -n "$engine_pid" ] && kill -TERM "$engine_pid" 2> /dev/null && wait "$engine_pid" 2> /dev/null
  [ -n "$ollama_pid" ] && kill -TERM "$ollama_pid" 2> /dev/null
  run_as postgres pg_ctl -D "$PGDATA" -m fast -w stop > /dev/null 2>&1 || true
}
trap 'stop; exit 0' TERM INT

if [ "$MODE" = serve ]; then
  run_as node node /app/dist/starter/main.js serve &
  engine_pid=$!
  "$HERE/notice.sh" &
  wait "$engine_pid" || status=$?
  stop
  exit "${status:-0}"
fi

# mcp-stdio: the engine's own output goes to standard error, so that standard output carries MCP messages only.
run_as node node /app/dist/starter/main.js serve 1>&2 &
engine_pid=$!
i=0
until node -e "fetch('http://127.0.0.1:${MIRABASE_PORT:-4010}/ready').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"; do
  i=$((i + 1))
  if [ "$i" -ge 180 ] || ! kill -0 "$engine_pid" 2> /dev/null; then
    log "the engine did not become ready"
    stop
    exit 1
  fi
  sleep 1
done
run_as node node "$HERE/mcp-stdio-bridge.mjs" || status=$?
stop
exit "${status:-0}"
