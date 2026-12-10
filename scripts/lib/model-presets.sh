# shellcheck shell=bash
# shellcheck disable=SC2034  # LOCAL_SERVER_SETTINGS and the *_MAX_INFLIGHT values are read by setup-models.sh, which sources this file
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

# ---- model servers on this machine (docs/local-models.md) -------------------------------------------------------------

# What every preset for a model server on this machine writes besides the server's own lines: how long the engine waits
# for a silent server (it sends nothing while it loads the model and reads the prompt) and for an answer.
# The answer deadline exists apart from model setup, so an operator may have set it themselves (.env.example). It is
# not on the list of managed names: a run removes only the line an earlier run wrote for a local server
# (without_local_server_lines), and a local-server preset writes it only when the file has no line of the operator's own.
USER_TUNABLE_LOCAL_SETTINGS="MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS=120000"
LOCAL_SERVER_SETTINGS="LLM_IDLE_TIMEOUT_SECONDS=600 $USER_TUNABLE_LOCAL_SETTINGS"

# without_local_server_lines <file>: the file without the lines of USER_TUNABLE_LOCAL_SETTINGS that an earlier run wrote
# for a local server: a line that is exactly one of those pairs and stands in the block under a local server's header
# (the assignment lines that follow it; the first other line ends the block). The same line anywhere else, or the same
# name with another value, was written by the operator and is kept. A file that does not exist is an empty one.
without_local_server_lines() {
  [ -f "$1" ] || return 0
  awk -v pairs="$USER_TUNABLE_LOCAL_SETTINGS" '
    BEGIN { count = split(pairs, list, " "); for (i = 1; i <= count; i++) written[list[i]] = 1 }
    index($0, "# Models, written by scripts/setup-models.sh") == 1 {
      local = index($0, "# Models, written by scripts/setup-models.sh (ollama)") == 1 \
        || index($0, "# Models, written by scripts/setup-models.sh (lmstudio)") == 1
      print; next
    }
    /^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=/ { if (!(local && ($0 in written))) print; next }
    { local = 0; print }
  ' "$1"
}

# own_local_settings <file>: the names of USER_TUNABLE_LOCAL_SETTINGS that the operator set in the file themselves, one
# per line. A run neither removes those lines nor writes the name again.
own_local_settings() {
  local pair
  for pair in $USER_TUNABLE_LOCAL_SETTINGS; do
    # Not grep -q: it would close the pipe on the first match, and under pipefail awk's SIGPIPE reads as "no line".
    if [ -n "$(without_local_server_lines "$1" | grep -E "^[[:space:]]*${pair%%=*}=" || true)" ]; then echo "${pair%%=*}"; fi
  done
}
# LLM_MAX_INFLIGHT, from each server's own documentation of its default:
# Ollama answers one request per model at a time unless OLLAMA_NUM_PARALLEL says otherwise (docs.ollama.com/faq);
# LM Studio's "Max Concurrent Predictions" is 4 by default (lmstudio.ai/docs/app/advanced/parallel-requests).
OLLAMA_MAX_INFLIGHT=1
LMSTUDIO_MAX_INFLIGHT=4

# lmstudio_chat_models <models>: the chat models in a reply of LM Studio's OpenAI-compatible /v1/models, one id per
# line in the server's order. Embedding models cannot answer and are left out. The reply gives no sizes.
lmstudio_chat_models() {
  local rest=$1 id
  local id_re='^[[:space:]]*"([^"]+)"'
  while [[ $rest == *'"id":'* ]]; do
    rest=${rest#*\"id\":}
    [[ $rest =~ $id_re ]] || continue
    id=${BASH_REMATCH[1]}
    case "$id" in *[Ee][Mm][Bb][Ee][Dd]*) continue ;; esac
    printf '%s\n' "$id"
  done
}

# openai_reply_reasons <reply>: whether a chat completion carries reasoning, in a field of its own or as a <think>
# block at the start of the content (LM Studio's default).
openai_reply_reasons() {
  local field_re='"reasoning(_content)?":[[:space:]]*"[^"]' think_re='"content":[[:space:]]*"([[:space:]]|\\n)*<think>'
  [[ $1 =~ $field_re ]] || [[ $1 =~ $think_re ]]
}
