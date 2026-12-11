import assert from "node:assert/strict"
import { test } from "node:test"

import { checkPlugin } from "@mirabase/plugin-api"

import plugin from "./plugin.mjs"

test("the plugin registers cleanly and its providers pass the conformance kit", async () => {
  const report = await checkPlugin(plugin, { conformance: true })
  const failed = [...report.checks, ...report.conformance.flatMap((entry) => entry.checks)].filter((check) => !check.ok)
  assert.deepEqual(failed, [])
  assert.equal(report.ok, true)
})

test("the MCP tool turns a /v2 listing into titles and passes a refusal through", async () => {
  /** @type {import("@mirabase/plugin-api").McpToolPlugin[]} */
  const tools = []
  const port = { register() {} }
  plugin.register({
    embedding: port, rerank: port, answer: port, distill: port, classify: port, ocr: port, asr: port, webSearch: port,
    mcpTool: { register: (tool) => tools.push(tool) },
  })
  const [tool] = tools
  const signal = new AbortController().signal
  const requests = []

  // `forward` is all a tool gets. In a test, answer it yourself.
  const listed = await tool.run({
    signal,
    forward: async (request) => {
      requests.push(request)
      return { ok: true, body: { data: [{ id: "ent_1", title: "Plan" }] } }
    },
  }, { space_id: "default" })
  assert.deepEqual(requests, [{ method: "GET", path: "/v2/entries?space_id=default&limit=10" }])
  assert.deepEqual(listed, { ok: true, body: { entries: [{ id: "ent_1", title: "Plan" }] } })

  const refusal = { ok: false, status: 403, error: { code: "forbidden", status: 403, message: "Missing required capability", retryable: false } }
  assert.deepEqual(await tool.run({ signal, forward: async () => refusal }, { space_id: "default" }), refusal)
})
