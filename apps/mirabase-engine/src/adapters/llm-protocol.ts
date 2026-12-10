import { hostOf } from "../observability/logger.js"
import { providerOfUrl } from "../observability/provider-calls.js"

// Model endpoint configuration and the three wire protocols (openai / anthropic / gemini): reading endpoints from env,
// building requests, and extracting delta text and finish reasons from SSE frames. Streaming sessions, endpoint-chain
// retries, prompts and providers are in llm.ts.

type EnvMap = Record<string, string | undefined>


// Primary and fallback endpoints (`LLM_*` / `LLM_FALLBACK_*`): a stream break or error on the primary falls back
// automatically. `apiKey` is optional, because local OpenAI-compatible servers such as Ollama and LM Studio do not
// check keys; baseUrl plus model counts as configured. `protocol` (`LLM_PROTOCOL` / `LLM_FALLBACK_PROTOCOL`): openai
// (default, any compatible endpoint), anthropic (Messages API) or gemini (generateContent).
export type LlmProtocol = "openai" | "anthropic" | "gemini"
type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high"
const REASONING_EFFORTS: readonly ReasoningEffort[] = ["none", "minimal", "low", "medium", "high"]

// The name of the output-cap field in an openai-protocol request. OpenAI's own API documents `max_tokens` as deprecated
// and refuses it for its reasoning models (o-series, gpt-5*) with 400 `unsupported_parameter`; every current OpenAI chat
// model takes `max_completion_tokens`. Other compatible servers (Ollama, vLLM, DashScope, OpenRouter, DeepSeek, …)
// document `max_tokens`, and some do not know the newer name, so neither name works everywhere.
export type MaxTokensField = "max_tokens" | "max_completion_tokens"
const MAX_TOKENS_FIELDS: readonly MaxTokensField[] = ["max_tokens", "max_completion_tokens"]

// Structured output constraint. Only `json_object` is supported, deliberately not `json_schema`: some endpoints do not
// support it, and some gateways silently drop unsupported parameters, which would look enabled while being off.
type JsonResponseFormat = "json_object"

/**
 * Model name of the starter's stand-in (`examples/stub-model`). It answers every chat request without being a language
 * model: an answer is a quoted sentence, a distilled memory a copied one. Code that reports what the deployment runs
 * (`ops/models-check.ts`, the starter's notices) and the `distill` stage recognise it by this name.
 */
export const STAND_IN_MODEL = "stub-answer"

export type LlmEndpoint = {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
  readonly temperature: number | undefined
  readonly protocol: LlmProtocol
  readonly reasoningEffort: ReasoningEffort | undefined
  // `undefined` means the `response_format` field is not sent.
  readonly jsonResponseFormat: JsonResponseFormat | undefined
  // `{prefix}ENABLE_THINKING`: `undefined` means `enable_thinking` is not sent. The Qwen3 models on the DashScope
  // compatible API accept the field.
  readonly enableThinking?: boolean
  // `{prefix}MAX_TOKENS`: `undefined` means `MAX_OUTPUT_TOKENS`.
  readonly maxTokens?: number
  // `{prefix}MAX_TOKENS_FIELD`: `undefined` means the field `maxTokensFieldOf` picks for the endpoint.
  readonly maxTokensField?: MaxTokensField
  // `{prefix}EXTRA_BODY` (`parseExtraBody`): merged last into the openai request body; `undefined` adds nothing.
  readonly extraBody?: Readonly<Record<string, unknown>>
  // `{prefix}THINKING_BUDGET`: the most tokens the model may spend reasoning before it answers (`thinking_budget` on
  // the DashScope compatible API). `undefined` means the field is not sent and the model decides.
  readonly thinkingBudget?: number
  // `{prefix}MAX_INFLIGHT`: how many requests the model server behind this endpoint handles at once. `undefined` means
  // no limit, and nothing waits (`llm-inflight.ts`).
  readonly maxInflight?: number
  // `{prefix}IDLE_TIMEOUT_SECONDS`, in milliseconds: how long the stream may stay silent before the call is given up.
  // `undefined` means `DEFAULT_STREAM_IDLE_TIMEOUT_MS`.
  readonly idleTimeoutMs?: number
}

/**
 * The upstream counts as hung only after this long without any byte. A hosted model keeps sending SSE frames
 * (including keep-alives) however slowly it generates, so two minutes of silence is a generous threshold. A model
 * server on the operator's own machine is different: it sends nothing while it loads the model and reads the prompt,
 * which on a CPU takes longer than this for one memory extraction, so `{prefix}IDLE_TIMEOUT_SECONDS` raises it.
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000
const MIN_IDLE_TIMEOUT_SECONDS = 10
/** The stream's total cap (`STREAM_HARD_CAP_MS` in `llm.ts`): silence cannot be allowed for longer than the call. */
const MAX_IDLE_TIMEOUT_SECONDS = 1800
const MAX_INFLIGHT_LIMIT = 256

// Provider configuration is an observability label, not arbitrary log text.
// Known model ids fit this bounded ASCII alphabet (including OpenRouter's `/`
// and Ollama's `:`); anything else is replaced wholesale so control characters,
// URLs, or pasted secrets can never become log fields.
const SAFE_OBSERVABILITY_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

export function endpointLogFields(endpoint: LlmEndpoint): { readonly provider_host: string; readonly model: string } {
  const providerHost = hostOf(endpoint.baseUrl)
  return {
    // URL.host excludes userinfo, path, query, and fragment. Empty hosts (for
    // schemes such as data:) are no more useful than malformed URLs.
    provider_host: providerHost === "" ? "unparsable" : providerHost,
    model: SAFE_OBSERVABILITY_MODEL.test(endpoint.model) ? endpoint.model : "redacted",
  }
}

function readProtocol(raw: string | undefined): LlmProtocol {
  const value = raw?.trim().toLowerCase()
  if (value === "anthropic" || value === "gemini") return value
  return "openai"
}

function readEndpoint(env: EnvMap, prefix: string): LlmEndpoint | undefined {
  const apiKey = env[`${prefix}API_KEY`]?.trim() ?? ""
  const baseUrl = env[`${prefix}BASE_URL`]?.trim()
  const model = env[`${prefix}MODEL`]?.trim()
  if (baseUrl === undefined || baseUrl === "" || model === undefined || model === "") {
    // Incomplete is not unconfigured: any `{prefix}*` variable set without BASE_URL/MODEL is a configuration mistake
    // and fails at startup naming what is missing. PROTOCOL does not count as intent, because embedded hosts inject
    // `LLM_PROTOCOL` unconditionally.
    const anySet = [
      `${prefix}API_KEY`,
      `${prefix}BASE_URL`,
      `${prefix}MODEL`,
      `${prefix}REASONING_EFFORT`,
      `${prefix}JSON_RESPONSE_FORMAT`,
      `${prefix}ENABLE_THINKING`,
      `${prefix}MAX_TOKENS`,
      `${prefix}MAX_TOKENS_FIELD`,
      `${prefix}THINKING_BUDGET`,
      `${prefix}EXTRA_BODY`,
      `${prefix}MAX_INFLIGHT`,
      `${prefix}IDLE_TIMEOUT_SECONDS`,
    ].some(
      (key) => (env[key]?.trim() ?? "") !== "",
    )
    if (anySet) {
      const missing = [
        ...(baseUrl === undefined || baseUrl === "" ? [`${prefix}BASE_URL`] : []),
        ...(model === undefined || model === "" ? [`${prefix}MODEL`] : []),
      ]
      throw new Error(`incomplete LLM configuration: missing ${missing.join(", ")} (other ${prefix}* variables are set); set them all, or clear them all to run unconfigured`)
    }
    return undefined
  }
  const rawTemperature = env[`${prefix}TEMPERATURE`]?.trim()
  const parsed = rawTemperature === undefined || rawTemperature === "" ? Number.NaN : Number(rawTemperature)
  const protocol = readProtocol(env[`${prefix}PROTOCOL`])
  const rawReasoningEffort = env[`${prefix}REASONING_EFFORT`]?.trim().toLowerCase()
  const reasoningEffort = (() => {
    if (rawReasoningEffort === undefined || rawReasoningEffort === "") return undefined
    const known = REASONING_EFFORTS.find((effort) => effort === rawReasoningEffort)
    if (known !== undefined) return known
    throw new Error(`${prefix}REASONING_EFFORT=${rawReasoningEffort} is invalid; expected none, minimal, low, medium or high`)
  })()
  if (reasoningEffort !== undefined && protocol !== "openai") {
    throw new Error(`${prefix}REASONING_EFFORT is only supported with the openai protocol`)
  }
  // An invalid value throws instead of falling back (unlike `resolveFunnelWidth`): JSON mode believed to be on but
  // actually off is completely silent. Same convention as REASONING_EFFORT in this file.
  const rawJsonResponseFormat = env[`${prefix}JSON_RESPONSE_FORMAT`]?.trim().toLowerCase()
  const jsonResponseFormat = ((): JsonResponseFormat | undefined => {
    if (rawJsonResponseFormat === undefined || rawJsonResponseFormat === "") return undefined
    if (rawJsonResponseFormat === "off" || rawJsonResponseFormat === "none") return undefined
    if (rawJsonResponseFormat === "json_object") return "json_object"
    throw new Error(`${prefix}JSON_RESPONSE_FORMAT=${rawJsonResponseFormat} is invalid; expected json_object or off`)
  })()
  // The anthropic and gemini builders have no equivalent field, so the setting would never be sent. A silent no-op
  // would be a false JSON guarantee, so it fails at startup.
  if (jsonResponseFormat !== undefined && protocol !== "openai") {
    throw new Error(`${prefix}JSON_RESPONSE_FORMAT is only supported with the openai protocol`)
  }
  // Thinking switch and output cap. Sent only when set; an invalid value fails at startup, for the same reason as
  // above. The engine itself sets them only for the three side stages (`sideStageLlmEnv`); a deployment sets them for
  // answers through the answer role's own group (`LLM_ANSWER_ENABLE_THINKING`, `LLM_ANSWER_MAX_TOKENS`).
  const rawThinking = env[`${prefix}ENABLE_THINKING`]?.trim().toLowerCase()
  const enableThinking = ((): boolean | undefined => {
    if (rawThinking === undefined || rawThinking === "") return undefined
    if (rawThinking === "true" || rawThinking === "on") return true
    if (rawThinking === "false" || rawThinking === "off") return false
    throw new Error(`${prefix}ENABLE_THINKING=${rawThinking} is invalid; expected on or off`)
  })()
  if (enableThinking !== undefined && protocol !== "openai") {
    throw new Error(`${prefix}ENABLE_THINKING is only supported with the openai protocol`)
  }
  const rawMaxTokens = env[`${prefix}MAX_TOKENS`]?.trim()
  const maxTokens = ((): number | undefined => {
    if (rawMaxTokens === undefined || rawMaxTokens === "") return undefined
    const value = Number(rawMaxTokens)
    if (Number.isInteger(value) && value >= 256 && value <= MAX_CONFIGURABLE_OUTPUT_TOKENS) return value
    throw new Error(`${prefix}MAX_TOKENS=${rawMaxTokens} is invalid; expected an integer from 256 to ${MAX_CONFIGURABLE_OUTPUT_TOKENS}`)
  })()
  // An override for the endpoints the default in `maxTokensFieldOf` gets wrong, such as a gateway in front of OpenAI's
  // reasoning models under another host name. Invalid values fail at startup like the other fields.
  const rawMaxTokensField = env[`${prefix}MAX_TOKENS_FIELD`]?.trim().toLowerCase()
  const maxTokensField = ((): MaxTokensField | undefined => {
    if (rawMaxTokensField === undefined || rawMaxTokensField === "") return undefined
    const known = MAX_TOKENS_FIELDS.find((field) => field === rawMaxTokensField)
    if (known !== undefined) return known
    throw new Error(`${prefix}MAX_TOKENS_FIELD=${rawMaxTokensField} is invalid; expected max_tokens or max_completion_tokens`)
  })()
  if (maxTokensField !== undefined && protocol !== "openai") {
    throw new Error(`${prefix}MAX_TOKENS_FIELD is only supported with the openai protocol`)
  }
  // A cap on reasoning tokens. It only means something while the model reasons, so it is refused together with
  // `ENABLE_THINKING=off`, and, like that switch, on protocols whose builders have no such field.
  const rawThinkingBudget = env[`${prefix}THINKING_BUDGET`]?.trim()
  const thinkingBudget = ((): number | undefined => {
    if (rawThinkingBudget === undefined || rawThinkingBudget === "") return undefined
    const value = Number(rawThinkingBudget)
    if (Number.isInteger(value) && value >= 1 && value <= MAX_THINKING_BUDGET) return value
    throw new Error(`${prefix}THINKING_BUDGET=${rawThinkingBudget} is invalid; expected an integer from 1 to ${MAX_THINKING_BUDGET}`)
  })()
  if (thinkingBudget !== undefined && protocol !== "openai") {
    throw new Error(`${prefix}THINKING_BUDGET is only supported with the openai protocol`)
  }
  if (thinkingBudget !== undefined && enableThinking === false) {
    throw new Error(`${prefix}THINKING_BUDGET is set while ${prefix}ENABLE_THINKING is off; clear one of them`)
  }
  const extraBody = parseExtraBody(`${prefix}EXTRA_BODY`, env[`${prefix}EXTRA_BODY`])
  if (extraBody !== undefined && protocol !== "openai") {
    throw new Error(`${prefix}EXTRA_BODY is only supported with the openai protocol`)
  }
  // Both describe the model server, not the request, so they apply to every protocol. Invalid values fail at startup
  // like the other fields: a limit believed set but ignored would bring back the timeouts it is there to prevent.
  const rawMaxInflight = env[`${prefix}MAX_INFLIGHT`]?.trim()
  const maxInflight = ((): number | undefined => {
    if (rawMaxInflight === undefined || rawMaxInflight === "") return undefined
    const value = Number(rawMaxInflight)
    if (Number.isInteger(value) && value >= 1 && value <= MAX_INFLIGHT_LIMIT) return value
    throw new Error(`${prefix}MAX_INFLIGHT=${rawMaxInflight} is invalid; expected an integer from 1 to ${MAX_INFLIGHT_LIMIT} (unset means no limit)`)
  })()
  const rawIdleTimeout = env[`${prefix}IDLE_TIMEOUT_SECONDS`]?.trim()
  const idleTimeoutMs = ((): number | undefined => {
    if (rawIdleTimeout === undefined || rawIdleTimeout === "") return undefined
    const value = Number(rawIdleTimeout)
    if (Number.isInteger(value) && value >= MIN_IDLE_TIMEOUT_SECONDS && value <= MAX_IDLE_TIMEOUT_SECONDS) return value * 1000
    throw new Error(`${prefix}IDLE_TIMEOUT_SECONDS=${rawIdleTimeout} is invalid; expected an integer from ${MIN_IDLE_TIMEOUT_SECONDS} to ${MAX_IDLE_TIMEOUT_SECONDS}`)
  })()
  return {
    baseUrl,
    apiKey,
    model,
    temperature: Number.isFinite(parsed) ? parsed : undefined,
    protocol,
    reasoningEffort,
    jsonResponseFormat,
    ...(enableThinking === undefined ? {} : { enableThinking }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(maxTokensField === undefined ? {} : { maxTokensField }),
    ...(thinkingBudget === undefined ? {} : { thinkingBudget }),
    ...(extraBody === undefined ? {} : { extraBody }),
    ...(maxInflight === undefined ? {} : { maxInflight }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
  }
}

/**
 * `{prefix}EXTRA_BODY` and `MIRABASE_SIDE_LLM_EXTRA_BODY`: a JSON object merged last into an openai-protocol request
 * body, for a provider's own switches that the engine has no setting for, such as DeepSeek's
 * `{"thinking": {"type": "disabled"}}`. It may not replace what makes the request this request: the model, the
 * messages, streaming (the reply is read as a stream), and the output cap, which has its own setting and which the
 * free-plan reservation reads (`requestOutputCap`). Anything else is the operator's to send. Invalid JSON, a value that
 * is not an object, or a reserved key fails at startup: a switch believed sent but dropped would be silent.
 */
const RESERVED_BODY_KEYS = ["model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens"] as const
const MAX_EXTRA_BODY_CHARS = 4096

export function parseExtraBody(name: string, raw: string | undefined): Readonly<Record<string, unknown>> | undefined {
  const text = raw?.trim() ?? ""
  if (text === "") return undefined
  if (text.length > MAX_EXTRA_BODY_CHARS) throw new Error(`${name} is longer than ${MAX_EXTRA_BODY_CHARS} characters`)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // The value is not echoed: an operator may have pasted a key into it.
    throw new Error(`${name} is not valid JSON; expected an object such as {"thinking":{"type":"disabled"}}`)
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${name} must be a JSON object`)
  }
  const reserved = RESERVED_BODY_KEYS.filter((key) => Object.hasOwn(parsed, key))
  if (reserved.length > 0) {
    throw new Error(`${name} may not set ${reserved.join(", ")}: the engine sets those itself (the output cap through MAX_TOKENS)`)
  }
  return parsed as Readonly<Record<string, unknown>>
}

/**
 * Returns the LLM configuration for the three side stages (classification, summary, distillation):
 * `MIRABASE_SIDE_LLM_ENABLE_THINKING`, `MIRABASE_SIDE_LLM_MAX_TOKENS` and `MIRABASE_SIDE_LLM_EXTRA_BODY` are mapped to
 * `ENABLE_THINKING`, `MAX_TOKENS` and `EXTRA_BODY` of every endpoint these stages use: `LLM_*`, a configured
 * `LLM_FALLBACK_*`, and configured dedicated distillation and classification endpoints (`LLM_DISTILL_*`, `LLM_CLASSIFY_*`
 * and their fallbacks). Answers are not affected. With none of the variables set, the same object is returned
 * unchanged.
 *
 * The thinking switch and the extra body are written only to endpoints using the `openai` protocol: both are fields of
 * that protocol's request, and `readEndpoint` rejects them on others. Endpoints on other protocols are left as they
 * are, so mixed configurations stay valid. The values are validated here, so an invalid value fails at startup even
 * when no endpoint takes it. The output cap applies to every protocol. The side extra body is merged over the
 * endpoint's own `EXTRA_BODY` key by key at the top level, so a gateway setting given for all calls stays in place
 * unless the side value sets the same key: then the side value replaces it whole, nested fields included.
 */
export function sideStageLlmEnv(env: EnvMap): EnvMap {
  const thinking = env["MIRABASE_SIDE_LLM_ENABLE_THINKING"]?.trim()
  const maxTokens = env["MIRABASE_SIDE_LLM_MAX_TOKENS"]?.trim()
  const extraBody = parseExtraBody("MIRABASE_SIDE_LLM_EXTRA_BODY", env["MIRABASE_SIDE_LLM_EXTRA_BODY"])
  if ((thinking === undefined || thinking === "") && (maxTokens === undefined || maxTokens === "") && extraBody === undefined) return env
  if (thinking !== undefined && thinking !== "" && !["true", "on", "false", "off"].includes(thinking.toLowerCase())) {
    throw new Error(`MIRABASE_SIDE_LLM_ENABLE_THINKING=${thinking.toLowerCase()} is invalid; expected on or off`)
  }
  const configured = (prefix: string): boolean => (env[`${prefix}BASE_URL`]?.trim() ?? "") !== ""
  const speaksOpenai = (prefix: string): boolean => readProtocol(env[`${prefix}PROTOCOL`]) === "openai"
  const sideRolePrefixes = (["distill", "classify"] as const).flatMap((role) => [rolePrefix(role), `${rolePrefix(role)}FALLBACK_`])
  const prefixes = ["LLM_", ...["LLM_FALLBACK_", ...sideRolePrefixes].filter(configured)]
  const overrides: Record<string, string> = {}
  for (const prefix of prefixes) {
    if (thinking !== undefined && thinking !== "" && speaksOpenai(prefix)) overrides[`${prefix}ENABLE_THINKING`] = thinking
    if (maxTokens !== undefined && maxTokens !== "") overrides[`${prefix}MAX_TOKENS`] = maxTokens
    if (extraBody !== undefined && speaksOpenai(prefix)) {
      const own = parseExtraBody(`${prefix}EXTRA_BODY`, env[`${prefix}EXTRA_BODY`])
      const merged = JSON.stringify({ ...own, ...extraBody })
      // `readEndpoint` reads the merged value under the endpoint's name and length cap. Two values that each fit can
      // exceed it together, and that error would name only the endpoint's variable, which the operator kept short.
      if (merged.length > MAX_EXTRA_BODY_CHARS) {
        throw new Error(`MIRABASE_SIDE_LLM_EXTRA_BODY merged over ${prefix}EXTRA_BODY is longer than ${MAX_EXTRA_BODY_CHARS} characters`)
      }
      overrides[`${prefix}EXTRA_BODY`] = merged
    }
  }
  return { ...env, ...overrides }
}

/**
 * Answer-model defaults on the developer API (`MIRABASE_DEVELOPER_ANSWER_THINKING`, `_THINKING_BUDGET`,
 * `_MAX_TOKENS`). Applied only when the answer role has no dedicated endpoint (`LLM_ANSWER_*` unset): the answer then
 * inherits `LLM_*`, which carries no thinking switch, so a hybrid-thinking model reasons without a bound and the first
 * answer text comes only after it. With the
 * defaults the inherited endpoints are copied into the answer group with thinking on, a 256-token thinking budget and a
 * 2,048-token output cap: the setting the A/B found as accurate as unbounded thinking in under half the
 * time. `off` turns thinking off (fastest, a few points less accurate in that A/B); `inherit` keeps the old behavior.
 *
 * The thinking fields are sent only to openai-protocol endpoints on the provider that documents them (`dashscope`);
 * other compatible endpoints may reject unknown fields with 400. The output cap applies to every openai endpoint. A
 * dedicated `LLM_ANSWER_*` group is left exactly as configured. Callers pass `developer: false` on other deployment
 * states, which returns `env` unchanged.
 */
export const DEVELOPER_ANSWER_THINKING_ENV = "MIRABASE_DEVELOPER_ANSWER_THINKING"
export const DEVELOPER_ANSWER_THINKING_BUDGET_ENV = "MIRABASE_DEVELOPER_ANSWER_THINKING_BUDGET"
export const DEVELOPER_ANSWER_MAX_TOKENS_ENV = "MIRABASE_DEVELOPER_ANSWER_MAX_TOKENS"
export const DEFAULT_DEVELOPER_ANSWER_THINKING_BUDGET = 256
export const DEFAULT_DEVELOPER_ANSWER_MAX_TOKENS = 2048

export function answerStageLlmEnv(env: EnvMap, options: { readonly developer: boolean }): EnvMap {
  if (!options.developer) return env
  const thinking = (env[DEVELOPER_ANSWER_THINKING_ENV]?.trim().toLowerCase() || "on")
  if (!["on", "off", "inherit"].includes(thinking)) {
    throw new Error(`${DEVELOPER_ANSWER_THINKING_ENV}=${thinking} is invalid; expected on, off or inherit`)
  }
  const rawBudget = env[DEVELOPER_ANSWER_THINKING_BUDGET_ENV]?.trim().toLowerCase() ?? ""
  const budget = ((): number | undefined => {
    if (rawBudget === "") return DEFAULT_DEVELOPER_ANSWER_THINKING_BUDGET
    if (rawBudget === "unlimited") return undefined
    const value = Number(rawBudget)
    // Bounded by the answer cap's own ceiling, not by the raised `{prefix}MAX_TOKENS` bound: this budget lives inside
    // `DEVELOPER_ANSWER_MAX_TOKENS`, which stays at most `MAX_OUTPUT_TOKENS`.
    if (Number.isInteger(value) && value >= 1 && value <= MAX_OUTPUT_TOKENS) return value
    throw new Error(`${DEVELOPER_ANSWER_THINKING_BUDGET_ENV}=${rawBudget} is invalid; expected unlimited or an integer from 1 to ${MAX_OUTPUT_TOKENS}`)
  })()
  const rawMax = env[DEVELOPER_ANSWER_MAX_TOKENS_ENV]?.trim() ?? ""
  const maxTokens = ((): number => {
    if (rawMax === "") return DEFAULT_DEVELOPER_ANSWER_MAX_TOKENS
    const value = Number(rawMax)
    if (Number.isInteger(value) && value >= 256 && value <= MAX_OUTPUT_TOKENS) return value
    throw new Error(`${DEVELOPER_ANSWER_MAX_TOKENS_ENV}=${rawMax} is invalid; expected an integer from 256 to ${MAX_OUTPUT_TOKENS}`)
  })()
  if (thinking === "inherit") return env
  const dedicated = rolePrefix("answer")
  const configured = (prefix: string): boolean => (env[`${prefix}BASE_URL`]?.trim() ?? "") !== "" && (env[`${prefix}MODEL`]?.trim() ?? "") !== ""
  if (configured(dedicated) || !configured("LLM_")) return env
  const overrides: Record<string, string | undefined> = {}
  const copyGroup = (from: string, to: string): void => {
    for (const key of ENDPOINT_KEYS) overrides[`${to}${key}`] = env[`${from}${key}`]
    if (readProtocol(env[`${from}PROTOCOL`]) !== "openai") return
    overrides[`${to}MAX_TOKENS`] = String(maxTokens)
    if (providerOfUrl(env[`${from}BASE_URL`]?.trim() ?? "", "openai_compatible") !== "dashscope") return
    overrides[`${to}ENABLE_THINKING`] = thinking
    overrides[`${to}THINKING_BUDGET`] = thinking === "on" && budget !== undefined ? String(budget) : undefined
  }
  copyGroup("LLM_", dedicated)
  if (configured("LLM_FALLBACK_")) copyGroup("LLM_FALLBACK_", `${dedicated}FALLBACK_`)
  return { ...env, ...overrides }
}

/** The variables of one endpoint group (`readEndpoint`), without the prefix. */
const ENDPOINT_KEYS = [
  "API_KEY", "BASE_URL", "MODEL", "PROTOCOL", "TEMPERATURE", "REASONING_EFFORT", "JSON_RESPONSE_FORMAT",
  "ENABLE_THINKING", "MAX_TOKENS", "MAX_TOKENS_FIELD", "THINKING_BUDGET", "EXTRA_BODY", "MAX_INFLIGHT",
  "IDLE_TIMEOUT_SECONDS",
] as const

/**
 * Generation models are configured per role:
 *
 * | Role | Primary | Fallback |
 * |---|---|---|
 * | `answer`: answers | `LLM_ANSWER_*` | `LLM_ANSWER_FALLBACK_*` |
 * | `distill`: memory distillation, dreaming judge | `LLM_DISTILL_*` | `LLM_DISTILL_FALLBACK_*` |
 * | `classify`: content classification | `LLM_CLASSIFY_*` | `LLM_CLASSIFY_FALLBACK_*` |
 *
 * Each group has the same variables as `LLM_*` (`BASE_URL`, `MODEL`, `API_KEY`, `PROTOCOL`, `TEMPERATURE`,
 * `REASONING_EFFORT`, `JSON_RESPONSE_FORMAT`, `ENABLE_THINKING`, `THINKING_BUDGET`, `MAX_TOKENS`, `MAX_TOKENS_FIELD`,
 * `EXTRA_BODY`, `MAX_INFLIGHT`, `IDLE_TIMEOUT_SECONDS`). A role without a primary endpoint uses `LLM_*` and `LLM_FALLBACK_*` as a
 * whole. A fallback configured without its primary is a mistake and fails at startup. Other uses, such as summaries,
 * use `LLM_*`.
 */
export const LLM_ROLES = ["answer", "distill", "classify"] as const
export type LlmRole = (typeof LLM_ROLES)[number]

function rolePrefix(role: LlmRole): string {
  return `LLM_${role.toUpperCase()}_`
}

export function endpointsFromEnv(env: EnvMap, role?: LlmRole): LlmEndpoint[] {
  if (role !== undefined) {
    const prefix = rolePrefix(role)
    const primary = readEndpoint(env, prefix)
    const fallback = readEndpoint(env, `${prefix}FALLBACK_`)
    if (primary !== undefined) return [primary, fallback].filter((endpoint): endpoint is LlmEndpoint => endpoint !== undefined)
    if (fallback !== undefined) throw new Error(`incomplete LLM configuration: ${prefix}FALLBACK_* is set but ${prefix}BASE_URL and ${prefix}MODEL are not`)
  }
  const primary = readEndpoint(env, "LLM_")
  const fallback = readEndpoint(env, "LLM_FALLBACK_")
  return [primary, fallback].filter((endpoint): endpoint is LlmEndpoint => endpoint !== undefined)
}

/**
 * Returns the endpoint for context planning (`recall/context-router/planner.ts`): `LLM_PLAN_*` when configured (same
 * variables as `LLM_*`), otherwise the primary distillation endpoint (`LLM_DISTILL_*`, then `LLM_*`). Only one endpoint
 * and no fallback: planning has a hard timeout that leaves no time to retry elsewhere, and a timeout falls back to the
 * rules. `explicit` tells whether the endpoint is dedicated; a dedicated endpoint keeps its thinking switch and JSON
 * mode.
 */
export function plannerEndpointFromEnv(env: EnvMap): { readonly endpoint: LlmEndpoint; readonly explicit: boolean } | undefined {
  const own = readEndpoint(env, "LLM_PLAN_")
  if (own !== undefined) return { endpoint: own, explicit: true }
  const shared = endpointsFromEnv(env, "distill")[0]
  return shared === undefined ? undefined : { endpoint: shared, explicit: false }
}

export type ChatMessage = { readonly role: string; readonly content: string }

// Protocols differ only in how the request is sent (url/headers/body) and where the delta text is in an SSE frame, so
// the endpoint-chain retry logic is protocol-agnostic.
type ProtocolRequest = {
  readonly url: string
  readonly headers: Record<string, string>
  readonly body: unknown
}

// Splits out system turns: Anthropic and Gemini take the system text in a top-level field, not in the message list.
function splitSystem(messages: readonly ChatMessage[]): { system: string; turns: ChatMessage[] } {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n")
  return { system, turns: messages.filter((message) => message.role !== "system") }
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/(?<!\/)\/+$/, "")
}

/**
 * Output cap for one reply, shared by the three protocols.
 *
 * It must be set explicitly; otherwise the budget is an uncontrolled server default that varies by provider. Reasoning
 * tokens are discarded by `collectSse` but still count toward the completion budget on the server, so a low default
 * truncates the visible JSON.
 *
 * 8192 leaves several times the visible output as headroom for reasoning.
 */
export const MAX_OUTPUT_TOKENS = 8192

/**
 * Upper bound of `{prefix}MAX_TOKENS` (and so of `MIRABASE_SIDE_LLM_MAX_TOKENS`). The default stays
 * `MAX_OUTPUT_TOKENS`; a model that reasons before a long JSON reply can spend more than 8192 tokens on the reasoning
 * alone, and the reply then comes back empty (`finish_reason=length`), so a deployment may give it more room.
 */
export const MAX_CONFIGURABLE_OUTPUT_TOKENS = 32_768

/** Upper bound of `{prefix}THINKING_BUDGET`. Reasoning counts toward the output cap, so it cannot exceed it. */
export const MAX_THINKING_BUDGET = MAX_CONFIGURABLE_OUTPUT_TOKENS

/**
 * The output-cap field this endpoint's openai-protocol request uses (`MaxTokensField`). `{prefix}MAX_TOKENS_FIELD`
 * wins; otherwise `max_completion_tokens` on OpenAI's own API (and Azure OpenAI), and for model names of OpenAI's
 * reasoning families (o1, o3, o4-mini, gpt-5*, gpt-6*, …) wherever they are served, because those refuse
 * `max_tokens`; `max_tokens` everywhere else, which is the only name Ollama and most compatible servers document.
 * A gateway's vendor-prefixed name (`openai/gpt-5-mini` on OpenRouter) keeps `max_tokens`: the gateway translates it.
 * gpt-4* and the open-weight gpt-oss keep `max_tokens` off OpenAI's own API: the servers that run them document only it.
 */
export function maxTokensFieldOf(endpoint: LlmEndpoint): MaxTokensField {
  if (endpoint.maxTokensField !== undefined) return endpoint.maxTokensField
  const host = hostnameOf(endpoint.baseUrl)
  if (host === "api.openai.com" || host.endsWith(".openai.azure.com")) return "max_completion_tokens"
  return /^(?:o\d|gpt-(?:[5-9]|[1-9]\d))/iu.test(endpoint.model) ? "max_completion_tokens" : "max_tokens"
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ""
  }
}

/**
 * Returns the output cap actually written in this endpoint's request; reservations use it. The openai protocol writes
 * `{prefix}MAX_TOKENS` (default `MAX_OUTPUT_TOKENS`); anthropic and gemini always write `MAX_OUTPUT_TOKENS`.
 */
export function requestOutputCap(endpoint: LlmEndpoint): number {
  return endpoint.protocol === "openai" ? endpoint.maxTokens ?? MAX_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS
}

/**
 * Whether the endpoint accepts `stream_options.include_usage`. The OpenAI-compatible protocol does not report usage in
 * the stream by default; DashScope compatible mode and OpenAI's own API document the option and put `usage` in the
 * last frame (`choices: []`). Other compatible endpoints may reject the unknown parameter with 400, turning telemetry
 * into an answer failure, so it is enabled only for those two and the rest are estimated from characters.
 */
function acceptsStreamUsage(endpoint: LlmEndpoint): boolean {
  // OpenAI documents the option too, and its usage is the only place its reasoning models report how many tokens they
  // spent reasoning (`completion_tokens_details.reasoning_tokens`): the reasoning text itself is not streamed.
  return providerOfUrl(endpoint.baseUrl, "openai_compatible") === "dashscope" || hostnameOf(endpoint.baseUrl) === "api.openai.com"
}

function buildOpenAIRequest(
  endpoint: LlmEndpoint,
  messages: readonly ChatMessage[],
  options?: ChatOptions,
): ProtocolRequest {
  return {
    url: `${trimBase(endpoint.baseUrl)}/chat/completions`,
    headers: endpoint.apiKey === "" ? {} : { authorization: `Bearer ${endpoint.apiKey}` },
    body: {
      model: endpoint.model,
      stream: true,
      ...(acceptsStreamUsage(endpoint) ? { stream_options: { include_usage: true } } : {}),
      [maxTokensFieldOf(endpoint)]: endpoint.maxTokens ?? MAX_OUTPUT_TOKENS,
      messages,
      ...(endpoint.temperature === undefined ? {} : { temperature: endpoint.temperature }),
      ...(endpoint.reasoningEffort === undefined ? {} : { reasoning_effort: endpoint.reasoningEffort }),
      ...(endpoint.enableThinking === undefined ? {} : { enable_thinking: endpoint.enableThinking }),
      ...(endpoint.thinkingBudget === undefined ? {} : { thinking_budget: endpoint.thinkingBudget }),
      // Sent only when both keys are set. Without `{prefix}JSON_RESPONSE_FORMAT` no key is added and the body is
      // unchanged.
      ...(options?.jsonMode === true && endpoint.jsonResponseFormat !== undefined
        ? { response_format: { type: endpoint.jsonResponseFormat } }
        : {}),
      // Last, so a provider's own switch can replace one of the fields above (`parseExtraBody` keeps out the ones it
      // may not replace).
      ...endpoint.extraBody,
    },
  }
}

// Anthropic Messages API: the base is https://api.anthropic.com (a trailing /v1 is tolerated); `max_tokens` is
// required.
function buildAnthropicRequest(endpoint: LlmEndpoint, messages: readonly ChatMessage[]): ProtocolRequest {
  const base = trimBase(endpoint.baseUrl).replace(/\/v1$/, "")
  const { system, turns } = splitSystem(messages)
  return {
    url: `${base}/v1/messages`,
    headers: {
      "x-api-key": endpoint.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: {
      model: endpoint.model,
      stream: true,
      max_tokens: MAX_OUTPUT_TOKENS,
      ...(system === "" ? {} : { system }),
      messages: turns.map((turn) => ({ role: turn.role === "assistant" ? "assistant" : "user", content: turn.content })),
      ...(endpoint.temperature === undefined ? {} : { temperature: endpoint.temperature }),
    },
  }
}

// Gemini generateContent: the base is https://generativelanguage.googleapis.com (a trailing /v1beta is tolerated); the
// model is in the URL path and `alt=sse` gives a standard SSE stream.
function buildGeminiRequest(endpoint: LlmEndpoint, messages: readonly ChatMessage[]): ProtocolRequest {
  const base = trimBase(endpoint.baseUrl).replace(/\/v1(beta)?$/, "")
  const { system, turns } = splitSystem(messages)
  return {
    url: `${base}/v1beta/models/${endpoint.model}:streamGenerateContent?alt=sse`,
    headers: endpoint.apiKey === "" ? {} : { "x-goog-api-key": endpoint.apiKey },
    body: {
      contents: turns.map((turn) => ({
        role: turn.role === "assistant" ? "model" : "user",
        parts: [{ text: turn.content }],
      })),
      ...(system === "" ? {} : { systemInstruction: { parts: [{ text: system }] } }),
      // Gemini puts the cap and the temperature in the same `generationConfig`, so they are merged into one object.
      generationConfig: {
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        ...(endpoint.temperature === undefined ? {} : { temperature: endpoint.temperature }),
      },
    },
  }
}

// Whether this call wants structured output. It is one of two keys with the endpoint's `jsonResponseFormat`: the
// endpoint declares that it accepts the field, and the call site declares that this call wants JSON. Both are required,
// because one endpoint serves distillation (JSON) and answers (prose).
export type ChatOptions = {
  readonly jsonMode?: boolean
  /**
   * Answer path: only a stream that ends completely (`isCompleteAnswerStream`) counts as a successful call; the ledger
   * uses the same rule.
   */
  readonly requireCompleteStream?: boolean
  /**
   * Reports, when the caller cancels, how many characters the accepted call produced (`undefined` means not accepted).
   * An aborted call is still billed.
   */
  readonly onAborted?: (completionChars: number | undefined) => void
}

export function buildRequest(
  endpoint: LlmEndpoint,
  messages: readonly ChatMessage[],
  options?: ChatOptions,
): ProtocolRequest {
  if (endpoint.protocol === "anthropic") return buildAnthropicRequest(endpoint, messages)
  if (endpoint.protocol === "gemini") return buildGeminiRequest(endpoint, messages)
  return buildOpenAIRequest(endpoint, messages, options)
}

// SSE frame JSON -> the delta text of the frame ("" when there is none).
export function extractSseDelta(protocol: LlmProtocol, payload: unknown): string {
  const frame = payload as Record<string, unknown>
  if (protocol === "anthropic") {
    // Only content_block_delta with text_delta is answer text; thinking_delta (extended thinking) is deliberately
    // dropped, like reasoning_content on the OpenAI side.
    if (frame["type"] !== "content_block_delta") return ""
    const delta = frame["delta"] as { type?: string; text?: string } | undefined
    return delta?.type === "text_delta" ? (delta.text ?? "") : ""
  }
  if (protocol === "gemini") {
    // A part marked `thought` is reasoning (sent only when thoughts are requested), dropped like the other two.
    return geminiParts(frame).filter((part) => part.thought !== true).map((part) => part.text ?? "").join("")
  }
  const choices = frame["choices"] as readonly { delta?: { content?: string } }[] | undefined
  return choices?.[0]?.delta?.content ?? ""
}

type GeminiPart = { readonly text?: string; readonly thought?: boolean }

function geminiParts(frame: Record<string, unknown>): readonly GeminiPart[] {
  const candidates = frame["candidates"] as readonly { content?: { parts?: readonly GeminiPart[] } }[] | undefined
  return candidates?.[0]?.content?.parts ?? []
}

function lengthOf(value: unknown): number {
  return typeof value === "string" ? value.length : 0
}

/**
 * Characters of reasoning in an SSE frame. They are counted, never kept: reasoning never enters the answer
 * (`collectSse`), but a reply that is empty after many reasoning characters means the model spent its output cap
 * thinking, and the operator fixes that differently from a reply that was empty from the start. The fields: OpenAI-
 * compatible `delta.reasoning_content` (DeepSeek, DashScope, vLLM) or `delta.reasoning` (Ollama, OpenRouter, Groq),
 * one of the two so a server that sends both is not counted twice; Anthropic `thinking_delta`; Gemini parts marked
 * `thought`.
 */
export function extractSseReasoningChars(protocol: LlmProtocol, payload: unknown): number {
  const frame = payload as Record<string, unknown>
  if (protocol === "anthropic") {
    if (frame["type"] !== "content_block_delta") return 0
    const delta = frame["delta"] as { type?: string; thinking?: unknown } | undefined
    return delta?.type === "thinking_delta" ? lengthOf(delta.thinking) : 0
  }
  if (protocol === "gemini") {
    return geminiParts(frame).filter((part) => part.thought === true).reduce((sum, part) => sum + lengthOf(part.text), 0)
  }
  const choices = frame["choices"] as readonly { delta?: { reasoning_content?: unknown; reasoning?: unknown } }[] | undefined
  const delta = choices?.[0]?.delta
  return typeof delta?.reasoning_content === "string" ? delta.reasoning_content.length : lengthOf(delta?.reasoning)
}

// Returns the finish reason. Without it an incomplete output cannot be told apart: hitting `max_tokens`, a
// content-policy stop, or a stream that ended early each need a different remedy.
//
// Field names and values differ by protocol (OpenAI `length`, Anthropic `max_tokens`, Gemini `MAX_TOKENS`). The raw
// value is passed through: normalizing it to a boolean would decide for the caller and erase the evidence.
export function extractSseFinishReason(protocol: LlmProtocol, payload: unknown): string | undefined {
  const frame = payload as Record<string, unknown>
  if (protocol === "anthropic") {
    // The message_delta frame carries stop_reason; message_stop does not.
    const delta = frame["delta"] as { stop_reason?: string | null } | undefined
    return delta?.stop_reason ?? undefined
  }
  if (protocol === "gemini") {
    const candidates = frame["candidates"] as readonly { finishReason?: string | null }[] | undefined
    return candidates?.[0]?.finishReason ?? undefined
  }
  const choices = frame["choices"] as readonly { finish_reason?: string | null }[] | undefined
  return choices?.[0]?.finish_reason ?? undefined
}

// Returns whether the finish reason means the output was truncated. Used only to phrase diagnostics; decisions use the
// raw value.
export function isTruncatedFinishReason(finishReason: string | undefined): boolean {
  if (finishReason === undefined) return false
  const normalized = finishReason.toLowerCase()
  return normalized === "length" || normalized === "max_tokens"
}

// Returns whether the finish reason means the request did not succeed.
//
// When an upstream provider fails mid-generation, a gateway such as OpenRouter returns the partial text and ends with
// `finish_reason: "error"`. The partial text is non-empty, so treating any content as success would hand the caller
// JSON that cannot parse, blame the model's format, and never trigger the endpoint fallback chain.
//
// The list holds only confirmed values. `content_filter` / `safety` are excluded: the model stopped normally by policy,
// and another endpoint would not give a different result.
export function isFailedFinishReason(finishReason: string | undefined): boolean {
  return finishReason?.toLowerCase() === "error"
}

// Returns whether an answer stream is a complete generation.
//
// Two cases are not: a stream that breaks with neither a finish reason nor `[DONE]` (dropped connection, proxy
// timeout), and a truncation finish reason (`length` / `max_tokens`). Both would hand the user half a sentence as a
// complete answer, possibly with half-written citations. A compatible endpoint that sends only `[DONE]` without a
// finish reason is complete: `[DONE]` is the protocol's closing frame and does not appear on a broken stream.
export function isCompleteAnswerStream(result: { readonly finishReason?: string; readonly sawDone: boolean }): boolean {
  if (result.finishReason !== undefined) return !isTruncatedFinishReason(result.finishReason)
  return result.sawDone
}
