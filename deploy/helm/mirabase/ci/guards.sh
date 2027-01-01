#!/usr/bin/env bash
# Every value the chart refuses is refused with the message that names the setting to fix.
# `helm template` alone is enough: no cluster, no account.
set -euo pipefail

chart=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
values="$chart/ci/test-values.yaml"
minimal="$chart/values-minimal.yaml"

expect_failure() {
  local label=$1 message=$2
  shift 2
  local output
  if output=$(helm template mirabase "$chart" "$@" 2>&1); then
    echo "$label: rendered, but the chart should have refused it" >&2
    exit 1
  fi
  if ! grep -F -- "$message" <<<"$output" >/dev/null; then
    echo "$label: refused without the expected message: $message" >&2
    printf '%s\n' "$output" >&2
    exit 1
  fi
}

expect_render() {
  local label=$1 needle=$2
  shift 2
  local output
  if ! output=$(helm template mirabase "$chart" "$@" 2>&1); then
    echo "$label: did not render" >&2
    printf '%s\n' "$output" >&2
    exit 1
  fi
  if ! grep -F -- "$needle" <<<"$output" >/dev/null; then
    echo "$label: rendered without $needle" >&2
    exit 1
  fi
}

# values.schema.json: Helm itself refuses a name the chart does not know. The wording around the name differs between
# Helm versions, so only the name is matched.
expect_failure "misspelt top-level value" "netwrokPolicy" \
  -f "$values" --set netwrokPolicy.enabled=true
expect_failure "misspelt nested value" "replicaCount" \
  -f "$values" --set api.replicaCount=5

expect_failure "ingress without a host" "ingress.host is required" \
  -f "$values" --set ingress.host=
expect_failure "ingress without TLS" "ingress.tls is required" \
  -f "$values" --set ingress.tls=null
expect_failure "runtime Secret without values or an existing Secret" \
  "set secret.existingSecret to a Secret you manage, or secret.values" \
  -f "$values" --set secret.values=null --set secret.existingSecret=
expect_failure "migration Secret without values or an existing Secret" \
  "set migrationSecret.existingSecret to a Secret you manage, or migrationSecret.values" \
  -f "$values" --set migrationSecret.values=null
expect_failure "PodMonitor without a scrape peer" \
  "metrics.scrapeFrom" \
  -f "$values" --set metrics.podMonitor.enabled=true
expect_failure "local object store without publicBaseUrl" \
  "publicBaseUrl is required" \
  -f "$values" -f "$minimal" --set publicBaseUrl=
expect_failure "local object store without a persistent volume" \
  "storage.persistence.enabled is required" \
  -f "$values" -f "$minimal" --set storage.persistence.enabled=false
expect_failure "bundled embeddings with another embedding mode" \
  "embeddings.enabled runs the bundled embedding model" \
  -f "$values" --set embeddings.enabled=true --set config.MIRABASE_EMBEDDING=openai
expect_failure "unknown rolling-upgrade mode" \
  "migrations.upgradeMode must be rolling or stopped" \
  -f "$values" --is-upgrade --set migrations.upgradeMode=unexpected
expect_failure "plan-only migration during an upgrade" \
  "reserve MIRABASE_MIGRATION_PLAN_ONLY for a separate migration preview" \
  -f "$values" -s templates/migrate-job.yaml --is-upgrade \
  --set 'extraEnv[0].name=MIRABASE_MIGRATION_PLAN_ONLY,extraEnv[0].value=1'
for key in MIRABASE_MIGRATION_DATABASE_URL MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL MIRABASE_BACKUP_DATABASE_URL; do
  expect_failure "$key in the runtime Secret" \
    "$key must not reach the API and worker pods" \
    -f "$values" --set "secret.values.$key=postgres://x"
done

expect_render "TLS terminated in front of the ingress" "kind: Ingress" \
  -f "$values" --set ingress.tls=null --set ingress.allowHttp=true
expect_render "PodMonitor with one scrape peer" "kind: PodMonitor" \
  -f "$values" --set metrics.podMonitor.enabled=true \
  --set-json 'metrics.scrapeFrom=[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"monitoring"}}}]'

# What values.schema.json must keep accepting.
expect_render "config given as a number" 'MIRABASE_HTTP_DRAIN_SECONDS: "20"' \
  -f "$values" --set config.MIRABASE_HTTP_DRAIN_SECONDS=20
expect_render "a default config value dropped" "kind: ConfigMap" \
  -f "$values" --set config.MIRABASE_HTTP_DRAIN_SECONDS=null
expect_render "disruption budget as a percentage" "minAvailable: 50%" \
  -f "$values" --set 'api.podDisruptionBudget.minAvailable=50%'
expect_render "values from a parent chart" "kind: Deployment" \
  -f "$values" --set global.imageRegistry=registry.example.com --set enabled=true

# The webhook key: the same on every render, 43 characters, read before the runtime Secret, and left to an operator who
# names the variable anywhere.
webhook_key() {
  helm template mirabase "$chart" "$@" | sed -n 's/^  MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY: "\(.*\)"$/\1/p'
}
variable=MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY
key=$(webhook_key -f "$values")
if ! [[ "$key" =~ ^[0-9a-f]{43}$ ]] || [ "$key" != "$(webhook_key -f "$values")" ] || [ "$key" != "$(webhook_key -f "$values" --is-upgrade)" ]; then
  echo "webhook key: not one key of 43 characters that stays the same" >&2; exit 1
fi
if [ "$key" = "$(webhook_key -f "$values" --set secret.values.MIRABASE_OBJECT_STORE_KEY_SECRET=another)" ]; then
  echo "webhook key: does not depend on the install's own secret" >&2; exit 1
fi
for template in api worker; do
  refs=$(helm template mirabase "$chart" -f "$values" -s "templates/$template.yaml" | grep -A1 -E '^ +- (configMap|secret)Ref:' | sed -n 's/^ *name: //p' | paste -sd ' ' -)
  if [ "$refs" != "mirabase-config mirabase-webhook-key mirabase-env" ]; then
    echo "webhook key: $template reads '$refs'; the runtime Secret must come last" >&2; exit 1
  fi
done
[ "$(webhook_key -f "$values" --set "secret.values.$variable=mine")" = mine ] || { echo "webhook key: the operator's key is not the only one" >&2; exit 1; }
expect_no_webhook_key() {
  local label=$1
  shift
  if helm template mirabase "$chart" "$@" | grep -F mirabase-webhook-key >/dev/null; then echo "webhook key: added although $label" >&2; exit 1; fi
}
expect_no_webhook_key "the runtime Secret has an empty one" -f "$values" --set "secret.values.$variable="
expect_no_webhook_key "config has an empty one" -f "$values" --set "config.$variable="
expect_no_webhook_key "extraEnv names it" -f "$values" --set "extraEnv[0].name=$variable,extraEnv[0].value=mine"
expect_no_webhook_key "the existing Secret cannot be read" -f "$values" --set secret.values=null --set secret.existingSecret=mirabase-env

echo "helm guard messages passed"
