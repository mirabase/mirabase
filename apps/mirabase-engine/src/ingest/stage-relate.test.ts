import { afterEach, expect, test } from "vitest"

import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { FILE_ENV, FILES, fileClient, type FileClient, type FileWriteBody } from "../developer-api/file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "../developer-api/tree-test-support.js"
import { processUntilIdle } from "../ingest.js"
import { captureLogs } from "../observability/logger.js"
import { readEntryKnowledgeRows } from "../ontology/claims-store.js"
import { createPgEntryCentroidCandidateIndex } from "../search-projection/pg-candidate-index.js"

// Supersession with the in-database vector search: which files are candidates, and what happens above the number of
// files one query may score (`MIRABASE_PG_DENSE_MAX_POINTS`).

const ENV = {
  ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_EMBEDDING: "hash", MIRABASE_RERANK: "none",
  MIRABASE_SEARCH_PROJECTION_STORE: "pg", MIRABASE_PG_DENSE_SEARCH: "on",
  MIRABASE_DEVELOPER_PROCESSING_EVENTS: "on", MIRABASE_KNOWLEDGE_MAP: "on", MIRABASE_KNOWLEDGE_ONTOLOGY: "shadow",
}
const HANDBOOK = "The onboarding handbook explains how a rollout proceeds in three stages, who signs off each stage, which metrics " +
  "are watched for a full day before the next stage opens, and how a rollback is recorded with its cause and follow-up. ".repeat(3)

let opened: ApiKeyFixture | undefined

afterEach(async () => {
  await opened?.close()
  opened = undefined
})

type World = {
  readonly fixture: ApiKeyFixture
  readonly files: FileClient
  readonly otherSpace: FileClient
  readonly send: (method: string, path: string, body?: unknown) => Promise<Response>
  readonly write: (path: string, text: string, files?: FileClient) => Promise<FileWriteBody>
  readonly supersededBy: (file: FileWriteBody) => Promise<string | null | undefined>
  /** The number of files one candidate query may score, below the range the environment variable accepts. */
  readonly limitTo: (maxPoints: number) => void
}

async function open(): Promise<World> {
  const fixture = await createApiKeyFixture({ engineEnv: ENV })
  opened = fixture
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const admin: SeededApiKey = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(ENV)
  const send = async (method: string, path: string, body?: unknown): Promise<Response> => {
    const response = await app.request(path, { method, headers: keyHeaders(admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    if (response.status >= 300) throw new Error(`${method} ${path}: ${String(response.status)} ${await response.text()}`)
    return response
  }
  const other = await (await send("POST", "/v2/spaces", { name: "Other" })).json() as { id: string }
  const files = fileClient(app, () => admin.token, FILES)
  return {
    fixture, files, send,
    otherSpace: fileClient(app, () => admin.token, `/v2/spaces/${other.id}/files`),
    write: async (path, text, target = files) => {
      const receipt = await target.write(path, text)
      await processUntilIdle(fixture.engine)
      return receipt
    },
    supersededBy: async (file) => (await fixture.admin.query<{ superseded_by: string | null }>(
      "SELECT superseded_by FROM entries WHERE id = $1", [file.entry.id])).rows[0]?.superseded_by,
    limitTo: (maxPoints) => {
      Object.assign(fixture.engine, { entryCentroidCandidateIndex: createPgEntryCentroidCandidateIndex({ db: fixture.engine.db, maxPoints }) })
    },
  }
}

test("files of another Space take no candidate slot, so an older copy in the same Space is still found", async () => {
  const { fixture, write, otherSpace, supersededBy } = await open()
  const older = await write("/handbook.md", HANDBOOK)
  // As many as one search returns. The name counts towards the vector, so all are closer to the new file than the older
  // copy is.
  for (let index = 0; index < 50; index += 1) await write(`/${String(index)}/handbook-v2.md`, HANDBOOK, otherSpace)
  // They hid each other; a hidden file is no candidate.
  await fixture.admin.query("UPDATE entries SET superseded_by = NULL")
  const newer = await write("/handbook-v2.md", HANDBOOK)
  expect(await supersededBy(older)).toBe(newer.entry.id)
}, 180_000)

test("files of another Space do not count towards the limit, and an edited file hides its older copy again", async () => {
  const { fixture, write, otherSpace, supersededBy, limitTo } = await open()
  limitTo(2)
  for (const name of ["a", "b", "c"]) await write(`/${name}.md`, `${name}: an unrelated note`, otherSpace)
  const older = await write("/handbook.md", HANDBOOK)
  const newer = await write("/handbook-v2.md", HANDBOOK)
  expect(await supersededBy(older)).toBe(newer.entry.id)
  const edited = await write("/handbook-v2.md", `${HANDBOOK}\n\nA rollback is reviewed within a week.\n`)
  expect(edited.entry.id).toBe(newer.entry.id)
  expect(edited.version_id).not.toBe(newer.version_id)
  expect(await supersededBy(older)).toBe(newer.entry.id)
  const failed = await fixture.admin.query("SELECT stage FROM jobs WHERE status IN ('failed', 'dead')")
  expect(failed.rows).toEqual([])
}, 120_000)

test("a Space above the limit skips supersession, says so, and still refreshes the knowledge; reprocessing decides later", async () => {
  const { fixture, write, send, supersededBy, limitTo } = await open()
  const text = `${HANDBOOK}\n\nAlice Chen reports to Bob Li.\n`
  const older = await write("/handbook.md", text)
  await write("/note.md", "An unrelated note")
  limitTo(2)
  const logs = captureLogs()
  let newer: FileWriteBody
  try {
    newer = await write("/handbook-v2.md", text)
    expect(logs.lines().filter((line) => line["event"] === "stage_relate.supersede_skipped"))
      .toEqual([expect.objectContaining({ reason: "dense_scope_too_large", entry_id: newer.entry.id })])
  } finally {
    logs.restore()
  }
  const relate = await fixture.admin.query("SELECT status, attempts FROM jobs WHERE version_id = $1 AND stage = 'relate'", [newer.version_id])
  expect(relate.rows).toEqual([expect.objectContaining({ status: "done" })])
  expect((await readEntryKnowledgeRows(fixture.admin, TREE_TENANT, newer.entry.id)).claims).not.toEqual([])
  expect(await supersededBy(older)).toBeNull()
  const status = async (versionId: string) => await (await send("GET", `/v2/versions/${versionId}/status`)).json() as unknown
  expect(await status(newer.version_id)).toMatchObject({ state: "processed", degraded: true, enrichments: { relations: "skipped" } })
  const changes = `/v2/spaces/${TREE_SPACE}/changes`
  const { cursor } = await (await send("GET", changes)).json() as { cursor: string }
  const events = await (await send("GET", `${changes}?cursor=${cursor.replace(/\.\d+$/u, ".0")}&ops=processed`)).json() as { data: unknown[] }
  expect(events.data).toContainEqual(expect.objectContaining({ version_id: newer.version_id, degraded: true }))

  limitTo(100)
  const again = await (await send("POST", `/v2/entries/${newer.entry.id}/reprocess`)).json() as { version_id: string }
  await processUntilIdle(fixture.engine)
  expect(await supersededBy(older)).toBe(newer.entry.id)
  expect(await status(again.version_id)).toMatchObject({ state: "processed", degraded: false, enrichments: { relations: "succeeded" } })
}, 120_000)
