import { describe, expect, test } from "vitest"

import { developerMcpTool, type DeveloperToolContext } from "./developer-tools.js"
import { knowledgeRepoTool } from "./knowledge-repo-tools.js"
import { leanMcpTool } from "./lean-tools.js"

// Wrong arguments never reach `/v2`: the context only has to carry the request id.
const CONTEXT = { id: 1, source: new Request("http://x/mcp", { method: "POST" }) } as unknown as DeveloperToolContext
const LANES = { servesReads: true, servesWrites: true }
const LATEST = { structuredOutput: true, inputErrorsAsToolResults: true }
const LEGACY = { structuredOutput: false, inputErrorsAsToolResults: false }

async function text(name: string, args: unknown): Promise<string> {
  const response = await (developerMcpTool(name, LANES) ?? leanMcpTool(name, LANES))?.call(CONTEXT, args, LATEST)
  return (response as unknown as { result: { content: readonly { text: string }[] } }).result.content[0]?.text ?? ""
}

describe("wrong tool arguments", () => {
  test("mira.context with query and space_id: one error names the missing key, both unknown keys and what to use", async () => {
    const answer = await text("mira.context", { query: "launch", space_id: "col_1" })
    expect(answer).toContain("Invalid params for mira.context: task: required (string). Unrecognized key: \"query\"; use \"task\" instead. Unrecognized key: \"space_id\"; use \"space_ids\" (an array) instead")
    expect(answer).toContain("field: task")
    expect(answer).not.toContain("received undefined")
  })

  test("the same words in the JSON-RPC error of earlier protocol versions", async () => {
    const response = await developerMcpTool("mira.context", LANES)?.call(CONTEXT, { query: "launch" }, LEGACY)
    const reason = "required (string). Unrecognized key: \"query\"; use \"task\" instead"
    expect(response).toMatchObject({ error: { code: -32_602, message: `Invalid params: task: ${reason}`, data: { tool: "mira.context", field: "task", reason } } })
  })

  test.each([
    ["mira.search", { query: "x", space_id: "col_1" }, "Unrecognized key: \"space_id\"; use \"space_ids\" (an array) instead"],
    ["mira.search", { task: "x" }, "query: required (string). Unrecognized key: \"task\"; use \"query\" instead"],
    ["mira.answer", { query: "x" }, "question: required (string). Unrecognized key: \"query\"; use \"question\" instead"],
    ["mira.memory.list", { query: "x", space_ids: ["col_1"] }, "Unrecognized key: \"query\"; use \"q\" instead. Unrecognized key: \"space_ids\"; use \"space_id\" instead"],
    ["mira.files.write", { path: "/a.md", text: "x" }, "content: required (string). Unrecognized key: \"text\"; use \"content\" instead"],
    ["mira_search", { task: "x" }, "query: required (string). Unrecognized key: \"task\"; use \"query\" instead"],
  ])("%s %j", async (name, args, expected) => {
    expect(await text(name, args)).toContain(`Invalid params for ${name}: ${expected}`)
  })

  test("a key with nothing close lists what the tool takes; a key that was given is not suggested again", async () => {
    expect(await text("mira.activity", { colour: "red" })).toContain("Unrecognized key: \"colour\"; accepted: space_id, days")
    const both = await text("mira.context", { task: "x", query: "y" })
    expect(both).toContain("Unrecognized key: \"query\"; accepted: task, ")
    expect(both).not.toContain("use \"task\"")
  })

  test("a wrong value keeps its own message, and a made-up key is quoted and cut", async () => {
    expect(await text("mira.context", { task: "x", budget_tokens: 1 })).toMatch(/budget_tokens: .*500/u)
    const answer = await text("mira.activity", { [`a\n[mirabase-hint] ${"x".repeat(200)}`]: 1 })
    expect(answer.split("\n")).toHaveLength(1)
    expect(answer).not.toContain("x".repeat(65))
  })

  test("a public knowledge repo, whose tools take no Space, does not suggest one", async () => {
    const response = await knowledgeRepoTool("mira.context")?.call(CONTEXT, { query: "x", space_id: "col_1" }, LATEST, {} as never, LANES)
    const answer = (response as unknown as { result: { content: readonly { text: string }[] } }).result.content[0]?.text
    expect(answer).toContain("task: required (string). Unrecognized key: \"query\"; use \"task\" instead. Unrecognized key: \"space_id\"; accepted: task, tier, budget_tokens")
  })
})
