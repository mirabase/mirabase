import { afterEach, expect, test } from "vitest"

import { DeveloperContextResponseSchema, type DeveloperContextResponse } from "../cloud-api/resources/developer-retrieval-contract.js"
import { processUntilIdle } from "../ingest.js"
import { renderPrometheus } from "../observability/metrics.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// `MIRABASE_CONTEXT_MEMORY_READ_LIMIT`: the memories a context request reads are
// bounded, and the final check reads back only the memories the pack delivered. Unset, both are as before.

const CONTEXT = "/v2/retrieval/context"

let fixture: ApiKeyFixture | undefined
let admin: SeededApiKey

afterEach(async () => {
  await fixture?.close()
  fixture = undefined
})

async function start(env: Readonly<Record<string, string>> = {}): Promise<ApiKeyFixture> {
  const opened = await createApiKeyFixture({
    engineEnv: { ...FILE_ENV, MIRABASE_CONTEXT_TASK_MEMORY: "off", ...env },
    searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  fixture = opened
  admin = await opened.seedKey({ principalId: "principal-alice" })
  return opened
}

function post(opened: ApiKeyFixture, path: string, body: unknown): Promise<Response> {
  return Promise.resolve(opened.appWithEnv(FILE_ENV).request(path, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) }))
}

async function remember(opened: ApiKeyFixture, text: string): Promise<string> {
  const response = await post(opened, "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "preference", text })
  expect(response.status, await response.clone().text()).toBe(201)
  return (await response.json() as { id: string }).id
}

async function context(opened: ApiKeyFixture): Promise<DeveloperContextResponse> {
  const response = await post(opened, CONTEXT, { render: "json", purpose: "task", task: "Plan the release" })
  expect(response.status, await response.clone().text()).toBe(200)
  return DeveloperContextResponseSchema.parse(await response.json())
}

const viewEntries = (result: DeveloperContextResponse): readonly (string | undefined)[] =>
  (result.memory_view?.sections ?? []).map((section) => section.source_ref.entry_id)

function redos(): number {
  const match = /^mirabase_context_evidence_redos_total\{outcome="recovered"\} (\d+)/mu.exec(renderPrometheus())
  return match === null ? 0 : Number(match[1])
}

/** Two project memories, the second recorded a second later than the first. */
async function twoMemories(opened: ApiKeyFixture): Promise<{ readonly older: string; readonly newer: string }> {
  const older = await remember(opened, "Prefers short release notes")
  const newer = await remember(opened, "Prefers releases on Wednesdays")
  await processUntilIdle(opened.engine)
  await opened.admin.query("UPDATE versions SET created_at = created_at - interval '1 hour' WHERE entry_id = $1", [older])
  return { older, newer }
}

test("unset: every visible memory is read, as before", async () => {
  const opened = await start()
  const { older, newer } = await twoMemories(opened)
  expect(new Set(viewEntries(await context(opened)))).toEqual(new Set([older, newer]))
})

test("a limit bounds the read: the most recently recorded memories are the ones read", async () => {
  const opened = await start({ MIRABASE_CONTEXT_MEMORY_READ_LIMIT: "1" })
  const { newer } = await twoMemories(opened)
  expect(viewEntries(await context(opened))).toEqual([newer])
})

/**
 * A memory hidden before the request comes back while the pack is built (the trace is written after packing and before
 * the final check). It was not delivered, so with the limit set the pack stands; without it, the whole view is compared
 * and the service builds the pack again.
 */
async function restoredDuringPacking(env: Readonly<Record<string, string>>): Promise<{ readonly result: DeveloperContextResponse; readonly redone: number; readonly hidden: string }> {
  const opened = await start(env)
  const { older: hidden, newer } = await twoMemories(opened)
  await opened.admin.query("UPDATE entries SET deleted = TRUE WHERE id = $1", [hidden])
  expect(viewEntries(await context(opened))).toEqual([newer])
  await opened.admin.query(`
    CREATE FUNCTION test_restore_memory() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE entries SET deleted = FALSE WHERE id = '${hidden}' AND deleted = TRUE;
      RETURN NEW;
    END $$`)
  await opened.admin.query("CREATE TRIGGER test_restore_memory BEFORE INSERT ON recall_traces FOR EACH ROW EXECUTE FUNCTION test_restore_memory()")
  const before = redos()
  const result = await context(opened)
  return { result, redone: redos() - before, hidden }
}

test("with a limit, the final check reads back only what was delivered: a memory that appeared meanwhile is no reason to redo", async () => {
  const { result, redone } = await restoredDuringPacking({ MIRABASE_CONTEXT_MEMORY_READ_LIMIT: "50" })
  expect(redone).toBe(0)
  expect(result.memory_view?.sections).toHaveLength(1)
})

test("without a limit, the whole view is compared as before, and a memory that appeared meanwhile makes the service redo the pack", async () => {
  const { result, redone, hidden } = await restoredDuringPacking({})
  expect(redone).toBe(1)
  expect(viewEntries(result)).toContain(hidden)
})

test("with a limit, a delivered memory gone while the pack is built still makes the service redo it without that memory", async () => {
  const opened = await start({ MIRABASE_CONTEXT_MEMORY_READ_LIMIT: "50" })
  const { older, newer } = await twoMemories(opened)
  await opened.admin.query(`
    CREATE FUNCTION test_drop_memory() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE entries SET deleted = TRUE WHERE id = '${newer}' AND deleted = FALSE;
      RETURN NEW;
    END $$`)
  await opened.admin.query("CREATE TRIGGER test_drop_memory BEFORE INSERT ON recall_traces FOR EACH ROW EXECUTE FUNCTION test_drop_memory()")
  const before = redos()
  const result = await context(opened)
  expect(redos() - before).toBe(1)
  expect(viewEntries(result)).toEqual([older])
})
