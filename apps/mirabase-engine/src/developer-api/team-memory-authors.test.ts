import { afterEach, beforeEach, expect, test } from "vitest"

import { DeveloperContextResponseSchema, DeveloperSearchResponseSchema } from "../cloud-api/resources/developer-retrieval-contract.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Two people who decide the same thing differently: the receipt of the second memory names the first, and every read says
// who wrote each and when. Nothing is replaced. Real routes, keys and database.

const AGENT = "principal-agent"
const CAPABILITIES = ["knowledge:read", "knowledge:write", "memory:confirm"] as const
const TODAY = new Date().toISOString().slice(0, 4)

type Memory = {
  readonly id: string; readonly text: string; readonly author?: string; readonly created_at: string
  readonly similar?: readonly { readonly id: string; readonly text: string; readonly author?: string; readonly created_at: string }[]
}

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let owner: SeededApiKey
let agent: SeededApiKey

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'], display_name = 'Alice' WHERE id = 'principal-alice'")
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'], capabilities = $1, display_name = 'Ben''s Claude' WHERE id = $2", [[...CAPABILITIES], AGENT])
  owner = await fixture.seedKey({ principalId: "principal-alice" })
  agent = await fixture.seedKey({ principalId: AGENT, capabilities: CAPABILITIES })
  app = fixture.appWithEnv(FILE_ENV)
  await send("PUT", `/v2/spaces/${TREE_SPACE}/members/${AGENT}`, { role: "editor", write_mode: "direct" })
})

afterEach(async () => { await fixture.close() })

async function send<T = unknown>(method: string, path: string, body?: unknown, key = owner, status = 200): Promise<T> {
  const response = await app.request(path, { method, headers: keyHeaders(key.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

const remember = (text: string, key: SeededApiKey, status = 201): Promise<Memory> =>
  send<Memory>("POST", "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "decision", text }, key, status)

test("Tuesday then Friday: the receipt returns the Tuesday memory, both still count, and both show author and date", async () => {
  const tuesday = await remember("Releases ship on Tuesday.", owner)
  expect(tuesday.similar).toBeUndefined()
  await remember("The logo is dark green.", owner)
  const friday = await remember("Releases ship on Friday.", agent)
  expect(friday.similar).toEqual([{ id: tuesday.id, text: "Releases ship on Tuesday.", author: "Alice", created_at: expect.stringContaining(TODAY) as string }])

  const listed = await send<{ data: Memory[] }>("GET", `/v2/memories?space_id=${TREE_SPACE}&scope=project`)
  expect(listed.data.map((memory) => [memory.text, memory.author])).toEqual(expect.arrayContaining([
    ["Releases ship on Tuesday.", "Alice"], ["Releases ship on Friday.", "Ben's Claude"],
  ]))
  expect(listed.data.every((memory) => memory.similar === undefined)).toBe(true)
  expect((await send<Memory>("GET", `/v2/memories/${tuesday.id}`, undefined, agent)).author).toBe("Alice")

  await processUntilIdle(fixture.engine)
  const request = { task: "When do releases ship?", space_ids: [TREE_SPACE], purpose: "task" }
  const pack = DeveloperContextResponseSchema.parse(await send("POST", "/v2/retrieval/context", { ...request, render: "json" }))
  const authors = new Map((pack.memory_view?.sections ?? []).map((section) => [section.text, section.source_ref.author]))
  expect(authors.get("Releases ship on Tuesday.")).toBe("Alice")
  expect(authors.get("Releases ship on Friday.")).toBe("Ben's Claude")
  for (const render of ["text", "compact"]) {
    const { rendered } = DeveloperContextResponseSchema.parse(await send("POST", "/v2/retrieval/context", { ...request, render }))
    expect(rendered?.text, render).toMatch(/Releases ship on Tuesday\. \(by "Alice", \d{4}-\d{2}-\d{2}\)/u)
    expect(rendered?.text, render).toMatch(/Releases ship on Friday\. \(by "Ben's Claude", \d{4}-\d{2}-\d{2}\)/u)
  }

  const search = { query: "releases ship", space_ids: [TREE_SPACE], include: ["memory"] }
  const hits = DeveloperSearchResponseSchema.parse(await send("POST", "/v2/retrieval/search", search))
  expect(hits.data.find((hit) => hit.entry_id === tuesday.id)).toMatchObject({ author: "Alice", modified_at: expect.any(String) as string })
  const statements = DeveloperSearchResponseSchema.parse(await send("POST", "/v2/retrieval/search", { ...search, output: "memories" }))
  expect(statements.memories?.find((memory) => memory.id === tuesday.id)).toMatchObject({ author: "Alice", modified_at: expect.any(String) as string })
})

test("a writer without a name is named by the principal id; the same statement again is no new memory and has no similar", async () => {
  await fixture.admin.query("UPDATE principals SET display_name = NULL WHERE id = 'principal-alice'")
  await remember("Releases ship on Tuesday.", owner)
  expect((await remember("Releases ship on Friday.", agent)).similar?.[0]?.author).toBe("principal-alice")
  expect((await remember("Releases ship on Friday.", agent, 200)).similar).toBeUndefined()
})

test("near copies of one's own memory do not hide a colleague's", async () => {
  await remember("Releases ship on Tuesday.", owner)
  for (const week of ["one", "two", "three", "four"]) await remember(`Releases ship on Friday, week ${week}.`, agent)
  const { similar } = await remember("Releases ship on Friday, week five.", agent)
  expect(similar).toHaveLength(3)
  expect(similar?.at(-1)).toMatchObject({ text: "Releases ship on Tuesday.", author: "Alice" })
})

test("a receipt never shows a memory the key cannot read, nor one of another Space or of an agent's own notes", async () => {
  await remember("Releases ship on Tuesday.", owner)
  const writeOnly = await fixture.seedKey({ principalId: AGENT, capabilities: ["knowledge:write", "memory:confirm"] })
  expect((await remember("Releases ship on Friday.", writeOnly)).similar).toBeUndefined()

  const other = await send<{ id: string }>("POST", "/v2/spaces", { name: "Copy" }, owner, 201)
  const elsewhere = await send<Memory>("POST", "/v2/memories", { scope: "project", space_id: other.id, kind: "decision", text: "Releases ship on Monday." }, owner, 201)
  expect(elsewhere.similar).toBeUndefined()

  const own = await send<Memory>("POST", "/v2/memories", { scope: "agent", space_id: TREE_SPACE, kind: "decision", text: "Releases ship on Sunday." }, agent, 201)
  expect(own.similar).toBeUndefined()
  expect((await remember("Releases ship on Thursday.", owner)).similar?.map((memory) => memory.text)).not.toContain("Releases ship on Sunday.")
})

test("an agent without memory:confirm cannot write team memory", async () => {
  const plain = await fixture.seedKey({ principalId: AGENT, capabilities: ["knowledge:read", "knowledge:write"] })
  await remember("Releases ship on Friday.", plain, 403)
})
