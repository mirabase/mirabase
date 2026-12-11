import type { McpToolPlugin } from "./mcp-tool.js"
import type { FileParser, ProcessingHooks } from "./parser-hooks.js"
import type {
  AnswerModelProvider,
  AsrProvider,
  ClassifyProvider,
  DistillProvider,
  EmbeddingProvider,
  OcrProvider,
  RerankProvider,
  WebSearchPortProvider,
} from "./ports.js"

/** Names of the provider ports, as used in configuration variables and documentation. */
export const PROVIDER_PORTS = ["embedding", "rerank", "answer", "distill", "classify", "ocr", "asr", "web_search"] as const
export type ProviderPort = (typeof PROVIDER_PORTS)[number]

/**
 * Name a plugin gives its implementation: starts with a lowercase letter, then letters, digits, `-` or `_`; at most 64
 * characters.
 */
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u

/** Built-in names per port, which a plugin cannot take. */
export const BUILT_IN_PROVIDER_IDS: Readonly<Record<ProviderPort, readonly string[]>> = {
  embedding: ["auto", "dashscope", "local", "openai", "tei", "hash", "cohere", "unconfigured"],
  rerank: ["auto", "jina", "dashscope", "openai", "tei", "none", "cohere"],
  answer: ["endpoint", "none"],
  distill: ["endpoint", "none"],
  classify: ["endpoint", "none"],
  ocr: ["command", "none"],
  asr: ["command", "none"],
  web_search: ["tinyfish", "none"],
}

/** The variable a deployment lists plugin files in: absolute paths, comma-separated. */
export const PROVIDER_PLUGINS_ENV = "MIRABASE_PROVIDER_PLUGINS"

/** The variable that selects the implementation of each port. */
export const PROVIDER_SELECTION_ENV: Readonly<Record<ProviderPort, string>> = {
  embedding: "MIRABASE_EMBEDDING",
  rerank: "MIRABASE_RERANK",
  answer: "MIRABASE_LLM_ANSWER",
  distill: "MIRABASE_LLM_DISTILL",
  classify: "MIRABASE_LLM_CLASSIFY",
  ocr: "MIRABASE_OCR",
  asr: "MIRABASE_ASR",
  web_search: "MIRABASE_WEB_SEARCH",
}

/** What one external call cost, for the engine's call ledger. Absent usage fields mean the provider gave none. */
export type ProviderCall = {
  readonly stage:
    | "answer" | "distill" | "summarize" | "classify" | "briefing" | "consolidation" | "embed_index" | "embed_reembed"
    | "embed_query" | "rerank" | "ocr" | "asr" | "web_search" | "context_plan" | "other"
  readonly provider: "dashscope" | "jina" | "tinyfish" | "anthropic" | "gemini" | "openai_compatible" | "other"
  readonly model: string
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly totalTokens?: number | undefined
  readonly units?: number | undefined
  readonly unit?: "calls" | "images" | "pages" | "seconds" | undefined
  /** Usage is estimated, not taken from the provider's response. */
  readonly estimated: boolean
  readonly outcome: "ok" | "error"
  readonly latencyMs?: number | undefined
  /** The provider refused the call or it was never sent, so nothing is billed. */
  readonly unbilled?: true | undefined
}

/** The ledger a factory may record its calls in. Synchronous; never throws. */
export interface ProviderCallRecorder {
  record(call: ProviderCall): void
}

/**
 * What a factory receives: the deployment's environment variables (read-only) and the call ledger. Read your own
 * configuration from `env`, preferably from variables named `MIRABASE_<PLUGIN>_*`. The factory runs once when the engine
 * starts and may throw: the error stops startup and is reported as is.
 */
export type ProviderContext = {
  readonly env: Readonly<Record<string, string | undefined>>
  /**
   * An implementation that sends external requests may record one line per call with the provider's real usage;
   * otherwise the engine records an estimated line. The engine reserves quota before each call.
   */
  readonly recorder?: ProviderCallRecorder
}

export type ProviderFactory<T> = (context: ProviderContext) => T

export type PortRegistration<T> = { register(id: string, factory: ProviderFactory<T>): void }

/** Registers one MCP tool; see `McpToolPlugin`. */
export type McpToolRegistration = { register(tool: McpToolPlugin): void }

/** Registers one file parser under an id; see `FileParser`. */
export type FileParserRegistration = { register(id: string, parser: FileParser): void }

/** Registers processing hooks under an id; see `ProcessingHooks`. Hooks run in registration order. */
export type ProcessingHooksRegistration = { register(id: string, hooks: ProcessingHooks): void }

/** What `register(api)` receives. */
export type PluginRegistrationApi = {
  readonly embedding: PortRegistration<EmbeddingProvider>
  readonly rerank: PortRegistration<RerankProvider>
  readonly answer: PortRegistration<AnswerModelProvider>
  readonly distill: PortRegistration<DistillProvider>
  readonly classify: PortRegistration<ClassifyProvider>
  readonly ocr: PortRegistration<OcrProvider>
  readonly asr: PortRegistration<AsrProvider>
  readonly webSearch: PortRegistration<WebSearchPortProvider>
  readonly mcpTool: McpToolRegistration
  /**
   * File parsers: `api.parser.register("ics", { extensions: [".ics"], parse })` teaches the engine a file type. The
   * parser runs in the extraction worker, so it takes effect only for plugins loaded from a file
   * (`MIRABASE_PROVIDER_PLUGINS`).
   */
  readonly parser: FileParserRegistration
  /** Processing hooks: `api.hooks.register("redact", { beforeIngest, afterRetrieve })`. */
  readonly hooks: ProcessingHooksRegistration
}

/**
 * A plugin: the default export (or the export named `plugin`) of an ES module listed in `MIRABASE_PROVIDER_PLUGINS`.
 *
 * ```js
 * export default {
 *   name: "acme",
 *   register(api) {
 *     api.rerank.register("acme", ({ env }) => createAcmeReranker(env.ACME_RERANK_URL))
 *   },
 * }
 * ```
 *
 * A plugin runs inside the engine process with the engine's privileges. Load only code you wrote or reviewed. The
 * hosted service loads no plugins.
 */
export type MirabasePlugin = {
  /** Identifies the plugin in error messages; 1 to 64 characters. */
  readonly name: string
  register(api: PluginRegistrationApi): void
}

/** Earlier names of `PluginRegistrationApi` and `MirabasePlugin`, from before plugins could add MCP tools. */
export type ProviderRegistrationApi = PluginRegistrationApi
export type MirabaseProviderPlugin = MirabasePlugin
