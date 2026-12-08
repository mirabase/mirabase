import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { createNoopReranker, type Reranker } from "../adapters/rerank.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { calendarWeekday } from "../recall/answer-dates.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// What a newcomer saw on the self-hosted starter: evidence-based memory on, memories distilled from files,
// no reranker. Real routes, keys, database and worker; the distiller is scripted.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
}
const SPACE = `/v2/spaces/${TREE_SPACE}`

const SCRIPT: readonly (readonly [quote: string, statement: string])[] = [
  ["Omar owns billing", "Omar owns billing"],
  ["Lina owns billing", "Lina owns billing"],
]

type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey; readonly prompts: string[] }
type Memory = { readonly id: string; readonly text: string; readonly status: string; readonly valid_to?: string; readonly replaced_by?: unknown }
type Item = { readonly source: string; readonly path?: string; readonly memory?: { readonly text: string } }
type SourceReport = { readonly source: string; readonly used: number; readonly picked: number; readonly why: string }
type Pack = { readonly items: readonly Item[]; readonly partial: boolean; readonly route: { readonly sources: readonly SourceReport[] } }
type Search = { readonly data: readonly { readonly path?: string }[]; readonly partial: boolean }

let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(reranker: Reranker): Promise<Opened> {
  const prompts: string[] = []
  const distiller: FactExtractor = {
    configured: true,
    extractFacts: (prompt: string): Promise<ExtractionResult> => {
      prompts.push(prompt)
      const event = promptEvent(prompt)
      const memoryFacts = SCRIPT.flatMap(([quote, statement]) => !event.text.includes(quote) ? [] : [{
        id: "owner", kind: "decision", statement, polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote }],
      }])
      return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
    },
  }
  const fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(),
    engineOverrides: { distiller, reranker },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(ENV), admin: await fixture.seedKey({ principalId: "principal-alice" }), prompts }
  return opened
}

async function send<T>(at: Opened, method: string, route: string, body?: unknown): Promise<T> {
  const response = await at.app.request(route, { method, headers: keyHeaders(at.admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as T
}

async function write(at: Opened, path: string, text: string): Promise<void> {
  const response = await at.app.request(`${SPACE}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }), body: text,
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  await processUntilIdle(at.fixture.engine)
}

/** The older file first, then the newer one, each distilled before the next is written. */
async function seed(at: Opened): Promise<void> {
  await write(at, "/team/owners-2025.md", "# Owners\n\nOmar owns billing. The pager rotation changes weekly.\n")
  await write(at, "/team/owners-2026.md", "# Owners now\n\nLina owns billing. She took it over this quarter.\n")
}

const TASK = "who owns billing"
const search = (at: Opened, extra: Readonly<Record<string, unknown>> = {}): Promise<Search> => send<Search>(at, "POST", "/v2/retrieval/search", { query: TASK, ...extra })
const pack = (at: Opened): Promise<Pack> => send<Pack>(at, "POST", "/v2/retrieval/context", { task: TASK })
const failing: Reranker = { model: "scripted-failing", rerank: () => Promise.reject(new Error("reranker down")) }

describe("`partial` on a deployment without a reranker", () => {
  test("search and context packs are not partial: fusion order is what this deployment always gives", async () => {
    const at = await open(createNoopReranker())
    await seed(at)
    const found = await search(at)
    expect(found.data).toHaveLength(2)
    expect(found.partial).toBe(false)
    // Asking to skip a reranker that is not there changes nothing either.
    expect((await search(at, { rerank: false })).partial).toBe(false)
    expect((await search(at, { tier: "fast" })).partial).toBe(false)
    const body = await pack(at)
    expect(body.items).toHaveLength(2)
    expect(body.partial).toBe(false)
  })

  test("a configured reranker that fails still marks both partial, and so does skipping it", async () => {
    const at = await open(failing)
    await seed(at)
    const found = await search(at)
    expect(found.data).toHaveLength(2)
    expect(found.partial).toBe(true)
    expect((await search(at, { rerank: false })).partial).toBe(true)
    const body = await pack(at)
    expect(body.items.length).toBeGreaterThan(0)
    expect(body.partial).toBe(true)
  })
})

describe("memories distilled from files in a context pack", () => {
  test("they come on the passages they were distilled from, and the memory source says so instead of `no_candidates`", async () => {
    const at = await open(createNoopReranker())
    await seed(at)
    const listed = await send<{ data: readonly Memory[] }>(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`)
    expect(listed.data.map((memory) => memory.text).toSorted()).toEqual(["Lina owns billing", "Omar owns billing"])
    const body = await pack(at)
    expect(body.items.map((item) => [item.source, item.memory?.text]).toSorted()).toEqual([["knowledge", "Lina owns billing"], ["knowledge", "Omar owns billing"]])
    expect(body.route.sources.find((report) => report.source === "memory")).toMatchObject({ used: 0, picked: 0, why: "attached_to_items" })
    // A source with nothing to do with memories keeps the plain code.
    expect(body.route.sources.find((report) => report.source === "changes")).toMatchObject({ why: "no_candidates" })
  })

  // Known limit, pinned: attribute revisions (`claim_links`, `attribute-revision`) are linked for conversation batches
  // only (`conversationEvidenceExtraction`). A file is distilled with the untyped document prompt, so its facts carry
  // no subject, predicate or cardinality and stand on no timeline: a newer file does not end what an older file says.
  // Editing the same file does (`file-memory-sync.test.ts`). When files join the timeline, this test changes.
  test("a newer file does not replace what an older file states: both memories stay current", async () => {
    const at = await open(createNoopReranker())
    await seed(at)
    const listed = await send<{ data: readonly Memory[] }>(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`)
    expect(listed.data).toHaveLength(2)
    for (const memory of listed.data) {
      expect(memory.status).toBe("confirmed")
      expect(memory.valid_to).toBeUndefined()
      expect(memory.replaced_by).toBeUndefined()
    }
    const edges = await at.fixture.admin.query<{ count: string }>("SELECT count(*)::text AS count FROM claim_links WHERE rule LIKE 'attribute-revision%'")
    expect(edges.rows[0]?.count).toBe("0")
  })
})

describe("dates given to the distillation model", () => {
  test("the Date line of a developer API prompt carries the weekday, computed from the date", async () => {
    const at = await open(createNoopReranker())
    await write(at, "/team/owners-2026.md", "# Owners now\n\nLina owns billing. She took it over this quarter.\n")
    const prompt = at.prompts.at(-1) ?? ""
    const day = (JSON.parse(prompt.split("\n").find((line) => line.startsWith("{\"id\"")) ?? "{}") as { capturedAt?: string }).capturedAt?.slice(0, 10) ?? ""
    const weekday = calendarWeekday(day)
    expect(weekday).toBeDefined()
    expect(prompt.split("\n").slice(0, 2)).toEqual([`Date: ${day} (${String(weekday)})`, "Timezone: UTC"])
  })
})
