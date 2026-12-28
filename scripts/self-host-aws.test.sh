#!/usr/bin/env bash
# Run with bash scripts/self-host-aws.test.sh. A stand-in `aws` records every call, so no account is needed:
# these cases check that `--help` after a command, and a word the command does not take, are answered before
# the AWS CLI is called at all.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin" "$tmp/scripts"
cp "$(dirname "$0")/self-host-aws.sh" "$tmp/scripts/"
cat > "$tmp/bin/aws" <<'MOCK'
#!/usr/bin/env bash
echo "$*" >> "$TRACE"
MOCK
chmod +x "$tmp/bin/aws"

# check NAME EXPECTED_RC PATTERN -- the output must contain PATTERN, and the stand-in aws must not be called.
check() {
  local name=$1 expected=$2 pattern=$3 rc=0
  shift 3
  : > "$tmp/trace"
  (cd "$tmp" && env -i PATH="$tmp/bin:/usr/bin:/bin" TRACE="$tmp/trace" \
    bash scripts/self-host-aws.sh "$@") > "$tmp/output" 2>&1 || rc=$?
  if [ "$rc" != "$expected" ] || ! grep -q -- "$pattern" "$tmp/output" || [ -s "$tmp/trace" ]; then
    cat "$tmp/output" >&2
    echo "$name got rc $rc, aws calls: $(cat "$tmp/trace")" >&2
    exit 1
  fi
  echo "passed $name"
}

check help-first 0 'Operates a stack of the AWS template' --help
check backup-help 0 'Operates a stack of the AWS template' backup --stack fixture --help
check doctor-help 0 'Operates a stack of the AWS template' doctor -h
check backup-typo 1 "unexpected argument '--sto'" backup --stack fixture --sto
check doctor-extra 1 "unexpected argument 'extra'" doctor --stack fixture extra
check restore-extra 1 "unexpected argument 'extra'" restore --stack fixture --snapshot snap-1 extra --yes
check unknown-command 1 'usage: scripts/self-host-aws.sh' bakcup --stack fixture
