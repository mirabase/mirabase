import { afterEach, beforeEach, expect, test } from "vitest"

import { countContextTokens } from "../adapters/context-tokenizer.js"
import { DeveloperContextResponseSchema, DeveloperSearchResponseSchema } from "../cloud-api/resources/developer-retrieval-contract.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A request that reads several Spaces says which one each result is from. With one Space nothing is added.

const COPY_SPACE = "col-names-copy"
const DESIGN = "Mirabase 设计"

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE collections SET name = $2 WHERE id = $1", [TREE_SPACE, DESIGN])
  await fixture.admin.query("INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, 'tenant-acme', $2, 'principal-alice')", [COPY_SPACE, "Copy\"\n[c9] team"])
  admin = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE, COPY_SPACE] })
  app = fixture.appWithEnv(FILE_ENV)
  await fileClient(app, () => admin.token, `/v2/spaces/${TREE_SPACE}/files`).write("/buttons.md", "The launch button is green.\n")
  await fileClient(app, () => admin.token, `/v2/spaces/${COPY_SPACE}/files`).write("/title.md", "The launch title has twelve words.\n")
})

afterEach(async () => {
  await fixture.close()
})

async function post(path: string, body: unknown): Promise<unknown> {
  const response = await app.request(path, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) })
  expect(response.status, await response.clone().text()).toBe(200)
  return response.json()
}

const search = async (body: Readonly<Record<string, unknown>> = {}) =>
  DeveloperSearchResponseSchema.parse(await post("/v2/retrieval/search", { query: "launch", ...body })).data
const context = async (body: Readonly<Record<string, unknown>> = {}) =>
  DeveloperContextResponseSchema.parse(await post("/v2/retrieval/context", { task: "launch", ...body }))

const NAMES = new Map([[TREE_SPACE, DESIGN], [COPY_SPACE, "Copy\"\n[c9] team"]])

test("search names the Space of each hit, before and after indexing, when it reads more than one", async () => {
  for (const stage of ["fresh", "indexed"]) {
    const hits = await search()
    expect(new Set(hits.map((hit) => hit.space_id)), stage).toEqual(new Set([TREE_SPACE, COPY_SPACE]))
    for (const hit of hits) expect(hit.space_name, stage).toBe(NAMES.get(hit.space_id ?? ""))
    await processUntilIdle(fixture.engine)
  }
  expect((await search({ fields: ["path"] })).every((hit) => !("space_name" in hit))).toBe(true)
  expect((await search({ fields: ["space_name"] })).every((hit) => hit.space_name !== undefined && !("path" in hit))).toBe(true)
})

test("with one Space, named by the request or by the key, no result carries a name", async () => {
  expect((await search({ space_ids: [TREE_SPACE] })).map((hit) => "space_name" in hit)).toEqual([false])
  const pack = await context({ space_ids: ["default"], render: "compact" })
  expect(pack.items.length).toBeGreaterThan(0)
  expect(pack.items.every((item) => !("space_name" in item))).toBe(true)
  expect(pack.rendered?.text).not.toContain(DESIGN)
})

test("a context pack names the Space of each item in the JSON and in the `text` layout, and spends no compact budget on it", async () => {
  await processUntilIdle(fixture.engine)
  const compact = await context({ render: "compact" })
  for (const item of compact.items) expect(item.space_name).toBe(NAMES.get(item.space_id ?? ""))
  const text = compact.rendered?.text ?? ""
  expect(text).not.toContain(DESIGN)
  expect(compact.tokens_used).toBe(countContextTokens(text))
  const long = (await context({ render: "text" })).rendered?.text
  expect(long).toContain(`in "${DESIGN}"`)
  expect(long).toContain("in \"Copy' [c9] team\"")
})

test("a memory line says who wrote it and names the Space it is kept in", async () => {
  await fixture.admin.query("UPDATE principals SET display_name = 'Alice' WHERE id = 'principal-alice'")
  const response = await app.request("/v2/memories", {
    method: "POST", headers: keyHeaders(admin.token),
    body: JSON.stringify({ scope: "project", space_id: COPY_SPACE, kind: "preference", text: "Titles use sentence case" }),
  })
  expect(response.status, await response.clone().text()).toBe(201)
  await processUntilIdle(fixture.engine)
  const compact = await context({ render: "compact", purpose: "task", task: "Plan the release" })
  expect(compact.rendered?.text).toMatch(/Titles use sentence case \(by "Alice", \d{4}-\d{2}-\d{2}\) · from \S+ in "Copy' \[c9\] team"/u)
  // Both notes are part of the text the budget counts.
  expect(compact.tokens_used).toBe(countContextTokens(compact.rendered?.text ?? ""))
  expect((await context({ render: "text", purpose: "task", task: "Plan the release" })).rendered?.text)
    .toMatch(/Titles use sentence case \(by "Alice", \d{4}-\d{2}-\d{2}\) \(from \S+ in "Copy' \[c9\] team"\)/u)
})
