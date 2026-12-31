#!/usr/bin/env bash
# Measures the starter's memory peaks, startup time, time to first search, and
# 200-file Markdown import & embedding throughput under a given Compose setup.
#
# Usage:
#   scripts/measure-starter.sh [options]
#
# Options:
#   -f <file>        Extra Compose file overlay (repeatable, applied after compose.quickstart.yml)
#   --label <name>   Label for this run (default: "default")
#   --files <N>      Number of Markdown files to import (default: 200)
#   --out <path>     Write JSON results to this file (default: .measure-starter/<label>-<ts>.json)
#   --keep           Leave the stack running after the run
#   --cold           Remove the models volume too before starting (re-downloads the model)
#   -h, --help       Show this help
set -euo pipefail

cd "$(dirname "$0")/.."

LABEL="default"
FILE_COUNT=200
OUT_FILE=""
KEEP_RUNNING=0
COLD_START=0
OVERLAYS=()

while [ $# -gt 0 ]; do
  case "$1" in
    -f)
      OVERLAYS+=("$2")
      shift 2
      ;;
    --label)
      LABEL="$2"
      shift 2
      ;;
    --files)
      FILE_COUNT="$2"
      shift 2
      ;;
    --out)
      OUT_FILE="$2"
      shift 2
      ;;
    --keep)
      KEEP_RUNNING=1
      shift
      ;;
    --cold)
      COLD_START=1
      shift
      ;;
    -h|--help)
      sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

PROJECT_NAME="${COMPOSE_PROJECT_NAME:-mirabase-quickstart}"
COMPOSE=(docker compose -p "$PROJECT_NAME" -f compose.quickstart.yml)
if [ "${#OVERLAYS[@]}" -gt 0 ]; then
  for ov in "${OVERLAYS[@]}"; do
    COMPOSE+=(-f "$ov")
  done
fi

TS="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p .measure-starter
if [ -z "$OUT_FILE" ]; then
  OUT_FILE=".measure-starter/${LABEL}-${TS}.json"
fi
mkdir -p "$(dirname "$OUT_FILE")"

COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
ARCH="$(docker info --format '{{.Architecture}}' 2>/dev/null || uname -m)"
HOST_OS="$(uname -s)"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mirabase-measure.XXXXXX")"
STATS_LOG="$TMP_DIR/stats.tsv"
SAMPLER_PID=""

cleanup() {
  if [ -n "$SAMPLER_PID" ]; then
    kill "$SAMPLER_PID" 2>/dev/null || true
    wait "$SAMPLER_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP_DIR"
  if [ "$KEEP_RUNNING" -eq 0 ]; then
    "${COMPOSE[@]}" down --remove-orphans >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "==> Preparing clean starter state (label=$LABEL, arch=$ARCH, commit=$COMMIT, files=$FILE_COUNT)"
if [ "$COLD_START" -eq 1 ]; then
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
else
  "${COMPOSE[@]}" down --remove-orphans >/dev/null 2>&1 || true
  docker volume rm "${PROJECT_NAME}_pgdata" "${PROJECT_NAME}_storage" >/dev/null 2>&1 || true
fi

# Start containers and time startup
echo "==> Starting starter stack..."
START_EPOCH="$(date +%s)"
"${COMPOSE[@]}" up -d --wait
READY_EPOCH="$(date +%s)"
STARTUP_SECONDS=$((READY_EPOCH - START_EPOCH))
echo "    Stack ready in ${STARTUP_SECONDS}s"

# Resolve container IDs for each running service (Bash 3.2 compatible)
SERVICES=(postgres embeddings engine stub-model)
SVC_NAMES=()
SVC_CIDS=()
for svc in "${SERVICES[@]}"; do
  cid="$("${COMPOSE[@]}" ps -q "$svc" 2>/dev/null || true)"
  if [ -n "$cid" ]; then
    SVC_NAMES+=("$svc")
    SVC_CIDS+=("$cid")
  fi
done

# Background sampler: record docker stats every 1s (MemUsage in raw string)
: > "$STATS_LOG"
(
  while [ -f "$STATS_LOG" ]; do
    now="$(date +%s)"
    if [ "${#SVC_CIDS[@]}" -gt 0 ]; then
      docker stats --no-stream --format "{{.ID}}\t{{.MemUsage}}" "${SVC_CIDS[@]}" 2>/dev/null \
        | while IFS=$'\t' read -r cid usage; do
            [ -f "$STATS_LOG" ] && printf '%s\t%s\t%s\n' "$now" "$cid" "$usage" >> "$STATS_LOG" 2>/dev/null || true
          done
    fi
    sleep 1
  done
) &
SAMPLER_PID=$!

# Load starter API URL and root key
eval "$("${COMPOSE[@]}" exec -T engine node dist/starter/main.js env)"
AUTH="Authorization: Bearer $MIRABASE_API_KEY"

# 1. Smoke check (matches scripts/quickstart-smoke.sh)
echo "==> Running quickstart smoke checks..."
curl -sf -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/plan.md" \
  -H "$AUTH" -H "Content-Type: text/markdown" \
  --data-binary 'We ship on Friday. Tina owns the launch.' >/dev/null

found=""
for _ in $(seq 1 30); do
  found=$(curl -sf -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
    -H "$AUTH" -H "Content-Type: application/json" \
    -d '{"query": "who owns the launch"}' | grep -o '"path":"/notes/plan.md"' | head -1 || true)
  [ -n "$found" ] && break
  sleep 1
done
if [ -z "$found" ]; then
  echo "ERROR: smoke search did not find /notes/plan.md" >&2
  exit 1
fi
FIRST_SEARCH_SECONDS=$(( $(date +%s) - START_EPOCH ))
echo "    First successful search after ${FIRST_SEARCH_SECONDS}s"

packed=$(curl -sf -X POST "$MIRABASE_API_URL/v2/retrieval/context" \
  -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"task": "when do we ship, and who owns the launch?", "budget_tokens": 2000}' \
  | grep -o '"path":"/notes/plan.md"' | head -1 || true)
if [ -z "$packed" ]; then
  echo "ERROR: smoke context did not return /notes/plan.md" >&2
  exit 1
fi

"${COMPOSE[@]}" exec -T engine node dist/starter/main.js demo >/dev/null
echo "    Smoke & demo passed"

# 2. Generate and import N Markdown files (~1.5 KB each, ~2-3 chunks each)
echo "==> Generating and importing ${FILE_COUNT} Markdown files..."
TOPICS=(
  "distributed consensus and leader election in Raft clusters"
  "PostgreSQL vacuum tuning and write-ahead log checkpoints"
  "container memory cgroups and out-of-memory killer thresholds"
  "vector quantization and cosine similarity recall trade-offs"
  "HTTP/2 multiplexing and connection pooling under load"
  "zero-downtime schema migrations with expand and contract"
  "structured logging and OpenTelemetry trace propagation"
  "TLS certificate rotation and mutual authentication"
)

IMPORT_START="$(date +%s)"
for i in $(seq 1 "$FILE_COUNT"); do
  idx=$(( (i - 1) % ${#TOPICS[@]} ))
  topic="${TOPICS[$idx]}"
  doc_file="$TMP_DIR/doc-${i}.md"
  if [ "$i" -eq "$FILE_COUNT" ]; then
    cat > "$doc_file" <<EOF
# Architecture Note ${i}: Aurora Backup Window

## Decision

The nightly cold-storage snapshot for the Helsinki vault runs every Wednesday at 03:15 UTC under the stewardship of Nadia Lindholm.

## Rationale

Running archival backups mid-week avoids overlap with Monday deployment freezes and weekend batch analytics on ${topic}. Operators verify checksum integrity immediately after the transfer completes and keep fourteen rolling archives in encrypted object storage.

## Operational Checklist

Confirm available disk headroom exceeds three times the active working set before initiating the snapshot. Alert the on-call rotation if verification exceeds twenty minutes or if replication lag climbs above five seconds.
EOF
  else
    cat > "$doc_file" <<EOF
# Engineering Note ${i}: ${topic}

## Background

Document ${i} records design observations for service cluster-${i} focusing on ${topic}. During capacity testing, teams measured tail latency, resident memory growth, and queue drainage across steady and bursty workloads.

## Measurements and Findings

Under sustained concurrency, batching small operations reduced CPU overhead while keeping p95 latency predictable. Memory usage stayed flat once buffer pools were sized explicitly for the host's available RAM rather than relying on unbounded defaults.

## Follow-up Actions

Review pool sizing, worker concurrency, and retry backoffs before rolling configuration changes to production nodes. Document any observed regressions alongside the exact commit hash and hardware architecture used during verification.
EOF
  fi

  attempt=0
  while true; do
    attempt=$((attempt + 1))
    http_code="$(curl -sS -o "$TMP_DIR/put.out" -w '%{http_code}' \
      -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/bench/doc-$(printf '%03d' "$i").md" \
      -H "$AUTH" -H "Content-Type: text/markdown" \
      --data-binary "@$doc_file" || echo "000")"
    case "$http_code" in
      200|201|202)
        break
        ;;
      429|503)
        if [ "$attempt" -ge 120 ]; then
          echo "ERROR: upload of doc-${i}.md returned HTTP ${http_code} after ${attempt} attempts: $(cat "$TMP_DIR/put.out")" >&2
          exit 1
        fi
        sleep 2
        ;;
      *)
        echo "ERROR: upload of doc-${i}.md failed with HTTP ${http_code}: $(cat "$TMP_DIR/put.out")" >&2
        exit 1
        ;;
    esac
  done
done
UPLOAD_END="$(date +%s)"
UPLOAD_SECONDS=$((UPLOAD_END - IMPORT_START))
echo "    Uploaded ${FILE_COUNT} files in ${UPLOAD_SECONDS}s; waiting for indexing & embeddings..."

# Poll /v2/spaces/default/processing until all files are indexed/embedded
WAIT_TIMEOUT=1800
LAST_LOG_TS=0
while true; do
  proc_json="$(curl -sf "$MIRABASE_API_URL/v2/spaces/default/processing" -H "$AUTH")"
  # Extract counts from readSpaceProcessing() shape: { counts: { queued, processing, searchable, ready, failed } }
  status_line="$("${COMPOSE[@]}" exec -T engine node -e '
    const d = JSON.parse(process.argv[1]);
    const c = d.counts || {};
    const q = c.queued ?? 0;
    const p = c.processing ?? 0;
    const s = c.searchable ?? 0;
    const r = c.ready ?? 0;
    const f = c.failed ?? 0;
    const inFlight = q + p;
    console.log(`${inFlight} ${q} ${p} ${s} ${r} ${f}`);
  ' "$proc_json")"
  read -r in_flight q_cnt p_cnt s_cnt r_cnt f_cnt <<< "$status_line"

  now="$(date +%s)"
  elapsed=$((now - IMPORT_START))
  if [ $((now - LAST_LOG_TS)) -ge 10 ]; then
    echo "    [${elapsed}s] queued=${q_cnt} processing=${p_cnt} searchable=${s_cnt} ready=${r_cnt} failed=${f_cnt}"
    LAST_LOG_TS=$now
  fi

  if [ "$f_cnt" -gt 0 ]; then
    echo "ERROR: ${f_cnt} files failed processing: $proc_json" >&2
    exit 1
  fi
  if [ "$in_flight" -eq 0 ] && [ $((s_cnt + r_cnt)) -ge "$FILE_COUNT" ]; then
    break
  fi
  if [ "$elapsed" -ge "$WAIT_TIMEOUT" ]; then
    echo "ERROR: timed out waiting for indexing after ${elapsed}s" >&2
    echo "Last processing payload: $proc_json" >&2
    exit 1
  fi
  sleep 2
done

INDEX_END="$(date +%s)"
IMPORT_TOTAL_SECONDS=$((INDEX_END - IMPORT_START))
echo "    All ${FILE_COUNT} files indexed in ${IMPORT_TOTAL_SECONDS}s (upload ${UPLOAD_SECONDS}s)"

# 3. Verify semantic search against the last imported file (no exact keyword overlap with "Wednesday" / "Nadia")
SEMANTIC_RESP="$(curl -sf -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"query": "who is responsible for the Helsinki cold storage archival schedule"}')"
TARGET_PATH="/bench/doc-$(printf '%03d' "$FILE_COUNT").md"
SEMANTIC_FOUND="$(printf '%s' "$SEMANTIC_RESP" | grep -o "\"path\":\"${TARGET_PATH}\"" | head -1 || true)"
SEMANTIC_PARTIAL="$(printf '%s' "$SEMANTIC_RESP" | grep -o '"partial":true' | head -1 || true)"
if [ -z "$SEMANTIC_FOUND" ]; then
  echo "ERROR: semantic search did not return ${TARGET_PATH}" >&2
  echo "Response: $SEMANTIC_RESP" >&2
  exit 1
fi
if [ -n "$SEMANTIC_PARTIAL" ]; then
  echo "WARNING: semantic search returned partial:true" >&2
fi
echo "    Semantic search verified (${TARGET_PATH} found)"

# Count embedded chunks in PostgreSQL
CHUNK_COUNT="$("${COMPOSE[@]}" exec -T postgres psql -U postgres -d mirabase -tAc \
  "SELECT count(*) FROM search_projection_points WHERE vector IS NOT NULL;" 2>/dev/null || echo "0")"
CHUNK_COUNT="$(echo "$CHUNK_COUNT" | tr -d '[:space:]')"

# Stop sampler before collecting final container metrics
if [ -n "$SAMPLER_PID" ]; then
  kill "$SAMPLER_PID" 2>/dev/null || true
  wait "$SAMPLER_PID" 2>/dev/null || true
  SAMPLER_PID=""
fi

# Collect container inspect + cgroup peak memory + stats peak
METRICS_TSV="$TMP_DIR/metrics.tsv"
: > "$METRICS_TSV"
ANY_OOM=0
idx=0
while [ "$idx" -lt "${#SVC_NAMES[@]}" ]; do
  svc="${SVC_NAMES[$idx]}"
  cid="${SVC_CIDS[$idx]}"
  idx=$((idx + 1))
  inspect_line="$(docker inspect --format '{{.HostConfig.Memory}} {{.State.OOMKilled}} {{.RestartCount}}' "$cid")"
  read -r mem_limit_bytes oom_killed restarts <<< "$inspect_line"
  if [ "$oom_killed" = "true" ] || [ "$restarts" -gt 0 ]; then
    ANY_OOM=1
  fi

  # Try cgroup v2 memory.peak inside container (bytes)
  cgroup_peak_bytes="$(docker exec "$cid" sh -c 'cat /sys/fs/cgroup/memory.peak 2>/dev/null || cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes 2>/dev/null || echo 0' 2>/dev/null | tr -d '[:space:]' || echo 0)"
  [ -z "$cgroup_peak_bytes" ] && cgroup_peak_bytes=0

  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$svc" "$cid" "$mem_limit_bytes" "$oom_killed" "$restarts" "$cgroup_peak_bytes" >> "$METRICS_TSV"
done

# Compute final JSON report using node inside engine container
REPORT_JSON="$("${COMPOSE[@]}" exec -T engine node -e '
  const fs = require("fs");
  const [label, commit, arch, hostOs, overlaysCsv, fileCount, startupSec, firstSearchSec, uploadSec, importTotalSec, chunkCount, semanticPartial, statsRaw, metricsRaw] = process.argv.slice(1);

  function parseSizeMiB(str) {
    const m = String(str).trim().match(/^([0-9.]+)\s*([KMGTP]?i?B)$/i);
    if (!m) return 0;
    const val = parseFloat(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === "b") return val / (1024 * 1024);
    if (unit === "kib" || unit === "kb") return val / 1024;
    if (unit === "mib" || unit === "mb") return val;
    if (unit === "gib" || unit === "gb") return val * 1024;
    return 0;
  }

  const peakByCid = new Map();
  for (const line of statsRaw.split("\n")) {
    if (!line.trim()) continue;
    const [ts, cid, usage] = line.split("\t");
    if (!cid || !usage) continue;
    const usedPart = usage.split("/")[0].trim();
    const mib = parseSizeMiB(usedPart);
    const shortId = cid.slice(0, 12);
    const prev = peakByCid.get(shortId) || 0;
    if (mib > prev) peakByCid.set(shortId, mib);
  }

  const services = {};
  let totalLimitMiB = 0;
  let totalStatsPeakMiB = 0;
  let totalCgroupPeakMiB = 0;
  let anyOom = false;

  for (const line of metricsRaw.split("\n")) {
    if (!line.trim()) continue;
    const [svc, cid, limitBytesStr, oomStr, restartsStr, cgroupPeakStr] = line.split("\t");
    const limitMiB = Math.round((Number(limitBytesStr) / (1024 * 1024)) * 10) / 10;
    const statsPeakMiB = Math.round((peakByCid.get(cid.slice(0, 12)) || 0) * 10) / 10;
    const cgroupPeakMiB = Math.round((Number(cgroupPeakStr) / (1024 * 1024)) * 10) / 10;
    const oomKilled = oomStr === "true";
    const restarts = Number(restartsStr);
    if (oomKilled || restarts > 0) anyOom = true;
    totalLimitMiB += limitMiB;
    totalStatsPeakMiB += statsPeakMiB;
    totalCgroupPeakMiB += cgroupPeakMiB;
    services[svc] = {
      mem_limit_mib: limitMiB,
      stats_peak_mib: statsPeakMiB,
      cgroup_peak_mib: cgroupPeakMiB,
      oom_killed: oomKilled,
      restarts,
    };
  }

  const chunks = Number(chunkCount) || 0;
  const importSec = Math.max(1, Number(importTotalSec));
  const chunksPerSec = Math.round((chunks / importSec) * 100) / 100;

  const report = {
    label,
    timestamp: new Date().toISOString(),
    commit,
    arch,
    host_os: hostOs,
    overlays: overlaysCsv ? overlaysCsv.split(",") : [],
    files_imported: Number(fileCount),
    chunks_embedded: chunks,
    startup_seconds: Number(startupSec),
    first_search_seconds: Number(firstSearchSec),
    upload_seconds: Number(uploadSec),
    import_total_seconds: Number(importTotalSec),
    chunks_per_second: chunksPerSec,
    semantic_partial: semanticPartial === "true",
    any_oom_or_restart: anyOom,
    total_mem_limit_mib: Math.round(totalLimitMiB * 10) / 10,
    sum_stats_peak_mib: Math.round(totalStatsPeakMiB * 10) / 10,
    sum_cgroup_peak_mib: Math.round(totalCgroupPeakMiB * 10) / 10,
    services,
  };
  console.log(JSON.stringify(report, null, 2));
' \
  "$LABEL" "$COMMIT" "$ARCH" "$HOST_OS" "$([ "${#OVERLAYS[@]}" -gt 0 ] && (IFS=,; echo "${OVERLAYS[*]}") || echo "")" \
  "$FILE_COUNT" "$STARTUP_SECONDS" "$FIRST_SEARCH_SECONDS" "$UPLOAD_SECONDS" "$IMPORT_TOTAL_SECONDS" \
  "$CHUNK_COUNT" "$([ -n "$SEMANTIC_PARTIAL" ] && echo true || echo false)" \
  "$(cat "$STATS_LOG")" "$(cat "$METRICS_TSV")")"

printf '%s\n' "$REPORT_JSON" > "$OUT_FILE"
echo ""
echo "==> Measurement complete. Saved to $OUT_FILE"
printf '%s\n' "$REPORT_JSON"

if [ "$ANY_OOM" -ne 0 ]; then
  echo "ERROR: One or more containers were OOM-killed or restarted!" >&2
  exit 1
fi
