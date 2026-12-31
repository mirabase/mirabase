import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { readOverdueForgotten, sweepExpiredForgottenMemories } from "../cloud-api/forgotten-retention.js"
import { processUntilIdle } from "../ingest.js"
import { distillationReply, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { log } from "../observability/logger.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// What the retention does with a forgotten memory whose own entry or fact is gone, purged by another route: it erases
// what the forget still hides, closes the record once nothing is left, and never closes one that still holds text.

const FIRST = "周六上午我把旧机房的备份磁带搬去了北郊仓库"
const FORGOTTEN = `做过：${FIRST}`
const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const NONE_OVERDUE = { count: 0, tenants: 0, oldest_days: 0 }

let fixture: ApiKeyFixture
let admin: SeededApiKey

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const json = distillationReply(prompt.replace(/"text":"[^"\\]*\\n/u, "\"text\":\""))
    // A sentence about the budget always gets the same id, as a model does when a value changes.
    return Promise.resolve({ kind: "generated", json: json.replace(/fact_a_预算[^"]*/gu, "budget") })
  },
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  admin = await fixture.seedKey({ principalId: "principal-alice" })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

async function send<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fixture.appWithEnv(ENV).request(path, {
    method, headers: keyHeaders(admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  return await response.json() as T
}

const idle = () => processUntilIdle(fixture.engine)
const memoryPath = (id: string): string => `/v2/memories/${encodeURIComponent(id)}`
const forget = (id: string) => send("DELETE", memoryPath(id))

async function ingest(text: string, spaceId: string = TREE_SPACE): Promise<string> {
  const { entry_id: entryId } = await send<{ entry_id: string }>("POST", `/v2/spaces/${spaceId}/ingest`, { kind: "text", text })
  await idle()
  return entryId
}

async function writeMemory(text: string, spaceId: string = TREE_SPACE): Promise<string> {
  const { id } = await send<{ id: string }>("POST", "/v2/memories", { scope: "project", space_id: spaceId, kind: "decision", text })
  await idle()
  return id
}

async function purge(entryId: string): Promise<void> {
  await send("POST", `/v2/entries/${entryId}/purge`)
}

async function factId(entryId: string, statement: string = FORGOTTEN): Promise<string> {
  const row = (await fixture.admin.query<{ id: string }>(
    "SELECT id FROM facts WHERE strpos(id, $1) = 1 AND statement = $2", [`distill:${entryId}:`, statement],
  )).rows[0]
  if (row === undefined) throw new Error(`no fact: ${statement}`)
  return row.id
}

/** Every forget on record happened 31 days ago, and any wait after a failed run is over. */
async function expire(): Promise<void> {
  await fixture.admin.query(
    "UPDATE memory_relations SET created_at = created_at - interval '32 days', erase_retry_at = NULL WHERE relation = 'forgotten'",
  )
}

async function retryNow(): Promise<void> {
  await fixture.admin.query("UPDATE memory_relations SET erase_retry_at = NULL WHERE relation = 'forgotten'")
}

const sweep = () => sweepExpiredForgottenMemories(fixture.engine)
const overdue = () => readOverdueForgotten(fixture.engine)

async function records(): Promise<readonly string[]> {
  return (await fixture.admin.query<{ id: string }>(
    "SELECT related_memory_id AS id FROM memory_relations WHERE relation = 'forgotten' ORDER BY related_memory_id",
  )).rows.map((row) => row.id)
}

/** Rows that still hold this sentence, as a fact or as a quote. */
async function holding(statement: string, quote: string): Promise<number> {
  return (await fixture.admin.query<{ count: number }>(
    `SELECT ((SELECT count(*) FROM facts WHERE statement = $1) + (SELECT count(*) FROM claims WHERE statement = $1)
           + (SELECT count(*) FROM memory_provenance p JOIN observations o ON o.id = p.observation_id WHERE strpos(o.quote, $2) > 0))::int AS count`,
    [statement, quote],
  )).rows[0]?.count ?? -1
}

describe("a forgotten memory whose entry was purged by another route", () => {
  test("is closed once the purge has finished, and is no longer overdue", async () => {
    const id = await writeMemory("备份磁带每周六送去北郊仓库")
    await forget(id)
    await purge(id)
    await expire()

    // Requested, not finished: the text is still in the database, so the record stays and stays visible.
    expect(await sweep()).toBe(0)
    expect(await records()).toEqual([id])
    expect(await overdue()).toMatchObject({ count: 1 })

    await idle()
    await retryNow()
    expect(await sweep()).toBe(1)
    expect(await records()).toEqual([])
    expect(await overdue()).toEqual(NONE_OVERDUE)
    expect(await sweep()).toBe(0)
  })

  test("a purge that failed keeps the record open", async () => {
    const id = await writeMemory("备份磁带每周六送去北郊仓库")
    await forget(id)
    await purge(id)
    await fixture.admin.query("UPDATE entries SET deletion_status = 'cleanup_failed' WHERE id = $1", [id])
    await expire()
    const error = vi.spyOn(log, "error")
    expect(await sweep()).toBe(0)
    expect(await records()).toEqual([id])
    expect(error).toHaveBeenCalledWith("memory.forgotten_retention_overdue", { count: 1, tenants: 1, oldest_days: 32 })
  })

  test("what its forget hid beside it is erased: the fact it had corrected", async () => {
    const source = await ingest(`${FIRST}。\n第二句。`)
    const corrected = await factId(source)
    const { id } = await send<{ id: string }>("POST", `${memoryPath(corrected)}/correct`, { text: "磁带送去了南郊仓库" })
    await idle()
    await forget(id)
    await purge(id)
    await idle()
    await expire()
    // The purge does not reach the corrected fact: its source is the first entry.
    expect(await holding(FORGOTTEN, FIRST)).toBeGreaterThan(0)

    expect(await sweep()).toBe(1)
    expect(await holding(FORGOTTEN, FIRST)).toBe(0)
    expect(await records()).toEqual([])
    expect(await overdue()).toEqual(NONE_OVERDUE)
    // The rest of the source stays, and distilling it again does not write the sentence back.
    await send("PATCH", `/v2/entries/${source}`, { memory_exclude: true })
    await send("PATCH", `/v2/entries/${source}`, { memory_exclude: false })
    await idle()
    const statements = (await fixture.admin.query<{ statement: string }>("SELECT statement FROM facts WHERE status = 'active'")).rows
    expect(statements).toEqual([{ statement: "要做：第二句" }])
  })

  test("an older wording its forget hid beside it is purged, and the record waits for that purge too", async () => {
    const older = await writeMemory("备份磁带每周六送去北郊仓库")
    const { id } = await send<{ id: string }>("POST", `${memoryPath(older)}/correct`, { text: "备份磁带每周日送去南郊仓库" })
    await idle()
    await forget(id)
    await purge(id)
    await idle()
    await expire()
    const texts = async () => (await fixture.admin.query(
      "SELECT 1 FROM documents d JOIN versions v ON v.id = d.version_id WHERE v.entry_id = $1", [older])).rows.length
    expect(await texts()).toBeGreaterThan(0)

    expect(await sweep()).toBe(0)
    expect(await records()).toEqual([id, older].sort())
    await idle()
    expect(await texts()).toBe(0)
    // Waiting for a purge is not a failed attempt.
    expect((await fixture.admin.query("SELECT 1 FROM memory_relations WHERE erase_attempts > 0")).rows).toEqual([])
    await retryNow()
    expect(await sweep()).toBe(1)
    expect(await records()).toEqual([])
  })

  test("a copy of a forgotten fact in another entry is erased, although the record of the fact itself is gone", async () => {
    const first = await ingest(`${FIRST}。\n第一篇的第二句。`)
    const second = await ingest(`${FIRST}。\n第二篇的第二句。`)
    const copy = await factId(second)
    await forget(await factId(first))
    await purge(first)
    await idle()
    // The purge erased the first fact with its own `forgotten` row; the copy it hid is still there.
    expect(await records()).toEqual([copy])
    expect(await sweep()).toBe(0)
    expect(await holding(FORGOTTEN, FIRST)).toBeGreaterThan(0)

    await expire()
    expect(await overdue()).toMatchObject({ count: 1 })
    expect(await sweep()).toBe(1)
    expect(await holding(FORGOTTEN, FIRST)).toBe(0)
    expect(await records()).toEqual([])
    expect(await overdue()).toEqual(NONE_OVERDUE)
    await send("PATCH", `/v2/entries/${second}`, { memory_exclude: true })
    await send("PATCH", `/v2/entries/${second}`, { memory_exclude: false })
    await idle()
    const statements = (await fixture.admin.query<{ statement: string }>("SELECT statement FROM facts WHERE status = 'active'")).rows
    expect(statements).toEqual([{ statement: "要做：第二篇的第二句" }])
  })

  test("a fact the purge kept because another entry quotes it is erased", async () => {
    const first = await ingest(`${FIRST}。\n第一篇的第二句。`)
    const other = await ingest("无关的一句。")
    const id = await factId(first)
    await fixture.admin.query(
      "UPDATE facts SET sources = sources || jsonb_build_array(jsonb_build_object('rawEventId', $2::text, 'quote', $3::text)) WHERE id = $1",
      [id, other, FIRST],
    )
    await forget(id)
    await purge(first)
    await idle()
    await expire()
    expect(await records()).toEqual([id])
    expect(await holding(FORGOTTEN, FIRST)).toBeGreaterThan(0)

    expect(await sweep()).toBe(1)
    expect(await holding(FORGOTTEN, FIRST)).toBe(0)
    expect(await records()).toEqual([])
  })

  test("goes with its deleted Space", async () => {
    const space = await send<{ id: string }>("POST", "/v2/spaces", { name: "旧机房" })
    const id = await writeMemory("备份磁带每周六送去北郊仓库", space.id)
    await forget(id)
    await send("DELETE", `/v2/spaces/${space.id}?confirm_name=${encodeURIComponent("旧机房")}`)
    await idle()
    await expire()
    expect(await sweep()).toBe(1)
    expect(await overdue()).toEqual(NONE_OVERDUE)
  })
})

test("a forgotten memory is erased although neither the Space owner nor who forgot exists any more", async () => {
  const space = await send<{ id: string }>("POST", "/v2/spaces", { name: "旧机房" })
  const source = await ingest(`${FIRST}。\n第二句。`, space.id)
  await forget(await factId(source))
  const written = await writeMemory("备份磁带每周六送去北郊仓库", space.id)
  await forget(written)
  await fixture.admin.query("UPDATE memory_relations SET reason = 'api:{\"principal_id\":\"principal-gone\"}' WHERE relation = 'forgotten'")
  await fixture.admin.query("UPDATE collections SET owner_principal_id = NULL WHERE id = $1", [space.id])
  await expire()

  // The fact goes at once; the written memory is purged by a job and its record waits for it.
  expect(await sweep()).toBe(1)
  expect(await holding(FORGOTTEN, FIRST)).toBe(0)
  expect(await records()).toEqual([written])
  await idle()
  await retryNow()
  expect(await sweep()).toBe(1)
  expect(await records()).toEqual([])
  expect((await fixture.admin.query("SELECT 1 FROM documents WHERE content LIKE '%北郊仓库%' AND version_id IN (SELECT id FROM versions WHERE entry_id = $1)", [written])).rows).toEqual([])
})

test("a memory that is in effect again is neither erased nor closed", async () => {
  const source = await ingest(`${FIRST}。\n第二句。`)
  const id = await factId(source)
  await forget(id)
  await fixture.admin.query("UPDATE facts SET status = 'active' WHERE id = $1", [id])
  await expire()
  expect(await sweep()).toBe(0)
  expect(await records()).toEqual([id])
  expect(await holding(FORGOTTEN, FIRST)).toBeGreaterThan(0)
  expect(await overdue()).toMatchObject({ count: 1 })
})

test("only what the forget recorded goes: its memory, restored since and in the trash, is left alone", async () => {
  const source = await ingest(`${FIRST}。\n第二句。`)
  const corrected = await factId(source)
  const { id } = await send<{ id: string }>("POST", `${memoryPath(corrected)}/correct`, { text: "磁带送去了南郊仓库" })
  await idle()
  await forget(id)
  await fixture.admin.query("DELETE FROM memory_relations WHERE relation = 'forgotten' AND related_memory_id = $1", [id])
  await expire()
  expect(await sweep()).toBe(1)
  expect(await holding(FORGOTTEN, FIRST)).toBe(0)
  expect((await fixture.admin.query("SELECT deletion_mode FROM entries WHERE id = $1 AND tenant = $2", [id, TREE_TENANT])).rows)
    .toEqual([{ deletion_mode: "delete" }])
})

test("a new candidate that an edit stored under the id of a forgotten one is neither erased nor suppressed", async () => {
  const writer = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
  const put = async (path: string, text: string): Promise<string> => {
    const response = await fixture.appWithEnv(ENV).request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}`, {
      method: "PUT", headers: { ...keyHeaders(writer.token), "content-type": "text/plain" }, body: text,
    })
    expect(response.status, await response.clone().text()).toBeLessThan(300)
    await idle()
    return (await response.json() as { entry: { id: string } }).entry.id
  }
  const first = await put("/a.md", "预算是五百万。第一篇的第二句。")
  const second = await put("/b.md", "预算是五百万。第二篇的第二句。")
  await forget(`distill:${first}:budget`)
  await purge(first)
  await idle()
  await put("/b.md", "预算是六百万。第二篇的第二句。")
  await expire()

  expect(await sweep()).toBe(0)
  expect((await fixture.admin.query("SELECT statement, review_state FROM facts WHERE id = $1", [`distill:${second}:budget`])).rows)
    .toEqual([{ statement: "做过：预算是六百万", review_state: "pending" }])
  expect((await fixture.admin.query("SELECT 1 FROM fact_suppressions")).rows).toEqual([])
  expect(await overdue()).toMatchObject({ count: 1 })
}, 120_000)
