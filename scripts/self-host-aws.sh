#!/usr/bin/env bash
# Operates a stack of the AWS template (deploy/aws/mirabase.yaml) with the AWS CLI credentials you already use:
#
#   ./scripts/self-host-aws.sh doctor  --stack NAME             # stack, services, database, bucket, /ready
#   ./scripts/self-host-aws.sh backup  --stack NAME [--stop]    # a manual database snapshot, recorded in backup/
#   ./scripts/self-host-aws.sh restore --stack NAME --snapshot ID --yes
#                                                               # swap in a database restored from a snapshot
#   ./scripts/self-host-aws.sh reindex --stack NAME             # rebuild the vector index from the main database
#
# Options: --region REGION (default: the CLI's). backup: --stop scales the services to 0 while the snapshot is taken
# (without it the snapshot is crash-consistent, which the database recovers from like a restart); --export-keys also
# writes the two data keys (object names and memory fingerprints derive from them) and the webhook key to the backup
# directory.
# restore: --snapshot takes a snapshot id or a backup directory; --undelete-objects removes the bucket's delete markers
# newer than the snapshot; --no-reindex skips the rebuild. reindex: --tenant ID (repeatable) instead of every tenant.
#
# restore never deletes anything: the database it replaces is renamed to <id>-before-restore-<time> and keeps its
# deletion protection. docs/operations.md explains each step and what to clean up afterwards.
set -euo pipefail

say() { printf '\033[1m[aws]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[aws]\033[0m %s\n' "$*" >&2; exit 1; }
ok() { printf '  \033[32mok\033[0m    %s\n' "$*"; }
warn() { printf '  \033[33mwarn\033[0m  %s\n' "$*"; }
bad() { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; FAILED=1; }

ROOT=$(cd "$(dirname "$0")/.." && pwd)
STACK=${MIRABASE_STACK:-}
REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-}}
SNAPSHOT="" STOP=no YES=no REINDEX=yes UNDELETE=no EXPORT_KEYS=no FAILED=0
COMMAND=${1:-}
[ $# -eq 0 ] || shift
ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --stack) STACK=${2:?--stack needs a name}; shift 2 ;;
    --region) REGION=${2:?--region needs a name}; shift 2 ;;
    --snapshot) SNAPSHOT=${2:?--snapshot needs an id or a backup directory}; shift 2 ;;
    --stop) STOP=yes; shift ;;
    --yes) YES=yes; shift ;;
    --no-reindex) REINDEX=no; shift ;;
    --undelete-objects) UNDELETE=yes; shift ;;
    --export-keys) EXPORT_KEYS=yes; shift ;;
    *) ARGS+=("$1"); shift ;;
  esac
done

usage() { sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; }

# `--help` after a command, and a word the command does not take, are answered here, before the AWS CLI is called:
# `backup --help` used to take a snapshot, and `backup --sto` (a typo for `--stop`) did the same without a word.
# `reindex` keeps its own words (`--tenant ID`, repeatable, or `--all`), which reindex_now checks.
for arg in ${ARGS[@]+"${ARGS[@]}"}; do
  case "$arg" in -h|--help) usage; exit 0 ;; esac
done
case "$COMMAND" in
  doctor|backup|restore)
    [ ${#ARGS[@]} -eq 0 ] || die "$COMMAND: unexpected argument '${ARGS[0]}' (see --help)" ;;
  reindex) ;;
  -h|--help|"") usage; exit 0 ;;
  *) die "usage: scripts/self-host-aws.sh [doctor|backup|restore|reindex] --stack NAME" ;;
esac

awsc() {
  if [ -n "$REGION" ]; then aws --region "$REGION" "$@"; else aws "$@"; fi
}
text() { awsc "$@" --output text; }

# The physical id of one of the stack's resources (logical ids from mirabase.yaml).
resource() { text cloudformation describe-stack-resource --stack-name "$STACK" --logical-resource-id "$1" --query StackResourceDetail.PhysicalResourceId 2>/dev/null || true; }
output() { text cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" 2>/dev/null || true; }

CLUSTER="" API_SERVICE="" WORKER_SERVICE="" DB="" BUCKET=""
load_stack() {
  command -v aws >/dev/null 2>&1 || die "the AWS CLI is not installed"
  [ -n "$STACK" ] || die "name the stack: --stack <name> (or MIRABASE_STACK)"
  text sts get-caller-identity --query Account >/dev/null 2>&1 || die "the AWS CLI has no working credentials: aws sts get-caller-identity"
  text cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].StackStatus' >/dev/null 2>&1 \
    || die "no stack $STACK${REGION:+ in $REGION}: check --stack and --region"
  CLUSTER=$(resource Cluster); API_SERVICE=$(resource ApiService); WORKER_SERVICE=$(resource WorkerService)
  DB=$(resource Database); BUCKET=$(resource ObjectBucket)
  [ -n "$CLUSTER" ] && [ -n "$DB" ] || die "$STACK does not look like a stack of deploy/aws/mirabase.yaml (no Cluster or Database)"
}

desired_of() { text ecs describe-services --cluster "$CLUSTER" --services "$1" --query 'services[0].desiredCount' 2>/dev/null || echo 0; }
# The worker task definition's vector index mode: qdrant when the stack has VectorIndexUrl.
vector_store() {
  local definition
  definition=$(text ecs describe-services --cluster "$CLUSTER" --services "$WORKER_SERVICE" --query 'services[0].taskDefinition')
  text ecs describe-task-definition --task-definition "$definition" \
    --query "taskDefinition.containerDefinitions[0].environment[?name=='MIRABASE_SEARCH_PROJECTION_STORE'].value | [0]"
}

# ---- doctor -----------------------------------------------------------------------------------------------------------

doctor() {
  local status desired running service group health db_state retention protection encrypted versioning url ready latest
  echo "Stack"
  status=$(text cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].StackStatus')
  case "$status" in
    CREATE_COMPLETE|UPDATE_COMPLETE) ok "$STACK is $status" ;;
    *_IN_PROGRESS) warn "$STACK is $status: check again when it settles" ;;
    *) bad "$STACK is $status: aws cloudformation describe-stack-events --stack-name $STACK" ;;
  esac

  echo "Services"
  for service in "$API_SERVICE" "$WORKER_SERVICE"; do
    read -r desired running <<<"$(text ecs describe-services --cluster "$CLUSTER" --services "$service" --query 'services[0].[desiredCount,runningCount]')"
    if [ "${desired:-0}" = 0 ]; then warn "${service##*/} has a desired count of 0 (raise ApiDesiredCount / WorkerDesiredCount)"
    elif [ "${running:-0}" -ge "$desired" ]; then ok "${service##*/}: $running of $desired running"
    else bad "${service##*/}: $running of $desired running: aws ecs describe-services --cluster $CLUSTER --services ${service##*/} (events)"; fi
  done
  group=$(resource ApiTargetGroup)
  if [ -n "$group" ]; then
    health=$(text elbv2 describe-target-health --target-group-arn "$group" --query 'TargetHealthDescriptions[].TargetHealth.State' 2>/dev/null || true)
    if [ -z "$health" ] || [ "$health" = None ]; then warn "the load balancer has no registered API task"
    elif tr '\t' '\n' <<<"$health" | grep -qvx healthy; then bad "API targets: $(tr '\t' ' ' <<<"$health")"
    else ok "every API target is healthy"; fi
  fi

  echo "Main database"
  read -r db_state retention protection encrypted <<<"$(text rds describe-db-instances --db-instance-identifier "$DB" \
    --query 'DBInstances[0].[DBInstanceStatus,BackupRetentionPeriod,DeletionProtection,StorageEncrypted]')"
  [ "$db_state" = available ] && ok "$DB is available" || bad "$DB is ${db_state:-missing}"
  [ "${retention:-0}" -ge 7 ] && ok "automated backups kept $retention days" || warn "automated backups kept ${retention:-0} days (the template sets 7)"
  [ "$protection" = True ] && ok "deletion protection is on" || bad "deletion protection is off: aws rds modify-db-instance --db-instance-identifier $DB --deletion-protection --apply-immediately"
  [ "$encrypted" = True ] && ok "storage is encrypted" || warn "storage is not encrypted"
  latest=$(text rds describe-db-instances --db-instance-identifier "$DB" --query 'DBInstances[0].LatestRestorableTime')
  [ -n "$latest" ] && [ "$latest" != None ] && ok "restorable to any time up to $latest" || warn "no point-in-time restore yet"

  echo "Object store"
  versioning=$(text s3api get-bucket-versioning --bucket "$BUCKET" --query Status 2>/dev/null || true)
  [ "$versioning" = Enabled ] && ok "bucket versioning is on (deleted originals are kept for a while)" || bad "bucket versioning is ${versioning:-off}: restoring the database cannot bring deleted originals back"

  echo "Vector index"
  if [ "$(vector_store)" = qdrant ]; then ok "a separate vector index is configured: rebuild it after a restore ('reindex')"
  else ok "vectors are kept in the main database: nothing to rebuild"; fi

  echo "API"
  url=$(output ApiUrl)
  if [ -z "$url" ] || [ "$url" = None ]; then warn "the stack has no ApiUrl output"
  elif ! command -v curl >/dev/null 2>&1; then warn "curl is not installed: /ready is not checked"
  else
    ready=$(curl -fsS --max-time 10 "$url/ready" 2>&1 || true)
    case "$ready" in *'"ready":true'*) ok "$url/ready answers" ;; *) bad "$url/ready: $(printf '%s' "$ready" | head -c 200)" ;; esac
  fi
  echo
  if [ "$FAILED" -eq 0 ]; then echo "No failures."; else echo "Fix the lines marked FAIL."; return 1; fi
}

# ---- scaling ----------------------------------------------------------------------------------------------------------

SCALED=""
stop_services() {
  local api worker
  api=$(desired_of "$API_SERVICE"); worker=$(desired_of "$WORKER_SERVICE")
  SCALED="$api $worker"
  say "stopping the services (API $api, workers $worker); they start again when this command ends"
  awsc ecs update-service --cluster "$CLUSTER" --service "$API_SERVICE" --desired-count 0 >/dev/null
  awsc ecs update-service --cluster "$CLUSTER" --service "$WORKER_SERVICE" --desired-count 0 >/dev/null
  awsc ecs wait services-stable --cluster "$CLUSTER" --services "$API_SERVICE" "$WORKER_SERVICE"
}
start_services() {
  [ -n "$SCALED" ] || return 0
  local api=${SCALED% *} worker=${SCALED#* }
  SCALED=""
  awsc ecs update-service --cluster "$CLUSTER" --service "$API_SERVICE" --desired-count "$api" >/dev/null || say "could not set the API service back to $api: do it by hand"
  awsc ecs update-service --cluster "$CLUSTER" --service "$WORKER_SERVICE" --desired-count "$worker" >/dev/null || say "could not set the worker service back to $worker: do it by hand"
  say "started the services again (API $api, workers $worker)"
}
trap start_services EXIT

# ---- backup -----------------------------------------------------------------------------------------------------------

backup() {
  local stamp snapshot dest key secret
  load_stack
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  snapshot="$DB-backup-$(tr 'TZ' 'tz' <<<"$stamp")"
  snapshot=${snapshot:0:255}
  dest="$ROOT/backup/$STACK-aws-$stamp"
  mkdir -p "$dest"
  chmod 700 "$ROOT/backup" "$dest"
  [ "$STOP" = no ] || stop_services
  say "taking the database snapshot $snapshot"
  awsc rds create-db-snapshot --db-instance-identifier "$DB" --db-snapshot-identifier "$snapshot" \
    --tags Key=mirabase:stack,Value="$STACK" >/dev/null
  awsc rds wait db-snapshot-available --db-snapshot-identifier "$snapshot" || die "the snapshot $snapshot did not become available"
  start_services
  if [ "$EXPORT_KEYS" = yes ]; then
    mkdir -p "$dest/keys"; chmod 700 "$dest/keys"
    for key in ObjectKeySecret MemoryKeySecret; do
      secret=$(resource "$key")
      (umask 077; text secretsmanager get-secret-value --secret-id "$secret" --query SecretString > "$dest/keys/$key.json")
    done
    # A stack last updated with an earlier template has none.
    secret=$(resource WebhookKeySecret)
    if [ -n "$secret" ]; then
      (umask 077; text secretsmanager get-secret-value --secret-id "$secret" --query SecretString > "$dest/keys/WebhookKeySecret.txt")
    fi
  fi
  {
    echo "stack=$STACK"
    echo "region=${REGION:-$(aws configure get region 2>/dev/null || true)}"
    echo "taken_at=$(text rds describe-db-snapshots --db-snapshot-identifier "$snapshot" --query 'DBSnapshots[0].SnapshotCreateTime')"
    echo "snapshot=$snapshot"
    echo "database=$DB"
    echo "bucket=$BUCKET"
    echo "stopped=$STOP"
    echo "vector_index=$(vector_store)"
  } > "$dest/backup.env"
  touch "$dest/COMPLETE"
  say "backup complete: ${dest#"$ROOT"/} (snapshot $snapshot)"
  say "the bucket is not copied: its versioning keeps deleted originals for the stack's DeletedObjectRetentionDays"
  [ "$EXPORT_KEYS" = yes ] && say "the directory holds the data keys: keep it private" || true
}

# ---- restore ----------------------------------------------------------------------------------------------------------

wait_for_identifier() {
  local id=$1 tries=0 state
  while :; do
    state=$(text rds describe-db-instances --db-instance-identifier "$id" --query 'DBInstances[0].DBInstanceStatus' 2>/dev/null || true)
    [ "$state" = available ] && return 0
    tries=$((tries + 1))
    [ "$tries" -lt 120 ] || die "$id did not become available within an hour: check the RDS console, then finish by hand (docs/operations.md)"
    sleep 30
  done
}

restore() {
  local taken_at class group security multi_az ca params retention insights stamp restored before markers secret_arn
  local groups=()
  [ -n "$SNAPSHOT" ] || die "usage: scripts/self-host-aws.sh restore --stack <name> --snapshot <id | backup directory> --yes"
  if [ -d "$SNAPSHOT" ]; then
    [ -f "$SNAPSHOT/COMPLETE" ] || die "$SNAPSHOT is not a complete backup (no COMPLETE file)"
    STACK=${STACK:-$(sed -n 's/^stack=//p' "$SNAPSHOT/backup.env")}
    SNAPSHOT=$(sed -n 's/^snapshot=//p' "$SNAPSHOT/backup.env")
  fi
  load_stack
  taken_at=$(text rds describe-db-snapshots --db-snapshot-identifier "$SNAPSHOT" --query 'DBSnapshots[0].SnapshotCreateTime' 2>/dev/null || true)
  [ -n "$taken_at" ] && [ "$taken_at" != None ] || die "no snapshot $SNAPSHOT${REGION:+ in $REGION}"
  [ "$YES" = yes ] || die "restore stops $STACK, replaces its main database with $SNAPSHOT (taken $taken_at) and keeps the current one as $DB-before-restore-<time>; add --yes to go on"
  read -r class group security multi_az ca params retention insights <<<"$(text rds describe-db-instances --db-instance-identifier "$DB" --query \
    'DBInstances[0].[DBInstanceClass,DBSubnetGroup.DBSubnetGroupName,join(`,`,VpcSecurityGroups[].VpcSecurityGroupId),MultiAZ,CACertificateIdentifier,DBParameterGroups[0].DBParameterGroupName,BackupRetentionPeriod,PerformanceInsightsEnabled]')"
  IFS=, read -r -a groups <<<"$security"
  stamp=$(date -u +%Y%m%d%H%M%S)
  restored="$DB-restore-$stamp"
  before="$DB-before-restore-$stamp"

  say "restoring $SNAPSHOT into the new database $restored (same class, network, certificate authority and parameters)"
  # --manage-master-user-password: as in the template, the administrator password stays in a secret that RDS rotates;
  # without it the new instance would keep the password of the moment the snapshot was taken, unmanaged.
  awsc rds restore-db-instance-from-db-snapshot --db-instance-identifier "$restored" --db-snapshot-identifier "$SNAPSHOT" \
    --db-instance-class "$class" --db-subnet-group-name "$group" --vpc-security-group-ids "${groups[@]}" \
    --ca-certificate-identifier "$ca" --db-parameter-group-name "$params" --no-publicly-accessible --deletion-protection \
    --manage-master-user-password \
    --copy-tags-to-snapshot "$([ "$multi_az" = True ] && echo --multi-az || echo --no-multi-az)" >/dev/null
  awsc rds wait db-instance-available --db-instance-identifier "$restored" || die "$restored did not become available; nothing else was changed"

  stop_services
  say "renaming $DB to $before (kept, with deletion protection)"
  awsc rds modify-db-instance --db-instance-identifier "$DB" --new-db-instance-identifier "$before" --apply-immediately >/dev/null
  wait_for_identifier "$before"
  say "renaming $restored to $DB, so the stack's connection strings point at it"
  awsc rds modify-db-instance --db-instance-identifier "$restored" --new-db-instance-identifier "$DB" \
    --backup-retention-period "$retention" "$([ "$insights" = True ] && echo --enable-performance-insights || echo --no-enable-performance-insights)" \
    --apply-immediately >/dev/null
  wait_for_identifier "$DB"
  secret_arn=$(text rds describe-db-instances --db-instance-identifier "$DB" --query 'DBInstances[0].MasterUserSecret.SecretArn' 2>/dev/null || true)

  if [ "$UNDELETE" = yes ]; then
    say "removing the bucket's delete markers newer than $taken_at"
    markers=$(text s3api list-object-versions --bucket "$BUCKET" \
      --query "DeleteMarkers[?LastModified>'$taken_at'].[Key,VersionId]" 2>/dev/null || true)
    while IFS=$'\t' read -r key version; do
      [ -n "$key" ] && [ "$key" != None ] || continue
      awsc s3api delete-object --bucket "$BUCKET" --key "$key" --version-id "$version" >/dev/null
    done <<<"$markers"
  fi
  start_services
  awsc ecs wait services-stable --cluster "$CLUSTER" --services "$API_SERVICE" "$WORKER_SERVICE" \
    || die "the services did not become stable after the restore: ./scripts/self-host-aws.sh doctor --stack $STACK"
  say "restored $STACK from $SNAPSHOT (taken $taken_at). The previous database is $before: delete it once you have checked"
  say "  (aws rds modify-db-instance --db-instance-identifier $before --no-deletion-protection --apply-immediately; aws rds delete-db-instance ...)"
  say "the administrator password of $DB is now in the secret ${secret_arn:-that RDS created for it}. The stack's Step1CreateDatabaseRoles task"
  say "  still reads the secret of $before, which RDS deletes with it: the roles already exist in the restored database, so"
  say "  Step 1 is not needed again; use the new secret to connect as the administrator (docs/operations.md)"
  if [ "$REINDEX" = yes ] && [ "$(vector_store)" = qdrant ]; then
    ARGS=()
    # In a subshell, so that a failed rebuild does not read as a failed restore: the database is already back.
    ( reindex_now ) || say "the restore is complete, but the vector index was not rebuilt: run './scripts/self-host-aws.sh reindex --stack $STACK' when the cause above is fixed"
  fi
}

# ---- reindex ----------------------------------------------------------------------------------------------------------

reindex_now() {
  local args=(${ARGS[@]+"${ARGS[@]}"}) definition network command task code arg quoted="" tries=0 state
  [ ${#args[@]} -gt 0 ] || args=(--all)
  for arg in "${args[@]}"; do
    [[ $arg =~ ^[A-Za-z0-9_.:=-]+$ ]] || die "reindex: unexpected argument '$arg' (tenant ids are letters, digits, '-', '_', '.' and ':')"
    quoted+=" '$arg'"
  done
  command -v jq >/dev/null 2>&1 || die "jq is not installed (the task override is built with it)"
  [ "$(vector_store)" = qdrant ] || die "this stack keeps its vectors in the main database (no VectorIndexUrl): there is no separate index to rebuild"
  definition=$(text ecs describe-services --cluster "$CLUSTER" --services "$WORKER_SERVICE" --query 'services[0].taskDefinition')
  network=$(awsc ecs describe-services --cluster "$CLUSTER" --services "$WORKER_SERVICE" --query 'services[0].networkConfiguration' --output json)
  # The worker task's own entrypoint writes the database certificate bundle first; the same line, another command.
  # Exit code 64 when the image predates the reconcile command (engine 0.11.3 and earlier).
  command="[ -f dist/ops/reconcile-projection-cli.js ] || exit 64; printf '%s\\n' \"\$RDS_CA_PEM\" > /tmp/rds-ca.pem && exec node dist/ops/reconcile-projection-cli.js${quoted}"
  say "queueing repair jobs for the vector index (${args[*]}) in a one-off worker task"
  task=$(text ecs run-task --cluster "$CLUSTER" --launch-type FARGATE --task-definition "$definition" \
    --network-configuration "$network" \
    --overrides "{\"containerOverrides\":[{\"name\":\"engine\",\"command\":[$(jq -Rn --arg c "$command" '$c')]}]}" \
    --query 'tasks[0].taskArn')
  [ -n "$task" ] && [ "$task" != None ] || die "the task did not start: aws ecs run-task returned no task"
  # `ecs wait tasks-stopped` gives up after about 10 minutes; with many tenants the task runs longer.
  while :; do
    state=$(text ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" --query 'tasks[0].lastStatus' 2>/dev/null || true)
    [ "$state" = STOPPED ] && break
    tries=$((tries + 1))
    [ "$tries" -lt 240 ] || die "the reconcile task $task is still running after two hours: follow it in the stack's LogGroup output"
    sleep 30
  done
  code=$(text ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" --query 'tasks[0].containers[0].exitCode')
  [ "$code" != 64 ] || die "the engine image of this stack has no reconcile command (dist/ops/reconcile-projection-cli.js): it comes with engine releases after 0.11.3; upgrade, then run this again"
  [ "$code" = 0 ] || die "the reconcile task exited with $code: its log is in the stack's LogGroup output; it is safe to run again"
  say "the workers now fill the index: GET /v2/queue shows the projection jobs left"
}

reindex() {
  load_stack
  reindex_now
}

case "$COMMAND" in
  doctor) load_stack; doctor ;;
  backup) backup ;;
  restore) restore ;;
  reindex) reindex ;;
  *) die "usage: scripts/self-host-aws.sh [doctor|backup|restore|reindex] --stack NAME" ;;
esac
