#!/usr/bin/env bash
# Checks a running one-machine stack (docker-compose.yml) from the outside, the way a client would. Run by CI after
# `./scripts/self-host.sh up`; safe to run against your own deployment (it writes two files under /smoke/ in the
# `default` Space and creates one agent key named `smoke-agent`).
#
#   ./scripts/self-host.sh up && ./scripts/self-host-smoke.sh
#
# Steps: who am I with the root key; create an agent with its own key; write a note with the agent's key; find it by
# search; upload a 20 MiB file in parts through signed URLs to the object store, trusting the stack's own certificate
# authority (.self-host/certs/ca.crt), and read its size back; last, from a container on the object store's network,
# try to add an identity on the object store's admin port without a signed token. Needs curl, jq, openssl and docker.
set -euo pipefail
cd "$(dirname "$0")/.."
fail() { echo "smoke: $*" >&2; exit 1; }
for tool in curl jq openssl docker; do command -v "$tool" >/dev/null || fail "$tool is not installed"; done

eval "$(./scripts/self-host.sh client-env)"
API=$MIRABASE_API_URL
CA=.self-host/certs/ca.crt
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The keys go to curl in files, not on its command line, where other users of the machine could read them.
printf 'header = "Authorization: Bearer %s"\n' "$MIRABASE_API_KEY" >"$work/root"
api() { local who=$1 method=$2 path=$3; shift 3; curl -fsS --config "$work/$who" -X "$method" "$API$path" "$@"; }

tenant=$(api root GET /v2/whoami | jq -er .tenant_id)
echo "smoke: the root key answers whoami (tenant $tenant)"

space=$(api root GET /v2/spaces/default | jq -er .id)
caps='["knowledge:read", "knowledge:write"]'
agent=$(api root POST /v2/principals -H "Content-Type: application/json" -d '{"kind": "agent", "grant_capabilities": '"$caps"'}' | jq -er .id)
agent_key=$(api root POST /v2/api-keys -H "Content-Type: application/json" \
  -d '{"actor_id": "'"$agent"'", "name": "smoke-agent", "grant_capabilities": '"$caps"', "allowed_space_ids": ["'"$space"'"]}' | jq -er .token)
api root PUT "/v2/spaces/$space/members/$agent" -H "Content-Type: application/json" -d '{"role": "editor", "write_mode": "direct"}' >/dev/null
printf 'header = "Authorization: Bearer %s"\n' "$agent_key" >"$work/agent"
echo "smoke: created an agent with its own key"

marker="smoke-$(date +%s)"
api agent PUT "/v2/spaces/$space/files?path=/smoke/note.md" -H "Content-Type: text/markdown" \
  --data-binary "The $marker rollout is owned by Tina and ships on Friday." >/dev/null
found=""
for _ in $(seq 1 90); do
  found=$(api agent POST /v2/retrieval/search -H "Content-Type: application/json" -d '{"query": "who owns the '"$marker"' rollout"}' \
    | grep -o '"path":"/smoke/note.md"' | head -n 1 || true)
  [ -z "$found" ] || break
  sleep 2
done
[ -n "$found" ] || fail "search did not find /smoke/note.md within 3 minutes ('docker compose logs engine' has the reason)"
echo "smoke: the agent's note is found by search"

# Above 16 MiB a file goes to the object store in parts, each with its own signed URL.
size=$((20 * 1024 * 1024))
head -c "$size" /dev/urandom >"$work/blob"
sum=$(openssl dgst -sha256 -binary "$work/blob" | openssl base64)
upload=$(api agent POST "/v2/spaces/$space/uploads" -H "Content-Type: application/json" \
  -d '{"path": "/smoke/blob.bin", "size": '"$size"', "media_type": "application/octet-stream", "checksum_sha256": "'"$sum"'"}')
upload_id=$(jq -er .id <<<"$upload")
part_size=$(jq -er .part_size <<<"$upload")
count=$(( (size + part_size - 1) / part_size ))
numbers=$(seq 1 "$count" | jq -sc .)
targets=$(api agent POST "/v2/uploads/$upload_id/parts" -H "Content-Type: application/json" -d '{"part_numbers": '"$numbers"'}')
content_type=$(jq -er '.required_headers["content-type"]' <<<"$targets")
parts="[]"
for n in $(seq 1 "$count"); do
  url=$(jq -er --argjson n "$n" '.data[] | select(.part_number == $n) | .url' <<<"$targets")
  # On this machine the object store answers with the stack's own certificate; behind the TLS proxy, with a public one.
  case "$url" in
    https://localhost:*|https://127.0.0.1:*) trust=(--cacert "$CA") ;;
    https://*) trust=(--proto "=https") ;;
    *) fail "part URL is not HTTPS: ${url%%\?*}" ;;
  esac
  dd if="$work/blob" of="$work/part" bs="$part_size" skip=$((n - 1)) count=1 2>/dev/null
  etag=$(curl -fsS "${trust[@]}" -X PUT "$url" -H "Content-Type: $content_type" --data-binary "@$work/part" -D - -o /dev/null \
    | tr -d '\r' | awk 'tolower($1) == "etag:" { print $2 }')
  [ -n "$etag" ] || fail "the object store returned no ETag for part $n"
  parts=$(jq -c --argjson n "$n" --arg etag "$etag" '. + [{part_number: $n, etag: $etag}]' <<<"$parts")
done
api agent POST "/v2/uploads/$upload_id/complete" -H "Content-Type: application/json" -d '{"parts": '"$parts"'}' >/dev/null
stored=$(api agent GET "/v2/spaces/$space/files?path=/smoke/blob.bin" -o /dev/null -w '%{size_download}')
[ "$stored" = "$size" ] || fail "uploaded $size bytes in $count parts, read back $stored"
echo "smoke: uploaded 20 MiB in $count parts through signed HTTPS URLs (certificate checked) and read it back"

# The S3 gateway's gRPC port (18333) is reachable from every container on the store's network and serves admin services
# that add identities. With the signing key of .self-host/objects.env they refuse a call that carries no token signed
# with it. Without the key SeaweedFS answers with another error, and versions up to 4.47 accept the call.
objects=$(docker compose ps -q objects)
[ -n "$objects" ] || fail "the objects service is not running"
network=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' "$objects" | grep '_store$' | head -n 1)
[ -n "$network" ] || fail "the objects service is on no *_store network"
grpcurl=fullstorydev/grpcurl:v1.9.3@sha256:085e183ca334eb4e81ca81ee12cbb2b2737505d1d77f5e33dabc5d066593d998
answer=$(docker run --rm --network "$network" "$grpcurl" -plaintext -max-time 20 \
  -d '{"identity": {"name": "smoke-intruder", "actions": ["Admin"]}}' objects:18333 messaging_pb.SeaweedS3IamCache/PutIdentity 2>&1) \
  && fail "the object store added an identity for a call without a signed token (objects:18333)"
grep -q 'missing authorization metadata' <<<"$answer" \
  || fail "objects:18333 did not ask for a signed token (is .self-host/objects.env the objects service's env_file?): $answer"
echo "smoke: the object store's admin port refuses a call without a signed token"
echo "smoke: ok"
