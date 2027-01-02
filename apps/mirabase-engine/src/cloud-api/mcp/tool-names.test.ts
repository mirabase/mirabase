import type { Queryable } from "@mirabase/database"
import { Hono } from "hono"
import { describe, expect, test } from "vitest"

import type { AuthServices } from "../../access/auth/index.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../../access/auth/model.js"
import { EngineError } from "../../engine-error.js"
import type { CloudHonoEnv } from "../http.js"
import { developerMcpInstructions, registerDeveloperMcpRoutes } from "./developer-register.js"
import {
  availableDeveloperMcpTools, developerMcpTool, requestedToolNameStyle, type DeveloperMcpFeatures,
} from "./developer-tools.js"
import { getMcpPrompt } from "./prompts.js"

const AGENT: AuthContext = {
  principal_id: PrincipalIdSchema.parse("prn_names"),
  tenant_id: TenantIdSchema.parse("ten_names"),
  roles: ["agent"],
  entitlements: [],
  capabilities: ["knowledge:read", "knowledge:answer", "knowledge:write", "knowledge:manage", "memory:candidate", "memory:confirm"],
  api_key: { key_id: "key_names" },
}
const LANES = { servesReads: true, servesWrites: true }
const ALL_FEATURES: DeveloperMcpFeatures = {
  toolsets: true,
  memoryDreaming: true,
  memoryLinking: true,
  memoryProfile: true,
  knowledgeMap: true,
}
const STRICT_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/u

function makeApp() {
  const audited: string[] = []
  const audit: Queryable = {
    query: async (sql: string, params?: readonly unknown[]) => {
      if (sql.includes("access_events") && Array.isArray(params)) {
        const action = params.find((value) => typeof value === "string" && value.startsWith("mira."))
        if (typeof action === "string") audited.push(action)
      }
      return { rows: [], rowCount: 0 }
    },
    exec: async () => [],
  }
  const authServices = {
    verifier: {
      verifyAccessToken: async () => ({ ok: true, identity: { issuer: "test", subject: AGENT.principal_id } }),
    },
    directory: {
      findPrincipal: async () => ({
        principal_id: AGENT.principal_id,
        tenant_id: AGENT.tenant_id,
        roles: [...AGENT.roles],
        entitlements: [],
        capabilities: [...AGENT.capabilities],
      }),
    },
  } as unknown as AuthServices

  const app = new Hono<CloudHonoEnv>()
  app.onError((error, context) => {
    if (error instanceof EngineError) {
      return context.json({ error: { code: error.code, message: error.message, field: error.field } }, error.status as 422)
    }
    throw error
  })
  app.get("/v2/whoami", (context) => context.json({
    principal: { id: AGENT.principal_id, kind: "agent" },
    capabilities: AGENT.capabilities,
    spaces: [],
  }))
  registerDeveloperMcpRoutes(app, authServices, LANES, audit, ALL_FEATURES)
  return { app, audited }
}

async function rpc(app: Hono<CloudHonoEnv>, url: string, method: string, params?: unknown) {
  const response = await app.request(url, {
    method: "POST",
    headers: {
      authorization: "Bearer mb_test_key",
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
  })
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

describe("optional underscore tool names on /mcp and /mcp/full", () => {
  test("requestedToolNameStyle defaults to dotted, accepts dotted/underscore, and rejects unknown values with 422", () => {
    expect(requestedToolNameStyle(new Request("https://example.test/mcp"))).toBe("dotted")
    expect(requestedToolNameStyle(new Request("https://example.test/mcp?tool_names=dotted"))).toBe("dotted")
    expect(requestedToolNameStyle(new Request("https://example.test/mcp?tool_names=underscore"))).toBe("underscore")
    expect(() => requestedToolNameStyle(new Request("https://example.test/mcp?tool_names=camel"))).toThrowError(EngineError)
    expect(() => requestedToolNameStyle(new Request("https://example.test/mcp?tool_names="))).toThrowError(EngineError)
  })

  test("all built-in tools map losslessly to strict underscore names without dots", () => {
    const dotted = availableDeveloperMcpTools(AGENT, LANES, ALL_FEATURES, "2025-11-25")
    const underscored = availableDeveloperMcpTools(AGENT, LANES, ALL_FEATURES, "2025-11-25", undefined, "underscore")
    expect(underscored).toHaveLength(dotted.length)

    const names = underscored.map((tool) => tool.name)
    expect(new Set(names).size).toBe(names.length)
    for (let i = 0; i < dotted.length; i += 1) {
      expect(names[i]).toBe(dotted[i]!.name.replaceAll(".", "_"))
      expect(names[i]).toMatch(STRICT_TOOL_NAME)
      expect(underscored[i]!.description).not.toMatch(/\bmira\.[a-z]/u)
    }

    const writeTool = underscored.find((tool) => tool.name === "mira_files_write")
    expect(writeTool?.description).toContain("mira_memory_remember")
    expect(JSON.stringify(writeTool?.inputSchema)).toContain("/notes/plan.md")
    expect(JSON.stringify(writeTool?.inputSchema)).toContain("mira_conversation_ingest")
    expect(JSON.stringify(writeTool?.inputSchema)).not.toMatch(/\bmira\.[a-z]/u)
  })

  test("developerMcpTool resolves underscore names only when underscore style is enabled", () => {
    expect(developerMcpTool("mira_files_write", LANES, ALL_FEATURES)).toBeUndefined()
    expect(developerMcpTool("mira_files_write", LANES, ALL_FEATURES, "dotted")).toBeUndefined()
    expect(developerMcpTool("mira_files_write", LANES, ALL_FEATURES, "underscore")?.name).toBe("mira.files.write")
    expect(developerMcpTool("mira_knowledge_aggregate", LANES, ALL_FEATURES, "underscore")?.name).toBe("mira.knowledge.aggregate")
  })

  test("initialize instructions render mira_* names while keeping /.mirabase/... paths intact", async () => {
    const text = await developerMcpInstructions(LANES, ALL_FEATURES, undefined, [], undefined, "underscore")(AGENT)
    expect(text).toContain("mira_whoami")
    expect(text).toContain("mira_context")
    expect(text).toContain("mira_context_feedback")
    expect(text).toContain("mira_files_write")
    expect(text).toContain("mira_files_history, mira_files_diff and mira_files_revert")
    expect(text).toContain("mira_branches_change")
    expect(text).toContain("mira_knowledge_map")
    expect(text).toContain("mira_memory_get")
    expect(text).not.toMatch(/\bmira\.[a-z]/u)
    expect(text).not.toContain(" .diff ")
    expect(text).not.toContain(" .revert ")
    expect(text).toContain("/.mirabase/knowledge/INDEX.md")
    expect(text).toContain("/.mirabase/memory/MEMORY.md")
    expect(text).toContain("memory.replaced_by.text")
  })

  test("prompts/get renders mira_* names in underscore mode without modifying user argument text", () => {
    const start = getMcpPrompt(AGENT, "full", "start", {}, "underscore")
    expect(start.ok).toBe(true)
    if (start.ok) {
      const text = (start.result.messages[0] as { content: { text: string } }).content.text
      expect(text).toContain("mira_whoami")
      expect(text).not.toMatch(/\bmira\.[a-z]/u)
    }

    const ask = getMcpPrompt(AGENT, "full", "ask", { question: "What is in /.mirabase/x and mira.custom?" }, "underscore")
    expect(ask.ok).toBe(true)
    if (ask.ok) {
      const text = (ask.result.messages[0] as { content: { text: string } }).content.text
      expect(text).toContain("Use mira_context.")
      expect(text).toContain("What is in /.mirabase/x and mira.custom?")
    }

    const remember = getMcpPrompt(AGENT, "full", "remember", { text: "Keep mira.note" }, "underscore")
    expect(remember.ok).toBe(true)
    if (remember.ok) {
      const text = (remember.result.messages[0] as { content: { text: string } }).content.text
      expect(text).toContain("mira_memory_remember")
      expect(text).toContain("Keep mira.note")
    }

    const saveChat = getMcpPrompt(AGENT, "full", "save_chat", {}, "underscore")
    expect(saveChat.ok).toBe(true)
    if (saveChat.ok) {
      const text = (saveChat.result.messages[0] as { content: { text: string } }).content.text
      expect(text).toContain("mira_files_write")
      expect(text).toContain("mira_text_ingest")
      expect(text).not.toMatch(/\bmira\.[a-z]/u)
    }
  })

  test.each(["/mcp", "/mcp/full"])("HTTP %s supports ?tool_names=underscore, composes with ?toolsets=, and bridges tools/call", async (basePath) => {
    const { app, audited } = makeApp()

    const defaultList = await rpc(app, basePath, "tools/list")
    expect(defaultList.status).toBe(200)
    const defaultNames = ((defaultList.body["result"] as { tools: { name: string }[] }).tools).map((tool) => tool.name)
    expect(defaultNames).toContain("mira.whoami")
    expect(defaultNames).not.toContain("mira_whoami")

    const defaultCall = await rpc(app, basePath, "tools/call", { name: "mira_whoami", arguments: {} })
    expect(defaultCall.status).toBe(200)
    expect((defaultCall.body["error"] as { code: number }).code).toBe(-32_601)

    const underscoreUrl = `${basePath}?toolsets=core&tool_names=underscore`
    const listed = await rpc(app, underscoreUrl, "tools/list")
    expect(listed.status).toBe(200)
    const names = ((listed.body["result"] as { tools: { name: string }[] }).tools).map((tool) => tool.name)
    expect(names).toContain("mira_whoami")
    expect(names).toContain("mira_files_write")
    expect(names).not.toContain("mira_files_history")
    for (const name of names) expect(name).toMatch(STRICT_TOOL_NAME)

    const handshake = await app.request(underscoreUrl, {
      method: "GET",
      headers: { authorization: "Bearer mb_test_key", accept: "application/json" },
    })
    expect(handshake.status).toBe(200)
    const handshakeBody = await handshake.json() as { tools: { name: string }[] }
    expect(handshakeBody.tools.map((tool) => tool.name)).toContain("mira_whoami")

    const init = await rpc(app, underscoreUrl, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "antigravity", version: "1.0" },
    })
    expect(init.status).toBe(200)
    const instructions = (init.body["result"] as { instructions: string }).instructions
    expect(instructions).toContain("mira_whoami")
    expect(instructions).not.toMatch(/\bmira\.[a-z]/u)

    const prompt = await rpc(app, underscoreUrl, "prompts/get", { name: "start" })
    expect(prompt.status).toBe(200)
    const promptText = ((prompt.body["result"] as { messages: { content: { text: string } }[] }).messages[0]!).content.text
    expect(promptText).toContain("mira_whoami")

    const called = await rpc(app, underscoreUrl, "tools/call", { name: "mira_whoami", arguments: {} })
    expect(called.status).toBe(200)
    const callResult = called.body["result"] as { isError: boolean; content: { text: string }[] }
    expect(callResult.isError).toBe(false)
    expect(callResult.content[0]!.text).toContain(AGENT.principal_id)
    expect(audited).toContain("mira.whoami")

    const invalid = await rpc(app, `${basePath}?tool_names=invalid`, "tools/list")
    expect(invalid.status).toBe(422)
    expect((invalid.body["error"] as { code: string; field: string })).toMatchObject({ code: "validation_error", field: "tool_names" })
  })
})
