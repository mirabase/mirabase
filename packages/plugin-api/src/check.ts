import { isAbsolute, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import {
  checkAfterRetrieveHook,
  checkAnswerProvider,
  checkBeforeIngestHook,
  checkEmbeddingProvider,
  checkJsonChatProvider,
  checkRerankProvider,
  checkWebSearchProvider,
  type ConformanceCheck,
  type ConformanceReport,
} from "./conformance.js"
import { estimateMcpToolTokens, MCP_PLUGIN_TOOL_LIMITS, mcpToolProblems, type McpToolPlugin } from "./mcp-tool.js"
import {
  fileParserProblems,
  HOOK_POINTS,
  processingHooksProblems,
  type FileParser,
  type HookPoint,
  type ProcessingHooks,
} from "./parser-hooks.js"
import {
  BUILT_IN_PROVIDER_IDS,
  PROVIDER_ID_PATTERN,
  type MirabasePlugin,
  type PluginRegistrationApi,
  type PortRegistration,
  type ProviderContext,
  type ProviderFactory,
  type ProviderPort,
} from "./plugin.js"
import type {
  AnswerModelProvider,
  ClassifyProvider,
  DistillProvider,
  EmbeddingProvider,
  RerankProvider,
  WebSearchPortProvider,
} from "./ports.js"

/**
 * Checks a plugin without an engine: the shape of the export, every registration it makes (the rules the engine applies
 * at startup) and, when asked, the conformance kit against the providers its factories return and the hooks it
 * registers. What only the engine can check: whether a parser claims a built-in file format, and parser output (that
 * needs a sample file: call `checkFileParser` with one).
 */
export type PluginCheckOptions = {
  /** Environment handed to the factories when `conformance` is on. Defaults to none. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /**
   * Also creates each provider and runs the conformance kit on it. This calls the provider, so a plugin that reaches a
   * paid service spends money: point it at a local server or a stub.
   */
  readonly conformance?: boolean
  /** Whether rerank providers return scores (the conformance kit's `scored`). Defaults to true. */
  readonly rerankScored?: boolean
}

export type PluginCheckReport = {
  readonly plugin: string
  readonly ok: boolean
  readonly providers: readonly { readonly port: ProviderPort; readonly id: string }[]
  readonly mcpTools: readonly { readonly name: string; readonly estimatedTokens: number }[]
  readonly parsers: readonly { readonly id: string; readonly extensions: readonly string[]; readonly mediaTypes: readonly string[] }[]
  readonly hooks: readonly { readonly id: string; readonly points: readonly HookPoint[] }[]
  /** Checks of the export and its registrations. */
  readonly checks: readonly ConformanceCheck[]
  /** One report per provider and per hook point, only with `conformance`. */
  readonly conformance: readonly ConformanceReport[]
}

type Registered =
  | { readonly port: "embedding"; readonly id: string; readonly factory: ProviderFactory<EmbeddingProvider> }
  | { readonly port: "rerank"; readonly id: string; readonly factory: ProviderFactory<RerankProvider> }
  | { readonly port: "answer"; readonly id: string; readonly factory: ProviderFactory<AnswerModelProvider> }
  | { readonly port: "distill"; readonly id: string; readonly factory: ProviderFactory<DistillProvider> }
  | { readonly port: "classify"; readonly id: string; readonly factory: ProviderFactory<ClassifyProvider> }
  | { readonly port: "web_search"; readonly id: string; readonly factory: ProviderFactory<WebSearchPortProvider> }
  | { readonly port: "ocr" | "asr"; readonly id: string; readonly factory: ProviderFactory<unknown> }

export function isPlugin(value: unknown): value is MirabasePlugin {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as { readonly name?: unknown; readonly register?: unknown }
  return typeof candidate.name === "string" && candidate.name.length >= 1 && candidate.name.length <= 64
    && typeof candidate.register === "function"
}

/** Imports a plugin file and returns its default export, or the export named `plugin`. */
export async function loadPluginModule(path: string): Promise<unknown> {
  const absolute = isAbsolute(path) ? path : resolve(path)
  const module = (await import(pathToFileURL(absolute).href)) as { readonly default?: unknown; readonly plugin?: unknown }
  return isPlugin(module.default) ? module.default : module.plugin
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

async function conform(entry: Registered, context: ProviderContext, options: PluginCheckOptions): Promise<ConformanceReport> {
  const label = `${entry.port}:${entry.id}`
  try {
    switch (entry.port) {
      case "embedding": return await checkEmbeddingProvider(entry.factory(context))
      case "rerank": return await checkRerankProvider(entry.factory(context), { scored: options.rerankScored ?? true })
      case "answer": return await checkAnswerProvider(entry.factory(context), label)
      case "distill": return await checkJsonChatProvider(entry.factory(context), label)
      case "classify": return await checkJsonChatProvider(entry.factory(context), label)
      case "web_search": return await checkWebSearchProvider(entry.factory(context), label)
      default: {
        entry.factory(context)
        return {
          port: entry.port, provider: label, ok: true,
          checks: [{ name: "factory returns", ok: true, detail: `not run: ${entry.port} needs a sample file; call check${entry.port === "ocr" ? "Ocr" : "Asr"}Provider with one` }],
        }
      }
    }
  } catch (error) {
    return { port: entry.port, provider: label, ok: false, checks: [{ name: "factory", ok: false, detail: describe(error) }] }
  }
}

export async function checkPlugin(value: unknown, options: PluginCheckOptions = {}): Promise<PluginCheckReport> {
  const checks: ConformanceCheck[] = []
  const record = (name: string, ok: boolean, detail?: string): void => {
    checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) })
  }
  if (!isPlugin(value)) {
    record("export", false, "the default export (or the export named plugin) must be { name, register(api) } with a name of 1 to 64 characters")
    return { plugin: "(unknown)", ok: false, providers: [], mcpTools: [], parsers: [], hooks: [], checks, conformance: [] }
  }
  record("export: has a name and register(api)", true)

  const registered: Registered[] = []
  const tools: McpToolPlugin[] = []
  const parsers: { readonly id: string; readonly parser: FileParser }[] = []
  const hookSets: { readonly id: string; readonly hooks: ProcessingHooks }[] = []
  const pluginId = (kind: string, id: unknown, taken: readonly { readonly id: string }[]): string | undefined => {
    const label = `${kind} "${String(id)}"`
    if (typeof id !== "string" || !PROVIDER_ID_PATTERN.test(id)) return void record(`${label}: id`, false, "use 1 to 64 of a-z, 0-9, '-', '_', starting with a letter")
    if (taken.some((entry) => entry.id === id)) return void record(`${label}: id`, false, "registered twice")
    return label
  }
  const port = <T>(name: ProviderPort, add: (id: string, factory: ProviderFactory<T>) => void): PortRegistration<T> => ({
    register(id, factory) {
      const label = `${name} "${String(id)}"`
      if (typeof id !== "string" || !PROVIDER_ID_PATTERN.test(id)) return record(`${label}: id`, false, "use 1 to 64 of a-z, 0-9, '-', '_', starting with a letter")
      if (BUILT_IN_PROVIDER_IDS[name].includes(id)) return record(`${label}: id`, false, "this id is built in and cannot be replaced")
      if (registered.some((entry) => entry.port === name && entry.id === id)) return record(`${label}: id`, false, "registered twice")
      if (typeof factory !== "function") return record(`${label}: factory`, false, "needs a factory function")
      add(id, factory)
      record(`${label}: registered`, true)
    },
  })
  const api: PluginRegistrationApi = Object.freeze({
    embedding: port<EmbeddingProvider>("embedding", (id, factory) => registered.push({ port: "embedding", id, factory })),
    rerank: port<RerankProvider>("rerank", (id, factory) => registered.push({ port: "rerank", id, factory })),
    answer: port<AnswerModelProvider>("answer", (id, factory) => registered.push({ port: "answer", id, factory })),
    distill: port<DistillProvider>("distill", (id, factory) => registered.push({ port: "distill", id, factory })),
    classify: port<ClassifyProvider>("classify", (id, factory) => registered.push({ port: "classify", id, factory })),
    ocr: port<unknown>("ocr", (id, factory) => registered.push({ port: "ocr", id, factory })),
    asr: port<unknown>("asr", (id, factory) => registered.push({ port: "asr", id, factory })),
    webSearch: port<WebSearchPortProvider>("web_search", (id, factory) => registered.push({ port: "web_search", id, factory })),
    mcpTool: {
      register(tool) {
        const name = typeof (tool as { readonly name?: unknown } | null)?.name === "string" ? tool.name : "(unnamed)"
        const problems = mcpToolProblems(tool)
        if (problems.length > 0) return record(`MCP tool "${name}"`, false, problems.join("; "))
        if (tools.some((existing) => existing.name === name)) return record(`MCP tool "${name}"`, false, "registered twice")
        tools.push(tool)
        record(`MCP tool "${name}": registered`, true, `about ${String(estimateMcpToolTokens(tool))} tokens per tool listing`)
      },
    },
    parser: {
      register(id, parser) {
        const label = pluginId("parser", id, parsers)
        if (label === undefined) return
        const problems = fileParserProblems(parser)
        if (problems.length > 0) return record(label, false, problems.join("; "))
        const claims = [...(parser.extensions ?? []), ...(parser.mediaTypes ?? [])]
        for (const claim of claims) {
          const other = parsers.find((entry) => [...(entry.parser.extensions ?? []), ...(entry.parser.mediaTypes ?? [])].includes(claim))
          if (other !== undefined) return record(label, false, `"${claim}" is already claimed by parser "${other.id}"`)
        }
        parsers.push({ id, parser })
        record(`${label}: registered`, true, `claims ${claims.join(", ")}; the engine also refuses built-in formats (.pdf, .docx, .md, text/html and the rest), which this check does not know`)
      },
    },
    hooks: {
      register(id, hooks) {
        const label = pluginId("hooks", id, hookSets)
        if (label === undefined) return
        const problems = processingHooksProblems(hooks)
        if (problems.length > 0) return record(label, false, problems.join("; "))
        hookSets.push({ id, hooks })
        record(`${label}: registered`, true, HOOK_POINTS.filter((point) => hooks[point] !== undefined).join(", "))
      },
    },
  })

  try {
    value.register(api)
  } catch (error) {
    record("register(api)", false, describe(error))
  }
  if (registered.length + tools.length + parsers.length + hookSets.length === 0 && checks.every((check) => check.ok)) {
    record("register(api)", false, "registers nothing: call api.<port>.register(id, factory), api.mcpTool.register(tool), api.parser.register(id, parser) or api.hooks.register(id, hooks)")
  }
  const mcpTools = tools.map((tool) => ({ name: tool.name, estimatedTokens: estimateMcpToolTokens(tool) }))
  if (tools.length > MCP_PLUGIN_TOOL_LIMITS.maxTools) {
    record("MCP tools: count", false, `${String(tools.length)} tools; a deployment lists at most ${String(MCP_PLUGIN_TOOL_LIMITS.maxTools)} plugin tools`)
  }
  const total = mcpTools.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
  if (total > MCP_PLUGIN_TOOL_LIMITS.maxTokensTotal) {
    record("MCP tools: size", false, `about ${String(total)} tokens together; the budget of all plugin tools is ${String(MCP_PLUGIN_TOOL_LIMITS.maxTokensTotal)}`)
  }

  const conformance: ConformanceReport[] = []
  if (options.conformance === true && checks.every((check) => check.ok)) {
    const context: ProviderContext = { env: Object.freeze({ ...options.env }) }
    for (const entry of registered) conformance.push(await conform(entry, context, options))
    for (const { id } of parsers) {
      conformance.push({
        port: "parser", provider: `parser:${id}`, ok: true,
        checks: [{ name: "registered", ok: true, detail: "output not run: a parser needs a sample file; call checkFileParser with one" }],
      })
    }
    for (const { id, hooks } of hookSets) {
      if (hooks.beforeIngest !== undefined) conformance.push(await checkBeforeIngestHook(id, hooks))
      if (hooks.afterRetrieve !== undefined) conformance.push(await checkAfterRetrieveHook(id, hooks))
    }
  }
  return {
    plugin: value.name,
    ok: checks.every((check) => check.ok) && conformance.every((report) => report.ok),
    providers: registered.map(({ port: name, id }) => ({ port: name, id })),
    mcpTools,
    parsers: parsers.map(({ id, parser }) => ({ id, extensions: [...(parser.extensions ?? [])], mediaTypes: [...(parser.mediaTypes ?? [])] })),
    hooks: hookSets.map(({ id, hooks }) => ({ id, points: HOOK_POINTS.filter((point) => hooks[point] !== undefined) })),
    checks, conformance,
  }
}

/** The report as lines of text, one per check. */
export function formatPluginCheckReport(report: PluginCheckReport): string {
  const line = (check: ConformanceCheck): string => `  ${check.ok ? "ok  " : "FAIL"} ${check.name}${check.detail === undefined ? "" : ` (${check.detail})`}`
  return [
    `plugin ${report.plugin}: ${report.ok ? "ok" : "failed"}`,
    ...report.checks.map(line),
    ...report.conformance.flatMap((entry) => [`conformance ${entry.port} ${entry.provider}: ${entry.ok ? "ok" : "failed"}`, ...entry.checks.map(line)]),
  ].join("\n")
}
