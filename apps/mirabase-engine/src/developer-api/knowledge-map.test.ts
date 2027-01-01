import { appendFileSync } from "node:fs"

import { afterEach, describe, expect, test, vi } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { countContextTokens } from "../adapters/context-tokenizer.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { recordRoundTrips, requestStatementsOf } from "../testing/round-trips.js"
import { resolveDeveloperApiConfig } from "./config.js"
import * as revisions from "../consolidation/attribute-revision.js"
import * as carried from "../recall/carried-facts.js"
import * as statements from "../cloud-api/resources/search-memories.js"
import * as knowledge from "../cloud-api/knowledge-view.js"
import { mapRequestBudget } from "../cloud-api/mcp/developer-tools.js"
import { LLMS_TXT_KNOWLEDGE } from "../cloud-api/resources/developer-llms-knowledge.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// The knowledge layer, phase 1 (`MIRABASE_KNOWLEDGE_MAP`): the map, items, an item by id with its evidence, a server
// aggregate and `/.mirabase/knowledge/INDEX.md`. Real routes, keys, database and worker; the distiller is scripted and
// counted, so "a read calls no model" is an assertion.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const ON = { ...ENV, MIRABASE_KNOWLEDGE_MAP: "on" }
const SPACE = `/v2/spaces/${TREE_SPACE}`
const MAP = `${SPACE}/knowledge`
const ITEMS = `${SPACE}/knowledge/items`
const INDEX = `${SPACE}/files?path=${encodeURIComponent("/.mirabase/knowledge/INDEX.md")}`
/**
 * Statements per request (key lookup and access event included, the test connection's session-scope switches not:
 * `requestStatementsOf`), pinned so a change shows up in review. Each read that
 * covers a whole Space (documents, fact groups, sheets, the members of a fact) is a transaction of two statements: the
 * settings (timeout, no JIT) and the read. On the production pool that is one round trip more than a plain statement.
 * `get` with `view=evidence` and a window reads the Space's forget requests (one statement) to mask the windows; with
 * `window=0` it is 10.
 */
const STATEMENT_BUDGET = { map: 10, items: 9, get: 11, aggregate: 7, index: 10 }

type Scripted = { readonly id: string; readonly kind: string; readonly statement: string; readonly validFrom?: string; readonly secondQuote?: string }

/** Quote → fact. A document containing the quote yields the fact, with the quote as its source. */
const SCRIPT: readonly (readonly [quote: string, fact: Scripted])[] = [
  ["The cart cache TTL is 300 seconds", { id: "ttl", kind: "decision", statement: "The cart cache TTL is 300 seconds" }],
  ["Releases ship on 2026-10-03", { id: "release", kind: "workflow", statement: "Releases ship on 2026-10-03", validFrom: "2026-10-03T00:00:00Z" }],
  ["The launch is on March 3", { id: "launch", kind: "decision", statement: "The launch is on March 3", secondQuote: "The launch has been scheduled." }],
  ["The launch is on April 8", { id: "launch", kind: "decision", statement: "The launch is on April 8" }],
  ["Deploys run on Tuesdays", { id: "deploys", kind: "workflow", statement: "Deploys run on Tuesdays" }],
  ["The secret budget is 9000417 dollars", { id: "secret", kind: "decision", statement: "The secret budget is 9000417 dollars" }],
]

let modelCalls = 0

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    modelCalls += 1
    const event = promptEvent(prompt)
    const memoryFacts = SCRIPT.flatMap(([quote, fact]) => !event.text.includes(quote) ? [] : [{
      id: fact.id, kind: fact.kind, statement: fact.statement, ...(fact.validFrom === undefined ? {} : { validFrom: fact.validFrom }),
      ...(fact.id === "launch" && prompt.includes("Custom types: ") ? { customType: "launch", attributes: { date: quote.slice("The launch is on ".length) } } : {}),
      polarity: "positive", modality: "stated", explicitness: "explicit",
      sources: (fact.secondQuote === undefined ? [quote] : [quote, fact.secondQuote]).map((text) => ({ rawEventId: event.id, quote: text })),
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

type Json = Record<string, unknown>

/** Measured numbers for the implementation report: written only when `MIRABASE_KNOWLEDGE_REPORT` names a file. */
function report(name: string, value: unknown): void {
  const file = process.env["MIRABASE_KNOWLEDGE_REPORT"]
  if (file !== undefined && file !== "") appendFileSync(file, `${JSON.stringify({ name, value })}\n`)
}
type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }

let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(env: Readonly<Record<string, string>> = ON): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(),
    engineOverrides: {
      distiller,
      reranker: { model: "sync", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

function send(at: Opened, method: string, route: string, body?: unknown, token = at.admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function write(at: Opened, path: string, text: string, options: { readonly space?: string; readonly metadata?: Json; readonly type?: string } = {}): Promise<string> {
  const query = `path=${encodeURIComponent(path)}${options.metadata === undefined ? "" : `&metadata=${encodeURIComponent(JSON.stringify(options.metadata))}`}`
  const response = await at.app.request(`/v2/spaces/${options.space ?? TREE_SPACE}/files?${query}`, {
    method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": options.type ?? "text/markdown" }), body: text,
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry: { id: string } }).entry.id
}

const CACHE = "# Cache design\n\nThe cart cache TTL is 300 seconds.\nReleases ship on 2026-10-03.\n"
const ORDERS = "date,region,units\n2026-10-01,north,10 台\n2026-10-02,south,5 台\n2026-11-01,north,7 台\n"

/** The shared corpus: a document, a byte-identical copy, a runbook and a CSV. */
async function seed(at: Opened): Promise<Readonly<Record<string, string>>> {
  return {
    cache: await write(at, "/design/cache.md", CACHE),
    copy: await write(at, "/design/cache-copy.md", CACHE),
    deploy: await write(at, "/runbooks/deploy.md", "# Deploys\n\nDeploys run on Tuesdays.\n"),
    orders: await write(at, "/sales/orders.csv", ORDERS, { type: "text/csv" }),
  }
}

type FactItem = { id: string; memory_id: string; text: string; sources: { files: number; independent: number }; dates: Json; quote?: string; evidence_ref?: string }

const factByText = (items: readonly FactItem[], text: string): FactItem => {
  const found = items.find((item) => item.text === text)
  if (found === undefined) throw new Error(`no fact: ${text} in ${JSON.stringify(items.map((item) => item.text))}`)
  return found
}

describe("switch", () => {
  test("off: no knowledge routes, INDEX.md is an ordinary reserved path, memories carry no origin, startup rejects a bad value", async () => {
    const at = await open(ENV)
    await seed(at)
    expect((await send(at, "GET", MAP)).status).toBe(404)
    expect((await send(at, "GET", ITEMS)).status).toBe(404)
    // Without the switch INDEX.md is an ordinary reserved path.
    expect((await send(at, "GET", INDEX)).status).toBe(403)
    const memories = await ok<{ data: Json[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
    expect(memories.data.length).toBeGreaterThan(0)
    for (const memory of memories.data) expect(memory).not.toHaveProperty("origin")
    expect(() => resolveDeveloperApiConfig({ ...FILE_ENV, MIRABASE_KNOWLEDGE_MAP: "yes" })).toThrow(/MIRABASE_KNOWLEDGE_MAP/u)
    expect(resolveDeveloperApiConfig({ MIRABASE_KNOWLEDGE_MAP: "yes" })).toBeUndefined()
  })
})

describe("reads", () => {
  test("map: counts over readable documents, copies folded, coverage, tables with detected headers; no model call", async () => {
    const at = await open()
    await seed(at)
    const calls = modelCalls
    const map = await ok<Json & { map_id: string; sources: Json; facts: Json; tables: { count: number; items: Json[] }; coverage: Json; attention: Json }>(await send(at, "GET", MAP))
    expect(map.sources).toMatchObject({ files: 4, independent: 3, kinds: { document: 3, table: 1 }, folders: [{ path: "/design", count: 2 }, { path: "/runbooks", count: 1 }, { path: "/sales", count: 1 }] })
    expect(map.facts).toEqual({ count: 3 })
    expect(map.coverage).toMatchObject({ extraction: "on", sources: 4, extracted: 4, pending: 0, failed: 0 })
    expect(map.attention).toEqual({ failed: 0, duplicate_groups: 1, superseded: 0, not_extracted: 0 })
    expect(map.tables.count).toBe(1)
    expect(map.tables.items[0]).toMatchObject({ path: "/sales/orders.csv", rows: 3, columns: 3, column_names: ["date", "region", "units"], header_detected: true })
    expect(map.map_id).toMatch(/^km1\./u)
    // Same input, same map id, and an ETag the caller can send back.
    const again = await send(at, "GET", MAP)
    expect((await again.json() as Json)["map_id"]).toBe(map.map_id)
    expect((await send(at, "GET", MAP, undefined, at.admin.token, { "if-none-match": again.headers.get("etag") ?? "" })).status).toBe(304)
    // A map cut to a budget is another representation with its own id: holding it and asking for more is 200, never 304.
    const cut = await send(at, "GET", `${MAP}?budget_tokens=1`)
    const cutMap = await cut.json() as { map_id: string; truncated: boolean; tables: { count: number; items: Json[] }; sources: { folders: Json[]; files: number } }
    expect(cutMap).toMatchObject({ truncated: true, tables: { count: 1, items: [] }, sources: { folders: [], files: 4 } })
    expect(cutMap.map_id).not.toBe(map.map_id)
    expect(cut.headers.get("etag")).toBe(`"${cutMap.map_id}"`)
    expect((await send(at, "GET", MAP, undefined, at.admin.token, { "if-none-match": cut.headers.get("etag") ?? "" })).status).toBe(200)
    expect((await send(at, "GET", `${MAP}?budget_tokens=1`, undefined, at.admin.token, { "if-none-match": cut.headers.get("etag") ?? "" })).status).toBe(304)
    expect(modelCalls).toBe(calls)
  })

  test("items: facts grouped across files, independent sources, stated date only when the quote names it; literal filter; paging", async () => {
    const at = await open()
    await seed(at)
    const page = await ok<{ data: FactItem[]; next_cursor?: string; truncated: boolean }>(await send(at, "GET", `${ITEMS}?limit=50`))
    expect(page.data.map((item) => item.text).toSorted()).toEqual(["Deploys run on Tuesdays", "Releases ship on 2026-10-03", "The cart cache TTL is 300 seconds"])
    const ttl = factByText(page.data, "The cart cache TTL is 300 seconds")
    expect(ttl.sources).toEqual({ files: 2, independent: 1 })
    expect(ttl.quote).toBe("The cart cache TTL is 300 seconds")
    expect(ttl.dates).not.toHaveProperty("stated_date")
    expect(ttl.dates).toHaveProperty("written_at")
    expect(ttl.evidence_ref).toMatch(/^ev_[0-9a-f]{24}$/u)
    expect(factByText(page.data, "Releases ship on 2026-10-03").dates).toMatchObject({ stated_date: "2026-10-03" })
    // Sorted by independent sources: the copied document's facts first.
    expect(page.data[0]?.sources.files).toBe(2)

    const literal = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?q=tuesdays`))
    expect(literal.data.map((item) => item.text)).toEqual(["Deploys run on Tuesdays"])
    const figures = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?figures=true&limit=50`))
    expect(figures.data.map((item) => item.text).toSorted()).toEqual(["Releases ship on 2026-10-03", "The cart cache TTL is 300 seconds"])

    const first = await ok<{ data: FactItem[]; next_cursor: string }>(await send(at, "GET", `${ITEMS}?limit=1`))
    const second = await ok<{ data: FactItem[]; next_cursor?: string }>(await send(at, "GET", `${ITEMS}?limit=1&cursor=${first.next_cursor}`))
    expect(second.data[0]?.id).not.toBe(first.data[0]?.id)
    expect((await send(at, "GET", `${ITEMS}?limit=1&q=x&cursor=${first.next_cursor}`)).status).toBe(422)

    const tables = await ok<{ data: Json[] }>(await send(at, "GET", `${ITEMS}?type=table`))
    expect(tables.data).toEqual([expect.objectContaining({ type: "table", path: "/sales/orders.csv" })])
    const duplicates = await ok<{ data: Json[] }>(await send(at, "GET", `${ITEMS}?type=attention:duplicate`))
    expect(duplicates.data).toEqual([expect.objectContaining({ kind: "duplicate", related: [expect.objectContaining({ path: expect.stringMatching(/^\/design\//u) })] })])
  })

  test("budget: whole items within budget_tokens, truncated with a cursor", async () => {
    const at = await open()
    await seed(at)
    const tight = await ok<{ data: Json[]; truncated: boolean; tokens: number; next_cursor?: string }>(await send(at, "GET", `${ITEMS}?limit=50&budget_tokens=60`))
    expect(tight.data).toHaveLength(1)
    expect(tight.truncated).toBe(true)
    expect(tight.next_cursor).toBeDefined()
    const map = await ok<{ tokens: number; truncated: boolean; tables: { items: Json[] } }>(await send(at, "GET", `${MAP}?budget_tokens=150`))
    expect(map.truncated).toBe(true)
    expect(map.tables.items).toEqual([])
  })

  test("get: evidence quotes with code-point offsets into the cited version and a window around them", async () => {
    const at = await open()
    const ids = await seed(at)
    const page = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?limit=50`))
    const ttl = factByText(page.data, "The cart cache TTL is 300 seconds")
    const item = await ok<{ evidence: { evidence_id: string; entry_id: string; version_id: string; path: string; quote: string; char_start: number; char_end: number; window_before: string; window_after: string; stale: boolean }[] }>(
      await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(ttl.id)}?view=evidence&window=20`))
    expect(item.evidence.map((evidence) => evidence.path).toSorted()).toEqual(["/design/cache-copy.md", "/design/cache.md"])
    for (const evidence of item.evidence) {
      const content = (await at.fixture.admin.query<{ content: string }>("SELECT content FROM documents WHERE version_id = $1 ORDER BY created_at DESC LIMIT 1", [evidence.version_id])).rows[0]?.content ?? ""
      expect([...content].slice(evidence.char_start, evidence.char_end).join("")).toBe(evidence.quote)
      expect(evidence.window_before.length).toBeLessThanOrEqual(20)
      expect(evidence.stale).toBe(false)
    }
    // The evidence id does not depend on the version: an edit that keeps the quote keeps it.
    const cacheEvidence = item.evidence.find((evidence) => evidence.entry_id === ids["cache"])
    await write(at, "/design/cache.md", `${CACHE}\nMore notes.\n`)
    const after = await ok<{ evidence: { evidence_id: string; entry_id: string; version_id: string }[] }>(await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(ttl.id)}?view=evidence`))
    const moved = after.evidence.find((evidence) => evidence.entry_id === ids["cache"])
    expect(moved?.evidence_id).toBe(cacheEvidence?.evidence_id)
    expect(moved?.version_id).not.toBe(cacheEvidence?.version_id)

    const table = await ok<{ column_types: Json[] }>(await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(`table:${ids["orders"] ?? ""}:0`)}`))
    expect(table.column_types).toEqual([
      expect.objectContaining({ name: "date", type: "date" }), expect.objectContaining({ name: "region", type: "text" }),
      expect.objectContaining({ name: "units", type: "number", unit: "台" }),
    ])
    expect((await send(at, "GET", "/v2/knowledge/items/fact:distill:nope:x")).status).toBe(404)
    expect((await send(at, "GET", "/v2/knowledge/items/weird")).status).toBe(404)
  })

  test("aggregate: the computed-table code on explicit columns and filters", async () => {
    const at = await open()
    const ids = await seed(at)
    const route = `${SPACE}/knowledge/tables/${ids["orders"] ?? ""}/aggregate`
    expect(await ok(await send(at, "POST", route, { op: "sum", column: "units", filter: [{ column: "region", equals: ["North"] }] })))
      .toMatchObject({ computed: true, op: "sum", value: "17", unit: "台", rows_matched: 2, rows_total: 3, conditions: { filter: [{ column: "region", equals: ["North"] }] } })
    expect(await ok(await send(at, "POST", route, { op: "count", date: { column: "date", year: 2026, month: 10 } }))).toMatchObject({ value: "2", rows_matched: 2 })
    expect(await ok(await send(at, "POST", route, { op: "sum", column: "units", group_by: "region" })))
      .toMatchObject({ groups: [{ label: "north", value: "17", rows: 2 }, { label: "south", value: "5", rows: 1 }] })
    const refused = await send(at, "POST", route, { op: "sum", column: "region" })
    expect(refused.status).toBe(422)
    expect((await refused.json() as { error: Json }).error).toMatchObject({ code: "table_not_computable" })
    expect((await send(at, "POST", route, { op: "sum", column: "nope" })).status).toBe(422)
    expect((await send(at, "POST", `${SPACE}/knowledge/tables/${ids["cache"] ?? ""}/aggregate`, { op: "count" })).status).toBe(404)
  })

  test("INDEX.md: the map only, within 800 tokens, ETag and 304; memories carry origin", async () => {
    const at = await open()
    await seed(at)
    const response = await send(at, "GET", INDEX)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text.startsWith("# Knowledge map\nmap_id: km1.")).toBe(true)
    expect(text).toContain("/sales/orders.csv · 3 rows · date, region, units")
    expect(text).not.toContain("TTL")
    expect(countContextTokens(text)).toBeLessThanOrEqual(800)
    expect((await send(at, "GET", INDEX, undefined, at.admin.token, { "if-none-match": response.headers.get("etag") ?? "" })).status).toBe(304)
    expect((await send(at, "PUT", INDEX, "x")).status).toBe(403)
    const memories = await ok<{ data: Json[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
    expect(new Set(memories.data.map((memory) => memory["origin"]))).toEqual(new Set(["document"]))
  })
})

describe("no leakage", () => {
  // The hidden amount has seven digits: the responses carry timestamps with microseconds, and a three-digit amount
  // matched one of them now and then.
  /** Everything a narrowed caller reads through the four reads and INDEX.md, as one comparable value. */
  async function readAll(at: Opened, token: string, space = TREE_SPACE): Promise<Json> {
    const base = `/v2/spaces/${space}`
    const body = async (route: string): Promise<unknown> => {
      const response = await send(at, "GET", route, undefined, token)
      const parsed = response.headers.get("content-type")?.includes("json") === true ? await response.json() as Json : await response.text()
      // The request id differs per request; everything else must be identical.
      if (typeof parsed === "object" && typeof parsed["error"] === "object" && parsed["error"] !== null) delete (parsed["error"] as Json)["request_id"]
      return { status: response.status, body: parsed }
    }
    return {
      map: await body(`${base}/knowledge?view=full&budget_tokens=4000`),
      facts: await body(`${base}/knowledge/items?limit=50&budget_tokens=8000`),
      tables: await body(`${base}/knowledge/items?type=table&limit=50`),
      attention: await body(`${base}/knowledge/items?type=attention&limit=50`),
      index: await body(`${base}/files?path=${encodeURIComponent("/.mirabase/knowledge/INDEX.md")}`),
    }
  }

  async function secretIds(at: Opened, entryId: string): Promise<{ readonly fact: string }> {
    const row = (await at.fixture.admin.query<{ id: string }>("SELECT id FROM facts WHERE strpos(id, $1) = 1", [`distill:${entryId}:`])).rows[0]
    if (row === undefined) throw new Error("no secret fact")
    return { fact: `fact:${row.id}` }
  }

  async function assertSecretUnreachable(at: Opened, token: string, entryId: string, space = TREE_SPACE): Promise<void> {
    const { fact } = await secretIds(at, entryId)
    expect((await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(fact)}?view=evidence`, undefined, token)).status).toBe(404)
    const aggregate = await send(at, "POST", `/v2/spaces/${space}/knowledge/tables/${entryId}/aggregate`, { op: "count" }, token)
    expect([403, 404]).toContain(aggregate.status)
    // Search by meaning (`query=`, the search pipeline) with the hidden words themselves: no fact, table or passage of it.
    const query = `query=${encodeURIComponent("secret budget 9000417 dollars plan")}&limit=20&budget_tokens=8000`
    const searched = await send(at, "GET", `${ITEMS}?${query}`, undefined, token)
    expect(searched.status, await searched.clone().text()).toBe(200)
    expect(await searched.text()).not.toMatch(/secret|9000417/u)
    if (space !== TREE_SPACE) expect((await send(at, "GET", `/v2/spaces/${space}/knowledge/items?${query}`, undefined, token)).status).toBe(404)
    // The same search by the owner finds it, so the narrowed caller's empty result is the permission and not the index.
    expect(await (await send(at, "GET", `/v2/spaces/${space}/knowledge/items?${query}`)).text()).toMatch(/9000417/u)
  }

  test("a Space-narrowed key: the other Space's document changes nothing and cannot be read", async () => {
    const at = await open()
    await seed(at)
    const other = await ok<{ id: string }>(await send(at, "POST", "/v2/spaces", { name: "private" }), 201)
    const narrowed = await at.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    const before = await readAll(at, narrowed.token)
    const secret = await write(at, "/secret/plan.md", "The secret budget is 9000417 dollars.\n", { space: other.id })
    await write(at, "/secret/plan.csv", "date,amount\n2026-10-01,9000417\n", { space: other.id, type: "text/csv" })
    const after = await readAll(at, narrowed.token)
    expect(after).toEqual(before)
    expect(JSON.stringify(after)).not.toMatch(/secret|9000417/u)
    await assertSecretUnreachable(at, narrowed.token, secret, other.id)
    expect((await send(at, "GET", `/v2/spaces/${other.id}/knowledge`, undefined, narrowed.token)).status).toBe(404)
  })

  test("a member with a read root: documents outside it change nothing and cannot be read", async () => {
    const at = await open()
    await seed(at)
    await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: "/design" }))
    const carol = await at.fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })
    const before = await readAll(at, carol.token)
    const secret = await write(at, "/secret/plan.md", "The secret budget is 9000417 dollars.\n")
    await write(at, "/secret/plan.csv", "date,amount\n2026-10-01,9000417\n", { type: "text/csv" })
    const after = await readAll(at, carol.token)
    expect(after).toEqual(before)
    const serialized = JSON.stringify(after)
    expect(serialized).not.toMatch(/secret|9000417|runbooks|sales/u)
    expect(serialized).toContain("/design")
    await assertSecretUnreachable(at, carol.token, secret)
  })

  test("a key with a metadata scope: other documents change nothing; INDEX.md stays closed to it", async () => {
    const at = await open()
    await write(at, "/a/cache.md", CACHE, { metadata: { customer: "a" } })
    await write(at, "/a/orders.csv", ORDERS, { metadata: { customer: "a" }, type: "text/csv" })
    const issued = await ok<{ token: string }>(await send(at, "POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: "scoped", metadata_scope: { customer: "a" }, grant_capabilities: ["knowledge:read"],
    }), 201)
    const before = await readAll(at, issued.token)
    const secret = await write(at, "/b/plan.md", "The secret budget is 9000417 dollars.\n", { metadata: { customer: "b" } })
    await write(at, "/b/plan.csv", "date,amount\n2026-10-01,9000417\n", { metadata: { customer: "b" }, type: "text/csv" })
    const after = await readAll(at, issued.token)
    expect(after).toEqual(before)
    expect(JSON.stringify(after)).not.toMatch(/secret|9000417/u)
    expect((after["index"] as { status: number }).status).toBe(403)
    expect((after["map"] as { status: number }).status).toBe(200)
    await assertSecretUnreachable(at, issued.token, secret)
  })
})

describe("cost", () => {
  test("knowledge groups use bulk pairing before paging and count only sources inside the read root", async () => {
    const at = await open()
    await seed(at)
    await write(at, "/other/same.md", CACHE)
    await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: "/design" }))
    const reader = await at.fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })
    const page = async (query: string) => ok<{ data: FactItem[]; next_cursor?: string }>(
      await send(at, "GET", `${ITEMS}?${query}`, undefined, reader.token),
    )
    const whole = await page("limit=50")
    expect(whole.data).toHaveLength(2)
    expect(whole.data.map((item) => item.sources.files)).toEqual([2, 2])
    const recorder = recordRoundTrips()
    try {
      const { result: first, trips } = await recorder.during(() => page("limit=1"))
      expect(first.next_cursor).toBeDefined()
      const last = await page(`limit=1&cursor=${encodeURIComponent(first.next_cursor ?? "")}`)
      expect([...first.data, ...last.data]).toEqual(whole.data)
      expect(last.next_cursor).toBeUndefined()

      const groups = requestStatementsOf(trips).filter((sql) => sql.includes("/* knowledge-facts */"))
      expect(groups).toHaveLength(1)
      const plan = (await at.fixture.admin.query<{ readonly "QUERY PLAN": string }>(`EXPLAIN (GENERIC_PLAN) ${groups[0] ?? ""}`))
        .rows.map((row) => row["QUERY PLAN"]).join("\n")
      expect(plan.match(/Full Join/gu)?.length ?? 0, plan).toBeGreaterThanOrEqual(2)
      expect(groups[0]).not.toMatch(/FROM (claims|memory_relations) /u)
    } finally {
      recorder.stop()
    }
  })

  test("zero writes: no read writes a row, checked with statement-level triggers on every table but the access log", async () => {
    const at = await open()
    const ids = await seed(at)
    const tables = (await at.fixture.admin.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname NOT IN ('access_events')`,
    )).rows.map((row) => row.name)
    await at.fixture.admin.query("CREATE TABLE knowledge_write_audit (tbl TEXT NOT NULL, op TEXT NOT NULL)")
    await at.fixture.admin.query(`CREATE FUNCTION knowledge_write_audit_fn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO knowledge_write_audit VALUES (TG_TABLE_NAME, TG_OP); RETURN NULL; END $$`)
    for (const table of tables) {
      await at.fixture.admin.query(`CREATE TRIGGER ${table}_kw_audit AFTER INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH STATEMENT EXECUTE FUNCTION knowledge_write_audit_fn()`)
    }
    const page = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?limit=50`))
    await ok(await send(at, "GET", MAP))
    await ok(await send(at, "GET", `${ITEMS}?type=attention`))
    await ok(await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(page.data[0]?.id ?? "")}?view=evidence`))
    await ok(await send(at, "POST", `${SPACE}/knowledge/tables/${ids["orders"] ?? ""}/aggregate`, { op: "count" }))
    expect((await send(at, "GET", INDEX)).status).toBe(200)
    // Key bookkeeping (`last_used_at`, rate counters) and the tenant lifecycle row that background fences insert with
    // `ON CONFLICT DO NOTHING` are not knowledge state; anything else is a write by a read.
    const writes = (await at.fixture.admin.query<{ write: string }>("SELECT DISTINCT tbl || ' ' || op AS write FROM knowledge_write_audit")).rows.map((row) => row.write)
    expect(writes.filter((write) => !/^(?:api_keys|api_usage_counters|api_request_logs|request_usage_hourly|tenant_lifecycle_state) /u.test(write))).toEqual([])
  })

  test("statement budget per read, with no model call", async () => {
    const at = await open()
    const ids = await seed(at)
    const page = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?limit=50`))
    const calls = modelCalls
    const recorder = recordRoundTrips()
    try {
      // On a mismatch the failure lists every statement each read ran, so a stray one can be named.
      const seen: Record<string, readonly string[]> = {}
      const measure = async (method: string, route: string, body?: unknown): Promise<number> => {
        expect((await send(at, method, route, body)).status).toBe(200)
        // Only this request's own statements: the request log writes the previous request's row on a one-second timer.
        const { result: response, trips } = await recorder.during(async () => send(at, method, route, body))
        expect(response.status).toBe(200)
        const statements = requestStatementsOf(trips)
        seen[`${method} ${route}`] = statements
        return statements.length
      }
      const budget = {
        map: await measure("GET", MAP),
        items: await measure("GET", `${ITEMS}?limit=5`),
        get: await measure("GET", `/v2/knowledge/items/${encodeURIComponent(page.data[0]?.id ?? "")}?view=evidence`),
        aggregate: await measure("POST", `${SPACE}/knowledge/tables/${ids["orders"] ?? ""}/aggregate`, { op: "count" }),
        index: await measure("GET", INDEX),
      }
      report("statement_budget", budget)
      expect(budget, JSON.stringify(seen, null, 2)).toEqual(STATEMENT_BUDGET)
    } finally {
      recorder.stop()
    }
    expect(modelCalls).toBe(calls)
  })
})

type Rpc = { result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean; instructions?: string }; error?: { code: number } }

async function rpc(at: Opened, method: string, params?: unknown, target: ApiKeyFixture["app"] = at.app, token = at.admin.token): Promise<Rpc> {
  const response = await Promise.resolve(target.request("/mcp", {
    method: "POST", headers: keyHeaders(token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
  }))
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as Rpc
}

async function called(at: Opened, name: string, args: unknown): Promise<Json> {
  const reply = await rpc(at, "tools/call", { name, arguments: args })
  expect(reply.error, JSON.stringify(reply)).toBeUndefined()
  expect(reply.result?.isError, JSON.stringify(reply.result)).not.toBe(true)
  return JSON.parse(reply.result?.content?.[0]?.text ?? "{}") as Json
}

describe("agents", () => {
  test("MCP: the knowledge toolset is listed only with the switch on; /llms.txt and the instructions gain one section", async () => {
    const at = await open()
    await seed(at)
    const names = async (target: ApiKeyFixture["app"], query = ""): Promise<readonly string[]> =>
      ((await Promise.resolve(target.request(`/mcp${query}`, {
        method: "POST", headers: keyHeaders(at.admin.token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })).then(async (response) => await response.json() as Rpc)).result?.tools ?? []).map((tool) => tool.name)
    const off = at.fixture.appWithEnv(ENV)
    const baseline = await names(off)
    expect(baseline.filter((name) => name.startsWith("mira.knowledge."))).toEqual([])
    expect(await names(at.app)).toEqual([...baseline, "mira.knowledge.map", "mira.knowledge.search", "mira.knowledge.get", "mira.knowledge.aggregate"])
    expect(await names(at.app, "?toolsets=knowledge")).toEqual(["mira.knowledge.map", "mira.knowledge.search", "mira.knowledge.get", "mira.knowledge.aggregate"])
    expect(await names(at.app, "?toolsets=core")).toEqual(await names(off, "?toolsets=core"))
    // Off: `knowledge` is not a toolset, the 422 names the five that exist; on: the message lists it.
    const refused = async (target: ApiKeyFixture["app"], toolset: string): Promise<unknown> => {
      const response = await Promise.resolve(target.request(`/mcp?toolsets=${toolset}`, {
        method: "POST", headers: keyHeaders(at.admin.token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }))
      expect(response.status).toBe(422)
      return (await response.json() as { error: { message: string } }).error.message
    }
    expect(await refused(off, "knowledge")).toBe("toolsets: unknown toolset knowledge; use core, history, memory, ingest, answer")
    expect(await refused(at.app, "nope")).toBe("toolsets: unknown toolset nope; use core, history, memory, ingest, answer, knowledge")

    const llms = async (target: ApiKeyFixture["app"]): Promise<string> => (await Promise.resolve(target.request("/llms.txt"))).text()
    expect(await llms(at.app)).toBe(await llms(off) + LLMS_TXT_KNOWLEDGE)
    expect(await llms(at.fixture.appWithEnv({ ...ENV, MIRABASE_KNOWLEDGE_MAP: "off" }))).toBe(await llms(off))

    const hint = "read /.mirabase/knowledge/INDEX.md or call mira.knowledge.map"
    const instructions = async (target: ApiKeyFixture["app"]): Promise<string> => (await rpc(at, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, target)).result?.instructions ?? ""
    expect(await instructions(at.app)).toContain(hint)
    expect(await instructions(off)).not.toContain(hint)

    const map = await called(at, "mira.knowledge.map", { space_id: TREE_SPACE })
    expect(String(map["map"])).toContain("# Knowledge map")
    expect(map["tokens"]).toBeLessThanOrEqual(800)
    // Every budget the tool accepts reaches the route within what the route accepts (the
    // tool once doubled the budget, and above 2000 the route answered 422 about a number the agent never sent).
    for (const budget of [100, 2000, 2001, 2500, 4000]) {
      const wide = await called(at, "mira.knowledge.map", { space_id: TREE_SPACE, budget_tokens: budget })
      expect(String(wide["map"]), String(budget)).toContain("# Knowledge map")
      // The fixed lines of the map take about 160 tokens; below that the budget only drops what can be dropped.
      if (budget >= 800) expect(wide["tokens"], String(budget)).toBeLessThanOrEqual(budget)
    }
    expect([100, 800, 2000, 2001, 4000].map(mapRequestBudget)).toEqual([800, 1600, 4000, 4000, 4000])
    const facts = await called(at, "mira.knowledge.search", { space_id: TREE_SPACE, q: "TTL" })
    expect((facts["data"] as FactItem[]).map((item) => item.text)).toEqual(["The cart cache TTL is 300 seconds"])
    const tables = await called(at, "mira.knowledge.search", { space_id: TREE_SPACE, type: "table" })
    const table = (tables["data"] as { entry_id: string }[])[0]
    expect(await called(at, "mira.knowledge.aggregate", { space_id: TREE_SPACE, entry_id: table?.entry_id, op: "sum", column: "units" })).toMatchObject({ value: "22" })
    const evidence = await called(at, "mira.knowledge.get", { id: (facts["data"] as FactItem[])[0]?.id, view: "evidence" })
    expect((evidence["evidence"] as unknown[]).length).toBe(2)
  })

  test.each(["fact", "mixed", "candidate"])("semantic %s search drops an old hit when extraction reuses its id", async (mode) => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    const first = "The launch is on March 3"
    const next = "The launch is on April 8"
    const path = "/plan.md"
    // Keeping one source sentence lets the worker update the fact in place.
    const lead = "The launch has been scheduled.\n"
    await write(at, path, lead + first)
    const search = async (query: string) => (await called(at, "mira.knowledge.search", {
      space_id: TREE_SPACE, query, ...(mode === "fact" ? { type: "fact" } : {}),
    }))["data"] as FactItem[]
    const old = factByText(await search("March 3"), first)
    // Finish re-extraction after retrieval but before grouping the matching memories.
    const writer = mode === "candidate"
      ? { ...at, admin: await at.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] }) } : at
    const list = knowledge.listKnowledgeItems
    const grouping = vi.spyOn(knowledge, "listKnowledgeItems").mockImplementationOnce(async (...args) => {
      await write(writer, path, lead + next)
      return list(...args)
    })
    try {
      expect.soft(await search("March 3")).toEqual([])
      expect(grouping).toHaveBeenCalledOnce()
    } finally {
      grouping.mockRestore()
    }
    if (mode === "candidate") {
      const review = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?q=April`))
      expect(factByText(review.data, next)).toMatchObject({ memory_id: old.memory_id, status: "candidate" })
      // A new search can still retrieve the new version as an ordinary file passage.
      expect(await search("April 8")).toEqual([expect.objectContaining({ type: "passage", text: expect.stringContaining(next) })])
      return
    }
    const fresh = factByText(await search("April 8"), next)
    expect(fresh.memory_id).toBe(old.memory_id)
    expect(fresh.quote).toBe(next)
  })

  test("a reused fact id cannot mix one release date with another version's attributes", async () => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    await ok(await send(at, "PATCH", SPACE, {
      extraction: { types: [{ name: "launch", description: "Scheduled release", attributes: [{ name: "date", type: "string" }] }] },
    }))
    const plan = (date: string) => write(at, "/plan.md", `The launch has been scheduled.\nThe launch is on ${date}`)
    type Fact = { id: string; text: string; attributes: { date: string } }
    const search = async (query: string) => (await ok<{ memories: Fact[] }>(await send(at, "POST", "/v2/retrieval/search", {
      space_ids: [TREE_SPACE], query, output: "memories", include: ["memory"],
    }))).memories[0]
    await plan("March 3")
    // Use the real reader without holding the HTTP request open for a second extraction.
    const choose = vi.spyOn(statements, "searchMemoriesOf")
    const successors = revisions.attributeSuccessorsOf
    const lookup = vi.spyOn(revisions, "attributeSuccessorsOf")
    try {
      const old = await search("March 3")
      const reader = choose.mock.calls[0]?.[0]
      if (!old || !reader) throw new Error("expected a projected memory")
      expect(old).toMatchObject({ text: "The launch is on March 3", custom_type: "launch", attributes: { date: "March 3" } })
      // Complete a rewrite after selecting the confirmed statement but before returning its fields.
      lookup.mockImplementationOnce(async (...args) => {
        const edges = await successors(...args)
        await plan("April 8")
        return edges
      })
      const hit = (await reader.read([old.id])).get(old.id)
      expect(await search("April 8")).toMatchObject({ id: old.id, text: "The launch is on April 8", attributes: { date: "April 8" } })
      expect(hit).toMatchObject({ text: old.text, custom_type: "launch", attributes: old.attributes })
    } finally {
      lookup.mockRestore()
      choose.mockRestore()
    }
  })

  test("a completed edit cannot attach a rewritten fact to an earlier search hit", async () => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    const plan = (date: string) => write(at, "/plan.md", `The launch has been scheduled.\nThe launch is on ${date}`)
    const search = async (query: string, onlyMemories: boolean) => {
      type Fact = { id: string; text: string }
      const result = await ok<{ data: { memory?: Fact }[]; memories?: Fact[] }>(await send(at, "POST", "/v2/retrieval/search", {
        space_ids: [TREE_SPACE], query, include: ["memory"], ...(onlyMemories ? { output: "memories" } : {}),
      }))
      return onlyMemories ? result.memories?.[0] : result.data[0]?.memory
    }
    await plan("March 3")
    // Save the actual batch readers for the March hits. Replay them after the worker commits, without
    // making any of the three requests wait for an entire write and extraction inside its deadline.
    const choose = vi.spyOn(statements, "searchMemoriesOf")
    const attach = vi.spyOn(carried, "carriedFactMemories")
    try {
      const old = await search("March 3", true)
      if (!old) throw new Error("expected a projected memory")
      expect(old.text).toBe("The launch is on March 3")
      const memory = choose.mock.calls[0]?.[0]
      expect(await search("March 3", false)).toMatchObject({ id: old.id, text: old.text })
      const passage = attach.mock.calls[0]?.[0]
      const mixed = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?query=March%203`))
      expect(factByText(mixed.data, old.text).memory_id).toBe(old.id)
      const alongside = choose.mock.calls[1]?.[0]
      if (!memory || !passage || !alongside) throw new Error("expected all three search readers")
      expect(memory.hits[0]?.factId).toBe(old.id)
      expect(passage.hits[0]?.factId).toBe(old.id)
      const readers = [memory, passage, alongside]
      for (const reader of readers) expect((await reader.read([old.id])).get(old.id)?.text).toBe(old.text)
      await plan("April 8")
      expect(await search("April 8", true)).toMatchObject({ id: old.id, text: "The launch is on April 8" })
      for (const reader of readers) expect.soft((await reader.read([old.id])).size).toBe(0)
      expect(await search("March 3", true)).toBeUndefined()
    } finally {
      choose.mockRestore()
      attach.mockRestore()
    }
  })

  test.each(["on", "off"])("mixed search skips an old passage when the edit predates both memory reads (evidence %s)", async (evidence) => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: evidence })
    const head = "The launch has been scheduled.\n"
    const old = "The launch is on March 3"
    const revised = "The launch is on April 8"
    const entry = await write(at, "/plan.md", head + old)
    const search = async (query: string) => (await called(at, "mira.knowledge.search", {
      space_id: TREE_SPACE, query,
    }))["data"] as FactItem[]
    const first = factByText(await search("March 3"), old)
    const edit = await ok<{ version_id: string }>(await at.app.request(`${SPACE}/files?path=/plan.md`, {
      method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }), body: head + revised,
    }))
    expect(await search("March 3")).toEqual([])
    // A matching new passage can already be found before its facts have been extracted.
    expect(await search("launch")).toEqual([
      expect.objectContaining({ type: "passage", entry_id: entry, version_id: edit.version_id, text: expect.stringContaining(revised) }),
    ])
    await processUntilIdle(at.fixture.engine)
    expect(factByText(await search("April 8"), revised).memory_id).toBe(first.memory_id)
  })

  test.each(["replace", "delete", "publish"] as const)("mixed search rechecks a fresh passage after retrieval (%s)", async (change) => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    const path = "/plan.md"
    const url = `${SPACE}/files?path=${encodeURIComponent(path)}`
    const lead = "The launch has been scheduled.\n"
    const old = "The launch is on March 3"
    const next = "The launch is on April 8"
    const entry = await write(at, path, lead + old)
    const search = async () => (await called(at, "mira.knowledge.search", {
      space_id: TREE_SPACE, query: "launch",
    }))["data"] as FactItem[]
    const edit = async (text: string) => ok<{ version_id: string }>(await at.app.request(url, {
      method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }), body: text,
    }))
    expect(factByText(await search(), old)).toMatchObject({ status: "confirmed" })
    // v2 only adds a note. Its date is still the one v1 confirmed. Keep v2 in the fresh buffer.
    const pending = await edit(lead + old + "\nNote added.")
    const passage = expect.objectContaining({
      type: "passage", entry_id: entry, version_id: pending.version_id, text: expect.stringContaining(old),
    })
    expect(await search()).toEqual([passage])
    // Land a change after the buffer recheck in runSearch but before the mixed result is assembled.
    const read = knowledge.readKnowledgeTables
    let latest: string | undefined
    const mapping = vi.spyOn(knowledge, "readKnowledgeTables").mockImplementationOnce(async (...args) => {
      if (change === "replace") latest = (await edit(lead + next)).version_id
      else if (change === "delete") expect((await send(at, "DELETE", url)).status).toBeLessThan(300)
      else await processUntilIdle(at.fixture.engine)
      return read(...args)
    })
    try {
      const hits = await search()
      expect(mapping).toHaveBeenCalledOnce()
      if (change === "replace") {
        expect(latest).toBeDefined()
        expect(latest).not.toBe(pending.version_id)
        expect(await search()).toEqual([expect.objectContaining({
          type: "passage", entry_id: entry, version_id: latest, text: expect.stringContaining(next),
        })])
      }
      if (change === "delete") expect(await search()).toEqual([])
      expect(hits).toEqual(change === "publish" ? [passage] : [])
    } finally {
      mapping.mockRestore()
    }
  })

  test("mixed search keeps a current task passage outside the knowledge map", async () => {
    const at = await open(ON)
    const path = "/team/.mirabase/tasks/2026-12/task_0123456789abcdef09000417.md"
    const file = await ok<{ version_id: string }>(await at.app.request(`${SPACE}/files?path=${encodeURIComponent(path)}&memory_exclude=true`, {
      method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }),
      body: "# Task\n\nThe hidden step count is 9000417.\n",
    }), 201)
    await processUntilIdle(at.fixture.engine)
    const result = await called(at, "mira.knowledge.search", { space_id: TREE_SPACE, query: "9000417" })
    expect(result["data"]).toEqual([expect.objectContaining({ type: "passage", path, version_id: file.version_id })])
  })

  test("mixed search checks a lexical passage even if publication removes every link to the fact", async () => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "off" })
    const head = "Cobalt briefing.\nThe launch has been scheduled.\n"
    const date = "The launch is on March 3"
    const entry = await write(at, "/plan.md", head + date)
    const search = async () => (await called(at, "mira.knowledge.search", {
      space_id: TREE_SPACE, query: "Cobalt briefing",
    }))["data"] as FactItem[]
    expect(factByText(await search(), date).memory_id).toBeDefined()

    // Let the lexical passage through without a selected fact. Publish outside the search deadline,
    // then replay the real memory read to check that the old chunk no longer carries the date.
    const read = statements.searchMemoriesOf
    const second = vi.spyOn(statements, "searchMemoriesOf").mockResolvedValueOnce([])
    const tables = knowledge.readKnowledgeTables
    const published = vi.spyOn(knowledge, "readKnowledgeTables").mockImplementationOnce(async (...args) => {
      expect(await write(at, "/plan.md", head + "The launch is on April 8")).toBe(entry)
      return tables(...args)
    })
    try {
      const hits = await search()
      expect(published).toHaveBeenCalledOnce()
      const input = second.mock.calls[0]?.[0]
      if (!input) throw new Error("expected the memory lookup")
      expect(input.hits).toHaveLength(1)
      expect(input.hits[0]?.factId).toBeUndefined()
      expect(await read(input)).toEqual([])
      expect(hits).toEqual([])
    } finally {
      published.mockRestore()
      second.mockRestore()
    }
  })

  test.each([1, 2])("mixed search rechecks passages when all sources change between the two retrieval reads (%i sources)", async (count) => {
    const paths = ["/plan.md", "/calendar.md"].slice(0, count)
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    const date = "The launch is on March 3"
    for (const path of paths) await write(at, path, `# ${path}\n\nThe launch has been scheduled.\n${date}`)
    const search = async () => (await called(at, "mira.knowledge.search", {
      space_id: TREE_SPACE, query: "March 3",
    }))["data"] as FactItem[]
    expect(factByText(await search(), date)).toMatchObject({ status: "confirmed", sources: { files: paths.length } })
    // The passages already carry the old fact. The separate memory list can be empty by the time it is read.
    const read = statements.searchMemoriesOf
    const second = vi.spyOn(statements, "searchMemoriesOf").mockImplementationOnce(async (input) => {
      for (const path of paths) await ok(await at.app.request(`${SPACE}/files?path=${encodeURIComponent(path)}`, {
        method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }),
        body: "The launch is on April 8",
      }))
      const memories = await read(input)
      expect(memories).toEqual([])
      return memories
    })
    try {
      const hits = await search()
      expect(second).toHaveBeenCalledOnce()
      expect(hits).toEqual([])
    } finally {
      second.mockRestore()
    }
  })

  test.each([
    ["deletion", ["/plan.md"]],
    ["pending edit", ["/plan.md"]],
    ["pending edit", ["/plan.md", "/calendar.md"]],
  ] as const)("mixed search drops old passages after a %s in %j", async (change, paths) => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    const date = "The launch is on March 3"
    // Distinct files can carry the same statement. Retrieval lists it only once.
    for (const path of paths) await write(at, path, `# ${path}\n\nThe launch has been scheduled.\n${date}`)
    const search = async () => (await called(at, "mira.knowledge.search", {
      space_id: TREE_SPACE, query: "March 3",
    }))["data"] as FactItem[]
    expect(factByText(await search(), date)).toMatchObject({ status: "confirmed", sources: { files: paths.length } })
    const list = knowledge.listKnowledgeItems
    const grouping = vi.spyOn(knowledge, "listKnowledgeItems").mockImplementationOnce(async (...args) => {
      for (const path of paths) {
        const url = `${SPACE}/files?path=${encodeURIComponent(path)}`
        if (change === "deletion") expect((await send(at, "DELETE", url)).status).toBeLessThan(300)
        else await ok(await at.app.request(url, {
          method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }),
          body: "The launch is on April 8",
        }))
      }
      return list(...args)
    })
    try {
      expect(await search()).toEqual([])
      expect(grouping).toHaveBeenCalledOnce()
    } finally {
      grouping.mockRestore()
    }
  })

  test.each(["reprocess", "delete"])("mixed search rechecks an ungrouped passage after grouping (%s)", async (action) => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    const path = "/plan.md"
    const date = "The launch is on March 3"
    const entry = await write(at, path, "The launch has been scheduled.\n" + date)
    const search = async () => (await called(at, "mira.knowledge.search", {
      space_id: TREE_SPACE, query: "March 3",
    }))["data"] as FactItem[]
    const fact = factByText(await search(), date)
    const list = knowledge.listKnowledgeItems
    const grouping = vi.spyOn(knowledge, "listKnowledgeItems").mockImplementationOnce(async (...args) => {
      // Simulate a fact returning to review while its source is still readable.
      await at.fixture.admin.query("UPDATE facts SET review_state = 'pending' WHERE id = $1", [fact.memory_id])
      const result = await list(...args)
      expect(result.items).toEqual([])
      if (action === "delete") expect((await send(at, "DELETE", `${SPACE}/files?path=${encodeURIComponent(path)}`)).status).toBeLessThan(300)
      else expect((await send(at, "POST", `/v2/entries/${entry}/reprocess`)).status).toBe(202)
      return result
    })
    try {
      const hits = await search()
      expect(grouping).toHaveBeenCalledOnce()
      if (action === "delete") expect(hits).toEqual([])
      else expect(hits).toEqual([expect.objectContaining({ type: "passage", entry_id: entry, text: expect.stringContaining(date) })])
    } finally {
      grouping.mockRestore()
    }
  })

  test("semantic facts exclude a candidate that repeats a confirmed statement", async () => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    const writer = { ...at, admin: await at.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] }) }
    const date = "Releases ship on 2026-10-03"
    await write(writer, "/plan.md", `# Plan\n\n${date}.\n`)
    await write(writer, "/calendar.md", `# Calendar\n\n${date}.\n`)
    const search = async () => (await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?query=release%20ship%20date&type=fact`))).data
    expect(await search()).toEqual([])
    // Only approve the larger id. Picking the smallest visible id would cite the unreviewed file.
    const { rows } = await at.fixture.admin.query<{ id: string }>(
      "SELECT id FROM facts WHERE review_state = 'pending' AND statement = $1 ORDER BY id", [date],
    )
    const [candidate, approved] = rows
    if (!candidate || !approved) throw new Error("expected two candidates")
    const confirm = async (id: string) => ok(await send(at, "POST", `/v2/memories/${encodeURIComponent(id)}/review`, { decision: "confirm" }))
    await confirm(approved.id)
    const match = factByText(await search(), date)
    expect.soft(match).toMatchObject({ memory_id: approved.id, status: "confirmed", sources: { files: 1, independent: 1 } })
    const literal = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?q=2026-10-03`))
    expect(factByText(literal.data, date).sources.files).toBe(2)
    await confirm(candidate.id)
    expect(factByText(await search(), date).sources).toEqual({ files: 2, independent: 2 })
  })

  test.each([
    ["two plans", 2, false],
    ["three plans", 3, false],
    ["three copies", 3, true],
  ] as const)("semantic facts recheck corroboration after grouping (%s)", async (_name, files, copies) => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    const date = "Releases ship on 2026-10-03"
    for (const path of ["/plan.md", "/calendar.md", "/schedule.md"].slice(0, files)) {
      await write(at, path, `# ${copies ? "Plan" : path}\n\n${date}.\n`)
    }
    const search = async () => factByText((await called(at, "mira.knowledge.search", {
      space_id: TREE_SPACE, query: "release ship date", type: "fact",
    }))["data"] as FactItem[], date)
    const before = await search()
    expect(before.sources).toEqual({ files, independent: copies ? 1 : files })
    const remaining = { files: files - 1, independent: copies ? 1 : files - 1 }
    const { evidence } = await ok<{ evidence: { path: string; evidence_id: string }[] }>(
      await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(before.id)}?view=evidence`),
    )
    const other = evidence.find((row) => row.evidence_id !== before.evidence_ref)
    if (!other) throw new Error("expected a second source")
    const read = knowledge.withFactDetails
    const details = vi.spyOn(knowledge, "withFactDetails").mockImplementationOnce(async (...args) => {
      await ok(await at.app.request(`${SPACE}/files?path=${encodeURIComponent(other.path)}`, {
        method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }),
        body: "Releases ship on 2026-10-19.\n",
      }))
      return read(...args)
    })
    try {
      const during = await search()
      expect(details).toHaveBeenCalledOnce()
      expect(during.evidence_ref).toBe(before.evidence_ref)
      expect.soft(during.sources).toEqual(remaining)
    } finally {
      details.mockRestore()
    }
    expect((await search()).sources).toEqual(remaining)
  })

  test.each([false, true])("semantic facts recount identical files at the quote read (initial copies: %s)", async (copies) => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    const date = "Releases ship on 2026-10-03"
    const plan = `# Plan\n\n${date}.\n`
    const calendar = `# Calendar\n\n${date}.\n`
    await write(at, "/plan.md", plan)
    await write(at, "/calendar.md", copies ? plan : calendar)
    const search = async () => factByText((await called(at, "mira.knowledge.search", {
      space_id: TREE_SPACE, type: "fact", query: "release ship date",
    }))["data"] as FactItem[], date)
    const before = await search()
    expect(before.sources).toEqual({ files: 2, independent: copies ? 1 : 2 })
    const { evidence } = await ok<{ evidence: { path: string; evidence_id: string }[] }>(
      await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(before.id)}?view=evidence`),
    )
    const other = evidence.find((row) => row.evidence_id !== before.evidence_ref)
    if (!other) throw new Error("expected a second source")
    const read = knowledge.withFactDetails
    const details = vi.spyOn(knowledge, "withFactDetails").mockImplementationOnce(async (...args) => {
      // The quote and both entry IDs survive, but the other file gains or loses its own wording.
      const original = other.path === "/plan.md" ? calendar : plan
      await write(at, other.path, copies ? calendar : original)
      return read(...args)
    })
    try {
      const during = await search()
      expect(details).toHaveBeenCalledOnce()
      expect(during.evidence_ref).toBe(before.evidence_ref)
      const expected = { files: 2, independent: copies ? 2 : 1 }
      expect((await search()).sources).toEqual(expected)
      expect(during.sources).toEqual(expected)
    } finally {
      details.mockRestore()
    }
  })

  test("semantic results count and cite only files that still support the date", async () => {
    const at = await open({ ...ON, MIRABASE_MEMORY_EVIDENCE: "on" })
    const date = "Releases ship on 2026-10-03"
    await write(at, "/plan.md", `# Plan\n\n${date}.\n`)
    await write(at, "/calendar.md", `# Calendar\n\n${date}.\n`)
    const search = async () => (await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?query=release%20ship%20date&type=fact`))).data
    const before = factByText(await search(), date)
    expect(before.sources).toEqual({ files: 2, independent: 2 })
    const { evidence } = await ok<{ evidence: { path: string; evidence_id: string }[] }>(
      await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(before.id)}?view=evidence`),
    )
    // Edit the elected representative, whichever id the database chose.
    const change = evidence.find((row) => row.evidence_id === before.evidence_ref)
    const other = evidence.find((row) => row.evidence_id !== before.evidence_ref)
    if (!change || !other) throw new Error("expected two sources for the same date")
    const edit = async (path: string) => ok(await at.app.request(`${SPACE}/files?path=${encodeURIComponent(path)}`, {
      method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }),
      body: "Releases ship on 2026-10-19.\n",
    }))
    await edit(change.path)
    const pending = factByText(await search(), date)
    expect.soft(pending.sources).toEqual({ files: 1, independent: 1 })
    expect.soft(pending.memory_id).not.toBe(before.memory_id)
    expect.soft(pending.evidence_ref).toBe(other.evidence_id)
    await processUntilIdle(at.fixture.engine)
    expect(factByText(await search(), date).evidence_ref).toBe(other.evidence_id)
    // A second edit can land after grouping but before the final representative read.
    const read = knowledge.withFactDetails
    const details = vi.spyOn(knowledge, "withFactDetails").mockImplementationOnce(async (...args) => {
      await edit(other.path)
      return read(...args)
    })
    try {
      expect(await search()).toEqual([])
      expect(details).toHaveBeenCalledOnce()
    } finally {
      details.mockRestore()
    }
    expect(await search()).toEqual([])
  })

  test("items?query= runs the search pipeline and maps hits to facts, tables and passages", async () => {
    const at = await open()
    await seed(at)
    const found = await ok<{ data: { type: string; text?: string; path?: string }[]; trace_id: string }>(await send(at, "GET", `${ITEMS}?query=${encodeURIComponent("cart cache TTL")}&limit=10`))
    expect(found.trace_id).toBeDefined()
    expect(found.data.some((item) => item.type === "fact" && item.text === "The cart cache TTL is 300 seconds")).toBe(true)
    expect((await send(at, "GET", `${ITEMS}?query=x&q=y`)).status).toBe(422)
    expect((await send(at, "GET", `${ITEMS}?query=x&type=attention`)).status).toBe(422)
  })

  test("agent usefulness: parameter questions answered from knowledge items with fewer tokens than reading the files or raw search", async () => {
    const at = await open()
    const filler = (topic: string): string => Array.from({ length: 12 }, (_, index) => `${topic} background paragraph ${String(index)}: the team reviewed dashboards, alerts and the on-call rota without changing any setting.`).join("\n")
    const corpus: readonly (readonly [path: string, fact: string, question: string, answer: string])[] = [
      ["/design/cache.md", "The cart cache TTL is 300 seconds", "cart cache TTL", "300 seconds"],
      ["/design/releases.md", "Releases ship on 2026-10-03", "release ship date", "2026-10-03"],
      ["/runbooks/deploy.md", "Deploys run on Tuesdays", "deploy day", "Tuesdays"],
    ]
    for (const [path, fact] of corpus) await write(at, path, `# ${path}\n\n${filler(path)}\n${fact}.\n${filler(path)}\n`)
    const tally = { knowledge: { tokens: 0, correct: 0 }, files: { tokens: 0, correct: 0 }, search: { tokens: 0, correct: 0 } }
    for (const [path, , question, answer] of corpus) {
      const knowledge = await called(at, "mira.knowledge.search", { space_id: TREE_SPACE, query: question, type: "fact", limit: 3 })
      tally.knowledge.tokens += countContextTokens(JSON.stringify(knowledge))
      if (((knowledge["data"] as FactItem[] | undefined) ?? []).some((item) => item.text.includes(answer))) tally.knowledge.correct += 1
      const search = await called(at, "mira.search", { query: question, space_ids: [TREE_SPACE], limit: 3 })
      tally.search.tokens += countContextTokens(JSON.stringify(search))
      if (JSON.stringify(search).includes(answer)) tally.search.correct += 1
      const file = await (await send(at, "GET", `${SPACE}/files?path=${encodeURIComponent(path)}&view=text`)).text()
      tally.files.tokens += countContextTokens(file)
      if (file.includes(answer)) tally.files.correct += 1
    }
    report("agent_usefulness", tally)
    expect(tally.knowledge.correct).toBe(corpus.length)
    expect(tally.knowledge.tokens).toBeLessThan(tally.files.tokens)
    expect(tally.knowledge.tokens).toBeLessThan(tally.search.tokens)
  })
})
