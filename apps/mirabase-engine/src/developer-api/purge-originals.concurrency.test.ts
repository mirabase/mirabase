import { afterEach, beforeEach, expect, test, vi } from "vitest"

import type { Db } from "@mirabase/database"
import { reclaimBranch } from "../branches/erase.js"
import type { Engine } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { sweepExpiredBranches } from "../lifecycle/branch-retention.js"
import { purgeEntryClosure } from "../lifecycle/purge.js"
import { PURGE_LOCK_WAIT_MS } from "../lifecycle/purge-relational.js"
import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { branchClient, SPACE_ROOT, type BranchClient } from "./branch-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// A file and its copy, or a branch and its child, share one object in the object store. Whoever lets go of it last has to
// delete it, also when both let go at the same moment, and also when the process stops halfway: nothing lists the bucket,
// so an object without a row that names it stays forever.

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let store: MemoryObjectStore
let admin: SeededApiKey
let holder: Db
let poller: Db
let files: FileClient
let branches: BranchClient
let pids: readonly number[]

beforeEach(async () => {
  schema = await openSharedSchema()
  store = createMemoryObjectStore()
  const shared = {
    objectStore: store, captureOriginStore: "object" as const, engineEnv: FILE_ENV, dataDir: schema.dataDir,
    searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  }
  first = await createApiKeyFixture(shared)
  second = await createApiKeyFixture({ ...shared, provision: false })
  await first.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await first.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
  poller = await schema.open()
  const app = first.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  branches = branchClient(() => app, () => admin.token)
  pids = [await backendPidOf(first.engine.db), await backendPidOf(second.engine.db)]
})

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.allSettled([first.close(), second.close()])
  await schema.dispose()
})

async function post(path: string, body?: unknown): Promise<Response> {
  const response = await first.appWithEnv(FILE_ENV).request(path, {
    method: "POST", headers: keyHeaders(admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  return response
}

/** A file and its copy, both processed. Returns the entry ids and the one object they share. */
async function fileAndCopy(): Promise<{ readonly original: string; readonly copy: string; readonly objectRef: string }> {
  const original = (await files.write("/a.md", "secret")).entry.id
  const copied = await post(`${SPACE_ROOT}/tree/operations`, { operations: [{ op: "copy", from: "/a.md", to: "/b.md" }] })
  const copy = (await copied.json() as { copies: { entry_id: string }[] }).copies[0]?.entry_id ?? ""
  await processUntilIdle(first.engine)
  const refs = await poller.query<{ object_ref: string }>("SELECT DISTINCT object_ref FROM captures")
  expect(refs.rows).toHaveLength(1)
  const objectRef = refs.rows[0]?.object_ref ?? ""
  expect(store.hasObject(objectRef)).toBe(true)
  return { original, copy, objectRef }
}

const purge = (engine: Engine, entryId: string) => purgeEntryClosure(engine, TREE_TENANT, entryId, { lockWaitMs: PURGE_LOCK_WAIT_MS })

async function phaseOf(entryId: string): Promise<string | undefined> {
  return (await poller.query<{ phase: string }>("SELECT phase FROM lifecycle_purges WHERE entry_id = $1", [entryId])).rows[0]?.phase
}

async function recordedReleases(): Promise<number> {
  return (await poller.query("SELECT 1 FROM branch_released_blobs")).rows.length
}

/** Starts both while a third connection holds the Space, and lets them go once both wait to delete their rows. */
async function atTheSameTime(a: () => Promise<void>, b: () => Promise<void>): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM collections WHERE id = $1 FOR UPDATE", [TREE_SPACE])
  const both = [trackSettled(a()), trackSettled(b())]
  await waitUntil("both to wait for their rows", async () =>
    both.some((one) => one.settled()) || (await lockWaitingPids(poller, pids)).length === 2)
  expect(both.map((one) => one.settled())).toEqual([false, false])
  await holder.exec("COMMIT")
  await Promise.all(both.map((one) => one.promise))
}

test("a file and its copy purged at the same time: the original they share is deleted", async () => {
  const { original, copy, objectRef } = await fileAndCopy()
  for (const id of [original, copy]) await post(`/v2/entries/${id}/purge`)
  await atTheSameTime(() => purge(first.engine, original), () => purge(second.engine, copy))
  expect(store.hasObject(objectRef)).toBe(false)
  expect([await phaseOf(original), await phaseOf(copy)]).toEqual(["completed", "completed"])
  expect(await recordedReleases()).toBe(0)
})

test("a purge keeps the original while the copy is live, and the purge of the copy deletes it, also with the developer API off", async () => {
  const { original, copy, objectRef } = await fileAndCopy()
  await post(`/v2/entries/${original}/purge`)
  await purge(first.engine, original)
  expect(await phaseOf(original)).toBe("completed")
  expect(store.hasObject(objectRef)).toBe(true)
  expect(await recordedReleases()).toBe(0)
  expect(await (await files.get("/b.md")).text()).toBe("secret")

  await post(`/v2/entries/${copy}/purge`)
  const off = { ...first.engine, env: {}, changeFeed: { ...first.engine.changeFeed, enabled: false } }
  await purge(off, copy)
  expect(store.hasObject(objectRef)).toBe(false)
})

test("a purge that stops after its rows are gone is not completed, and its retry deletes the bytes on main and on a branch", async () => {
  const { entry } = await files.write("/a.md", "secret")
  await processUntilIdle(first.engine)
  const branch = await branches.create("work")
  await branches.write(branch.id, "/a.md", "secret, rewritten")
  const before = store.objectCount()
  await post(`/v2/entries/${entry.id}/purge`)
  const unreachable = vi.spyOn(store, "deleteUpload").mockRejectedValue(new Error("object store unreachable"))
  await expect(purge(first.engine, entry.id)).rejects.toThrow("object store unreachable")
  expect((await poller.query("SELECT 1 FROM captures")).rows).toEqual([])
  expect((await poller.query("SELECT 1 FROM branch_nodes WHERE object_ref IS NOT NULL")).rows).toEqual([])
  expect(await phaseOf(entry.id)).toBe("relational_completed")
  expect(store.objectCount()).toBe(before)

  unreachable.mockRestore()
  await purge(second.engine, entry.id)
  expect(await phaseOf(entry.id)).toBe("completed")
  expect(store.objectCount()).toBe(0)
  expect(await recordedReleases()).toBe(0)
})

test("the same bytes written to another branch while the purge waits for the Space: their object and their storage are released too", async () => {
  const { entry } = await files.write("/a.md", "secret")
  await processUntilIdle(first.engine)
  const early = await branches.create("early")
  await branches.write(early.id, "/early.md", "secret")
  const late = await branches.create("late")
  await branches.write(late.id, "/late.md", "public")
  await post(`/v2/entries/${entry.id}/purge`)
  // As a branch write that holds the Space and commits its row after the purge has started.
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM collections WHERE id = $1 FOR UPDATE", [TREE_SPACE])
  await holder.exec("UPDATE branch_nodes SET sha256 = (SELECT sha256 FROM branch_nodes WHERE path = '/early.md') WHERE path = '/late.md'")
  const purging = trackSettled(purge(second.engine, entry.id))
  await waitUntil("the purge to wait for the Space", async () => purging.settled() || (await lockWaitingPids(poller, pids)).length === 1)
  expect(purging.settled()).toBe(false)
  await holder.exec("COMMIT")
  await purging.promise
  expect((await poller.query("SELECT 1 FROM branch_nodes")).rows).toEqual([])
  expect(store.objectCount()).toBe(0)
  const used = await poller.query<{ used: string }>("SELECT COALESCE(sum(used), 0)::text AS used FROM api_usage_counters WHERE metric = 'storage_bytes'")
  expect(used.rows).toEqual([{ used: "0" }])
})

test("the sweep deletes what an unfinished purge left", async () => {
  const { original, copy, objectRef } = await fileAndCopy()
  await post(`/v2/entries/${original}/purge`)
  await purge(first.engine, original)
  await post(`/v2/entries/${copy}/purge`)
  vi.spyOn(store, "deleteUpload").mockRejectedValueOnce(new Error("object store unreachable"))
  await expect(purge(first.engine, copy)).rejects.toThrow("object store unreachable")
  expect(store.hasObject(objectRef)).toBe(true)
  expect(await sweepExpiredBranches(first.engine)).toMatchObject({ released: 1 })
  expect(store.hasObject(objectRef)).toBe(false)
  expect(await recordedReleases()).toBe(0)
})

test("without an object store the purge fails before it deletes a row", async () => {
  const { original } = await fileAndCopy()
  await post(`/v2/entries/${original}/purge`)
  const { objects: _objects, ...unconfigured } = first.engine
  await expect(purge(unconfigured, original)).rejects.toMatchObject({ code: "object_store_unavailable", status: 503 })
  expect(await phaseOf(original)).toBe("prepared")
  expect((await poller.query("SELECT 1 FROM captures")).rows).toHaveLength(2)
})

test("a branch and its child reclaimed at the same time: the bytes they share are deleted", async () => {
  const parent = await branches.create("parent")
  await branches.write(parent.id, "/a.md", "shared")
  const child = await branches.create("child", { from: parent.id })
  expect(store.objectCount()).toBe(1)
  await poller.query("UPDATE branches SET state = 'abandoned', closed_at = now()")
  const row = (id: string) => ({ id, space_id: TREE_SPACE })
  await atTheSameTime(() => reclaimBranch(first.engine, TREE_TENANT, row(parent.id)), () => reclaimBranch(second.engine, TREE_TENANT, row(child.id)))
  expect((await poller.query("SELECT 1 FROM branches")).rows).toEqual([])
  expect(store.objectCount()).toBe(0)
  expect(await recordedReleases()).toBe(0)
})
