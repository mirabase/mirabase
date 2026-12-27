import { afterEach, beforeEach, expect, test } from "vitest"

import type { Queryable } from "@mirabase/database"
import { PermanentProcessingError } from "@mirabase/document-parsing"

import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "../developer-api/api-key-test-support.js"
import { FILE_ENV, FILES, fileClient, type FileWriteBody } from "../developer-api/file-test-support.js"
import { processUntilIdle } from "../ingest.js"
import type { EntryCentroidCandidateIndex } from "../search-projection/qdrant/centroid-candidate-index.js"
import { createPgEntryCentroidCandidateIndex, type PgEntryCentroidCandidateIndex } from "../search-projection/pg-candidate-index.js"

// Reprocessing a file whose text is published but whose side step (here: relations) did not do its work. The cache of
// finished reprocess runs is keyed by the original and the processing parameters, and neither changes when the cause
// of the failure is gone.

const ENV = {
  ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_EMBEDDING: "hash", MIRABASE_RERANK: "none",
  MIRABASE_SEARCH_PROJECTION_STORE: "pg", MIRABASE_PG_DENSE_SEARCH: "on",
}

let fixture: ApiKeyFixture
let token: string
let relations: "broken" | "over the limit" | "working"

/** The in-database index of the worker and of the API alike, in the state the test sets. */
function candidateIndex(db?: Queryable): EntryCentroidCandidateIndex {
  const index = (): PgEntryCentroidCandidateIndex =>
    createPgEntryCentroidCandidateIndex({ db: db ?? fixture.engine.db, maxPoints: relations === "over the limit" ? 1 : 100 })
  return {
    withDb: candidateIndex,
    searchCentroids: async (query) => {
      if (relations === "broken") throw new PermanentProcessingError("the candidate index is broken")
      return index().searchCentroids(query)
    },
    scopeWithinLimit: async (scope) => index().scopeWithinLimit(scope),
  }
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: ENV, engineOverrides: { entryCentroidCandidateIndex: candidateIndex() } })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  token = (await fixture.seedKey({ principalId: "principal-alice" })).token
})

afterEach(async () => {
  await fixture.close()
})

async function write(path: string, text: string): Promise<FileWriteBody> {
  const receipt = await fileClient(fixture.appWithEnv(ENV), () => token, FILES).write(path, text)
  await processUntilIdle(fixture.engine)
  return receipt
}

async function reprocess(entryId: string): Promise<{ readonly versionId: string; readonly relations: string }> {
  const app = fixture.appWithEnv(ENV)
  const response = await app.request(`/v2/entries/${entryId}/reprocess`, { method: "POST", headers: keyHeaders(token) })
  expect(response.status).toBe(202)
  await processUntilIdle(fixture.engine)
  const row = (await fixture.admin.query<{ target_version_id: string }>(
    "SELECT target_version_id FROM reprocess_requests WHERE entry_id = $1 ORDER BY created_at DESC LIMIT 1", [entryId])).rows[0]
  const versionId = row?.target_version_id ?? ""
  const status = await (await app.request(`/v2/versions/${versionId}/status`, { headers: keyHeaders(token) })).json() as { enrichments: { relations: string } }
  return { versionId, relations: status.enrichments.relations }
}

test("a file whose relations failed can be reprocessed until they succeed, and then the finished run is reused", async () => {
  relations = "broken"
  await write("/other.md", "An unrelated note about the garden")
  const file = await write("/plan.md", "The rollout has three stages and an owner for each")

  const first = await reprocess(file.entry.id)
  expect(first.relations).toBe("failed")
  const second = await reprocess(file.entry.id)
  expect(second.versionId).not.toBe(first.versionId)
  expect(second.relations).toBe("failed")

  relations = "working"
  const repaired = await reprocess(file.entry.id)
  expect([first.versionId, second.versionId]).not.toContain(repaired.versionId)
  expect(repaired.relations).toBe("succeeded")

  // Nothing is left to do: no further version.
  expect(await reprocess(file.entry.id)).toEqual(repaired)
}, 60_000)

test("relations skipped above the vector-search limit are not run again while the Space is above it, and are once it is not", async () => {
  relations = "over the limit"
  await write("/other.md", "An unrelated note about the garden")
  const file = await write("/plan.md", "The rollout has three stages and an owner for each")

  const first = await reprocess(file.entry.id)
  expect(first.relations).toBe("skipped")
  // Another run would be skipped again, and would parse and embed the file for nothing.
  expect(await reprocess(file.entry.id)).toEqual(first)

  relations = "working"
  const repaired = await reprocess(file.entry.id)
  expect(repaired.versionId).not.toBe(first.versionId)
  expect(repaired.relations).toBe("succeeded")
  expect(await reprocess(file.entry.id)).toEqual(repaired)
}, 60_000)
