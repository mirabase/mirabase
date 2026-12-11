import { MCP_PLUGIN_TOOL_LIMITS, mcpToolProblems, type McpToolPlugin } from "@mirabase/plugin-api"

import { ProviderRegistrationError } from "./registry.js"

/**
 * MCP tools registered by plugins (`api.mcpTool.register`). Like the provider tables, this one is per process and is
 * filled once at startup by `plugins.ts`; the developer API's `/mcp` merges it into its tool list
 * (`cloud-api/mcp/plugin-tools.ts`). It holds definitions only. A tool's `run` gets a function that forwards to the
 * public `/v2` API as the caller, and nothing from the engine, so this table gives a plugin no path around
 * authorization.
 *
 * Only the static rules are checked here (name, reserved prefixes, fields, count), with the same function the
 * `mirabase-plugin check` command runs. The token budget and the input schema are checked where the tools are merged,
 * because the tokenizer and the schema compiler belong there.
 */
export type RegisteredMcpTool = { readonly tool: McpToolPlugin; readonly origin: string }

class PluginMcpToolRegistry {
  readonly #entries = new Map<string, RegisteredMcpTool>()
  #version = 0

  /** `origin` is the name of the registering plugin, used to identify it in errors. */
  register(tool: McpToolPlugin, origin: string): void {
    const problems = mcpToolProblems(tool)
    const name = typeof (tool as { readonly name?: unknown } | null)?.name === "string" ? tool.name : "(unnamed)"
    if (problems.length > 0) throw new ProviderRegistrationError(`${origin}: MCP tool "${name}" is invalid: ${problems.join("; ")}`)
    const existing = this.#entries.get(tool.name)
    if (existing !== undefined) {
      throw new ProviderRegistrationError(`${origin}: MCP tool "${tool.name}" is already registered by ${existing.origin}`)
    }
    if (this.#entries.size >= MCP_PLUGIN_TOOL_LIMITS.maxTools) {
      throw new ProviderRegistrationError(`${origin}: MCP tool "${tool.name}" is one too many; a deployment lists at most ${String(MCP_PLUGIN_TOOL_LIMITS.maxTools)} plugin tools`)
    }
    this.#entries.set(tool.name, { tool: Object.freeze({ ...tool }), origin })
    this.#version += 1
  }

  list(): readonly RegisteredMcpTool[] {
    return [...this.#entries.values()]
  }

  /** Changes with every registration and every `clear`, so a consumer can cache what it derives from `list`. */
  get version(): number {
    return this.#version
  }

  /** For tests only: removes all registered tools. */
  clear(): void {
    this.#entries.clear()
    this.#version += 1
  }
}

export const pluginMcpTools = new PluginMcpToolRegistry()
