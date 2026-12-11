import { fileURLToPath } from "node:url"

import { MCP_PLUGIN_TOOL_LIMITS, mcpToolProblems, type McpToolPlugin } from "@mirabase/plugin-api"
import { afterEach, describe, expect, test } from "vitest"

import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../../access/auth/model.js"
import { countContextTokensUncached } from "../../adapters/context-tokenizer.js"
import { pluginMcpTools } from "../../adapters/registry/mcp-tools.js"
import { assertPluginsAllowed, loadProviderPlugins, registerProviderPlugin } from "../../adapters/registry/plugins.js"
import { providerRegistries } from "../../adapters/registry/ports.js"
import { ProviderRegistrationError } from "../../adapters/registry/registry.js"
import {
  availableDeveloperMcpTools, DEVELOPER_MCP_TOOL_NAMES, DEVELOPER_MCP_TOOLS, developerMcpTool, developerToolCatalog, pluginTools,
} from "./developer-tools.js"
import { availableLeanMcpTools } from "./lean-tools.js"
import { pluginForwardProblem, pluginToolTokens } from "./plugin-tools.js"

// The rules of plugin MCP tools that need no database: what can be registered, the separate token budget, where the
// tools are listed, and what `forward` refuses. The permission tests through real routes and keys are in
// `developer-api/mcp-plugin-tools.test.ts`.

const EXAMPLE = fileURLToPath(new URL("../../adapters/fixtures/example-mcp-tool-plugin.mjs", import.meta.url))
const AGENT: AuthContext = {
  principal_id: PrincipalIdSchema.parse("prn_plugin"), tenant_id: TenantIdSchema.parse("ten_plugin"), roles: ["agent"], entitlements: [],
  capabilities: ["knowledge:read", "knowledge:answer", "knowledge:write", "knowledge:manage", "memory:candidate", "memory:confirm"],
  api_key: { key_id: "key_plugin" },
}
const LANES = { servesReads: true, servesWrites: true }
const LATEST = "2025-11-25"
const FEATURES = { memoryDreaming: false }

function tool(name: string, overrides: Partial<McpToolPlugin> = {}): McpToolPlugin {
  return {
    name, title: "Echo", description: "Returns its argument.", behavior: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
    requiredCapability: "knowledge:read", lane: "read",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
    run: async (_context, input) => ({ ok: true, body: input }),
    ...overrides,
  }
}

function register(...tools: readonly McpToolPlugin[]): void {
  registerProviderPlugin({ name: "unit", register: (api) => { for (const each of tools) api.mcpTool.register(each) } })
}

function names(list: readonly { readonly name: string }[]): readonly string[] {
  return list.map((each) => each.name)
}

afterEach(() => {
  pluginMcpTools.clear()
  for (const registry of Object.values(providerRegistries)) registry.clear()
})

describe("plugin MCP tools: the example plugin", () => {
  test("loads from its file through MIRABASE_PROVIDER_PLUGINS, passes the static checks and fits the budget", async () => {
    expect(await loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: EXAMPLE })).toEqual(["example-mcp-tools"])
    const registered = pluginMcpTools.list()
    expect(names(registered.map((entry) => entry.tool))).toEqual(["example.entries.recent", "example.notes.add"])
    for (const { tool: each, origin } of registered) {
      expect(origin).toBe("example-mcp-tools")
      expect(mcpToolProblems(each)).toEqual([])
      expect(pluginToolTokens(each)).toBeLessThanOrEqual(MCP_PLUGIN_TOOL_LIMITS.maxTokensPerTool)
    }
    expect(names(pluginTools())).toEqual(["example.entries.recent", "example.notes.add"])
  })

  test("the hosted service loads no plugins, so it lists no plugin tools", () => {
    expect(() => assertPluginsAllowed({ MIRABASE_PROVIDER_PLUGINS: EXAMPLE, MIRABASE_CONSOLE_ORIGIN: "https://console.example" })).toThrow()
  })
})

describe("plugin MCP tools: registration", () => {
  test("no plugin, no change: the list and the lookup are the built-in ones", () => {
    const before = JSON.stringify(availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST))
    register(tool("acme.echo"))
    pluginMcpTools.clear()
    expect(pluginTools()).toEqual([])
    expect(JSON.stringify(availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST))).toBe(before)
    expect(developerMcpTool("acme.echo", LANES)).toBeUndefined()
  })

  test.each([
    ["mira.files.read", /reserved/u],
    ["mirabase.echo", /reserved/u],
    ["echo", /prefix/u],
    ["Acme.Echo", /prefix/u],
    ["acme..echo", /prefix/u],
  ])("the name %s is refused", (name, message) => {
    expect(() => register(tool(name))).toThrow(ProviderRegistrationError)
    expect(() => register(tool(name))).toThrow(message)
    expect(pluginMcpTools.list()).toEqual([])
  })

  test("a duplicate name, a missing field and a seventeenth tool are refused with the plugin's name", () => {
    register(tool("acme.echo"))
    expect(() => register(tool("acme.echo"))).toThrow(/unit: MCP tool "acme\.echo" is already registered by unit/u)
    expect(() => register(tool("acme.other", { requiredCapability: "admin" as McpToolPlugin["requiredCapability"] }))).toThrow(/requiredCapability/u)
    expect(() => register(tool("acme.writes", { behavior: { readOnly: false, destructive: false, idempotent: false, openWorld: false } }))).toThrow(/lane write/u)
    expect(() => register(tool("acme.long", { description: "x".repeat(301) }))).toThrow(/description/u)
    for (let index = 1; index < MCP_PLUGIN_TOOL_LIMITS.maxTools; index += 1) register(tool(`acme.echo_${String(index)}`))
    expect(() => register(tool("acme.one_too_many"))).toThrow(/at most 16/u)
  })

  test("a tool registered after register(api) returned is refused, so the startup check cannot be skipped", () => {
    let kept: Parameters<Parameters<typeof registerProviderPlugin>[0]["register"]>[0] | undefined
    registerProviderPlugin({ name: "late", register: (api) => { kept = api; api.mcpTool.register(tool("acme.echo")) } })
    expect(() => kept?.mcpTool.register(tool("acme.later"))).toThrow(/late: MCP tools are registered inside register\(api\); it has already returned/u)
    expect(pluginMcpTools.list().map(({ tool: each }) => each.name)).toEqual(["acme.echo"])
  })

  test("an input schema that cannot be compiled stops startup where the tools are merged", () => {
    register(tool("acme.bad_schema", { inputSchema: { type: "object", properties: { text: { $ref: "#/$defs/missing" } } } }))
    expect(() => pluginTools()).toThrow(ProviderRegistrationError)
    expect(() => pluginTools()).toThrow(/acme\.bad_schema/u)
  })
})

describe("plugin MCP tools: their own token budget", () => {
  const wordy = (name: string, properties: number): McpToolPlugin => tool(name, {
    description: "Looks up one order of the shop by its number and returns its lines, totals and shipping state. ".repeat(3).trim(),
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: properties }, (_unused, index) => [
        `field_${String(index)}`, { type: "string", description: "A value the shop needs to find the order in question." },
      ])),
    },
  })

  test("one tool over 500 tokens is refused by name", () => {
    register(wordy("acme.orders.get", 20))
    expect(pluginToolTokens(pluginMcpTools.list()[0]!.tool)).toBeGreaterThan(MCP_PLUGIN_TOOL_LIMITS.maxTokensPerTool)
    expect(() => pluginTools()).toThrow(/unit: MCP tool "acme\.orders\.get" takes \d+ tokens in the tool list; one plugin tool has 500/u)
  })

  test("the output schema counts: a small input schema with a large output schema is refused", () => {
    const fields = Object.fromEntries(Array.from({ length: 26 }, (_unused, index) => [
      `field_${String(index)}`, { type: "string", description: "A value of the order the shop returns to the caller." },
    ]))
    const large = tool("acme.orders.shape", { outputSchema: { type: "object", properties: fields, required: [] } })
    expect(pluginToolTokens(tool("acme.orders.shape"))).toBeLessThan(100)
    expect(pluginToolTokens(large)).toBeGreaterThan(MCP_PLUGIN_TOOL_LIMITS.maxTokensPerTool)
    register(large)
    expect(() => pluginTools()).toThrow(/unit: MCP tool "acme\.orders\.shape" takes \d+ tokens in the tool list; one plugin tool has 500/u)
  })

  test("what is counted is what the newest protocol lists", () => {
    const shaped = tool("acme.echo", { outputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } })
    register(shaped)
    const listed = availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST).at(-1)
    expect(listed).toHaveProperty("outputSchema")
    expect(countContextTokensUncached(JSON.stringify(listed))).toBe(pluginToolTokens(shaped))
  })

  test("all plugin tools together over 2,500 tokens are refused", () => {
    register(...Array.from({ length: 8 }, (_unused, index) => wordy(`acme.orders.get_${String(index)}`, 14)))
    for (const { tool: each } of pluginMcpTools.list()) expect(pluginToolTokens(each)).toBeLessThanOrEqual(MCP_PLUGIN_TOOL_LIMITS.maxTokensPerTool)
    expect(() => pluginTools()).toThrow(/plugin MCP tools take \d+ tokens in the tool list; all plugin tools together have 2500/u)
  })

  test("plugin tools add to the list only what the plugin budget allows, and nothing to the built-in budget", () => {
    const builtIn = availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST)
    register(tool("acme.echo"), tool("acme.save", { lane: "write", requiredCapability: "knowledge:write", behavior: { readOnly: false, destructive: false, idempotent: false, openWorld: false } }))
    const merged = availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST)
    expect(JSON.stringify(merged.slice(0, builtIn.length))).toBe(JSON.stringify(builtIn))
    expect(names(merged.slice(builtIn.length))).toEqual(["acme.echo", "acme.save"])
    const added = countContextTokensUncached(JSON.stringify(merged)) - countContextTokensUncached(JSON.stringify(builtIn))
    expect(added).toBeLessThanOrEqual(MCP_PLUGIN_TOOL_LIMITS.maxTokensTotal)
  })
})

describe("plugin MCP tools: where they are listed", () => {
  const reader: AuthContext = { ...AGENT, capabilities: ["knowledge:read"] }

  test("after the built-in tools, for any toolset selection, by capability and lane; never on the lean list or in the generated names", () => {
    register(tool("acme.echo"), tool("acme.save", { lane: "write", requiredCapability: "knowledge:write", behavior: { readOnly: false, destructive: false, idempotent: false, openWorld: false } }))
    expect(names(availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST, ["core"])).slice(-2)).toEqual(["acme.echo", "acme.save"])
    expect(names(availableDeveloperMcpTools(reader, LANES, FEATURES, LATEST)).filter((name) => name.startsWith("acme."))).toEqual(["acme.echo"])
    expect(names(availableDeveloperMcpTools(AGENT, { servesReads: true, servesWrites: false }, FEATURES, LATEST)).filter((name) => name.startsWith("acme."))).toEqual(["acme.echo"])
    expect(developerMcpTool("acme.save", { servesReads: true, servesWrites: false })).toBeUndefined()
    expect(developerMcpTool("acme.save", LANES)?.requiredCapability).toBe("knowledge:write")
    expect(developerToolCatalog(FEATURES).definition("acme.echo", LANES)).toMatchObject({ name: "acme.echo", requiredCapability: "knowledge:read" })
    expect(names(availableLeanMcpTools(AGENT, LANES, LATEST)).filter((name) => name.startsWith("acme."))).toEqual([])
    expect((DEVELOPER_MCP_TOOL_NAMES as readonly string[]).filter((name) => name.startsWith("acme."))).toEqual([])
    expect(names(DEVELOPER_MCP_TOOLS).filter((name) => name.startsWith("acme."))).toEqual([])
  })

  test("the listing carries the schema the plugin wrote", () => {
    const schema = { type: "object", properties: { text: { type: "string", description: "What to echo." } }, required: ["text"], additionalProperties: false } as const
    register(tool("acme.echo", { inputSchema: schema }))
    expect(availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST).at(-1)?.inputSchema).toEqual(schema)
  })
})

describe("plugin MCP tools: what forward refuses", () => {
  test.each([
    [{ method: "GET", path: "/v2/entries?limit=5" }, undefined],
    [{ method: "PUT", path: "/v2/spaces/default/files?path=%2Fa.md", body: "x", contentType: "text/markdown", headers: { "If-None-Match": "*" } }, undefined],
    [{ method: "POST", path: "/v2/retrieval/search", body: "{}", idempotencyKey: "k", headers: { prefer: "wait=5" } }, undefined],
    [{ method: "GET", path: "/v3/entries" }, /start with \/v2\//u],
    [{ method: "GET", path: "/v20/entries" }, /start with \/v2\//u],
    [{ method: "GET", path: "/internal/v1/tenants" }, /start with \/v2\//u],
    [{ method: "GET", path: "/mcp" }, /start with \/v2\//u],
    [{ method: "GET", path: "/v2" }, /start with \/v2\//u],
    [{ method: "GET", path: "https://example.com/v2/entries" }, /start with \/v2\//u],
    [{ method: "GET", path: "//example.com/v2/entries" }, /start with \/v2\//u],
    [{ method: "GET", path: "/v2/../internal/v1/tenants" }, /dot segments/u],
    [{ method: "GET", path: "/v2/%2e%2e/internal/v1/tenants" }, /dot segments/u],
    [{ method: "GET", path: "/v2/entries/./x" }, /dot segments/u],
    [{ method: "GET", path: "/v2/a\\..\\internal" }, /dot segments/u],
    [{ method: "TRACE", path: "/v2/entries" }, /method/u],
    [{ method: "GET", path: "/v2/entries", headers: { authorization: "Bearer other" } }, /header authorization cannot be set/u],
    [{ method: "GET", path: "/v2/entries", headers: { Cookie: "mb_console=x" } }, /header Cookie cannot be set/u],
    [{ method: "GET", path: "/v2/entries", headers: { "x-mirabase-client": "x" } }, /cannot be set/u],
    [{ method: "GET", path: "/v2/entries", headers: { "x-forwarded-for": "1.1.1.1" } }, /cannot be set/u],
    [{ method: "GET", path: "/v2/entries", headers: { "content-type": "text/plain" } }, /cannot be set/u],
    [{ method: "GET", path: "/v2/entries", contentType: "text/plain" }, /needs a body/u],
    [{ method: "POST", path: "/v2/entries", body: { a: 1 } }, /body must be a string/u],
  ])("%j", (request, problem) => {
    const found = pluginForwardProblem(request as Parameters<typeof pluginForwardProblem>[0])
    if (problem === undefined) expect(found).toBeUndefined()
    else expect(found).toMatch(problem)
  })
})
