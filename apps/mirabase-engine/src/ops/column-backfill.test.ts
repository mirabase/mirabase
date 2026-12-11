import { afterEach, beforeEach, expect, test } from "vitest"

import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "../developer-api/file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "../developer-api/tree-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { reconcileSpaceStorage, runBackfill } from "./column-backfill.js"

let fixture: ApiKeyFixture
let admin: SeededApiKey
let files: FileClient

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  files = fileClient(fixture.appWithEnv(FILE_ENV), () => admin.token)
})

afterEach(async () => {
  await fixture.close()
})

async function captureColumns(): Promise<readonly { size_bytes: string | null; media_type: string | null }[]> {
  return (await fixture.admin.query<{ size_bytes: string | null; media_type: string | null }>(
    "SELECT size_bytes::text, media_type FROM captures",
  )).rows.toSorted((a, b) => Number(a.size_bytes ?? 0) - Number(b.size_bytes ?? 0))
}

test("new captures carry the columns; the backfill fills rows written before them, dry run first, then idempotent", async () => {
  await files.write("/a.md", "hello")
  await files.write("/b.md", "abcdefgh")
  const written = await captureColumns()
  expect(written).toEqual([{ size_bytes: "5", media_type: "text/markdown" }, { size_bytes: "8", media_type: "text/markdown" }])

  // As an engine from before core/9 (`capture-size-columns`) would have left them.
  await fixture.admin.query("UPDATE captures SET size_bytes = NULL, media_type = NULL")
  const dry = await runBackfill(fixture.engine.db, "captures", { apply: false })
  expect(dry).toEqual({ kind: "captures", applied: false, pending: 2, inactive_pending: 0, written: 0, busy: 0 })
  expect(await captureColumns()).toEqual([{ size_bytes: null, media_type: null }, { size_bytes: null, media_type: null }])

  expect(await runBackfill(fixture.engine.db, "captures", { apply: true, batchSize: 1 }))
    .toEqual({ kind: "captures", applied: true, pending: 2, inactive_pending: 0, written: 2, busy: 0 })
  expect(await captureColumns()).toEqual(written)
  expect(await runBackfill(fixture.engine.db, "captures", { apply: true })).toMatchObject({ pending: 0, written: 0 })
})

test("rows of tenants that are not active are never written and are counted apart, so they are not missed", async () => {
  await files.write("/a.md", "hello")
  await files.write("/b.md", "abcdefgh")
  await fixture.admin.query("UPDATE captures SET size_bytes = NULL, media_type = NULL")
  await fixture.admin.query(
    "INSERT INTO tenant_lifecycle_state (tenant, state) VALUES ($1, 'deleting') ON CONFLICT (tenant) DO UPDATE SET state = 'deleting'",
    [TREE_TENANT],
  )
  expect(await runBackfill(fixture.engine.db, "captures", { apply: true })).toMatchObject({ pending: 0, inactive_pending: 2, written: 0 })
  expect(await runBackfill(fixture.engine.db, "captures", { apply: true, tenant: TREE_TENANT })).toMatchObject({ pending: 0, inactive_pending: 2, written: 0 })
})

test("the error columns are derived from the stored text", async () => {
  const receipt = await files.write("/a.md", "hello")
  await fixture.admin.query(
    "UPDATE jobs SET error = 'balance_insufficient: top up', error_code = NULL, park_reason = NULL WHERE version_id = $1",
    [receipt.version_id],
  )
  await fixture.admin.query("UPDATE versions SET error = 'parse_failed: bad', error_code = NULL WHERE id = $1", [receipt.version_id])
  const dry = await runBackfill(fixture.engine.db, "errors", { apply: false, tenant: TREE_TENANT })
  expect(dry.pending).toBeGreaterThan(1)
  await runBackfill(fixture.engine.db, "errors", { apply: true, tenant: TREE_TENANT })
  const jobs = (await fixture.admin.query<{ error_code: string | null; park_reason: string | null }>(
    "SELECT DISTINCT error_code, park_reason FROM jobs WHERE version_id = $1", [receipt.version_id],
  )).rows
  expect(jobs).toEqual([{ error_code: "balance_insufficient", park_reason: "balance" }])
  expect((await fixture.admin.query("SELECT error_code FROM versions WHERE id = $1", [receipt.version_id])).rows)
    .toEqual([{ error_code: "parse_failed" }])
  expect(await runBackfill(fixture.engine.db, "errors", { apply: false, tenant: TREE_TENANT })).toMatchObject({ pending: 0 })
})

test("the fact backfill finds nothing stale when every writer kept the columns", async () => {
  expect(await runBackfill(fixture.engine.db, "facts", { apply: false })).toMatchObject({ pending: 0 })
})

test("the operator storage command reports, and with apply sets the counter", async () => {
  await files.write("/a.md", "hello")
  await fixture.admin.query("UPDATE api_usage_counters SET used = used + 7 WHERE space_id = $1 AND metric = 'storage_bytes'", [TREE_SPACE])
  expect(await reconcileSpaceStorage(fixture.engine.db, { tenant: TREE_TENANT, spaceId: TREE_SPACE, apply: false }))
    .toMatchObject({ delta: 7, repaired: false })
  expect(await reconcileSpaceStorage(fixture.engine.db, { tenant: TREE_TENANT, spaceId: TREE_SPACE, apply: true }))
    .toMatchObject({ delta: 7, repaired: true })
  expect(await reconcileSpaceStorage(fixture.engine.db, { tenant: TREE_TENANT, spaceId: TREE_SPACE, apply: false }))
    .toMatchObject({ delta: 0 })
})
