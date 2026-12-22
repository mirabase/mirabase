import assert from "node:assert/strict"
import { test } from "node:test"

import { knowledgeApi } from "./knowledge-api.ts"
import { runRetrieval } from "./observe/playground-api.ts"

// The console asks for citation ids that name their source (`f1`, `k1`, `m1`) wherever it shows them.

test("the test bench, the question box and Inspect ask for ids by source, in a header and not in the body", async () => {
  const sent: { readonly path: string; readonly prefer: string | null; readonly body: string }[] = []
  const fetchImpl: typeof fetch = (input, init) => {
    sent.push({ path: String(input), prefer: new Headers(init?.headers).get("prefer"), body: String(init?.body) })
    return Promise.resolve(Response.json({ items: [], data: [] }))
  }
  await runRetrieval("", "/v2/retrieval/answer", { question: "When?" }, { fetchImpl })
  await knowledgeApi({ baseUrl: "", fetch: fetchImpl }).inspect({ question: "When?", spaceId: "col_1", tier: "fast" })
  assert.deepEqual(sent.map(({ path, prefer }) => [path, prefer]), [
    ["/v2/retrieval/answer", "citations=source"], ["/v2/retrieval/context", "citations=source"],
  ])
  for (const { body } of sent) assert.ok(!body.includes("citations"))
})
