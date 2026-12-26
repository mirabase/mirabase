import { afterAll, beforeAll, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Rows of a table that match a question equally well (`narrowTable` in `tables/locator.ts`) through the context route.
// The rows given, their number and the note about the others come only from tables the caller can read.

type Item = { readonly path?: string; readonly text: string }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let alice: SeededApiKey
let carol: SeededApiKey

beforeAll(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor')", [TREE_TENANT, TREE_SPACE])
  alice = await fixture.seedKey({ principalId: "principal-alice" })
  carol = await fixture.seedKey({ principalId: "principal-carol" })
  app = fixture.appWithEnv(FILE_ENV)
})

afterAll(async () => { await fixture.close() })

async function put(space: string, path: string, rows: readonly string[]): Promise<void> {
  const response = await app.request(`/v2/spaces/${space}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(alice.token, { "content-type": "text/csv" }), body: ["姓名,职位,入职日期,离职日期", ...rows].join("\n"),
  })
  expect(response.status, path).toBeLessThan(300)
  await processUntilIdle(fixture.engine)
}

async function tables(token: string): Promise<readonly Item[]> {
  const response = await app.request("/v2/retrieval/context", { method: "POST", headers: keyHeaders(token), body: JSON.stringify({ task: "质量总监是谁？", budget_tokens: 4000 }) })
  expect(response.status).toBe(200)
  const body = await response.json() as { readonly items: readonly Item[] }
  return body.items.filter((item) => item.path?.endsWith(".csv")).map(({ path, text }) => ({ path: path ?? "", text }))
}

test("a table the caller cannot read changes neither the rows, nor their count, nor the note", async () => {
  // Enough other rows that the table is narrowed instead of given whole.
  const others = Array.from({ length: 60 }, (_, index) => `员工${String(index)},工程师,2020-01-01,`)
  await put(TREE_SPACE, "/people/open.csv", ["甲,质量总监,2010-01-01,2012-12-31", "乙,质量总监,2013-01-01,2015-12-31", "丙,质量总监,2016-01-01,2025-10-31", "丁,质量总监,2025-11-01,", ...others])
  const before = await tables(carol.token)
  const narrowed = before.find((item) => item.text.includes("质量总监"))?.text ?? ""
  expect(narrowed).toContain("Showing 3 of 4 rows that match the question equally well")
  // The first row stays, and the person in the post today is given.
  expect(narrowed).toContain("甲")
  expect(narrowed).toContain("丁")

  const made = await app.request("/v2/spaces", { method: "POST", headers: keyHeaders(alice.token), body: JSON.stringify({ name: "closed" }) })
  expect(made.status).toBe(201)
  await put((await made.json() as { id: string }).id, "/people/closed.csv", [...Array.from({ length: 9 }, (_, index) => `密${String(index)},质量总监,2026-01-01,`), ...others])
  expect(await tables(carol.token)).toEqual(before)
  expect(JSON.stringify(await tables(alice.token))).toContain("Showing 3 of 9 rows")
})
