import { afterEach, describe, expect, test } from "vitest"

import type { AuthContext } from "../access/auth/model.js"
import { engineInTransaction } from "../access/tenant-scope.js"
import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { boundedListRead, MEMORY_LIST_STATEMENT_TIMEOUT_MS, withGroup } from "../cloud-api/memory-view.js"
import type { DeveloperMemory } from "../cloud-api/memory-governance.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { recordRoundTrips, statementsOf } from "../testing/round-trips.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// One page of `GET /v2/memories` (`listDeveloperMemories`): every branch (memory entries, distilled facts) is cut to the
// page before the branches are merged, and the statement runs under its own timeout. Real routes, key, database and
// worker; the distiller is a scripted stand-in.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}

/** Each conversation turn "Fact <n>." distils to one fact with that statement. */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const memoryFacts = [...event.text.matchAll(/Fact (\d+)\./gu)].map((match) => ({
      id: `f${match[1] ?? ""}`, kind: "decision", statement: `Distilled fact ${match[1] ?? ""}.`, status: "active",
      polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote: match[0] }],
    }))
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }
let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(ENV), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

async function remember(at: Opened, text: string): Promise<void> {
  const response = await at.app.request("/v2/memories", {
    method: "POST", headers: keyHeaders(at.admin.token), body: JSON.stringify({ scope: "project", space_id: TREE_SPACE, kind: "decision", text }),
  })
  expect(response.status, await response.clone().text()).toBe(201)
}

async function talk(at: Opened, session: string, text: string): Promise<void> {
  const response = await at.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
    method: "POST", headers: keyHeaders(at.admin.token),
    body: JSON.stringify({ kind: "conversation", session_id: session, messages: [
      { role: "user", content: text, timestamp: "2026-10-01T09:00:00Z" },
      { role: "assistant", content: "Noted.", timestamp: "2026-10-01T09:01:00Z" },
    ] }),
  })
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(at.fixture.engine)
}

type Page = { readonly data: readonly { readonly id: string; readonly text: string; readonly created_at: string }[]; readonly next_cursor?: string }

async function page(at: Opened, query: string): Promise<Page> {
  const response = await at.app.request(`/v2/memories?space_id=${TREE_SPACE}&${query}`, { headers: keyHeaders(at.admin.token) })
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as Page
}

describe("a page of the memory list", () => {
  test("small pages walked with the cursor give the whole list in the same order, across memory entries and distilled facts", async () => {
    const at = await open()
    // Interleaved in time: memory entries and distilled facts alternate, so every page draws on both branches.
    for (let round = 1; round <= 3; round += 1) {
      await remember(at, `Written memory ${String(round)}a.`)
      await talk(at, `s-${String(round)}`, `Fact ${String(round * 10)}. Fact ${String(round * 10 + 1)}.`)
      await remember(at, `Written memory ${String(round)}b.`)
    }
    const whole = await page(at, "limit=100")
    expect(whole.next_cursor).toBeUndefined()
    const texts = whole.data.map((memory) => memory.text)
    expect(texts.filter((text) => text.startsWith("Written memory"))).toHaveLength(6)
    expect(texts.filter((text) => text.startsWith("Distilled fact"))).toHaveLength(6)
    const ordered = [...whole.data].sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : a.created_at < b.created_at ? 1 : -1))
    expect(whole.data.map((memory) => memory.id)).toEqual(ordered.map((memory) => memory.id))

    for (const size of [1, 2, 5]) {
      const walked: string[] = []
      let cursor: string | undefined
      for (let read = 0; read < 20; read += 1) {
        const next = await page(at, `limit=${String(size)}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`)
        expect(next.data.length).toBeLessThanOrEqual(size)
        walked.push(...next.data.map((memory) => memory.id))
        cursor = next.next_cursor
        if (cursor === undefined) break
      }
      expect(walked, `limit=${String(size)}`).toEqual(whole.data.map((memory) => memory.id))
    }
    // The text filter is applied in every branch before the cut, so a page is never short of matches that exist.
    const matched = await page(at, `limit=2&q=${encodeURIComponent("FACT 2")}`)
    expect(matched.data.map((memory) => memory.text)).toEqual(["Distilled fact 21.", "Distilled fact 20."])
    expect(matched.next_cursor).toBeUndefined()
  })

  test("the list runs under its own statement timeout: past it, 504 deadline_exceeded; the caller's settings come back after it", async () => {
    const at = await open()
    const db = at.fixture.engine.db
    await expect(boundedListRead(db, (tx) => tx.query("SELECT pg_sleep(1)"), 50)).rejects.toMatchObject({ code: "deadline_exceeded", status: 504 })
    const inside = await boundedListRead(db, async (tx) => (await tx.query<{ readonly t: string; readonly jit: string }>(
      "SELECT current_setting('statement_timeout') AS t, current_setting('jit') AS jit",
    )).rows[0])
    expect(inside).toEqual({ t: `${String(MEMORY_LIST_STATEMENT_TIMEOUT_MS / 1000)}s`, jit: "off" })
    // Inside a caller's transaction: a lower timeout of the caller is kept, and both settings are back afterwards.
    await db.transaction(async (tx) => {
      await tx.query("SELECT set_config('statement_timeout', '2000', TRUE), set_config('jit', 'on', TRUE)")
      const during = await boundedListRead(engineInTransaction(at.fixture.engine, tx).db, async (inner) => (await inner.query<{ readonly t: string }>("SELECT current_setting('statement_timeout') AS t")).rows[0]?.t)
      expect(during).toBe("2s")
      const after = (await tx.query<{ readonly t: string; readonly jit: string }>("SELECT current_setting('statement_timeout') AS t, current_setting('jit') AS jit")).rows[0]
      expect(after).toEqual({ t: "2s", jit: "on" })
    })
  })

  test("the facts of a list are paired with their entries by a full join, which PostgreSQL never plans as a nested loop", async () => {
    const at = await open()
    await talk(at, "s-plan", "Fact 1. Fact 2.")
    for (const query of ["limit=100", "limit=100&status=superseded", "limit=100&status=rejected", "limit=100&status=forgotten"]) {
      const recorder = recordRoundTrips()
      await page(at, query)
      const list = statementsOf(recorder.take()).filter((sql) => sql.includes("entry_distillations") && /LIMIT/u.test(sql))
      recorder.stop()
      expect(list, query).toHaveLength(1)
      const plan = (await at.fixture.admin.query<{ readonly "QUERY PLAN": string }>(`EXPLAIN (GENERIC_PLAN) ${list[0] ?? ""}`)).rows.map((row) => row["QUERY PLAN"]).join("\n")
      expect(plan.match(/Full Join/gu)?.length ?? 0, `${query}\n${plan}`).toBeGreaterThanOrEqual(2)
    }
  })

  test("the group of one memory is read in bulk under the timeout, and past it the memory comes back without its group", async () => {
    const at = await open()
    await talk(at, "s-one", "Fact 7.")
    await talk(at, "s-two", "Fact 7.")
    await talk(at, "s-other", "Fact 8.")
    const same = (await page(at, "limit=100")).data.filter((memory) => memory.text === "Distilled fact 7.").map((memory) => memory.id)
    const id = same[0] ?? ""
    const memory = await (await at.app.request(`/v2/memories/${encodeURIComponent(id)}`, { headers: keyHeaders(at.admin.token) })).json() as DeveloperMemory
    const tenant = (await at.fixture.admin.query<{ readonly tenant: string }>("SELECT tenant FROM facts WHERE id = $1", [id])).rows[0]?.tenant
    const auth = { principal_id: "principal-alice", tenant_id: tenant, roles: ["tenant_admin"], entitlements: [], capabilities: ["knowledge:read"] } as unknown as AuthContext
    const recorder = recordRoundTrips()
    const grouped = await withGroup(at.fixture.engine, auth, memory)
    const statement = statementsOf(recorder.take()).find((sql) => sql.includes("/* memory-group */")) ?? ""
    recorder.stop()
    expect(grouped.sources?.map((source) => source.memory_id)).toEqual(same.toSorted())
    const plan = (await at.fixture.admin.query<{ readonly "QUERY PLAN": string }>(`EXPLAIN (GENERIC_PLAN) ${statement}`)).rows.map((row) => row["QUERY PLAN"]).join("\n")
    expect(plan.match(/Full Join/gu)?.length ?? 0, plan).toBeGreaterThanOrEqual(2)

    // One millisecond is less than this statement needs to be planned.
    expect(await withGroup(at.fixture.engine, auth, memory, 1)).toBe(memory)
  })
})
