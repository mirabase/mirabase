#!/usr/bin/env bash
# Runs the README quickstart and fails unless a file written through the API is found by search and by the context
# call. Prints how long it took from start to the first successful search. Used by CI against a built or published image:
#
#   MIRABASE_IMAGE=<image> scripts/quickstart-smoke.sh [-f <overlay> ...] [--down]
#   # leaves the stack running by default; add --down to remove it
set -euo pipefail
cd "$(dirname "$0")/.."
C=(docker compose -f compose.quickstart.yml)
DOWN=0
while [ $# -gt 0 ]; do
  case "$1" in
    -f)
      C+=(-f "$2")
      shift 2
      ;;
    --down)
      DOWN=1
      shift
      ;;
    *)
      echo "usage: scripts/quickstart-smoke.sh [-f <overlay> ...] [--down]" >&2
      exit 2
      ;;
  esac
done
started=$(date +%s)
"${C[@]}" up -d --wait
eval "$("${C[@]}" exec -T engine node dist/starter/main.js env)"
curl -sf -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/plan.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" \
  --data-binary 'We ship on Friday. Tina owns the launch.' >/dev/null
found=$(curl -sf -X POST "$MIRABASE_API_URL/v2/retrieval/search" -H "Authorization: Bearer $MIRABASE_API_KEY" \
  -H "Content-Type: application/json" -d '{"query": "who owns the launch"}' | grep -o '"path":"/notes/plan.md"' | head -1 || true)
if [ -z "$found" ]; then echo "search did not find /notes/plan.md" >&2; exit 1; fi
echo "first successful search after $(( $(date +%s) - started )) s"
packed=$(curl -sf -X POST "$MIRABASE_API_URL/v2/retrieval/context" -H "Authorization: Bearer $MIRABASE_API_KEY" \
  -H "Content-Type: application/json" -d '{"task": "when do we ship, and who owns the launch?", "budget_tokens": 2000}' \
  | grep -o '"path":"/notes/plan.md"' | head -1 || true)
if [ -z "$packed" ]; then echo "the context call did not return /notes/plan.md" >&2; exit 1; fi
"${C[@]}" exec -T engine node dist/starter/main.js demo
if [ "$DOWN" -eq 1 ]; then "${C[@]}" down -v; fi
