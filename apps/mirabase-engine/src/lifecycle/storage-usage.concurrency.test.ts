import { afterEach, beforeEach, expect, test } from "vitest"

import { bindDbToScope, type Db } from "@mirabase/database"
import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { FILE_ENV, fileClient } from "../developer-api/file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "../developer-api/tree-test-support.js"
import { openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { checkSpaceStorage } from "./storage-usage.js"

// A correction of the storage counter is conditional on the value it read, so a charge committed while it runs is never
// overwritten. The charging write is played by a second connection holding the counter row.

let schema: SharedSchema
let api: ApiKeyFixture
let admin: SeededApiKey
let holder: Db
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  api = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir })
  admin = await api.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await api.close()
  await schema.dispose()
})

async function counter(): Promise<number> {
  const row = (await poller.query<{ used: string }>(
    "SELECT used::text FROM api_usage_counters WHERE space_id = $1 AND metric = 'storage_bytes'", [TREE_SPACE],
  )).rows[0]
  return Number(row?.used ?? 0)
}

test("a charge that commits while a correction runs is kept: the correction writes nothing", async () => {
  await fileClient(api.appWithEnv(FILE_ENV), () => admin.token).write("/a.md", "hello")
  const held = await counter()
  await poller.query("UPDATE api_usage_counters SET used = $2, updated_at = now() WHERE space_id = $1 AND metric = 'storage_bytes'", [TREE_SPACE, held + 1000])
  // A write's transaction has charged 5 bytes and not committed yet.
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("UPDATE api_usage_counters SET used = used + 5, updated_at = now() WHERE space_id = $1 AND metric = 'storage_bytes'", [TREE_SPACE])
  // The check reads the counter as it was (the charge is not visible yet), then its correction waits on the row.
  const db = bindDbToScope(api.engine.db, { kind: "tenant", tenant: TREE_TENANT })
  const check = trackSettled(db.transaction((tx) => checkSpaceStorage(tx, { tenant: TREE_TENANT, spaceId: TREE_SPACE, mode: "apply" })))
  await waitUntil("the correction waits for the counter row", async () => (await poller.query(
    "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'UPDATE api_usage_counters SET used = $3%'",
  )).rows.length > 0)
  expect(check.settled()).toBe(false)
  await holder.exec("COMMIT")
  expect(await check.promise).toMatchObject({ delta: 1000, repaired: false, repairSkipped: true })
  expect(await counter()).toBe(held + 1005)
})
