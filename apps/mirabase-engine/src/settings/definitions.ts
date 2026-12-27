/**
 * The typed settings: every environment variable that has been moved here, with its type, default, allowed values,
 * description and what an invalid value does. `read.ts` reads them, `check.ts` checks them all once at the start, and
 * `scripts/quality/env-reference.mjs` takes their part of `docs/environment-variables.md` from this file, so a range is
 * written in one place.
 *
 * The generator imports this file as it is (Node strips the types), so it imports nothing and uses no syntax that needs
 * a compiler. The variables that are not here yet are described in `docs/environment-variables.json`; `README.md`
 * says in which order they follow.
 */

/** How much a deployment needs the variable; the same three words as `tier` in `docs/environment-variables.json`. */
export type SettingTier = "required" | "common" | "advanced"

/**
 * What a value outside the allowed ones does.
 *
 * - `stop`: no start of the engine passes with it, whatever else is configured.
 * - `stop-when-used` (when omitted): the feature that reads it refuses to start. When nothing reads it, the start only
 *   warns: a deployment that carries a leftover value keeps starting.
 * - `ignore`: the value is treated as unset, and the start warns.
 */
export type OnInvalid = "stop" | "stop-when-used" | "ignore"

type Common = {
  readonly description: string
  readonly tier: SettingTier
  readonly onInvalid?: OnInvalid
  /** The default in words, for the reference, where it depends on something else. `default` is then absent. */
  readonly defaultText?: string
}

export type IntegerSetting = Common & {
  readonly kind: "integer"
  readonly min: number
  readonly max: number
  readonly default?: number
  /** What 0 means, shown in the message: "integer from 0 (off) to 600000". */
  readonly zero?: string
  /** Words accepted besides the number, lower case; any case is accepted. */
  readonly words?: readonly string[]
  /** Refuses other spellings of a number (`1e3`, `+8`, `08`). */
  readonly digitsOnly?: true
}
export type NumberSetting = Common & { readonly kind: "number"; readonly default?: number }
export type SwitchSetting = Common & {
  readonly kind: "switch"
  readonly default?: boolean
  /** Further spellings of on and off; with them any case is accepted. Without them exactly `on` or `off`. */
  readonly alsoOn?: readonly string[]
  readonly alsoOff?: readonly string[]
}
/** One of `values`, in any case. */
export type ChoiceSetting = Common & { readonly kind: "choice"; readonly values: readonly string[]; readonly default?: string }
/** Free text. `secret`: a message about it never contains the value. */
export type TextSetting = Common & { readonly kind: "text"; readonly default?: string; readonly secret?: true }
/** A URL. Its value may carry a password, so it never appears in a message. */
export type UrlSetting = Common & { readonly kind: "url"; readonly default?: string; readonly secret?: true }
/** A JSON object as text, at most `maxChars` long. Its value never appears in a message. */
export type JsonSetting = Common & { readonly kind: "json"; readonly maxChars: number }

export type SettingDefinition =
  IntegerSetting | NumberSetting | SwitchSetting | ChoiceSetting | TextSetting | UrlSetting | JsonSetting

/** The allowed values in words: "integer from 1 to 16". Used by the messages and by the reference. */
export function allowedValues(setting: SettingDefinition): string {
  switch (setting.kind) {
    case "integer": {
      const zero = setting.zero === undefined || setting.min !== 0 ? "" : ` (${setting.zero})`
      const range = `integer from ${String(setting.min)}${zero} to ${String(setting.max)}`
      return setting.words === undefined ? range : `${setting.words.join(", ")} or an ${range}`
    }
    case "number": return "number"
    case "switch": return "on or off"
    case "choice": return `${setting.values.slice(0, -1).join(", ")} or ${setting.values.at(-1) ?? ""}`
    case "url": return "URL"
    case "json": return `JSON object of at most ${String(setting.maxChars)} characters`
    case "text": return "text"
  }
}

/** The default as someone would write it in the environment; `undefined` when there is none. */
export function defaultValue(setting: SettingDefinition): string | undefined {
  if (setting.defaultText !== undefined) return setting.defaultText
  if (!("default" in setting) || setting.default === undefined) return undefined
  if (typeof setting.default === "boolean") return setting.default ? "on" : "off"
  return String(setting.default)
}

/** Database connections (`db/db-config.ts`). */
const DATABASE_SETTINGS = {
  MIRABASE_DATABASE_URL: {
    kind: "url", secret: true, tier: "required",
    description: "Postgres connection string for the engine runtime pool; required, and non-loopback hosts must declare `sslmode` in the URL.",
  },
  MIRABASE_MIGRATION_DATABASE_URL: {
    kind: "url", secret: true, tier: "required",
    description: "Direct PostgreSQL connection URL used by migration and operations commands, which refuse to run without it.",
  },
  MIRABASE_JOB_NOTIFY_DATABASE_URL: {
    kind: "url", secret: true, tier: "common",
    description: "Direct (session-mode) PostgreSQL URL for the runtime role. Used for the LISTEN connection that wakes workers and the change feed (when unset the engine falls back to polling) and, with `MIRABASE_LEXICAL_INDEX=on`, for the worker's side-index vacuum round (when unset that round does not run and Spaces with removed rows keep reading without the index).",
  },
  MIRABASE_DB_POOL_SIZE: {
    kind: "integer", min: 1, max: 100, default: 10, onInvalid: "stop", tier: "common",
    description: "Maximum connections in the runtime database pool; integer from 1 to 100. On a worker it must hold every worker loop (fast, recognition and enrichment lanes) plus 4 for leases, the watchdog, metrics and sweeps, or startup stops and says by how much.",
  },
  MIRABASE_DB_POOL_MIN: {
    kind: "integer", min: 0, max: 100, default: 0, onInvalid: "stop", tier: "advanced",
    description: "Connections the runtime pool opens at startup and keeps open when idle (`min` of the pool); integer from 0 to `MIRABASE_DB_POOL_SIZE`. 0 opens them lazily and lets idle ones close, as before.",
  },
  MIRABASE_DB_CONNECT_TIMEOUT_MS: {
    kind: "integer", min: 1, max: 600_000, default: 10_000, onInvalid: "stop", tier: "advanced",
    description: "Milliseconds allowed to obtain or establish a database connection; integer from 1 to 600000.",
  },
  MIRABASE_DB_IDLE_TIMEOUT_MS: {
    kind: "integer", min: 1, max: 3_600_000, default: 30_000, onInvalid: "stop", tier: "advanced",
    description: "Milliseconds before an idle pooled database connection is closed; integer from 1 to 3600000.",
  },
  MIRABASE_DB_STATEMENT_TIMEOUT_MS: {
    kind: "integer", min: 1, max: 3_600_000, default: 60_000, onInvalid: "stop", tier: "advanced",
    description: "Server-side `statement_timeout` in milliseconds for runtime database connections; integer from 1 to 3600000.",
  },
  MIRABASE_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: {
    kind: "integer", min: 0, max: 3_600_000, default: 300_000, zero: "off", onInvalid: "stop", tier: "advanced",
    description: "Milliseconds a runtime or migration session may sit idle inside an open transaction before PostgreSQL ends it (`idle_in_transaction_session_timeout`); 0 sends nothing and the server setting applies.",
  },
  MIRABASE_DB_CLIENT_TIMEOUT_GRACE_MS: {
    kind: "integer", min: 0, max: 600_000, default: 30_000, zero: "off", onInvalid: "stop", tier: "advanced",
    description: "Milliseconds past the statement timeout in effect after which an unanswered pooled statement destroys its connection (a server that went silent, as in a failover); 0 turns the watchdog off.",
  },
  MIRABASE_DB_SCHEMA: {
    kind: "text", tier: "advanced",
    description: "Comma-separated Postgres schema names applied as `search_path` on runtime and migration connections; unquoted identifiers only.",
  },
  MIRABASE_DB_JIT: {
    kind: "switch", default: false, onInvalid: "stop", tier: "advanced",
    description: "`off` (the default) or `on` sets PostgreSQL's `jit` on the runtime connections (startup packet). JIT compiles a statement on every execution once its estimated cost passes `jit_above_cost`; the retrieval statements are estimated high but run in milliseconds, so JIT costs most of their time (a context request: 2.8 s with it, 0.5 s without). Other values stop startup. Migrations are not affected.",
  },
  MIRABASE_DB_PIPELINE: {
    kind: "switch", default: false, onInvalid: "stop", tier: "advanced",
    description: "`on` sends a scoped top-level statement as one pipelined round trip (`BEGIN; SET LOCAL …`, the statement, `COMMIT` back to back) instead of three; statements inside a transaction still wait for each other. `off` keeps the three round trips.",
  },
  MIRABASE_DB_PREPARED: {
    kind: "switch", default: false, onInvalid: "stop", tier: "advanced",
    description: "`on` sends parameterised statements as named prepared statements, planned once per connection; direct PostgreSQL connections only (transaction-mode poolers such as PgBouncer do not support them). A plan made stale by a schema change is retried once on a new connection (top-level statements) or fails its transaction and the connection is replaced. `off` sends unnamed statements.",
  },
  MIRABASE_DB_PREPARED_DIRECT: {
    kind: "switch", default: false, tier: "advanced",
    description: "`on` confirms that the runtime database URL is a direct PostgreSQL connection (or a session-mode pooler) although its port is 6432 or 6543; without it `MIRABASE_DB_PREPARED=on` with such a port refuses to start, because transaction-mode poolers do not support named statements. `off` checks the port.",
  },
} as const satisfies Record<string, SettingDefinition>

/** Worker loops and the connections to upstream services (`jobs/worker-pool.ts`, `adapters/upstream-connections.ts`). */
const WORKER_SETTINGS = {
  MIRABASE_WORKERS: {
    kind: "integer", min: 1, max: 16, default: 4, onInvalid: "stop", tier: "common",
    description: "Worker loops of the fast lane, which makes content searchable (text parsing, embedding, publishing, vector projection, snapshots, deletions); integer from 1 to 16. The database pool must hold the loops of all three lanes plus 4.",
  },
  MIRABASE_MEDIA_WORKERS: {
    kind: "integer", min: 1, max: 32, default: 2, onInvalid: "stop", tier: "common",
    description: "Worker loops of the recognition lane (parsing of images, audio and video: OCR and transcription); integer from 1 to 32, invalid values stop startup. Unset: 2, or 1 when the database pool cannot hold 2 with the headroom. Idle loops help the fast lane.",
  },
  MIRABASE_ENRICH_WORKERS: {
    kind: "integer", min: 1, max: 32, default: 2, onInvalid: "stop", tier: "common",
    description: "Worker loops of the enrichment lane (relations, classification, summaries, memory distillation); integer from 1 to 32, invalid values stop startup. Unset: 2, or 1 when the database pool cannot hold 2 with the headroom. Idle loops help the fast lane; fast-lane loops never take enrichment jobs.",
  },
  MIRABASE_TENANT_MAX_RUNNING: {
    kind: "integer", min: 1, max: 1_024, onInvalid: "stop", defaultText: "three quarters of MIRABASE_WORKERS, at least 1", tier: "advanced",
    description: "Jobs one tenant may run at once across all workers while another tenant has jobs waiting; integer from 1 to 1024, invalid values stop startup. A tenant alone uses every worker.",
  },
  MIRABASE_WORKER_DRAIN_SECONDS: {
    kind: "integer", min: 0, max: 600, default: 25, onInvalid: "stop", tier: "common",
    description: "On SIGTERM a worker stops claiming and lets running jobs finish for up to this many seconds (0–600, default 25); jobs still running then go back on the queue without using up an attempt. Keep it below the orchestrator's stop timeout: 110 with an ECS `stopTimeout` of 120. The all-in-one image sets 2, so that `docker stop` (10 seconds) exits 0; override it with `docker run -e`.",
  },
  MIRABASE_UPSTREAM_KEEPALIVE_MS: {
    kind: "integer", min: 0, max: 600_000, default: 30_000, onInvalid: "stop", tier: "advanced",
    description: "Milliseconds an idle connection to the embedding, rerank, model and vector-index hosts is kept for reuse; integer from 0 to 600000, where `0` turns connection reuse back to the runtime default (about 4 seconds). Keep it below the idle timeout of any load balancer on the way.",
  },
  MIRABASE_UPSTREAM_MAX_CONNECTIONS: {
    kind: "integer", min: 1, max: 1_024, default: 64, onInvalid: "stop", tier: "advanced",
    description: "Maximum connections this process keeps open to one upstream origin (embedding, rerank, model, vector index); integer from 1 to 1024. Requests over the limit wait for a free connection.",
  },
} as const satisfies Record<string, SettingDefinition>

/** The endpoint groups: `LLM_*`, its fallback, one pair per role, and the context planner's, which has no fallback. */
export type EndpointPrefix =
  | "LLM_" | "LLM_FALLBACK_" | "LLM_ANSWER_" | "LLM_ANSWER_FALLBACK_" | "LLM_DISTILL_" | "LLM_DISTILL_FALLBACK_"
  | "LLM_CLASSIFY_" | "LLM_CLASSIFY_FALLBACK_" | "LLM_PLAN_"

/** The type and range of each variable of one endpoint group, written without the prefix. */
const ENDPOINT_FIELDS = {
  BASE_URL: { kind: "url" },
  MODEL: { kind: "text" },
  API_KEY: { kind: "text", secret: true },
  PROTOCOL: { kind: "choice", values: ["openai", "anthropic", "gemini"], default: "openai", onInvalid: "ignore" },
  TEMPERATURE: { kind: "number", onInvalid: "ignore" },
  REASONING_EFFORT: { kind: "choice", values: ["none", "minimal", "low", "medium", "high"] },
  JSON_RESPONSE_FORMAT: { kind: "choice", values: ["json_object", "off", "none"] },
  ENABLE_THINKING: { kind: "switch", alsoOn: ["true"], alsoOff: ["false"] },
  MAX_TOKENS: { kind: "integer", min: 256, max: 32_768 },
  MAX_TOKENS_FIELD: { kind: "choice", values: ["max_tokens", "max_completion_tokens"] },
  THINKING_BUDGET: { kind: "integer", min: 1, max: 32_768 },
  EXTRA_BODY: { kind: "json", maxChars: 4_096 },
  MAX_INFLIGHT: { kind: "integer", min: 1, max: 256 },
  IDLE_TIMEOUT_SECONDS: { kind: "integer", min: 10, max: 1_800 },
} as const
type EndpointField = keyof typeof ENDPOINT_FIELDS
export const ENDPOINT_FIELD_NAMES = Object.keys(ENDPOINT_FIELDS) as readonly EndpointField[]

/** What each variable does, for the endpoint named in words. A group replaces a text where it differs. */
function endpointDescriptions(prefix: EndpointPrefix, endpoint: string): Record<EndpointField, string> {
  return {
    BASE_URL: `Base URL of ${endpoint}; set with \`${prefix}MODEL\`.`,
    MODEL: `Model id sent to ${endpoint}; set with \`${prefix}BASE_URL\`.`,
    API_KEY: `API key for ${endpoint}; optional for servers that need none.`,
    PROTOCOL: `Wire protocol of ${endpoint}: \`openai\`, \`anthropic\` or \`gemini\`; unrecognised values are treated as \`openai\`.`,
    TEMPERATURE: `Sampling temperature for ${endpoint}; omitted from requests when unset or not a number.`,
    REASONING_EFFORT: `Reasoning effort for ${endpoint}: \`none\`, \`minimal\`, \`low\`, \`medium\` or \`high\`; openai protocol only, other values stop startup.`,
    JSON_RESPONSE_FORMAT: `Structured-output mode for ${endpoint}: \`json_object\`, or \`off\`/\`none\` to send no \`response_format\`; openai protocol only.`,
    ENABLE_THINKING: `\`on\` or \`off\`: sends \`enable_thinking\` on ${endpoint} (\`openai\` protocol only); unset sends nothing.`,
    MAX_TOKENS: `Output token cap for ${endpoint}, integer from 256 to 32768; unset keeps 8192, other values stop startup.`,
    MAX_TOKENS_FIELD: `Name of the output-cap field sent to ${endpoint}: \`max_tokens\` or \`max_completion_tokens\` (openai protocol only). Unset picks \`max_completion_tokens\` for api.openai.com, Azure OpenAI and o-series and gpt-5 or later model names, \`max_tokens\` elsewhere.`,
    THINKING_BUDGET: `Most tokens the model may spend reasoning before it answers on ${endpoint}, integer from 1 to 32768, sent as \`thinking_budget\` (\`openai\` protocol only); unset sends nothing and the model decides. Setting it together with \`ENABLE_THINKING=off\` on the same endpoint stops startup, as do other values.`,
    EXTRA_BODY: `JSON object merged last into the requests to ${endpoint} (openai protocol only), for provider switches such as DeepSeek's \`{"thinking":{"type":"disabled"}}\`; it may not set model, messages, stream or the output cap, and invalid JSON stops startup.`,
    MAX_INFLIGHT: `Same as LLM_MAX_INFLIGHT for ${endpoint}: calls beyond it wait in the engine.`,
    IDLE_TIMEOUT_SECONDS: `Same as LLM_IDLE_TIMEOUT_SECONDS for ${endpoint}.`,
  }
}

type EndpointGroup<P extends EndpointPrefix> = {
  readonly [F in EndpointField as `${P}${F}`]: (typeof ENDPOINT_FIELDS)[F] & { readonly tier: SettingTier; readonly description: string }
}

function endpointGroup<P extends EndpointPrefix>(
  prefix: P, endpoint: string,
  own: { readonly common?: readonly EndpointField[]; readonly descriptions?: Partial<Record<EndpointField, string>> } = {},
): EndpointGroup<P> {
  const descriptions = { ...endpointDescriptions(prefix, endpoint), ...own.descriptions }
  return Object.fromEntries(ENDPOINT_FIELD_NAMES.map((field) => [`${prefix}${field}`, {
    ...ENDPOINT_FIELDS[field], tier: own.common?.includes(field) === true ? "common" : "advanced", description: descriptions[field],
  }])) as unknown as EndpointGroup<P>
}

/** The side-stage settings (`MIRABASE_SIDE_LLM_*`) reach these endpoints, which their descriptions add. */
function withSideStage(prefix: EndpointPrefix, endpoint: string): Pick<Record<EndpointField, string>, "ENABLE_THINKING" | "MAX_TOKENS"> {
  const texts = endpointDescriptions(prefix, endpoint)
  return {
    ENABLE_THINKING: `${texts.ENABLE_THINKING} The engine sets it from MIRABASE_SIDE_LLM_ENABLE_THINKING when this endpoint is configured.`,
    MAX_TOKENS: `${texts.MAX_TOKENS} The engine sets it from MIRABASE_SIDE_LLM_MAX_TOKENS when this endpoint is configured.`,
  }
}

function withSideExtraBody(prefix: EndpointPrefix, endpoint: string): { readonly EXTRA_BODY: string } {
  return { EXTRA_BODY: `${endpointDescriptions(prefix, endpoint).EXTRA_BODY} The engine merges MIRABASE_SIDE_LLM_EXTRA_BODY over it when this endpoint is configured.` }
}

const NOT_USED = "Not used by this build: the developer API never runs content classification, so this setting has no effect. Leave it unset."
const UNUSED_CLASSIFY = Object.fromEntries(
  ENDPOINT_FIELD_NAMES.filter((field) => field !== "MAX_INFLIGHT" && field !== "IDLE_TIMEOUT_SECONDS").map((field) => [field, NOT_USED]),
)

const ANSWERS = "LLM endpoint for answers"
const DISTILLATION = "LLM endpoint for memory distillation and the dreaming judge"
const CLASSIFICATION = "LLM endpoint for content classification"
const PLANNING = "the primary LLM endpoint for context planning"

/** The model endpoints (`readEndpoint` in `adapters/llm-protocol.ts`). */
const ENDPOINT_SETTINGS = {
  ...endpointGroup("LLM_", "the primary LLM endpoint", {
    common: ["BASE_URL", "MODEL", "API_KEY", "PROTOCOL", "REASONING_EFFORT", "JSON_RESPONSE_FORMAT", "ENABLE_THINKING", "MAX_INFLIGHT", "IDLE_TIMEOUT_SECONDS"],
    descriptions: {
      BASE_URL: "Base URL of the primary LLM endpoint; the LLM is configured only when this and `LLM_MODEL` are both set, and a partial set stops startup. `LLM_ANSWER_*`, `LLM_DISTILL_*` and `LLM_CLASSIFY_*` (same suffixes) override it per role; see `docs/providers.md`.",
      MODEL: "Model id sent to the primary LLM endpoint; must be set together with `LLM_BASE_URL`.",
      API_KEY: "API key for the primary LLM endpoint; optional because local OpenAI-compatible servers need none.",
      TEMPERATURE: "Sampling temperature for the primary LLM endpoint; the field is omitted from requests when unset or not a number.",
      REASONING_EFFORT: "Reasoning effort sent to the primary LLM endpoint: `none`, `minimal`, `low`, `medium` or `high`; openai protocol only, other values stop startup.",
      ENABLE_THINKING: "`on` or `off`: sends `enable_thinking` on the primary LLM endpoint (DashScope's OpenAI-compatible field, `openai` protocol only); unset sends nothing. The engine sets it for side stages from MIRABASE_SIDE_LLM_ENABLE_THINKING. Answers share this endpoint unless `LLM_ANSWER_*` is set: give answers their own group to turn thinking off for them alone.",
      MAX_INFLIGHT: "Requests the model server behind the primary LLM endpoint handles at once (1 to 256; invalid values stop startup). Calls beyond it wait in the engine; a file's extraction windows go that many at a time, and distillation concurrency follows it unless MIRABASE_DISTILL_CONCURRENCY is set. Unset: no limit. Groups naming the same server and model share the smallest limit (`docs/local-models.md`).",
      IDLE_TIMEOUT_SECONDS: "Seconds the primary LLM endpoint may send nothing before a call is given up and retried, integer from 10 to 1800; unset keeps 120, other values stop startup. Raise it for a model server on your own machine, which is silent while it loads the model and reads the prompt; see `docs/local-models.md`.",
    },
  }),
  ...endpointGroup("LLM_FALLBACK_", "the fallback LLM endpoint", {
    descriptions: {
      BASE_URL: "Base URL of the fallback LLM endpoint; must be set together with `LLM_FALLBACK_MODEL` to enable automatic failover.",
      MODEL: "Model id sent to the fallback LLM endpoint; must be set together with `LLM_FALLBACK_BASE_URL`.",
      API_KEY: "API key for the fallback LLM endpoint that is tried when the primary endpoint fails.",
      TEMPERATURE: "Sampling temperature for the fallback LLM endpoint; the field is omitted from requests when unset or not a number.",
      REASONING_EFFORT: "Reasoning effort sent to the fallback LLM endpoint: `none`, `minimal`, `low`, `medium` or `high`; openai protocol only, other values stop startup.",
      ENABLE_THINKING: "Same as LLM_ENABLE_THINKING for the fallback LLM endpoint.",
      MAX_TOKENS: "Same as LLM_MAX_TOKENS for the fallback LLM endpoint.",
    },
  }),
  ...endpointGroup("LLM_ANSWER_", `the primary ${ANSWERS}`, {
    descriptions: {
      BASE_URL: "Base URL of the LLM endpoint for answers; set with `LLM_ANSWER_MODEL`. Unset: answers uses `LLM_*` and `LLM_FALLBACK_*`. See `docs/providers.md`.",
    },
  }),
  ...endpointGroup("LLM_ANSWER_FALLBACK_", `the fallback ${ANSWERS}`, {
    descriptions: {
      BASE_URL: "Base URL of the fallback LLM endpoint for answers, tried when `LLM_ANSWER_*` fails; set with `LLM_ANSWER_FALLBACK_MODEL`. Setting it without `LLM_ANSWER_BASE_URL` stops startup.",
    },
  }),
  ...endpointGroup("LLM_DISTILL_", `the primary ${DISTILLATION}`, {
    descriptions: {
      ...withSideStage("LLM_DISTILL_", `the primary ${DISTILLATION}`), ...withSideExtraBody("LLM_DISTILL_", `the primary ${DISTILLATION}`),
      BASE_URL: "Base URL of the LLM endpoint for memory distillation and the dreaming judge; set with `LLM_DISTILL_MODEL`. Unset: memory distillation and the dreaming judge use `LLM_*` and `LLM_FALLBACK_*`. See `docs/providers.md`.",
      MAX_INFLIGHT: "Same as LLM_MAX_INFLIGHT for the primary LLM endpoint for memory distillation and the dreaming judge, when that role has its own endpoint: this value decides how many extraction windows are sent at once and how many memory-distillation jobs run.",
    },
  }),
  ...endpointGroup("LLM_DISTILL_FALLBACK_", `the fallback ${DISTILLATION}`, {
    descriptions: {
      ...withSideStage("LLM_DISTILL_FALLBACK_", `the fallback ${DISTILLATION}`), ...withSideExtraBody("LLM_DISTILL_FALLBACK_", `the fallback ${DISTILLATION}`),
      BASE_URL: "Base URL of the fallback LLM endpoint for memory distillation and the dreaming judge, tried when `LLM_DISTILL_*` fails; set with `LLM_DISTILL_FALLBACK_MODEL`. Setting it without `LLM_DISTILL_BASE_URL` stops startup.",
    },
  }),
  ...endpointGroup("LLM_CLASSIFY_", `the primary ${CLASSIFICATION}`, { descriptions: UNUSED_CLASSIFY }),
  ...endpointGroup("LLM_CLASSIFY_FALLBACK_", `the fallback ${CLASSIFICATION}`, { descriptions: UNUSED_CLASSIFY }),
  ...endpointGroup("LLM_PLAN_", PLANNING, {
    descriptions: {
      ...withSideStage("LLM_PLAN_", PLANNING),
      BASE_URL: "Base URL of the LLM endpoint for context planning; set with `LLM_PLAN_MODEL`. Unset: context planning uses the memory-distillation endpoint (`LLM_DISTILL_*`, else `LLM_*`), with thinking off, JSON mode and a 400-token output cap on DashScope; it never uses a fallback endpoint. See `docs/providers.md`.",
      MAX_TOKENS_FIELD: "Name of the output-cap field sent to the LLM endpoint for context planning: `max_tokens` or `max_completion_tokens` (openai protocol only). Unset picks `max_completion_tokens` for api.openai.com, Azure OpenAI and o-series and gpt-5 or later model names, `max_tokens` elsewhere.",
      THINKING_BUDGET: "Most tokens the model may spend reasoning before it answers on the LLM endpoint for context planning, integer from 1 to 32768, sent as `thinking_budget` (`openai` protocol only); unset sends nothing and the model decides. Setting it together with `ENABLE_THINKING=off` on the same endpoint stops startup, as do other values.",
      EXTRA_BODY: "JSON object merged last into the requests to the LLM endpoint for context planning (openai protocol only), for provider switches such as DeepSeek's `{\"thinking\":{\"type\":\"disabled\"}}`; it may not set model, messages, stream or the output cap, and invalid JSON stops startup.",
    },
  }),
}

/** Which model a role uses and how the side stages and the developer API's answers call it (`adapters/llm-protocol.ts`, `adapters/llm.ts`). */
const MODEL_SETTINGS = {
  MIRABASE_LLM_ANSWER: {
    kind: "text", tier: "advanced",
    description: "Selects the implementation for answers: `endpoint` or unset uses the `LLM_ANSWER_*` / `LLM_*` endpoints, `none` turns it off, any other value is a plugin id (an unknown id stops startup).",
  },
  MIRABASE_LLM_DISTILL: {
    kind: "text", tier: "advanced",
    description: "Selects the implementation for memory distillation and the dreaming judge: `endpoint` or unset uses the `LLM_DISTILL_*` / `LLM_*` endpoints, `none` turns it off, any other value is a plugin id (an unknown id stops startup).",
  },
  MIRABASE_LLM_CLASSIFY: {
    kind: "text", tier: "advanced",
    description: "Not used by this build: the developer API never runs content classification, so this setting has no effect. Leave it unset.",
  },
  MIRABASE_SIDE_LLM_ENABLE_THINKING: {
    kind: "switch", alsoOn: ["true"], alsoOff: ["false"], tier: "advanced",
    description: "`on` or `off`: sends `enable_thinking` (DashScope's OpenAI-compatible field) on classification, summary and memory-distillation calls only, to the endpoints that speak the `openai` protocol; an endpoint of another protocol is left as it is, and answers are unaffected. Unset sends nothing, as before; other values stop startup.",
  },
  MIRABASE_SIDE_LLM_MAX_TOKENS: {
    kind: "integer", min: 256, max: 32_768, tier: "advanced",
    description: "Output token cap for classification, summary and memory-distillation calls only, integer from 256 to 32768; other values stop startup. Unset keeps 8192.",
  },
  MIRABASE_SIDE_LLM_EXTRA_BODY: {
    kind: "json", maxChars: 4_096, tier: "advanced",
    description: "JSON object merged into classification, summary and memory-distillation requests only, over each openai-protocol endpoint's own `EXTRA_BODY` by top-level key (a key in both takes this value whole); answers are unaffected. Example for DeepSeek: `{\"thinking\":{\"type\":\"disabled\"}}`. Invalid JSON, a reserved key or a merged value over 4096 characters stops startup.",
  },
  MIRABASE_DEVELOPER_ANSWER_THINKING: {
    kind: "choice", values: ["on", "off", "inherit"], default: "on", tier: "advanced",
    description: "Developer API answers that inherit `LLM_*` (no `LLM_ANSWER_*`): `on` sends thinking on with a bounded budget, `off` sends thinking off, `inherit` sends neither. Thinking fields go only to DashScope endpoints. Invalid values fail startup.",
  },
  MIRABASE_DEVELOPER_ANSWER_THINKING_BUDGET: {
    kind: "integer", min: 1, max: 8_192, default: 256, words: ["unlimited"], tier: "advanced",
    description: "Thinking budget (tokens) for such answers when thinking is on; integer 1-8192 or `unlimited`. Invalid values fail startup.",
  },
  MIRABASE_DEVELOPER_ANSWER_MAX_TOKENS: {
    kind: "integer", min: 256, max: 8_192, default: 2_048, tier: "advanced",
    description: "Output cap (tokens) for such answers on openai-protocol endpoints; integer 256-8192. Invalid values fail startup.",
  },
  MIRABASE_ONTOLOGY_EXTRACT_MODEL: {
    kind: "text", tier: "advanced",
    description: "The model of the typed-knowledge extraction (contracts and responsibility documents) and its one-field classification, on the primary endpoint of the `distill` role. Unset: that endpoint's own model. Every call runs at temperature 0, with thinking off where the endpoint accepts the switch and at most 3,000 output tokens. Nothing calls it yet in this release.",
  },
  MIRABASE_ONTOLOGY_REPAIR_MODEL: {
    kind: "text", tier: "advanced",
    description: "The model that repairs typed-knowledge relations that broke a rule of the ontology, called at most once per document. Unset: the extraction model. Set a larger model only when it measures better on the held-out evaluation.",
  },
} as const satisfies Record<string, SettingDefinition>

/** The embedding model (`adapters/embedding.ts`). */
const EMBEDDING_SETTINGS = {
  MIRABASE_EMBEDDING: {
    kind: "text", default: "auto", tier: "common",
    description: "Selects the embedding provider: `dashscope`, `local` or `openai` (OpenAI-compatible, `MIRABASE_EMBED_URL`), `tei`, `hash`, a plugin id, or `auto`; the retired value `cohere` and unknown values fail startup.",
  },
  MIRABASE_EMBED_URL: {
    kind: "url", tier: "common",
    description: "Base URL of an OpenAI-compatible embeddings endpoint; required when MIRABASE_EMBEDDING is `local`.",
  },
  MIRABASE_EMBED_MODEL: {
    kind: "text", default: "local-embed", tier: "common",
    description: "Model name sent to the OpenAI-compatible embedding endpoint configured by MIRABASE_EMBED_URL.",
  },
  MIRABASE_EMBED_API_KEY: {
    kind: "text", secret: true, tier: "common",
    description: "Optional API key sent to the OpenAI-compatible embedding endpoint configured by MIRABASE_EMBED_URL.",
  },
  MIRABASE_DASHSCOPE_EMBED_MODEL: {
    kind: "text", default: "text-embedding-v4", tier: "advanced",
    description: "Embedding model id used when the DashScope embedder is selected.",
  },
  MIRABASE_EMBED_DIM: {
    kind: "integer", min: 8, max: 4_096, default: 1_024, digitsOnly: true, onInvalid: "stop", tier: "common",
    description: "Embedding vector dimensions, 8 to 4096. The vector collection is created with it and an existing collection of another size fails startup; a value other than 1024 is part of the model label, so changing it means a new collection, and the next startup re-embeds the existing content at the new size.",
  },
  MIRABASE_EMBED_MAX_INFLIGHT: {
    kind: "integer", min: 1, max: 256, onInvalid: "stop", tier: "advanced",
    description: "Embedding requests this process may have in flight across all jobs, integer from 1 to 256; invalid values stop startup. Unset means no process-wide limit (each embedding call still sends at most 12 batches at once).",
  },
  MIRABASE_EMBED_BATCH_LIMIT: {
    kind: "integer", min: 1, max: 2_048, tier: "advanced",
    description: "Texts per request for the `local`, `openai` and `tei` embedders (1 to 2048); defaults to 64, and 32 for `tei`.",
  },
  MIRABASE_EMBED_SEND_DIMENSIONS: {
    kind: "switch", default: true, alsoOn: ["true", "1"], alsoOff: ["false", "0"], tier: "advanced",
    description: "`off` stops sending `dimensions` in OpenAI-compatible embedding requests, for servers that reject the field; every vector is still checked against `MIRABASE_EMBED_DIM`.",
  },
} as const satisfies Record<string, SettingDefinition>

/** The reranker and its fallback (`adapters/rerank.ts`). */
const RERANK_SETTINGS = {
  MIRABASE_RERANK: {
    kind: "text", default: "auto", tier: "common",
    description: "Selects the reranker: `jina`, `dashscope` (needs `DASHSCOPE_API_KEY`), `openai` or `tei` (need `MIRABASE_RERANK_URL`), `none`, a plugin id, or `auto` (rerank only when a Jina key is set); the retired value `cohere` fails startup.",
  },
  MIRABASE_RERANK_URL: {
    kind: "url", tier: "common",
    description: "Full URL of the rerank endpoint: required for `MIRABASE_RERANK=openai` and `tei`, overrides the default for `jina` and `dashscope`. Unset keeps the built-in URLs.",
  },
  MIRABASE_RERANK_MODEL: {
    kind: "text", defaultText: "jina-reranker-v3.5", tier: "common",
    description: "Model name sent to the primary reranker (default `jina-reranker-v3.5` for Jina, `qwen3-rerank` for DashScope); retired Cohere model names fail startup.",
  },
  MIRABASE_RERANK_API_KEY: {
    kind: "text", secret: true, tier: "common",
    description: "API key for the self-hosted reranker (`MIRABASE_RERANK=openai` or `tei`), sent as a bearer token; optional for servers that need none.",
  },
  MIRABASE_RERANK_BATCH_LIMIT: {
    kind: "integer", min: 1, max: 1_000, tier: "advanced",
    description: "Most candidates sent in one request to the `openai` or `tei` reranker; more go in parallel requests whose scores are merged. Integer from 1 to 1000; default 32 for `tei` (its default batch limit) and the whole pool for `openai`.",
  },
  MIRABASE_RERANK_PARALLEL_BATCH: {
    kind: "integer", min: 2, max: 1_000, onInvalid: "stop", tier: "advanced",
    description: "Splits a rerank pool into requests of at most this many candidates sent at once; integer 2-1000, unset sends the pool in one request. Unset by default: a listwise reranker can score a candidate differently next to other candidates, so turn it on only after an A/B with the real reranker. Invalid values fail startup.",
  },
  MIRABASE_RERANK_FALLBACK: {
    kind: "text", tier: "advanced",
    description: "Optional second reranker used when the primary one errors or is slow: `dashscope` (needs `DASHSCOPE_API_KEY`) or `jina` (needs `JINA_API_KEY`); unset or `none` keeps a single reranker. Must differ from the primary model.",
  },
  MIRABASE_RERANK_FALLBACK_URL: {
    kind: "url", tier: "advanced",
    description: "Full URL of the fallback reranker's endpoint (`MIRABASE_RERANK_FALLBACK`); required when the fallback is `openai` or `tei`.",
  },
  MIRABASE_RERANK_FALLBACK_MODEL: {
    kind: "text", tier: "advanced",
    description: "Model name for the fallback reranker; defaults to `qwen3-rerank` for DashScope and `jina-reranker-v3.5` for Jina.",
  },
  MIRABASE_RERANK_FALLBACK_API_KEY: {
    kind: "text", secret: true, tier: "advanced",
    description: "API key for the fallback reranker when it is `openai` or `tei`, sent as a bearer token; optional.",
  },
  MIRABASE_RERANK_FALLBACK_BATCH_LIMIT: {
    kind: "integer", min: 1, max: 1_000, tier: "advanced",
    description: "Same as MIRABASE_RERANK_BATCH_LIMIT for the fallback reranker.",
  },
  MIRABASE_RERANK_FAILOVER_AFTER_MS: {
    kind: "integer", min: 100, max: 30_000, default: 1_500, tier: "advanced",
    description: "Milliseconds to wait for the primary reranker before cancelling it and asking the fallback; integer from 100 up to the rerank timeout, other values fail startup. Context requests stop waiting at `MIRABASE_CONTEXT_RERANK_BUDGET_MS`: keep this below it, or they never reach the fallback (startup logs `rerank.failover_after_context_budget`).",
  },
  MIRABASE_CONTEXT_RERANK_BUDGET_MS: {
    kind: "integer", min: 100, max: 30_000, words: ["off"], onInvalid: "stop", defaultText: "800 (Jina, DashScope)", tier: "advanced",
    description: "One deadline, in milliseconds, for the rerank calls of a `POST /v2/retrieval/context` request at `standard` (the whole-task pass and each clause or planned-need pass); `deep` gets twice as long. It starts with the first call. Past it the whole-task pass keeps the fused order (`partial: true`), a clause or need pass without scores is dropped, and `route.rules_fired` has `rerank:budget_exceeded`. Unset: 800 with Jina or DashScope as the primary reranker, no limit with a self-hosted or plugin reranker. `off`, or an integer from 100 to 30000; other values fail startup. `answer` is not limited. With a fallback reranker, keep `MIRABASE_RERANK_FAILOVER_AFTER_MS` below it, or context requests give up before the fallback answers.",
  },
} as const satisfies Record<string, SettingDefinition>

export const SETTINGS = {
  ...DATABASE_SETTINGS, ...WORKER_SETTINGS, ...ENDPOINT_SETTINGS, ...MODEL_SETTINGS, ...EMBEDDING_SETTINGS, ...RERANK_SETTINGS,
} as const

export type SettingName = keyof typeof SETTINGS
