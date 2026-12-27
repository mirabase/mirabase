import { runAcrossAllTenants } from "@mirabase/database"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import type { FactExtractor } from "../adapters/llm.js"
import { SPACE_READ_TTL_MS } from "../cloud-api/space-read-cache.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { recordRoundTrips, statementsOf, type RoundTripRecorder } from "../testing/round-trips.js"
import { processUntilIdle } from "../ingest.js"
import { distillationReply, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { retryInterruptedProcessing } from "../jobs/processing-retry.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

/**
 * The status page and the knowledge map each scan the whole Space, and pages poll them. A repeated read within a few
 * seconds is answered without the scan, only for the same credential with the same reach and only while nothing was
 * written to the Space.
 */

const ENV = {
  ...FILE_ENV, MIRABASE_KNOWLEDGE_MAP: "on", MIRABASE_KNOWLEDGE_TOPICS: "on",
  MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_DISTILL: "off",
}
const SPACE = `/v2/spaces/${TREE_SPACE}`
const STATUS = `${SPACE}/processing`
const MAP = `${SPACE}/knowledge`

type Json = Record<string, unknown>

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let owner: string
let trips: RoundTripRecorder

function send(method: string, path: string, body?: unknown, token = owner): Promise<Response> {
  return Promise.resolve(app.request(path, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

/** The answer and how many statements that cover the whole Space it took. */
async function read(path: string, token = owner): Promise<{ readonly body: Json; readonly scans: number }> {
  const { result, trips: sent } = await trips.during(() => send("GET", path, undefined, token))
  expect(result.status, await result.clone().text()).toBe(200)
  const scans = statementsOf(sent).filter((sql) => sql.includes("/* knowledge-docs */") || sql.includes("classified AS")).length
  return { body: await result.json() as Json, scans }
}

async function write(path: string): Promise<void> {
  const response = await app.request(`${SPACE}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(owner, { "content-type": "text/markdown" }), body: `# ${path}\n\nText of ${path}.\n`,
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
}

const filesOf = (page: string, body: Json): unknown =>
  page === MAP ? (body["sources"] as Json)["files"] : Object.values(body["counts"] as Record<string, number>).reduce((sum, n) => sum + n, 0)

async function open(env: Readonly<Record<string, string>> = ENV, options: Parameters<typeof createApiKeyFixture>[0] = {}): Promise<void> {
  fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(), parsers: textParsers(), ...options,
  })
  app = fixture.appWithEnv(env)
  owner = (await fixture.seedKey({ principalId: "principal-alice" })).token
  await write("/design/a.md")
  await write("/finance/b.md")
  await processUntilIdle(fixture.engine)
  trips = recordRoundTrips()
}

beforeEach(() => open())

afterEach(async () => {
  vi.restoreAllMocks()
  trips.stop()
  await fixture.close()
})

describe.each([["the status page", STATUS], ["the knowledge map", MAP]])("%s", (_name, page) => {
  test("a repeated read within the time gives the same answer without the scan, and scans again after it", async () => {
    const start = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(start)
    const first = await read(page)
    expect(first.scans).toBe(1)
    expect(filesOf(page, first.body)).toBe(2)

    clock.mockReturnValue(start + SPACE_READ_TTL_MS - 1)
    const second = await read(page)
    expect(second.scans).toBe(0)
    expect(second.body).toEqual(first.body)

    clock.mockReturnValue(start + SPACE_READ_TTL_MS)
    expect((await read(page)).scans).toBe(1)
  })

  test("a write is in the next read", async () => {
    await read(page)
    await write("/design/c.md")
    const next = await read(page)
    expect(next.scans).toBe(1)
    expect(filesOf(page, next.body)).toBe(3)
  })

  test("a member with a read root never gets the owner's answer, and a changed read root counts at once", async () => {
    const reader = (await fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })).token
    const member = (root: string | null): Promise<Response> => send("PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: root })
    expect((await member(null)).status).toBeLessThan(300)

    expect(filesOf(page, (await read(page)).body)).toBe(2)
    const all = await read(page, reader)
    expect(all.scans).toBe(1)
    expect(filesOf(page, all.body)).toBe(2)

    // Nothing was written to the Space: only the member's reach changed.
    expect((await member("/design")).status).toBeLessThan(300)
    const narrowed = await read(page, reader)
    expect(filesOf(page, narrowed.body)).toBe(1)
    expect(JSON.stringify(narrowed.body)).not.toContain("finance")
    expect(filesOf(page, (await read(page)).body)).toBe(2)

    expect((await send("DELETE", `${SPACE}/members/principal-carol`)).status).toBeLessThan(300)
    expect((await send("GET", page, undefined, reader)).status).toBe(404)
  })

  test("two keys of one person do not share an answer", async () => {
    const second = (await fixture.seedKey({ principalId: "principal-alice" })).token
    await read(page)
    expect((await read(page, second)).scans).toBe(1)
  })
})

type Counts = { readonly queued: number; readonly processing: number; readonly searchable: number; readonly ready: number; readonly failed: number }
const counts = async (token = owner): Promise<Counts> => (await read(STATUS, token)).body["counts"] as Counts
const seqs = async (): Promise<unknown> => (await fixture.admin.query("SELECT space_id, seq FROM space_change_heads ORDER BY space_id")).rows

/**
 * A retry and a cancelled follow-up job write no change event, but whoever asked for one reads the status next:
 * `waitUntil()` of the SDK would take the old answer for the end of the retry.
 */
describe("processing that starts or stops without a change event", () => {
  const failedOnMap = async (): Promise<number> => ((await read(MAP)).body["attention"] as { readonly failed: number }).failed

  /** `/design/a.md` gave up at its first step, for a reason that is retried by itself. */
  async function failFile(): Promise<string> {
    const row = (await fixture.admin.query<{ readonly id: string; readonly version_id: string }>(
      `SELECT e.id, e.latest_version_id AS version_id FROM entries AS e JOIN jobs AS j ON j.version_id = e.latest_version_id AND j.stage = 'parse'
        ORDER BY j.created_at, j.id LIMIT 1`)).rows[0]
    if (row === undefined) throw new Error("no file")
    await fixture.admin.query("UPDATE versions SET status = 'failed', error = 'processing_interrupted: test', error_code = 'processing_interrupted' WHERE id = $1", [row.version_id])
    await fixture.admin.query("UPDATE jobs SET status = 'failed', updated_at = now() - interval '1 day' WHERE version_id = $1 AND stage = 'parse'", [row.version_id])
    return row.id
  }

  async function expectRetryIsSeen(retry: (entryId: string) => Promise<void>): Promise<void> {
    const entryId = await failFile()
    expect(await counts()).toMatchObject({ queued: 0, processing: 0, failed: 1 })
    expect(await failedOnMap()).toBe(1)
    const before = await seqs()
    await retry(entryId)
    const after = await counts()
    expect(after.queued + after.processing).toBe(1)
    expect(after.failed).toBe(0)
    expect(await failedOnMap()).toBe(0)
    // Readers of the change feed get nothing new.
    expect(await seqs()).toEqual(before)
  }

  test("a retry of a failed file is in the next read of the status and of the map", async () => {
    await expectRetryIsSeen(async (entryId) => {
      const response = await send("POST", `/v2/entries/${entryId}/reprocess`)
      expect(response.status, await response.clone().text()).toBe(202)
    })
  })

  test("so is an automatic retry", async () => {
    await expectRetryIsSeen(async () => {
      expect(await runAcrossAllTenants("test-fixture", () => retryInterruptedProcessing(fixture.engine.db, 10))).toBe(1)
    })
  })

  // Nothing in such a Space ever wrote a change event: only private memories, or files from before the API was on.
  test("so is a retry in a Space without a change number", async () => {
    await fixture.admin.query("DELETE FROM space_change_heads")
    await failFile()
    expect(await counts()).toMatchObject({ queued: 0, failed: 1 })
    expect(await runAcrossAllTenants("test-fixture", () => retryInterruptedProcessing(fixture.engine.db, 10))).toBe(1)
    expect(await counts()).toMatchObject({ queued: 1, failed: 0 })
  })

  test("so is a cancelled follow-up job of a finished file", async () => {
    const job = (await fixture.admin.query<{ readonly id: string }>(
      `INSERT INTO jobs (id, tenant, entry_id, version_id, stage)
       SELECT 'job_side', e.tenant, e.id, e.latest_version_id, 'summarize' FROM entries AS e ORDER BY e.id LIMIT 1 RETURNING id`)).rows[0]
    expect((await counts()).searchable).toBe(1)
    const response = await send("POST", `/v2/jobs/${job?.id ?? ""}/cancel`)
    expect(response.status, await response.clone().text()).toBeLessThan(300)
    expect((await counts()).searchable).toBe(0)
  })
})

/** The change feed says nothing about an Agent's private memory, which every reader of the Space would see. */
test("an Agent's private memory, written, forgotten or erased, is in the Agent's next read", async () => {
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'], capabilities = $1 WHERE id = 'principal-editor'", [["knowledge:read", "knowledge:write"]])
  expect((await send("PUT", `${SPACE}/members/principal-editor`, { role: "editor", write_mode: "direct" })).status).toBeLessThan(300)
  const agent = (await fixture.seedKey({ principalId: "principal-editor", capabilities: ["knowledge:read", "knowledge:write"] })).token
  const total = async (): Promise<number> => Object.values(await counts(agent)).reduce((sum, n) => sum + n, 0)
  const remember = async (text: string): Promise<string> => {
    const response = await send("POST", "/v2/memories", { scope: "agent", space_id: TREE_SPACE, kind: "decision", text }, agent)
    expect(response.status, await response.clone().text()).toBe(201)
    return (await response.json() as { readonly id: string }).id
  }
  const before = await seqs()
  const start = await total()
  expect((await counts(agent)).queued).toBe(0)

  const first = await remember("Releases ship on Sunday.")
  expect((await counts(agent)).queued).toBe(1)
  await processUntilIdle(fixture.engine)
  expect((await counts(agent)).queued).toBe(0)
  const second = await remember("The backup runs at noon.")
  expect(await total()).toBe(start + 2)

  expect((await send("DELETE", `/v2/memories/${first}`, undefined, agent)).status).toBe(200)
  expect(await total()).toBe(start + 1)
  expect((await send("DELETE", `/v2/memories/${second}?mode=erase`, undefined, agent)).status).toBe(200)
  expect(await total()).toBe(start)
  // Readers of the change feed are told nothing.
  expect(await seqs()).toEqual(before)
})

describe.each(["on", "off"])("with memory events %s", (events) => {
  const FACTS = ["周六上午我把旧机房的备份磁带搬去了北郊仓库", "下周一要核对恢复手册的第三步"]
  const distiller: FactExtractor = {
    configured: true,
    extractFacts: (prompt) => Promise.resolve({ kind: "generated", json: distillationReply(prompt.replace(/"text":"[^"\\]*\\n/u, "\"text\":\"")) }),
  }
  const factCount = async (): Promise<number> => ((await read(MAP)).body["facts"] as { readonly count: number }).count

  test.each([["forgotten", ""], ["erased", "?mode=erase"]])("a file's facts are in the next read of the map, and so is one %s", async (_name, mode) => {
    trips.stop()
    await fixture.close()
    await open({
      ...ENV, MIRABASE_AUTO_DISTILL: "on", MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
      MIRABASE_DEVELOPER_MEMORY_EVENTS: events,
    }, { classifier: scriptedClassifier(), engineOverrides: { distiller } })
    const before = await factCount()
    const response = await send("POST", `${SPACE}/ingest`, { kind: "text", text: `${FACTS.join("。\n")}。` })
    expect(response.status, await response.clone().text()).toBe(202)
    expect(await factCount()).toBe(before)
    await processUntilIdle(fixture.engine)
    expect(await factCount()).toBe(before + 2)
    const fact = (await fixture.admin.query<{ readonly id: string }>("SELECT id FROM facts ORDER BY id LIMIT 1")).rows[0]
    const gone = await send("DELETE", `/v2/memories/${encodeURIComponent(fact?.id ?? "")}${mode}`)
    expect(gone.status, await gone.clone().text()).toBe(200)
    expect(await factCount()).toBe(before + 1)
  })
})

// A topic's name is document text: a forget request must hide it in the next read.
test("the topics of the map are read every time", async () => {
  await read(MAP)
  const { result, trips: sent } = await trips.during(() => send("GET", MAP))
  expect(await result.json()).toHaveProperty("topics")
  const statements = statementsOf(sent)
  expect(statements.filter((sql) => sql.includes("/* knowledge-docs */"))).toHaveLength(0)
  expect(statements.filter((sql) => sql.includes("knowledge_visible_facts"))).toHaveLength(1)
})
