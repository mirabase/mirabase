import type { Stats } from "node:fs"
import { stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { pathToFileURL } from "node:url"

import { hostedServiceVariablesOn } from "../../hosted-seam/service-env.js"
import { log } from "../../observability/logger.js"
import type { McpToolPlugin } from "@mirabase/plugin-api"
import { pluginMcpTools } from "./mcp-tools.js"
import {
  providerRegistries,
  type AnswerModelProvider,
  type AsrProvider,
  type ClassifyProvider,
  type DistillProvider,
  type EmbeddingProvider,
  type OcrProvider,
  type RerankProvider,
  type WebSearchPortProvider,
} from "./ports.js"
import { builtInFormatOf } from "../parsers.js"
import { fileParserRegistry, forgetLoadedPluginFiles, noteLoadedPluginFile, type FileParser } from "./file-parsers.js"
import { hookRegistry, type ProcessingHooks } from "./hooks.js"
import { ProviderRegistrationError, type ProviderFactory } from "./registry.js"

/**
 * Plugins: a self-hosted deployment lists ES modules in `MIRABASE_PROVIDER_PLUGINS` (absolute paths, comma-separated)
 * and the engine loads each once at startup. The default export of a module (or an export named `plugin`) is a
 * `MirabaseProviderPlugin`:
 *
 * ```js
 * export default {
 *   name: "acme-models",
 *   register(api) {
 *     api.rerank.register("acme", ({ env }) => createAcmeReranker(env.ACME_RERANK_URL))
 *   },
 * }
 * ```
 *
 * Then set `MIRABASE_RERANK=acme`. A plugin runs inside the engine process with the engine's privileges: it is not
 * confined to one tenant, it sees the text sent to it and any environment variable it reads. Load only code the
 * deployer wrote or reviewed.
 *
 * The hosted service loads no plugins, and that is enforced rather than promised: a process that is configured as the
 * multi-tenant hosted service (`hosted-seam/service-env.ts`) refuses to start when `MIRABASE_PROVIDER_PLUGINS` is set, before
 * any plugin file is read (`assertPluginsAllowed`).
 */
export type ProviderRegistrationApi = {
  readonly embedding: PortRegistration<EmbeddingProvider>
  readonly rerank: PortRegistration<RerankProvider>
  readonly answer: PortRegistration<AnswerModelProvider>
  readonly distill: PortRegistration<DistillProvider>
  readonly classify: PortRegistration<ClassifyProvider>
  readonly ocr: PortRegistration<OcrProvider>
  readonly asr: PortRegistration<AsrProvider>
  readonly webSearch: PortRegistration<WebSearchPortProvider>
  /** MCP tools listed on the developer API's `/mcp`; see `mcp-tools.ts`. */
  readonly mcpTool: McpToolRegistration
  /**
   * File parsers: `api.parser.register("ics", { extensions: [".ics"], parse })` teaches the engine a file type
   * (`file-parsers.ts`). The parser runs in the extraction worker, so it takes effect only for plugins loaded from a
   * file (`MIRABASE_PROVIDER_PLUGINS`).
   */
  readonly parser: { register(id: string, parser: FileParser): void }
  /** Processing hooks: `api.hooks.register("redact", { beforeIngest, afterRetrieve })` (`hooks.ts`). */
  readonly hooks: { register(id: string, hooks: ProcessingHooks): void }
}

export type McpToolRegistration = { register(tool: McpToolPlugin): void }

export type PortRegistration<T> = { register(id: string, factory: ProviderFactory<T>): void }

export type MirabaseProviderPlugin = {
  /** Identifies the plugin in error messages; 1 to 64 characters. */
  readonly name: string
  register(api: ProviderRegistrationApi): void
}

export const PROVIDER_PLUGINS_ENV = "MIRABASE_PROVIDER_PLUGINS"

/**
 * The hard switch: provider plugins and the hosted service exclude each other. Throws before any file is touched, so a
 * hosted task definition that picked the variable up by mistake fails its deployment instead of running the module.
 */
export function assertPluginsAllowed(env: Readonly<Record<string, string | undefined>>): void {
  if ((env[PROVIDER_PLUGINS_ENV]?.trim() ?? "") === "") return
  const hosted = hostedServiceVariablesOn(env)
  if (hosted.length === 0) return
  throw new ProviderRegistrationError(
    `${PROVIDER_PLUGINS_ENV} cannot be combined with ${hosted.join(", ")}: provider plugins run with the engine's `
      + "privileges across every tenant, so the hosted multi-tenant service does not load them",
  )
}

/** Each file is loaded once: the engine may be created several times in one process (tests, command line). */
const loaded = new Map<string, Promise<string>>()

/**
 * The registration object of one plugin and the function that ends its MCP tool registration. Tools are checked as a
 * set when the routes are mounted (token budget, schemas), so a tool added after `register(api)` returned would skip
 * that check and break the tool list at run time; `close` makes such a late call throw instead.
 */
function apiFor(origin: string): { readonly api: ProviderRegistrationApi; close(): void } {
  let open = true
  const port = <T>(registry: { register(id: string, factory: ProviderFactory<T>, origin: string): void }): PortRegistration<T> => ({
    register: (id, factory) => registry.register(id, factory, origin),
  })
  const api: ProviderRegistrationApi = Object.freeze({
    embedding: port(providerRegistries.embedding),
    rerank: port(providerRegistries.rerank),
    answer: port(providerRegistries.answer),
    distill: port(providerRegistries.distill),
    classify: port(providerRegistries.classify),
    ocr: port(providerRegistries.ocr),
    asr: port(providerRegistries.asr),
    webSearch: port(providerRegistries.web_search),
    mcpTool: {
      register: (tool) => {
        if (!open) throw new ProviderRegistrationError(`${origin}: MCP tools are registered inside register(api); it has already returned`)
        pluginMcpTools.register(tool, origin)
      },
    },
    parser: Object.freeze({
      register: (id: string, parser: FileParser) => {
        // Checked here and not in the registry: which formats are built in is the parsers' knowledge.
        for (const claim of [...(Array.isArray(parser?.extensions) ? parser.extensions : []), ...(Array.isArray(parser?.mediaTypes) ? parser.mediaTypes : [])]) {
          const builtIn = typeof claim === "string" ? builtInFormatOf(claim) : undefined
          if (builtIn !== undefined) {
            throw new ProviderRegistrationError(`${origin}: parser "${id}" cannot claim "${claim}": ${builtIn} is a built-in format, and built-in parsers are not replaceable`)
          }
        }
        fileParserRegistry.register(id, parser, origin)
      },
    }),
    hooks: Object.freeze({ register: (id: string, hooks: ProcessingHooks) => { hookRegistry.register(id, hooks, origin) } }),
  })
  return { api, close: () => { open = false } }
}

function isPlugin(value: unknown): value is MirabaseProviderPlugin {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as { readonly name?: unknown; readonly register?: unknown }
  return typeof candidate.name === "string" && candidate.name.length >= 1 && candidate.name.length <= 64
    && typeof candidate.register === "function"
}

/**
 * Registers a plugin object that is already in memory (tests, or deployments embedding the engine in their own
 * process).
 */
export function registerProviderPlugin(plugin: MirabaseProviderPlugin): void {
  if (!isPlugin(plugin)) throw new ProviderRegistrationError("a provider plugin needs a name (1 to 64 characters) and a register(api) function")
  const { api, close } = apiFor(plugin.name)
  try {
    plugin.register(api)
  } finally {
    close()
  }
}

async function pluginFile(path: string): Promise<Stats> {
  if (!isAbsolute(path)) throw new ProviderRegistrationError(`${PROVIDER_PLUGINS_ENV}: "${path}" must be an absolute path`)
  const info = await stat(path).catch(() => undefined)
  if (info === undefined || !info.isFile()) throw new ProviderRegistrationError(`${PROVIDER_PLUGINS_ENV}: "${path}" is not a file`)
  return info
}

async function loadOne(path: string, quiet = false): Promise<string> {
  const info = await pluginFile(path)
  // Anyone who can write the file can run code in the engine. Bind mounts often report loose modes, so this is a
  // warning and not a refusal.
  if ((info.mode & 0o022) !== 0) log.warn("providers.plugin_writable_by_others", { path, mode: (info.mode & 0o777).toString(8) })
  const module = (await import(pathToFileURL(path).href)) as { readonly default?: unknown; readonly plugin?: unknown }
  const plugin = isPlugin(module.default) ? module.default : module.plugin
  if (!isPlugin(plugin)) {
    throw new ProviderRegistrationError(
      `${PROVIDER_PLUGINS_ENV}: "${path}" must export a plugin object { name, register(api) } as its default export or as "plugin"`,
    )
  }
  registerProviderPlugin(plugin)
  noteLoadedPluginFile(path)
  if (!quiet) log.info("providers.plugin_loaded", { plugin: plugin.name, note: "runs with engine privileges across all tenants" })
  return plugin.name
}

function loadOnce(path: string, quiet: boolean): Promise<string> {
  let pending = loaded.get(path)
  if (pending === undefined) {
    pending = loadOne(path, quiet)
    loaded.set(path, pending)
    // Failures are not cached: the next start (a retry in the same process) reports the same error instead of
    // pretending the plugin is loaded.
    pending.catch(() => loaded.delete(path))
  }
  return pending
}

/**
 * Loads plugin files this process has already accepted, in another thread of it: the extraction worker calls this
 * with the list the main thread sent (`adapters/plugin-parser.ts`), because a worker thread has its own modules and so
 * its own, empty registries. No environment is read here; the hosted-service check ran where the list was made.
 */
export async function loadPluginFiles(paths: readonly string[]): Promise<void> {
  for (const path of paths) await loadOnce(path, true)
}

/** For tests only: forgets which files were loaded, so a test that cleared the registries can load a file again. */
export function forgetLoadedPluginsForTest(): void {
  loaded.clear()
  forgetLoadedPluginFiles()
}

function pluginPaths(env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const raw = env[PROVIDER_PLUGINS_ENV]?.trim() ?? ""
  if (raw === "") return []
  assertPluginsAllowed(env)
  return raw.split(",").map((path) => path.trim()).filter((path) => path !== "")
}

/** What `loadProviderPlugins` refuses before it runs a plugin: a path that is not absolute, or that names no file. */
export async function checkProviderPluginPaths(env: Readonly<Record<string, string | undefined>>): Promise<void> {
  for (const path of pluginPaths(env)) await pluginFile(path)
}

/**
 * Loads the plugins listed in `MIRABASE_PROVIDER_PLUGINS` and returns their names. Does nothing when unset. A
 * non-absolute path, a missing file, an invalid export or a conflicting name fails startup: a configured plugin that
 * silently does not load is much harder to debug.
 */
export async function loadProviderPlugins(env: Readonly<Record<string, string | undefined>>): Promise<readonly string[]> {
  const names: string[] = []
  for (const path of pluginPaths(env)) names.push(await loadOnce(path, false))
  return names
}
