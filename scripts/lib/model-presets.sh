# shellcheck shell=bash
# Readers for scripts/setup-models.sh, kept apart so a test can call them on fixtures.
# They run on the Bash that macOS ships (3.2): no associative arrays, no ${var,,}, and regular expressions stay in
# variables, because quoting inside [[ =~ ]] changed meaning between Bash versions.
#
# deploy/models/presets.json is read without a JSON tool (jq is not on every machine that runs Docker). The file keeps
# one preset per line with its fields in a fixed order, and only string fields, so a line is one preset and a field is
# one "name": "value" pair on that line. The test parses the same file as JSON and compares.

PRESET_FIELDS="id key_env alt_key_env base_url protocol model settings ocr asr asr_model verified_at"

# preset_field <line> <name>: one field of a preset line. Only \" is unescaped: no preset value holds another escape,
# and the test fails if one ever does.
preset_field() {
  local value
  value=$(printf '%s\n' "$1" | sed -nE "s/.*\"$2\": \"(([^\"\\\\]|\\\\.)*)\".*/\\1/p")
  printf '%s' "${value//\\\"/\"}"
}

# preset_lines <file>: the line of every preset, in the order of the file.
preset_lines() { grep -E '^[[:space:]]*\{"id": "' "$1"; }

# preset_line <file> <id>: the line of one preset; fails when there is none.
preset_line() { preset_lines "$1" | grep -F "{\"id\": \"$2\","; }

# preset_checked_at <file>: the date the model names were last checked against the providers' model lists.
preset_checked_at() { sed -nE 's/^[[:space:]]*"checked_at": "([^"]*)".*/\1/p' "$1"; }

# preset_table <file>: every preset on one line, its fields in PRESET_FIELDS order separated by |.
preset_table() {
  local line field row
  preset_lines "$1" | while IFS= read -r line; do
    row=""
    for field in $PRESET_FIELDS; do
      [ "$field" = id ] || row="$row|"
      row="$row$(preset_field "$line" "$field")"
    done
    printf '%s\n' "$row"
  done
}

# ollama_chat_models <tags>: the chat models in a reply of Ollama's /api/tags, largest first, one per line as
# "<parameters in millions> <name>" (0 when the reply gives no size). Embedding models cannot answer and are left out.
# Bigger models follow the extraction prompt more reliably, so the largest is the default.
ollama_chat_models() {
  local rest=$1 chunk name millions
  local name_re='^[[:space:]]*"([^"]+)"' size_re='"parameter_size":[[:space:]]*"([0-9.]+)([BMK])'
  while [[ $rest == *'"name":'* ]]; do
    rest=${rest#*\"name\":}
    chunk=${rest%%\"name\":*}
    [[ $chunk =~ $name_re ]] || continue
    name=${BASH_REMATCH[1]}
    case "$name" in *[Ee][Mm][Bb][Ee][Dd]*) continue ;; esac
    millions=0
    if [[ $chunk =~ $size_re ]]; then
      millions=$(awk -v s="${BASH_REMATCH[1]}" -v u="${BASH_REMATCH[2]}" \
        'BEGIN { printf "%d", (u == "B" ? s * 1000 : (u == "M" ? s : s / 1000)) }')
    fi
    printf '%s %s\n' "$millions" "$name"
  done | sort -s -rn -k1,1
}

# ollama_thinks <show>: whether a reply of Ollama's /api/show lists the "thinking" capability. Such a model reasons
# before every reply unless it is told not to, and the reasoning counts toward the output cap.
ollama_thinks() {
  local caps_re='"capabilities":[[:space:]]*\[([^]]*)\]'
  [[ $1 =~ $caps_re ]] && [[ ${BASH_REMATCH[1]} == *'"thinking"'* ]]
}

# ollama_effort <model> <show>: the LLM_REASONING_EFFORT to write for an Ollama model, or nothing. "none" turns
# thinking off; gpt-oss cannot turn it off and takes low, medium or high.
ollama_effort() {
  case "$1" in
    gpt-oss*) echo low ;;
    *) if ollama_thinks "$2"; then echo none; fi ;;
  esac
}
