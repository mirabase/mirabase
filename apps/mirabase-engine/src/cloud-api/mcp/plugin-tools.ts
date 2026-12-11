import {
  MCP_PLUGIN_TOOL_LIMITS, MCP_TOOL_FORWARD_HEADERS, mcpToolListing,
  type McpToolContext, type McpToolError, type McpToolForwardRequest, type McpToolForwardResult, type McpToolPlugin,
} from "@mirabase/plugin-api"
import { z } from "zod"

import { CapabilitySchema } from "../../access/auth/model.js"
import { countContextTokens } from "../../adapters/context-tokenizer.js"
import { pluginMcpTools, type RegisteredMcpTool } from "../../adapters/registry/mcp-tools.js"
import { ProviderRegistrationError } from "../../adapters/registry/registry.js"
import { newId } from "../../ids.js"
import { currentContext } from "../../observability/context.js"
import { log } from "../../observability/logger.js"
import { developerToolFailure, developerToolSuccess, requestDeveloperResource } from "./developer-bridge.js"
import type { DeveloperMcpTool, DeveloperToolContext, ToolSpec } from "./developer-tools.js"
import { isNormalizedPath } from "./path-segment.js"
import { rpcError, type JsonRpcResponse } from "./protocol.js"

/**
 * MCP tools added by plugins (`api.mcpTool.register`, `adapters/registry/mcp-tools.ts`), turned into the same
 * `DeveloperMcpTool` the built-in tools are. `developer-tools.ts` merges them into the full tool list.
 *
 * What a plugin tool can do is bounded here, not by trust in its code:
 * - `run` receives `{ forward, signal }` and nothing else: no `Hono` app, no `AuthContext`, no request, no pool.
 * - `forward` sends one request to a path under `/v2/` through `requestDeveloperResource`, the bridge every built-in
 *   tool uses. The inner request authenticates as the caller of the tool (its key is verified again, or its OAuth
 *   connection's identity is handed over in process), so capabilities, key narrowing, Space access, rate limits,
 *   quotas and audit are those of the REST route. A plugin tool reaches exactly what its caller's key reaches.
 * - `forward` sets no identity header: only `content-type`, the idempotency key and the three conditional and
 *   preference headers of `MCP_TOOL_FORWARD_HEADERS`. Another key cannot be substituted.
 * - The caller needs the tool's `requiredCapability` to list or call it, checked by the protocol layer before `run`.
 * - One call forwards at most `MCP_PLUGIN_TOOL_LIMITS.maxForwardsPerCall` requests. Forwarded requests take the
 *   route's rate limits and quotas; they do not take a slot of the retrieval concurrency limit the built-in search
 *   tools hold (`withRetrievalSlot`), which is one reason for the cap.
 * - `behavior` is a hint for clients and is not enforced: what a tool may change is decided by the caller's key.
 *
 * A plugin still runs in the engine process (`adapters/registry/plugins.ts`), so this is the interface's contract and
 * not a sandbox; the hosted service loads no plugins at all.
 *
 * Plugin tools have their own token budget (`MCP_PLUGIN_TOOL_LIMITS`, counted with the tokenizer the built-in budget
 * uses), separate from the budgets `token-budget.test.ts` pins for the built-in list. They are not in
 * `DEVELOPER_MCP_TOOL_NAMES` or any of the lists the API description is generated from, so the published description
 * never names them. They are listed on the full list only, not on `/mcp/lean`.
 */

const FORWARD_METHODS: ReadonlySet<string> = new Set(["DELETE", "GET", "PATCH", "POST", "PUT"])
const FORWARD_HEADERS: ReadonlySet<string> = new Set(MCP_TOOL_FORWARD_HEADERS)
const PUBLIC_API_PREFIX = "/v2/"

/** Why a request cannot be forwarded, or `undefined`. Refusals are bugs of the plugin, so `forward` throws them. */
export function pluginForwardProblem(request: McpToolForwardRequest): string | undefined {
  if (typeof request !== "object" || request === null) return "needs a request object"
  if (!FORWARD_METHODS.has(request.method)) return "method must be DELETE, GET, PATCH, POST or PUT"
  if (typeof request.path !== "string" || !request.path.startsWith(PUBLIC_API_PREFIX)) return `path must start with ${PUBLIC_API_PREFIX}`
  if (!isNormalizedPath(request.path)) return "path must not contain dot segments or characters a URL parser rewrites"
  if (request.body !== undefined && typeof request.body !== "string") return "body must be a string (JSON.stringify a JSON body)"
  if (request.contentType !== undefined && (typeof request.contentType !== "string" || request.body === undefined)) return "contentType is a string and needs a body"
  if (request.idempotencyKey !== undefined && typeof request.idempotencyKey !== "string") return "idempotencyKey must be a string"
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (!FORWARD_HEADERS.has(name.toLowerCase())) return `header ${name} cannot be set; allowed: ${MCP_TOOL_FORWARD_HEADERS.join(", ")}`
    if (typeof value !== "string") return `header ${name} must be a string`
  }
  return undefined
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value
  for (const inner of Object.values(value)) deepFreeze(inner)
  return Object.freeze(value)
}

/** Error envelopes that came from `/v2`, as opposed to ones a plugin wrote: only these keep every field. */
const FORWARDED_ERRORS = new WeakSet<object>()

function forwardFor(context: DeveloperToolContext, tool: string): McpToolContext["forward"] {
  // One per call of the tool: a tool cannot turn one MCP request into an unbounded number of `/v2` requests.
  let forwarded = 0
  return async (request): Promise<McpToolForwardResult> => {
    const problem = pluginForwardProblem(request)
    if (problem !== undefined) throw new TypeError(`${tool}: forward ${problem}`)
    forwarded += 1
    if (forwarded > MCP_PLUGIN_TOOL_LIMITS.maxForwardsPerCall) {
      throw new TypeError(`${tool}: one call forwards at most ${String(MCP_PLUGIN_TOOL_LIMITS.maxForwardsPerCall)} requests`)
    }
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(request.headers ?? {})) headers[name.toLowerCase()] = value
    if (request.contentType !== undefined) headers["content-type"] = request.contentType
    const result = await requestDeveloperResource(context, {
      method: request.method, path: request.path, headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
    })
    if (result.ok) return { ok: true, body: result.body }
    if (result.error !== undefined) {
      // A frozen copy: the plugin cannot change an envelope that is then passed on as the route's own.
      const error: McpToolError = deepFreeze(structuredClone(result.error))
      FORWARDED_ERRORS.add(error)
      return { ok: false, status: result.status ?? error.status, error }
    }
    // No envelope: the route failed without one, or the request never reached it.
    const error: McpToolError = {
      code: "internal_error", status: 500, message: "Internal error", retryable: false,
      request_id: currentContext()?.request_id ?? newId("req"),
    }
    return { ok: false, status: result.status ?? 500, error }
  }
}

function internalError(context: DeveloperToolContext): JsonRpcResponse {
  return rpcError(context.id, { code: -32_603, message: "Internal error" })
}

/** The fields of an envelope a plugin wrote itself. Anything else (remediation, scope) is the engine's to state. */
function writtenError(error: McpToolError): Readonly<Record<string, unknown>> {
  return {
    code: error.code, status: error.status, message: error.message, retryable: error.retryable,
    ...(typeof error.field === "string" ? { field: error.field } : {}),
  }
}

function resultResponse(context: DeveloperToolContext, entry: RegisteredMcpTool, result: unknown): JsonRpcResponse {
  const fail = (reason: string): JsonRpcResponse => {
    log.warn("mcp.plugin_tool_bad_result", { tool: entry.tool.name, plugin: entry.origin, reason })
    return internalError(context)
  }
  if (typeof result !== "object" || result === null) return fail("run must return { ok: true, body } or { ok: false, error }")
  const outcome = result as { readonly ok?: unknown; readonly body?: unknown; readonly error?: unknown }
  if (outcome.ok === true) {
    if (outcome.body === undefined) return fail("a successful result needs a body")
    try {
      return developerToolSuccess(context.id, outcome.body)
    } catch {
      return fail("body is not JSON")
    }
  }
  if (outcome.ok !== false || typeof outcome.error !== "object" || outcome.error === null) return fail("run must return { ok: true, body } or { ok: false, error }")
  const response = developerToolFailure(context.id, FORWARDED_ERRORS.has(outcome.error) ? outcome.error : writtenError(outcome.error as McpToolError))
  return response ?? fail("error is not an envelope { code, status (400 to 599), message, retryable }")
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function specFor(entry: RegisteredMcpTool): ToolSpec<z.ZodType, string> {
  const { tool, origin } = entry
  let input: z.ZodType
  try {
    input = z.fromJSONSchema(tool.inputSchema)
  } catch (error) {
    throw new ProviderRegistrationError(`${origin}: MCP tool "${tool.name}" has an input schema that cannot be compiled: ${error instanceof Error ? error.message : String(error)}`)
  }
  return {
    name: tool.name, title: tool.title, description: tool.description, lane: tool.lane, behavior: tool.behavior,
    // `mcpToolProblems` accepted the name at registration; parsing keeps the type honest if the two lists ever differ.
    requiredCapability: CapabilitySchema.parse(tool.requiredCapability),
    input,
    ...(tool.outputSchema === undefined ? {} : { output: tool.outputSchema }),
    run: async (context, parsed) => {
      if (!isRecord(parsed)) return internalError(context)
      let result: unknown
      try {
        result = await tool.run(Object.freeze({ forward: forwardFor(context, tool.name), signal: context.source.signal }), parsed)
      } catch (error) {
        // A plugin's failure is not the client's: the message stays in the log.
        log.warn("mcp.plugin_tool_failed", { tool: tool.name, plugin: origin, error: error instanceof Error ? error.message : String(error) })
        return internalError(context)
      }
      return resultResponse(context, entry, result)
    },
  }
}

/**
 * Tokens of a tool's entry in `tools/list`, counted the way `token-budget.test.ts` counts the built-in list: the entry
 * of the newest protocol, with `outputSchema` when the tool declares one.
 */
export function pluginToolTokens(tool: McpToolPlugin): number {
  return countContextTokens(JSON.stringify(mcpToolListing(tool)))
}

function assertWithinBudget(entries: readonly RegisteredMcpTool[]): void {
  let total = 0
  for (const { tool, origin } of entries) {
    const tokens = pluginToolTokens(tool)
    if (tokens > MCP_PLUGIN_TOOL_LIMITS.maxTokensPerTool) {
      throw new ProviderRegistrationError(
        `${origin}: MCP tool "${tool.name}" takes ${String(tokens)} tokens in the tool list; one plugin tool has ${String(MCP_PLUGIN_TOOL_LIMITS.maxTokensPerTool)}. Shorten its description, input schema or output schema`,
      )
    }
    total += tokens
  }
  if (total > MCP_PLUGIN_TOOL_LIMITS.maxTokensTotal) {
    throw new ProviderRegistrationError(
      `plugin MCP tools take ${String(total)} tokens in the tool list; all plugin tools together have ${String(MCP_PLUGIN_TOOL_LIMITS.maxTokensTotal)} (${entries.map(({ tool }) => tool.name).join(", ")})`,
    )
  }
}

type ToolBuilder = (spec: ToolSpec<z.ZodType, string>) => DeveloperMcpTool<string>

/** `build` regenerates a JSON Schema from the compiled one; a construct it cannot express fails here too, by name. */
function compile(entry: RegisteredMcpTool, build: ToolBuilder): DeveloperMcpTool<string> {
  try {
    return build(specFor(entry))
  } catch (error) {
    if (error instanceof ProviderRegistrationError) throw error
    throw new ProviderRegistrationError(`${entry.origin}: MCP tool "${entry.tool.name}" cannot be listed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

let built: { readonly version: number; readonly tools: readonly DeveloperMcpTool<string>[] } | undefined

/**
 * The registered plugin tools as developer tools, built once per state of the table. Throws
 * `ProviderRegistrationError` when a tool's schema does not compile or the token budget is exceeded;
 * `registerDeveloperMcpRoutes` calls this at startup so that such a plugin stops the deployment instead of failing on
 * the first tool listing. `build` is `developerTool`, passed in because that module imports this one.
 */
export function pluginDeveloperMcpTools(build: ToolBuilder): readonly DeveloperMcpTool<string>[] {
  const version = pluginMcpTools.version
  if (built?.version === version) return built.tools
  const entries = pluginMcpTools.list()
  assertWithinBudget(entries)
  // The listing shows the plugin's schema as written. `developerTool` would list the schema regenerated from zod, which
  // can differ in detail from what the author wrote and counted.
  const tools = entries.map((entry) => ({ ...compile(entry, build), inputSchema: entry.tool.inputSchema }))
  built = { version, tools }
  return tools
}
