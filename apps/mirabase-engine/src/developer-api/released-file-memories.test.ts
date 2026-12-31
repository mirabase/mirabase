import { afterEach, expect, test } from "vitest"

import { moveEntryAcrossSpaces } from "../entries/entry-space-move.js"
import { REVISION_PAIRS } from "../entries/revision-pairs-test-support.js"
import { withEngineTenant } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, scriptedDistiller, textParsers } from "../ingest/distill-test-support.js"
import { recheckSupersessions } from "../ingest/supersession-recheck.js"
import { FakeEntryCentroidCandidateIndex, FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Memories are extracted some time after a file is published. A file hidden by its newer version in between was never
// extracted: the run found nothing to read, and nothing scheduled another when the file became visible again.

const ENV = {
  ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  // Longer than the test: a distillation runs only when `distill` makes it due.
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "3600",
}
const COPY = REVISION_PAIRS.find((pair) => pair.name === "exact copy in one folder")!
const OLDER = "/hr/handbook.md"
const NEWER = "/hr/handbook (1).md"

type World = {
  readonly fixture: ApiKeyFixture
  readonly files: FileClient
  readonly send: (method: string, path: string) => Promise<Response>
  readonly add: (path: string, text: string) => Promise<string>
  /** Runs every distillation that is queued. */
  readonly distill: () => Promise<void>
  /** How often the model was asked about the entry. */
  readonly asked: (entryId: string) => number
  readonly memories: (entryId: string) => Promise<readonly string[]>
  readonly hiddenBy: (entryId: string) => Promise<string | null | undefined>
}

let opened: ApiKeyFixture | undefined

afterEach(async () => {
  await opened?.close()
  opened = undefined
})

async function open(): Promise<World> {
  const similar = new FakeEntryCentroidCandidateIndex()
  const distiller = scriptedDistiller(["ok"])
  const fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { entryCentroidCandidateIndex: similar, distiller },
  })
  opened = fixture
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const owner = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(ENV)
  const files = fileClient(app, () => owner.token)
  return {
    fixture, files,
    send: (method, path) => Promise.resolve(app.request(path, { method, headers: keyHeaders(owner.token) })),
    add: async (path, text) => {
      const receipt = await files.write(path, text)
      await processUntilIdle(fixture.engine)
      const stored = await fixture.admin.query<{ id: string; current_version_id: string }>(
        "SELECT id, current_version_id FROM entries WHERE current_version_id IS NOT NULL ORDER BY id")
      similar.returns(stored.rows.map((row) => ({ entryId: row.id, sourceVersionId: row.current_version_id, score: 0.995 })))
      return receipt.entry.id
    },
    distill: async () => {
      await fixture.admin.query("UPDATE jobs SET run_after = now() WHERE stage = 'distill' AND status = 'queued'")
      await processUntilIdle(fixture.engine)
    },
    asked: (entryId) => distiller.prompts.filter((prompt) => promptEvent(prompt).id === entryId).length,
    memories: async (entryId) => (await fixture.admin.query<{ statement: string }>(
      `SELECT f.statement FROM entry_distillations d JOIN facts f ON f.id = ANY(d.fact_ids) AND f.status = 'active'
        WHERE d.entry_id = $1 ORDER BY f.statement`, [entryId])).rows.map((row) => row.statement),
    hiddenBy: async (entryId) => (await fixture.admin.query<{ superseded_by: string | null }>(
      "SELECT superseded_by FROM entries WHERE id = $1", [entryId])).rows[0]?.superseded_by,
  }
}

/** Two files, the older hidden by the newer before its memories were extracted. */
async function hiddenBeforeDistillation(world: World): Promise<readonly [string, string]> {
  const older = await world.add(OLDER, COPY.older.content)
  const newer = await world.add(NEWER, COPY.newer.content)
  expect(await world.hiddenBy(older)).toBe(newer)
  await world.distill()
  expect([world.asked(older), world.asked(newer)]).toEqual([0, 1])
  return [older, newer]
}

const OTHER_TEXT = "The canteen opens at eleven and closes at three. Lunch is free on the first Monday of each month.\n".repeat(6)

const RELEASES: readonly (readonly [string, (world: World, older: string, newer: string) => Promise<unknown>])[] = [
  ["deleted", (world) => world.files.remove(NEWER)],
  ["purged", (world, _older, newer) => world.send("DELETE", `/v2/entries/${newer}?mode=purge`)],
  ["rewritten", (world) => world.add(NEWER, OTHER_TEXT)],
  ["emptied", (world) => world.add(NEWER, " \n")],
  ["moved to another Space", async (world, _older, newer) => {
    await world.fixture.admin.query(
      `INSERT INTO collections (tenant, id, name, owner_principal_id) SELECT tenant, 'col-archive', 'Archive', owner_principal_id FROM collections WHERE id = $1`, [TREE_SPACE])
    // Only entries without a path are moved this way.
    await world.fixture.admin.query("DELETE FROM path_nodes WHERE entry_id = $1", [newer])
    expect(await moveEntryAcrossSpaces(withEngineTenant(world.fixture.engine, "tenant-acme"), {
      entryId: newer, sourceCollectionId: TREE_SPACE, targetCollectionId: "col-archive",
    })).toEqual({ kind: "moved" })
  }],
  ["found to be another document by the recheck", async (world, older) => {
    await world.fixture.admin.query(
      "UPDATE documents SET content = $2 WHERE version_id = (SELECT current_version_id FROM entries WHERE id = $1)", [older, OTHER_TEXT])
    expect(await recheckSupersessions(world.fixture.engine)).toEqual({ checked: 1, released: 1 })
  }],
]

test.each(RELEASES)("a hidden file gets its memories when the newer one is %s", async (_name, release) => {
  const world = await open()
  const [older, newer] = await hiddenBeforeDistillation(world)
  await release(world, older, newer)
  await processUntilIdle(world.fixture.engine)
  expect(await world.hiddenBy(older)).toBeNull()
  await world.distill()
  expect(await world.memories(older)).not.toEqual([])
})

test("a hidden file released while it is in the trash gets its memories when it is restored", async () => {
  const world = await open()
  const [older, newer] = await hiddenBeforeDistillation(world)
  // Deleted and not cleaned up yet, so the restore reprocesses nothing.
  expect((await world.files.remove(OLDER)).status).toBe(200)
  await world.fixture.admin.query("UPDATE jobs SET run_after = now() + interval '1 day' WHERE entry_id = $1 AND stage = 'cleanup'", [older])
  await world.files.remove(NEWER)
  await processUntilIdle(world.fixture.engine)
  expect(await world.hiddenBy(older)).toBeNull()
  await world.distill()
  expect(world.asked(older)).toBe(0)

  const restored = await world.send("POST", `/v2/entries/${older}/restore`)
  expect(restored.status, await restored.clone().text()).toBeLessThan(300)
  await world.distill()
  expect(await world.memories(older)).not.toEqual([])
  expect(newer).not.toBe(older)
})

test("a file whose memories were extracted before it was hidden is not sent to the model again", async () => {
  const world = await open()
  const older = await world.add(OLDER, COPY.older.content)
  await world.distill()
  const before = await world.memories(older)
  expect(before).not.toEqual([])
  const newer = await world.add(NEWER, COPY.newer.content)
  await world.distill()
  expect(await world.hiddenBy(older)).toBe(newer)
  // As after an upgrade that changed the prompt: the stored fingerprint no longer matches.
  await world.fixture.admin.query("UPDATE entry_distillations SET fingerprint = 'earlier-prompt' WHERE entry_id = $1", [older])

  await world.files.remove(NEWER)
  await processUntilIdle(world.fixture.engine)
  await world.distill()
  expect(await world.hiddenBy(older)).toBeNull()
  expect(world.asked(older)).toBe(1)
  expect(await world.memories(older)).toEqual(before)
})

test("a memory forgotten while the older file was hidden does not come back with it", async () => {
  const world = await open()
  const [older, newer] = await hiddenBeforeDistillation(world)
  // The heading is in both files; the other memory quotes the file name.
  const heading = (await world.fixture.admin.query<{ id: string; statement: string }>(
    "SELECT f.id, f.statement FROM entry_distillations d JOIN facts f ON f.id = ANY(d.fact_ids) WHERE d.entry_id = $1 AND f.statement LIKE '%Onboarding handbook%'", [newer])).rows
  expect(heading).toHaveLength(1)
  const response = await world.send("DELETE", `/v2/memories/${encodeURIComponent(heading[0]!.id)}`)
  expect(response.status, await response.clone().text()).toBeLessThan(300)

  await world.files.remove(NEWER)
  await processUntilIdle(world.fixture.engine)
  await world.distill()
  const memories = await world.memories(older)
  expect(memories).toHaveLength(1)
  expect(memories).not.toContain(heading[0]!.statement)
})
