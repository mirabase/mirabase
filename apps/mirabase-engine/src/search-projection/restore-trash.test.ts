import { afterEach, beforeEach, expect, test } from "vitest"

import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "../developer-api/api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "../developer-api/file-test-support.js"
import { TREE_TENANT } from "../developer-api/tree-test-support.js"
import { ok } from "../developer-api/write-root-test-support.js"
import { withEngineTenant } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidCandidateIndex, FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { scheduleProjectionRemoval } from "./refresh.js"

// An entry that another one replaced is scheduled for search again when the replacement ends. An entry that went to the
// trash in the meantime stays out of search until it is restored.

let fixture: ApiKeyFixture
let searchIndex: FakeSearchIndex
let app: ApiKeyFixture["app"]
let files: FileClient
let alice: string

beforeEach(async () => {
  searchIndex = new FakeSearchIndex()
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex, entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: { entryCentroidCandidateIndex: new FakeEntryCentroidCandidateIndex() },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  alice = (await fixture.seedKey({ principalId: "principal-alice" })).token
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => alice)
})

afterEach(async () => { await fixture.close() })

async function write(path: string, text: string): Promise<string> {
  const receipt = await files.write(path, text)
  await processUntilIdle(fixture.engine)
  return receipt.entry.id
}

/** Leaves `older` replaced by `newer` and out of the search index, as `runRelate` does. */
async function replace(older: string, newer: string): Promise<void> {
  const engine = withEngineTenant(fixture.engine, TREE_TENANT)
  await engine.db.transaction(async (tx) => {
    await tx.query("UPDATE entries SET superseded_by = $2, updated_at = now() WHERE id = $1", [older, newer])
    await scheduleProjectionRemoval(tx, engine, { tenant: TREE_TENANT, entryIds: [older] })
  })
  await processUntilIdle(fixture.engine)
  expect(await searchIndex.hasEntryPoints(TREE_TENANT, older)).toBe(false)
}

const replacedBy = async (entryId: string): Promise<string | null | undefined> =>
  (await fixture.admin.query<{ superseded_by: string | null }>("SELECT superseded_by FROM entries WHERE id = $1", [entryId])).rows[0]?.superseded_by

/** What the ledger wants from the search index for this entry. */
const indexIntent = async (entryId: string): Promise<string | undefined> =>
  (await fixture.admin.query<{ action: string }>("SELECT action FROM search_projection_outbox WHERE entry_id = $1", [entryId])).rows[0]?.action

test("a file in the trash is not scheduled for search when the file that replaced it changes, and is found once restored", async () => {
  const older = await write("/policies/quokka.md", "Quokka requests are answered within 30 days.")
  const newer = await write("/team/quokka.md", "Quokka requests are answered within 3 days.")
  await replace(older, newer)
  expect((await files.remove("/policies/quokka.md")).status).toBe(200)
  await processUntilIdle(fixture.engine)

  await write("/team/quokka.md", "Quokka requests are answered on the same day.")
  expect(await replacedBy(older)).toBeNull()
  expect(await indexIntent(older)).toBe("delete")
  expect(await searchIndex.hasEntryPoints(TREE_TENANT, older)).toBe(false)

  await ok(await app.request(`/v2/entries/${older}/restore`, { method: "POST", headers: keyHeaders(alice) }))
  await processUntilIdle(fixture.engine)
  expect(await indexIntent(older)).toBe("upsert")
  expect(await searchIndex.hasEntryPoints(TREE_TENANT, older)).toBe(true)
})

test("a file that is not in the trash returns to search when the file that replaced it changes", async () => {
  const older = await write("/policies/bilby.md", "Bilby requests are answered within 30 days.")
  const newer = await write("/team/bilby.md", "Bilby requests are answered within 3 days.")
  await replace(older, newer)
  await write("/team/bilby.md", "Bilby requests are answered on the same day.")
  expect(await replacedBy(older)).toBeNull()
  expect(await indexIntent(older)).toBe("upsert")
  expect(await searchIndex.hasEntryPoints(TREE_TENANT, older)).toBe(true)
})
