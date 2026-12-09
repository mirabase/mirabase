import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { createMemoryObjectStore } from "../object-store/index.js"
import { backendPidOf, lockWaitingPids, openSharedSchema, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// The same conversation batch sent five times at once, each with its own Idempotency-Key, made five
// Entries. Five engines on the same data are held on the Space row lock, released together, and must end with one Entry:
// one request creates it and the other four are answered with it (`cloud-api/conversation-dedupe.ts`).

const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const RACERS = 5
const BATCH = {
  kind: "conversation",
  session_id: "race-session",
  messages: [
    { role: "user", content: "周六上午我把旧机房的备份磁带搬去了北郊仓库。" },
    { role: "assistant", content: "下周一要核对恢复手册的第三步。" },
  ],
}

type Receipt = { readonly entry_id: string; readonly version_id: string; readonly deduplicated?: true }

let schema: SharedSchema
let fixtures: ApiKeyFixture[]
let admin: SeededApiKey
let holder: Db
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  const objectStore = createMemoryObjectStore()
  fixtures = []
  for (let index = 0; index < RACERS; index += 1) {
    fixtures.push(await createApiKeyFixture({
      objectStore, engineEnv: FILE_ENV, dataDir: schema.dataDir, ...(index === 0 ? {} : { provision: false }),
    }))
  }
  admin = await fixtures[0]!.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await Promise.allSettled(fixtures.map((fixture) => fixture.close()))
  await schema.dispose()
})

test("five identical batches at once with different Idempotency-Keys store one Entry", async () => {
  const pids = await Promise.all(fixtures.map((fixture) => backendPidOf(fixture.engine.db)))
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [TREE_TENANT, TREE_SPACE])
  const responses = fixtures.map((fixture, index) => Promise.resolve(fixture.appWithEnv(FILE_ENV).request(INGEST, {
    method: "POST", headers: keyHeaders(admin.token, { "idempotency-key": `race-${String(index)}` }), body: JSON.stringify(BATCH),
  })))
  await waitUntil("五个请求都停在 Space 行锁上", async () => (await lockWaitingPids(poller, pids)).length === RACERS)
  await holder.exec("COMMIT")

  const receipts: Receipt[] = []
  for (const response of await Promise.all(responses)) {
    expect(response.status, await response.clone().text()).toBe(202)
    receipts.push(await response.json() as Receipt)
  }
  expect(new Set(receipts.map((receipt) => receipt.entry_id)).size).toBe(1)
  expect(new Set(receipts.map((receipt) => receipt.version_id)).size).toBe(1)
  expect(receipts.filter((receipt) => receipt.deduplicated === true)).toHaveLength(RACERS - 1)

  const stored = await fixtures[0]!.admin.query<{ readonly versions: string }>(
    `SELECT count(*)::text AS versions FROM versions AS v JOIN entries AS e ON e.id = v.entry_id
      WHERE e.source_type = 'agent-conversation'`,
  )
  expect((await fixtures[0]!.admin.query("SELECT 1 FROM entries WHERE source_type = 'agent-conversation'")).rows).toHaveLength(1)
  // The four losers' prepared versions were discarded, not stored.
  expect(stored.rows[0]?.versions).toBe("1")
  const writes = await fixtures[0]!.admin.query<{ readonly used: string }>(
    "SELECT coalesce(sum(used), 0)::text AS used FROM api_usage_counters WHERE space_id = $1 AND metric = 'writes'", [TREE_SPACE],
  )
  expect(writes.rows[0]?.used).toBe("1")
})
