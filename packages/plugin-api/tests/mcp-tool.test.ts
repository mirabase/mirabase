import { describe, expect, test } from "vitest"

import {
  estimateMcpToolTokens, MCP_PLUGIN_TOOL_LIMITS, MCP_PLUGIN_TOOL_NAME_PATTERN, mcpToolListing, mcpToolProblems, type McpToolPlugin,
} from "../src/index.js"

function tool(overrides: Partial<Record<keyof McpToolPlugin, unknown>> = {}): Record<string, unknown> {
  return {
    name: "acme.orders.get", title: "Get an order", description: "Returns one order by its number.",
    behavior: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
    requiredCapability: "knowledge:read", lane: "read",
    inputSchema: { type: "object", properties: { number: { type: "string" } }, required: ["number"] },
    run: async () => ({ ok: true, body: {} }),
    ...overrides,
  }
}

describe("mcpToolProblems", () => {
  test("a complete definition has none", () => {
    expect(mcpToolProblems(tool())).toEqual([])
    expect(mcpToolProblems(tool({ outputSchema: { type: "object", properties: {}, required: [] } }))).toEqual([])
  })

  test.each([
    ["not an object", "a string", /a tool is an object/u],
    ["name without a prefix", tool({ name: "orders" }), /name:/u],
    ["uppercase name", tool({ name: "Acme.orders" }), /name:/u],
    ["reserved prefix mira.", tool({ name: "mira.files.read" }), /reserved/u],
    ["reserved prefix mirabase.", tool({ name: "mirabase.files.read" }), /reserved/u],
    ["empty title", tool({ title: " " }), /title:/u],
    ["long description", tool({ description: "x".repeat(MCP_PLUGIN_TOOL_LIMITS.maxDescriptionChars + 1) }), /description:/u],
    ["behavior with a missing hint", tool({ behavior: { readOnly: true } }), /behavior:/u],
    ["read-only and destructive", tool({ behavior: { readOnly: true, destructive: true, idempotent: true, openWorld: false } }), /cannot be destructive/u],
    ["unknown capability", tool({ requiredCapability: "admin" }), /requiredCapability:/u],
    ["unknown lane", tool({ lane: "both" }), /lane:/u],
    ["a writing tool on the read lane", tool({ behavior: { readOnly: false, destructive: false, idempotent: false, openWorld: false } }), /lane write/u],
    ["schema whose root is not an object", tool({ inputSchema: { type: "string" } }), /inputSchema:/u],
    ["output schema without properties", tool({ outputSchema: { type: "object" } }), /outputSchema:/u],
    ["no run", tool({ run: undefined }), /run:/u],
    ["far over the size of one tool", tool({ inputSchema: { type: "object", description: "x".repeat(4_000) } }), /size:/u],
  ])("%s", (_label, value, problem) => {
    expect(mcpToolProblems(value).join("\n")).toMatch(problem)
  })

  test("every problem is reported, not only the first", () => {
    expect(mcpToolProblems({ name: "x" }).length).toBeGreaterThanOrEqual(6)
  })
})

describe("names, listing and size", () => {
  test.each(["acme.echo", "acme.orders.list_open", "a1.b2"])("%s is a tool name", (name) => {
    expect(MCP_PLUGIN_TOOL_NAME_PATTERN.test(name)).toBe(true)
  })

  test.each(["echo", "acme.", ".echo", "acme..echo", "acme.Echo", "acme-co.echo", "1acme.echo", `acme.${"x".repeat(64)}`])("%s is not", (name) => {
    expect(MCP_PLUGIN_TOOL_NAME_PATTERN.test(name)).toBe(false)
  })

  test("the listing is the MCP tool entry, and the estimate grows with it", () => {
    const small = tool() as unknown as McpToolPlugin
    expect(mcpToolListing(small)).toEqual({
      name: "acme.orders.get", title: "Get an order", description: "Returns one order by its number.", inputSchema: small.inputSchema,
      annotations: { title: "Get an order", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    })
    const large = tool({ description: "x".repeat(300) }) as unknown as McpToolPlugin
    expect(estimateMcpToolTokens(small)).toBeGreaterThan(40)
    expect(estimateMcpToolTokens(large)).toBeGreaterThan(estimateMcpToolTokens(small))
  })

  test("an output schema is part of the listing and of the size", () => {
    const small = tool() as unknown as McpToolPlugin
    const outputSchema = { type: "object", properties: { note: { type: "string", description: "x".repeat(4_000) } }, required: [] } as const
    const shaped = { ...small, outputSchema }
    expect(mcpToolListing(shaped).outputSchema).toBe(outputSchema)
    expect(mcpToolListing(small)).not.toHaveProperty("outputSchema")
    expect(estimateMcpToolTokens(shaped)).toBeGreaterThan(estimateMcpToolTokens(small) + 1_000)
    expect(mcpToolProblems(tool({ outputSchema })).join("\n")).toMatch(/size:/u)
  })
})
