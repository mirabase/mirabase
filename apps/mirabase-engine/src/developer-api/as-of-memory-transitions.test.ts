import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { distillationReply, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { withEngineTenant } from "../engine.js"
import { ingestFacts } from "../memory/facts.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { AS_OF_CONTRACT_ENV, type AsOfContract } from "./as-of-contract-config.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Architecture, phase 2: `memory_transitions` (core migration `memory-transitions`) records when a distilled
// fact's review state or wording changed. Under the `2026-12` contract a read at a moment rebuilds the fact from them;
// under `2026-11` (the default) every read is as before, and these tests pin the difference. Real routes, keys,
// database and worker; the distillation model is scripted. Moments are read from the database clock between writes.

const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const FIRST = "周六上午我把旧机房的备份磁带搬去了北郊仓库"
const SECOND = "下周一要核对恢复手册的第三步"
const NOTE = `${FIRST}。\n${SECOND}。`
const DID = `做过：${FIRST}`
const TODO = `要做：${SECOND}`
const REWORDED = "做过：周六上午把备份磁带搬到了北郊仓库"

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> =>
    Promise.resolve({ kind: "generated", json: distillationReply(prompt.replace(/"text":"[^"\\]*\\n/u, "\"text\":\"")) }),
}

type Memory = { readonly id: string; readonly status: string; readonly text: string }
type Page = { readonly data: readonly Memory[] }
type Search = { readonly as_of?: { readonly not_searchable: { readonly memories?: { count: number; capped: boolean; ids: string[] } } } }

function envOf(contract: AsOfContract): Record<string, string> {
  return {
    ...FILE_ENV,
    MIRABASE_AUTO_SUMMARIZE: "off",
    MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
    MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
    [AS_OF_CONTRACT_ENV]: contract,
  }
}

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

async function open(contract: AsOfContract): Promise<void> {
  const env = envOf(contract)
  fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(env)
}

afterEach(async () => { await fixture.close() })

function send(method: string, path: string, body?: unknown, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function json<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function moment(): Promise<string> {
  const row = (await fixture.admin.query<{ readonly at: string }>(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
  )).rows[0]
  if (row === undefined) throw new Error("no clock")
  return row.at
}

async function settle(): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    await processUntilIdle(fixture.engine)
    const waiting = await fixture.admin.query(
      "UPDATE jobs SET run_after = now() WHERE stage = 'distill' AND status = 'queued' AND run_after > now() RETURNING id",
    )
    if (waiting.rows.length === 0) break
  }
}

async function ingest(token = admin.token): Promise<string> {
  const receipt = await json<{ entry_id: string }>(await send("POST", INGEST, { kind: "text", text: NOTE }, token), 202)
  await settle()
  return receipt.entry_id
}

async function factId(statement: string): Promise<string> {
  const id = (await fixture.admin.query<{ id: string }>("SELECT id FROM facts WHERE statement = $1 ORDER BY id LIMIT 1", [statement])).rows[0]?.id
  if (id === undefined) throw new Error(`no fact: ${statement}`)
  return id
}

const memoryPath = (id: string, asOf?: string): string =>
  `/v2/memories/${encodeURIComponent(id)}${asOf === undefined ? "" : `?as_of=${encodeURIComponent(asOf)}`}`

async function textsAt(asOf: string, query = ""): Promise<readonly string[]> {
  return (await json<Page>(await send("GET", `/v2/memories?as_of=${encodeURIComponent(asOf)}${query}`))).data.map((memory) => memory.text).sort()
}

async function transitions(id: string): Promise<readonly { reason: string; review_state_before: string | null; review_state_after: string | null; statement_before: string | null }[]> {
  return (await fixture.admin.query<{ reason: string; review_state_before: string | null; review_state_after: string | null; statement_before: string | null }>(
    "SELECT reason, review_state_before, review_state_after, statement_before FROM memory_transitions WHERE fact_id = $1 ORDER BY at, id",
    [id],
  )).rows
}

/**
 * Rewrites a fact's statement under its id, as a later distillation does when the model reuses an id, through the one
 * writer of facts; then adds the provenance row of the new quote that makes the earlier rules leave the fact out.
 */
async function rewrite(id: string, statement: string): Promise<void> {
  const row = (await fixture.admin.query<{ kind: string; review_state: string | null; sources: unknown }>(
    "SELECT kind, review_state, sources FROM facts WHERE id = $1", [id],
  )).rows[0]
  if (row === undefined) throw new Error(`no fact ${id}`)
  await ingestFacts(withEngineTenant(fixture.engine, TREE_TENANT), [{
    id, kind: row.kind, statement, reviewState: row.review_state, sources: row.sources as { rawEventId: string }[],
  }], { provenance: "manual" })
  await fixture.admin.query(
    `INSERT INTO memory_provenance (tenant, memory_kind, memory_id, entry_id, quote_hash, version_id, state, reason)
     SELECT tenant, memory_kind, memory_id, entry_id, repeat('b', 64), version_id, 'live', 'written'
       FROM memory_provenance WHERE memory_id = $1 LIMIT 1`,
    [id],
  )
}

describe("2026-12: memory changes are on record", () => {
  beforeEach(async () => { await open("2026-12") }, 120_000)

  test("a candidate confirmed since reads as a candidate before the review, and retrieval at that moment does not serve it", async () => {
    const writer = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    await ingest(writer.token)
    const id = await factId(DID)
    expect((await json<Memory>(await send("GET", memoryPath(id)))).status).toBe("candidate")
    const t1 = await moment()
    await json(await send("POST", `${memoryPath(id)}/review`, { decision: "confirm" }))
    const t2 = await moment()

    expect(await transitions(id)).toEqual([{ reason: "review", review_state_before: "pending", review_state_after: "confirmed", statement_before: null }])
    expect(await json<Memory>(await send("GET", memoryPath(id, t1)))).toMatchObject({ status: "candidate", text: DID })
    expect(await json<Memory>(await send("GET", memoryPath(id, t2)))).toMatchObject({ status: "confirmed", text: DID })
    expect(await textsAt(t1, "&status=confirmed")).not.toContain(DID)
    expect(await textsAt(t2, "&status=confirmed")).toContain(DID)
    const then = JSON.stringify(await json(await send("POST", "/v2/retrieval/search", { query: FIRST, output: "memories", as_of: t1 })))
    expect(then).not.toContain(DID)
  })

  test("a statement rewritten under the same id reads with its wording of then instead of vanishing", async () => {
    await ingest()
    const id = await factId(DID)
    const t1 = await moment()
    await rewrite(id, REWORDED)
    const t2 = await moment()

    expect(await transitions(id)).toEqual([{ reason: "rewrite", review_state_before: null, review_state_after: null, statement_before: DID }])
    expect(await json<Memory>(await send("GET", memoryPath(id, t1)))).toMatchObject({ id, status: "confirmed", text: DID })
    expect(await textsAt(t1)).toEqual([DID, TODO].sort())
    expect(await textsAt(t2)).toEqual([REWORDED, TODO].sort())
    expect((await json<Memory>(await send("GET", memoryPath(id)))).text).toBe(REWORDED)
  })

  test("retrieval at a moment names the memories closed since; a purge takes the earlier wordings with it", async () => {
    const entryId = await ingest()
    const id = await factId(DID)
    const t1 = await moment()
    await json(await send("POST", `${memoryPath(id)}/correct`, { text: "磁带其实搬去了南郊仓库" }))
    await settle()

    expect((await transitions(id)).map((row) => row.reason)).toContain("close")
    expect(await json<Memory>(await send("GET", memoryPath(id, t1)))).toMatchObject({ status: "confirmed", text: DID })
    const report = await json<Search>(await send("POST", "/v2/retrieval/search", { query: FIRST, as_of: t1 }))
    expect(report.as_of?.not_searchable.memories).toEqual({ count: 1, capped: false, ids: [id] })
    // Now, the moment is after the closing: nothing to report.
    const now = await json<Search>(await send("POST", "/v2/retrieval/search", { query: FIRST, as_of: await moment() }))
    expect(now.as_of?.not_searchable.memories).toEqual({ count: 0, capped: false, ids: [] })

    await json(await send("DELETE", `/v2/entries/${entryId}`))
    await json(await send("POST", `/v2/entries/${entryId}/purge`), 202)
    await settle()
    const left = await fixture.admin.query("SELECT 1 FROM memory_transitions WHERE entry_id = $1", [entryId])
    expect(left.rows).toEqual([])
  })

  test("a memory closed and reopened since is in effect now: retrieval at the moment does not name it", async () => {
    await ingest()
    const id = await factId(DID)
    const t1 = await moment()
    const replacement = await json<Memory>(await send("POST", `${memoryPath(id)}/correct`, { text: "磁带其实搬去了南郊仓库" }))
    await settle()
    const t2 = await moment()
    await json(await send("POST", `${memoryPath(replacement.id)}/undo`))
    await settle()

    const reasons = (await transitions(id)).map((row) => [row.review_state_before === null ? null : row.review_state_before.split(":")[0], row.review_state_after === null ? null : row.review_state_after.split(":")[0]])
    expect(reasons).toEqual([[null, "superseded"], ["superseded", "confirmed"]])
    expect((await json<Memory>(await send("GET", memoryPath(id)))).status).toBe("confirmed")
    const report = await json<Search>(await send("POST", "/v2/retrieval/search", { query: FIRST, as_of: t1 }))
    expect(report.as_of?.not_searchable.memories).toEqual({ count: 0, capped: false, ids: [] })
    // Between the closing and the undo it read as closed.
    expect(await json<Memory>(await send("GET", memoryPath(id, t2)))).toMatchObject({ status: "superseded", text: DID })
  })

  test("a memory reworded and then closed since is named, with its wording of then", async () => {
    await ingest()
    const id = await factId(DID)
    const t1 = await moment()
    await rewrite(id, REWORDED)
    await json(await send("POST", `${memoryPath(id)}/correct`, { text: "磁带其实搬去了南郊仓库" }))
    await settle()

    expect((await transitions(id)).map((row) => row.reason)).toEqual(["rewrite", "close"])
    expect(await json<Memory>(await send("GET", memoryPath(id, t1)))).toMatchObject({ status: "confirmed", text: DID })
    const report = await json<Search>(await send("POST", "/v2/retrieval/search", { query: FIRST, as_of: t1 }))
    expect(report.as_of?.not_searchable.memories).toEqual({ count: 1, capped: false, ids: [id] })
  })

  test("a forgotten memory is never named, even when it was closed after the moment", async () => {
    await ingest()
    const id = await factId(DID)
    const t1 = await moment()
    await json(await send("POST", `${memoryPath(id)}/correct`, { text: "磁带其实搬去了南郊仓库" }))
    await settle()
    const forgot = await send("DELETE", memoryPath(id))
    expect(forgot.status, await forgot.clone().text()).toBeLessThan(300)
    await settle()

    const report = await json<Search>(await send("POST", "/v2/retrieval/search", { query: FIRST, as_of: t1 }))
    expect(report.as_of?.not_searchable.memories).toEqual({ count: 0, capped: false, ids: [] })
    expect(JSON.stringify(report)).not.toContain(id)
  })

  test("a candidate corrected and then the correction undone reads as a candidate, closed, and a candidate again", async () => {
    const writer = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    await ingest(writer.token)
    const id = await factId(DID)
    const t1 = await moment()
    const replacement = await json<Memory>(await send("POST", `${memoryPath(id)}/correct`, { text: "磁带其实搬去了南郊仓库" }))
    await settle()
    const t2 = await moment()
    await json(await send("POST", `${memoryPath(replacement.id)}/undo`))
    await settle()
    const t3 = await moment()

    expect(await json<Memory>(await send("GET", memoryPath(id, t1)))).toMatchObject({ status: "candidate", text: DID })
    expect(await json<Memory>(await send("GET", memoryPath(id, t2)))).toMatchObject({ status: "superseded", text: DID })
    expect(await json<Memory>(await send("GET", memoryPath(id, t3)))).toMatchObject({ status: "candidate", text: DID })
    // A candidate then is not a memory search served then: nothing to report.
    const report = await json<Search>(await send("POST", "/v2/retrieval/search", { query: FIRST, as_of: t1 }))
    expect(report.as_of?.not_searchable.memories).toEqual({ count: 0, capped: false, ids: [] })
  })

  test("answer carries the moment's headers on success only: a refused request has none", async () => {
    await ingest()
    const t1 = await moment()
    const refused = await send("POST", "/v2/retrieval/answer", { query: FIRST, as_of: t1 })
    expect(refused.status).not.toBe(200)
    expect(refused.headers.get("mirabase-as-of")).toBeNull()
    expect(refused.headers.get("mirabase-as-of-coverage")).toBeNull()
  })

  test("three layers at one moment: the file's version, the memory then, and retrieval reporting what it cannot replay", async () => {
    const entryId = await ingest()
    const id = await factId(DID)
    const t1 = await moment()
    await json(await send("POST", `${memoryPath(id)}/correct`, { text: "磁带其实搬去了南郊仓库" }))
    await settle()
    await json(await send("DELETE", `/v2/entries/${entryId}`))
    await settle()
    await json(await send("POST", `/v2/entries/${entryId}/restore`))
    await settle()

    // Files: the version read by id at t1, whatever happened since (version, no lower bound).
    const file = await send("GET", `/v2/entries/${entryId}/content?as_of=${encodeURIComponent(t1)}`)
    expect(file.status).toBe(200)
    expect(await file.text()).toContain(FIRST)
    expect(file.headers.get("mirabase-as-of-coverage")).toBe("files=version")
    // Memories: replayed, with the state of then.
    const memories = await send("GET", `/v2/memories?as_of=${encodeURIComponent(t1)}`)
    expect((await json<Page>(memories)).data.map((memory) => [memory.text, memory.status]).sort()).toEqual([[DID, "confirmed"], [TODO, "confirmed"]])
    expect(memories.headers.get("mirabase-as-of-coverage")).toBe("memories=replay")
    // Retrieval: filtered, and it says which memory of then it could not serve.
    const search = await send("POST", "/v2/retrieval/search", { query: FIRST, output: "memories", as_of: t1 })
    const body = await json<Search & { memories: readonly Memory[] }>(search)
    expect(body.memories.map((memory) => memory.text)).not.toContain(DID)
    expect(body.as_of?.not_searchable.memories?.ids).toEqual([id])
  })
})

describe("2026-11 (the default): reads at a moment are as before the transitions", () => {
  beforeEach(async () => { await open("2026-11") }, 120_000)

  test("transitions are recorded, but a candidate confirmed since still reads as confirmed and a rewritten fact is absent", async () => {
    const writer = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    await ingest(writer.token)
    const id = await factId(DID)
    const todo = await factId(TODO)
    const t1 = await moment()
    await json(await send("POST", `${memoryPath(id)}/review`, { decision: "confirm" }))
    await json(await send("POST", `${memoryPath(todo)}/review`, { decision: "confirm" }))
    await rewrite(todo, "要做：下周一核对恢复手册")

    expect((await transitions(id)).length).toBe(1)
    expect(await json<Memory>(await send("GET", memoryPath(id, t1)))).toMatchObject({ status: "confirmed" })
    const gone = await send("GET", memoryPath(todo, t1))
    expect(gone.status).toBe(404)
    expect((await errorOf(gone))["code"]).toBe("not_found")
    const report = await json<Search>(await send("POST", "/v2/retrieval/search", { query: FIRST, as_of: t1 }))
    expect(report.as_of?.not_searchable.memories).toBeUndefined()
  })
})
