/**
 * The model setup of `scripts/setup-models.sh` for a machine without Bash (Windows without WSL), run from the engine's
 * image by `models-setup-cli.ts`. It reads the same presets (`deploy/models/presets.json`), writes the same settings
 * and replaces the same block of the settings file, so either tool can take over from the other. Everything here is
 * pure and has no imports: the export's tests load this file as it is and compare it with the Bash script's output.
 */

export type ModelPreset = {
  readonly id: string
  readonly key_env: string
  readonly alt_key_env: string
  readonly base_url: string
  readonly protocol: string
  readonly model: string
  /** `NAME=value` pairs separated by spaces, written as they are. */
  readonly settings: string
  /** `-` none, `=` the answer model itself, `dashscope`, or the base URL of an OpenAI-compatible vision endpoint. */
  readonly ocr: string
  /** `-` none, `dashscope`, or the base URL of an OpenAI-compatible `/audio/transcriptions` endpoint. */
  readonly asr: string
  readonly asr_model: string
  readonly verified_at: string
}

export type PresetsFile = { readonly checked_at: string; readonly presets: readonly ModelPreset[] }

const PRESET_FIELDS = ["id", "key_env", "alt_key_env", "base_url", "protocol", "model", "settings", "ocr", "asr", "asr_model", "verified_at"] as const

/** Parses `presets.json` and refuses a file of another format or with a missing field, naming what is wrong. */
export function parsePresets(text: string): PresetsFile {
  const file: unknown = JSON.parse(text)
  if (!isRecord(file) || file["format"] !== "mirabase.model-presets/1") throw new Error("not a mirabase.model-presets/1 file")
  const presets = file["presets"]
  if (!Array.isArray(presets)) throw new Error("presets is not a list")
  return {
    checked_at: typeof file["checked_at"] === "string" ? file["checked_at"] : "",
    presets: presets.map((entry: unknown, index) => {
      if (!isRecord(entry)) throw new Error(`preset ${String(index + 1)} is not an object`)
      const field = (name: (typeof PRESET_FIELDS)[number]): string => {
        const value = entry[name]
        if (typeof value !== "string") throw new Error(`preset ${String(index + 1)} has no string field ${name}`)
        return value
      }
      return {
        id: field("id"), key_env: field("key_env"), alt_key_env: field("alt_key_env"), base_url: field("base_url"),
        protocol: field("protocol"), model: field("model"), settings: field("settings"), ocr: field("ocr"), asr: field("asr"),
        asr_model: field("asr_model"), verified_at: field("verified_at"),
      }
    }),
  }
}

/** What to write: one provider's model, key and settings. */
export type SetupChoice = {
  readonly provider: string
  readonly baseUrl: string
  readonly protocol: string
  readonly model: string
  /** The key itself; `local` for a server that wants none. Written to the file, never printed. */
  readonly apiKey: string
  readonly settings: string
  readonly ocr: string
  readonly asr: string
  readonly asrModel: string
  /** Where the preset's model names come from, for the header of the block. */
  readonly note: string
  readonly stack: "starter" | "self-host"
}

/**
 * The part of `LOCAL_SERVER_SETTINGS` that exists apart from model setup, so an operator may have set it themselves
 * (`.env.example`). It is not on the list of managed names: a run removes only the line an earlier run wrote for a
 * local server, and a local-server preset writes it only when the file has no line of the operator's own. The Bash
 * script's `USER_TUNABLE_LOCAL_SETTINGS`.
 */
export const USER_TUNABLE_LOCAL_SETTINGS = "MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS=120000"

/** The header line of the written block; earlier blocks are found by its start. */
export const MANAGED_HEADER = "# Models, written by scripts/setup-models.sh"

/** "model names checked …" with whether a maintainer has run the preset with a live key, as the Bash script says it. */
export function presetNote(file: PresetsFile, preset: ModelPreset): string {
  const checked = `model names checked ${file.checked_at}`
  return preset.verified_at === ""
    ? `${checked}; not yet run by the maintainers with a live key`
    : `${checked}; run with a live key on ${preset.verified_at}`
}

/** A preset turned into what to write, with the key read by the caller and optional overrides. */
export function presetChoice(
  file: PresetsFile,
  preset: ModelPreset,
  apiKey: string,
  options: { readonly model?: string; readonly baseUrl?: string; readonly ocr: boolean; readonly asr: boolean; readonly stack: "starter" | "self-host" },
): SetupChoice {
  return {
    provider: preset.id,
    baseUrl: options.baseUrl ?? preset.base_url,
    protocol: preset.protocol,
    model: options.model ?? preset.model,
    apiKey,
    settings: preset.settings,
    ocr: options.ocr ? preset.ocr : "-",
    asr: options.asr ? preset.asr : "-",
    asrModel: preset.asr_model,
    note: presetNote(file, preset),
    stack: options.stack,
  }
}

/** The settings of a choice as name and value, in the order the Bash script writes them. */
export function settingsOf(choice: SetupChoice): ReadonlyArray<readonly [string, string]> {
  const out: Array<readonly [string, string]> = [["LLM_BASE_URL", choice.baseUrl], ["LLM_MODEL", choice.model], ["LLM_API_KEY", choice.apiKey]]
  if (choice.protocol !== "openai") out.push(["LLM_PROTOCOL", choice.protocol])
  for (const pair of choice.settings.split(" ").filter(Boolean)) out.push([pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)])
  const openaiCli = "node /app/dist/recognition/openai-cli.js"
  const dashscopeCli = "node /app/dist/recognition/dashscope-cli.js"
  if (choice.ocr === "dashscope") out.push(["MIRABASE_OCR_CMD", `${dashscopeCli} ocr {input}`])
  else if (choice.ocr !== "-") {
    out.push(["MIRABASE_OCR_CMD", `${openaiCli} ocr {input}`])
    if (choice.ocr !== "=") out.push(["MIRABASE_OCR_BASE_URL", choice.ocr])
  }
  if (choice.asr === "dashscope") out.push(["MIRABASE_WHISPER_CMD", `${dashscopeCli} asr {input}`])
  else if (choice.asr !== "-") {
    out.push(["MIRABASE_WHISPER_CMD", `${openaiCli} asr {input}`], ["MIRABASE_ASR_MODEL", choice.asrModel])
    if (choice.asr !== choice.baseUrl) out.push(["MIRABASE_ASR_BASE_URL", choice.asr])
  }
  if (choice.provider === "dashscope") out.push(["DASHSCOPE_API_KEY", choice.apiKey])
  // The stand-in costs nothing, so background steps run at once. A real model is paid per call, so the starter's
  // background steps wait for a file to settle (the Compose file's defaults, written out as the Bash script writes them).
  if (choice.provider === STAND_IN_PROVIDER) out.push(["MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS", "0"], ["MIRABASE_AUTO_DISTILL_DELAY_SECONDS", "0"])
  else if (choice.stack === "starter") out.push(["MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS", "10"], ["MIRABASE_AUTO_DISTILL_DELAY_SECONDS", "30"])
  return out
}

/** Every variable whose earlier lines a run removes: the Bash script's list, so a switch leaves nothing behind. */
export function managedNames(file: PresetsFile, choice: SetupChoice): readonly string[] {
  const names = [
    "LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY", "LLM_PROTOCOL", "MIRABASE_OCR_CMD", "MIRABASE_OCR_BASE_URL", "MIRABASE_OCR_MODEL",
    "MIRABASE_OCR_API_KEY", "MIRABASE_WHISPER_CMD", "MIRABASE_ASR_BASE_URL", "MIRABASE_ASR_MODEL", "MIRABASE_ASR_API_KEY",
    "LLM_REASONING_EFFORT", "LLM_JSON_RESPONSE_FORMAT", "LLM_EXTRA_BODY", "MIRABASE_SIDE_LLM_ENABLE_THINKING",
    // Not `MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS`: an operator may have set it themselves (`ownLocalSettingNames`).
    "LLM_MAX_INFLIGHT", "LLM_IDLE_TIMEOUT_SECONDS",
    ...file.presets.flatMap((preset) => preset.settings.split(" ").filter(Boolean).map((pair) => pair.slice(0, pair.indexOf("=")))),
  ]
  if (choice.provider === "dashscope") names.push("DASHSCOPE_API_KEY")
  if (choice.stack === "starter") names.push("MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS", "MIRABASE_AUTO_DISTILL_DELAY_SECONDS")
  return [...new Set(names)]
}

const PLAIN_VALUE = /^[A-Za-z0-9_./:@%+=,{} -]*$/u

/**
 * One line of a settings file, read by Compose. A plain value is written as it is; anything else is quoted, because
 * unquoted Compose would substitute `$NAME` and cut the value at ` #`.
 */
export function envLine(name: string, value: string): string {
  if (value.includes("\n")) throw new Error(`the value of ${name} has a line break and cannot be written to an env file`)
  if (PLAIN_VALUE.test(value)) return `${name}=${value}`
  if (!value.includes("'")) return `${name}='${value}'`
  return `${name}="${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$")}"`
}

const ASSIGNMENT = /^\s*([A-Za-z_][A-Za-z0-9_]*)=/u
// The header of a block written for a model server on the operator's machine: those presets have no note.
const LOCAL_SERVER_HEADERS = ["ollama", "lmstudio"].map((provider) => `${MANAGED_HEADER} (${provider})`)

/**
 * The lines of a settings file without those of `USER_TUNABLE_LOCAL_SETTINGS` that an earlier run wrote for a local
 * server: a line that is exactly one of those pairs and stands in the block under a local server's header (the
 * assignment lines that follow it; the first other line ends the block). The same line anywhere else, or the same
 * name with another value, was written by the operator and is kept. The Bash script's `without_local_server_lines`.
 */
function withoutLocalServerLines(lines: readonly string[]): readonly string[] {
  const written = new Set(USER_TUNABLE_LOCAL_SETTINGS.split(" ").filter(Boolean))
  let local = false
  return lines.filter((line) => {
    if (line.startsWith(MANAGED_HEADER)) {
      local = LOCAL_SERVER_HEADERS.some((header) => line.startsWith(header))
      return true
    }
    if (!ASSIGNMENT.test(line)) {
      local = false
      return true
    }
    return !(local && written.has(line))
  })
}

function linesOf(current: string): readonly string[] {
  return current === "" ? [] : current.replace(/\n$/u, "").split("\n")
}

/**
 * The names of `USER_TUNABLE_LOCAL_SETTINGS` that the operator set in the file themselves. A run neither removes those
 * lines nor writes the name again (`keepOwnSettings`).
 */
export function ownLocalSettingNames(current: string): readonly string[] {
  const tunable = USER_TUNABLE_LOCAL_SETTINGS.split(" ").filter(Boolean).map((pair) => pair.slice(0, pair.indexOf("=")))
  const present = new Set(withoutLocalServerLines(linesOf(current)).flatMap((line) => ASSIGNMENT.exec(line)?.[1] ?? []))
  return tunable.filter((name) => present.has(name))
}

/** The choice without the settings that the operator already set in the file themselves: their value stays in effect. */
export function keepOwnSettings(choice: SetupChoice, current: string): SetupChoice {
  const own = ownLocalSettingNames(current)
  if (own.length === 0) return choice
  const settings = choice.settings.split(" ").filter((pair) => pair !== "" && !own.includes(pair.slice(0, pair.indexOf("=")))).join(" ")
  return { ...choice, settings }
}

/**
 * The settings file with earlier lines of the managed names and earlier headers removed and the new block at the end.
 * A setting the operator set themselves is neither removed nor written again.
 */
export function rewriteEnvFile(current: string, managed: readonly string[], choice: SetupChoice): string {
  const kept = withoutLocalServerLines(linesOf(current)).filter((line) => {
    if (line.startsWith(MANAGED_HEADER)) return false
    const name = ASSIGNMENT.exec(line)?.[1]
    return name === undefined || !managed.includes(name)
  })
  const header = `${MANAGED_HEADER} (${choice.provider}${choice.note === "" ? "" : ` preset: ${choice.note}`}). Run it again to change them.`
  return [...kept, header, ...settingsOf(keepOwnSettings(choice, current)).map(([name, value]) => envLine(name, value))].join("\n") + "\n"
}

/**
 * What a starter user connecting the first real model is told, word for word as `setup-models.sh` prints it (the
 * export's tests compare the two): the files already stored are not distilled again by themselves, and one command
 * queues them. The Bash script goes on to count them and offers to run it; this setup runs before the restart, so it
 * names the command.
 */
export const EARLIER_FILES_NOTE = [
  "  Files stored before a real model was connected have no memories from one: stored with no model they have none, and",
  "  the stand-in's are sentences copied from the file. Once the engine runs with the new model, this queues those files",
  "  for it (one model call per file, in the background):",
  "    docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js redistill",
].join("\n")

/**
 * The note when this run gives a starter its first real model. Until then its files were stored with no model (the
 * starter's default: no memories) or with the stand-in (memories that are copied sentences); `starter redistill`
 * queues both kinds. That is the case when the last `LLM_MODEL` line of the settings file read before writing, quotes
 * and carriage returns removed (a file saved on Windows), is empty, missing or `stub-answer`. The same test as the
 * Bash script's, so both tools say it in the same cases.
 */
export function earlierFilesNote(current: string, choice: SetupChoice): string | undefined {
  if (choice.stack !== "starter" || choice.provider === "none" || choice.provider === STAND_IN_PROVIDER) return undefined
  const models = current.split("\n").flatMap((line) => {
    const value = /^[ \t]*LLM_MODEL=([^\n]*)$/u.exec(line)?.[1]
    return value === undefined ? [] : [value.replaceAll(/["'\r]/gu, "")]
  })
  const previous = models.at(-1) ?? ""
  return previous === "" || previous === STAND_IN_MODEL_NAME ? EARLIER_FILES_NOTE : undefined
}

/** The provider name of the stand-in (`examples/stub-model`): never chosen for anyone, only when named. */
export const STAND_IN_PROVIDER = "stand-in"

/** The model name the starter's stand-in service answers to (`STAND_IN_MODEL` in `adapters/llm-protocol.ts`). */
const STAND_IN_MODEL_NAME = "stub-answer"

/**
 * The stand-in of the starter, as `setup-models.sh --provider stand-in` writes it: the `stub-model` service of
 * `compose.quickstart.yml`, a key that is not a secret, and no recognition. It is NOT a language model: it lets the
 * whole loop run with no key, for demos, examples and tests.
 */
export function standInChoice(): SetupChoice {
  return {
    provider: STAND_IN_PROVIDER, baseUrl: "http://stub-model:4414/v1", protocol: "openai", model: STAND_IN_MODEL_NAME,
    apiKey: "stub-not-a-secret", settings: "", ocr: "-", asr: "-", asrModel: "-", note: "", stack: "starter",
  }
}

/** Why the stand-in is refused outside the starter, word for word as `setup-models.sh` says it. */
export const STAND_IN_STARTER_ONLY = "the stand-in is part of the starter only (compose.quickstart.yml); it is not a language model"

/** What a run that connected the stand-in ends with, word for word as `setup-models.sh` prints it (two lines). */
export const STAND_IN_SETUP_NOTICE = [
  "the stand-in is NOT a language model: answers are quoted sentences and memories are sentences copied from the",
  "  file. Use it for the demo and the examples; choose a real model (run this again) before importing your own files.",
].join("\n")

export type OllamaModel = { readonly name: string; readonly millions: number }

/**
 * The chat models in a reply of Ollama's `/api/tags`, largest first (bigger models follow the extraction prompt more
 * reliably), without embedding models, which cannot answer. A model without a size sorts last.
 */
export function ollamaChatModels(tags: unknown): readonly OllamaModel[] {
  const models = isRecord(tags) && Array.isArray(tags["models"]) ? tags["models"] : []
  const out: OllamaModel[] = []
  for (const entry of models) {
    if (!isRecord(entry) || typeof entry["name"] !== "string" || /embed/iu.test(entry["name"])) continue
    const details = isRecord(entry["details"]) ? entry["details"] : {}
    const size = typeof details["parameter_size"] === "string" ? /^([0-9.]+)([BMK])/u.exec(details["parameter_size"]) : null
    const factor = size?.[2] === "B" ? 1000 : size?.[2] === "M" ? 1 : 0.001
    out.push({ name: entry["name"], millions: size === null ? 0 : Math.floor(Number(size[1]) * factor + 1e-9) })
  }
  return out.sort((a, b) => b.millions - a.millions)
}

/**
 * The model of `models` that `requested` names. A name without a tag means `:latest`, as it does for `ollama run`
 * (`qwen2.5` is `qwen2.5:latest`); a colon before the last `/` is a registry's port, not a tag.
 */
export function ollamaModelNamed(models: readonly OllamaModel[], requested: string): OllamaModel | undefined {
  const exact = models.find((entry) => entry.name === requested)
  if (exact !== undefined || requested.slice(requested.lastIndexOf("/") + 1).includes(":")) return exact
  return models.find((entry) => entry.name === `${requested}:latest`)
}

/**
 * The `LLM_REASONING_EFFORT` for an Ollama model, given its `/api/show` reply: `none` turns thinking off for a model
 * that lists the thinking capability; gpt-oss cannot turn it off and takes `low`.
 */
export function ollamaEffort(model: string, show: unknown): string | undefined {
  if (model.startsWith("gpt-oss")) return "low"
  const capabilities = isRecord(show) && Array.isArray(show["capabilities"]) ? show["capabilities"] : []
  return capabilities.includes("thinking") ? "none" : undefined
}

/**
 * What every preset for a model server on the operator's own machine writes besides the server's own lines: how long
 * the engine waits for a silent server (it sends nothing while it loads the model and reads the prompt) and for an
 * answer. The Bash script's `LOCAL_SERVER_SETTINGS`.
 */
export const LOCAL_SERVER_SETTINGS = `LLM_IDLE_TIMEOUT_SECONDS=600 ${USER_TUNABLE_LOCAL_SETTINGS}`

/**
 * `LLM_MAX_INFLIGHT` per server, from each server's own documentation of its default. Ollama answers one request per
 * model at a time unless `OLLAMA_NUM_PARALLEL` says otherwise (docs.ollama.com/faq); LM Studio's "Max Concurrent
 * Predictions" is 4 by default (lmstudio.ai/docs/app/advanced/parallel-requests).
 */
export const OLLAMA_MAX_INFLIGHT = 1
export const LMSTUDIO_MAX_INFLIGHT = 4

/**
 * The Ollama model's settings: its reasoning effort when it thinks, JSON mode for the memory extraction, the server's
 * capacity and the waits of a local server.
 */
export function ollamaChoice(baseUrl: string, model: string, effort: string | undefined, stack: "starter" | "self-host"): SetupChoice {
  return {
    provider: "ollama", baseUrl, protocol: "openai", model, apiKey: "local",
    settings: `${effort === undefined ? "" : `LLM_REASONING_EFFORT=${effort} `}LLM_JSON_RESPONSE_FORMAT=json_object \
LLM_MAX_INFLIGHT=${String(OLLAMA_MAX_INFLIGHT)} ${LOCAL_SERVER_SETTINGS}`,
    ocr: "-", asr: "-", asrModel: "-", note: "", stack,
  }
}

/**
 * The chat models in a reply of LM Studio's OpenAI-compatible `/v1/models`, in the server's order, without embedding
 * models. The reply gives no sizes, so there is no largest model to default to.
 */
export function lmStudioChatModels(models: unknown): readonly string[] {
  const data = isRecord(models) && Array.isArray(models["data"]) ? models["data"] : []
  const out: string[] = []
  for (const entry of data) {
    if (isRecord(entry) && typeof entry["id"] === "string" && !/embed/iu.test(entry["id"])) out.push(entry["id"])
  }
  return out
}

/**
 * Whether a chat completion carries reasoning: in a field of its own, or as a `<think>` block at the start of the
 * content, which is LM Studio's default.
 */
export function openAiReplyReasons(reply: unknown): boolean {
  const choices = isRecord(reply) && Array.isArray(reply["choices"]) ? reply["choices"] : []
  return choices.some((choice) => {
    const message = isRecord(choice) && isRecord(choice["message"]) ? choice["message"] : {}
    const field = [message["reasoning_content"], message["reasoning"]].some((value) => typeof value === "string" && value !== "")
    return field || (typeof message["content"] === "string" && message["content"].trimStart().startsWith("<think>"))
  })
}

/**
 * The LM Studio model's settings: thinking off when the probe showed that the server turns it off, the server's
 * capacity and the waits of a local server. No JSON mode: LM Studio takes `json_schema` or `text`, not `json_object`.
 */
export function lmStudioChoice(baseUrl: string, model: string, effort: string | undefined, stack: "starter" | "self-host"): SetupChoice {
  return {
    provider: "lmstudio", baseUrl, protocol: "openai", model, apiKey: "local",
    settings: `${effort === undefined ? "" : `LLM_REASONING_EFFORT=${effort} `}LLM_MAX_INFLIGHT=${String(LMSTUDIO_MAX_INFLIGHT)} ${LOCAL_SERVER_SETTINGS}`,
    ocr: "-", asr: "-", asrModel: "-", note: "", stack,
  }
}

/** About 6,000 tokens: a server that keeps fewer of them drops the instructions of a memory extraction. */
export function contextProbePrompt(nonce: string): string {
  return nonce + " the quick brown fox jumps over the lazy dog near the river bank.".repeat(450)
}

/** Below this many prompt tokens counted, the server's context is too small. */
export const CONTEXT_PROBE_MIN_TOKENS = 5000

export type OllamaContextVerdict =
  | { readonly kind: "kept"; readonly counted: number }
  | { readonly kind: "too_small"; readonly counted: number | undefined }
  | { readonly kind: "refused"; readonly reason: string }

/**
 * Ollama's reply to the context probe, read the way `setup-models.sh` reads it. A count at or above the floor passes; a
 * lower count, or an error that mentions the context or the length, means the server's context is too small. Any other
 * error, such as a model that does not fit in memory, is a refusal with Ollama's own words (at most 200 characters):
 * raising the context would not help it. A reply with neither is a count of 0 when the call succeeded, and a refusal
 * with its HTTP status otherwise, which covers an error page that is not JSON (`body` is then `undefined`).
 */
export function ollamaContextVerdict(status: number, body: unknown): OllamaContextVerdict {
  const reply = isRecord(body) ? body : {}
  const counted = typeof reply["prompt_eval_count"] === "number" ? reply["prompt_eval_count"] : undefined
  const error = typeof reply["error"] === "string" && reply["error"].trim() !== "" ? reply["error"].trim().slice(0, 200) : undefined
  return contextVerdict(status, counted, error)
}

/**
 * The same verdict for a reply of an OpenAI-compatible `/v1/chat/completions` (LM Studio): the count is
 * `usage.prompt_tokens`, and the error is a string or an object with a `message`.
 */
export function openAiContextVerdict(status: number, body: unknown): OllamaContextVerdict {
  const reply = isRecord(body) ? body : {}
  const usage = isRecord(reply["usage"]) ? reply["usage"] : {}
  const counted = typeof usage["prompt_tokens"] === "number" ? usage["prompt_tokens"] : undefined
  const raw = isRecord(reply["error"]) ? reply["error"]["message"] : reply["error"]
  const error = typeof raw === "string" && raw.trim() !== "" ? raw.trim().slice(0, 200) : undefined
  return contextVerdict(status, counted, error)
}

function contextVerdict(status: number, counted: number | undefined, error: string | undefined): OllamaContextVerdict {
  if (counted !== undefined) return counted >= CONTEXT_PROBE_MIN_TOKENS ? { kind: "kept", counted } : { kind: "too_small", counted }
  if (error !== undefined) return /context|length/iu.test(error) ? { kind: "too_small", counted: undefined } : { kind: "refused", reason: error }
  return status >= 200 && status < 300 ? { kind: "too_small", counted: 0 } : { kind: "refused", reason: `HTTP ${String(status)}` }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
