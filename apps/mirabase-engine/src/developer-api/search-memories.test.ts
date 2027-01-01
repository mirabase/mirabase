import { writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, test } from "vitest"

import { countContextTokens } from "../adapters/context-tokenizer.js"
import type { AnswerProvider, ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processOneJob, processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// `output: "memories"` on `POST /v2/retrieval/search`: the same search, answered with the memory statements the hits
// stand for instead of the passages. Real routes, key and database; the distiller and reranker are local stand-ins.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const EVIDENCE = { ...ENV, MIRABASE_MEMORY_EVIDENCE: "on" }
const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const SEARCH = "/v2/retrieval/search"

type Spec = { readonly quote: string; readonly id: string; readonly kind: string; readonly statement: string; readonly name: string; readonly object: string }
const FACTS: readonly Spec[] = [
  { quote: "I live in Shanghai", id: "lives_in_shanghai", kind: "profile", statement: "User lives in Shanghai.", name: "lives_in", object: "Shanghai" },
  { quote: "moved to Hangzhou", id: "lives_in_hangzhou", kind: "profile", statement: "User moved to Hangzhou.", name: "lives_in", object: "Hangzhou" },
  { quote: "allergic to peanuts", id: "peanut_allergy", kind: "profile", statement: "User is allergic to peanuts.", name: "allergy", object: "peanuts" },
  { quote: "prefer window seats", id: "window_seat", kind: "preference", statement: "User prefers window seats on trains.", name: "seat", object: "window" },
  { quote: "sister Nora teaches cello", id: "nora_cello", kind: "profile", statement: "User's sister Nora teaches cello.", name: "sister_job", object: "cello teacher" },
  { quote: "launch is on March 3", id: "launch_date", kind: "event", statement: "The product launch is on March 3.", name: "launch_date", object: "March 3" },
]

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const memoryFacts = FACTS.flatMap((spec) => !event.text.includes(spec.quote) ? [] : [{
      id: spec.id, kind: spec.kind, statement: spec.statement, status: "active",
      predicate: { name: spec.name, subject: "user", object: spec.object, category: "attribute", cardinality: "single" },
      polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote: spec.quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

type Memory = {
  readonly id: string; readonly kind: string; readonly text: string; readonly entry_id: string
  readonly path?: string; readonly url?: string; readonly occurred_at?: string; readonly modified_at?: string
  readonly valid_to?: string; readonly replaced_by?: { readonly id: string; readonly text: string }
}
type SearchBody = { readonly data: readonly { readonly entry_id: string; readonly text: string }[]; readonly memories?: readonly Memory[]; readonly trace_id: string; readonly partial: boolean }
type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }

let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(env: Readonly<Record<string, string>>, model = distiller, answerer?: AnswerProvider): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(),
    ...(answerer === undefined ? {} : { answerer }),
    engineOverrides: {
      distiller: model,
      reranker: {
        model: "search-memories",
        rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))),
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

function send(at: Opened, method: string, route: string, body?: unknown, token = at.admin.token): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function search(at: Opened, body: Record<string, unknown>, token?: string): Promise<SearchBody> {
  const response = await send(at, "POST", SEARCH, body, token)
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as SearchBody
}

/** What the rest of each chat is about. The chats differ, so one is not taken for a newer copy of another. */
const SMALL_TALK: readonly (readonly [ask: string, reply: string, more: string, done: string])[] = [
  ["Morning! Can you help me plan the trip to Kyoto in spring?", "Gladly. Late March is best for the blossoms; I can draft an itinerary of five days.", "Add a day in Nara and keep the budget under two thousand euros.", "Done: Nara is day four, and the draft totals 1,840 euros including the rail pass."],
  ["I need to prepare the quarterly review deck for Thursday.", "I can outline it: results, misses, plan. Do you want charts for revenue and churn?", "Yes, both charts, and keep it to ten slides.", "The outline has ten slides; the two charts are on slides three and four."],
  ["Help me pick a birthday present for my father, he turns seventy.", "Does he have hobbies? A good pair of binoculars suits a birdwatcher.", "He gardens and reads history, nothing electronic.", "Then a signed history volume and a set of Japanese pruning shears would fit well."],
  ["Our kitchen renovation quote came in, can you check the numbers?", "Send it over. I will compare cabinets, counters and labour against typical prices.", "Cabinets 6,200, counters 3,100, labour 4,800.", "Labour is about fifteen percent above typical; the other two lines look fair."],
  ["I want to start running again after the winter break.", "A gentle plan: three runs a week, starting at twenty minutes, adding five each week.", "Make Sunday the long run and keep Wednesday free.", "Updated: Tuesday, Friday and a long Sunday run; Wednesday stays free."],
  ["Can you summarise the book club pick before Saturday?", "Yes. It is a family saga across three generations; I will keep it to one page.", "Mention the ending only vaguely, some have not finished.", "The summary is one page and stops before the final chapter."],
]

/** A chat the way an assistant app records it: the fact is one sentence among the usual back and forth. */
function chat(day: number, fact: string): readonly { role: string; content: string; timestamp: string }[] {
  const at = (minute: number): string => `2026-10-${String(day).padStart(2, "0")}T09:${String(minute).padStart(2, "0")}:00Z`
  const [ask, reply, more, done] = SMALL_TALK[(day - 1) % SMALL_TALK.length] ?? ["", "", "", ""]
  return [
    { role: "user", content: ask, timestamp: at(0) },
    { role: "assistant", content: reply, timestamp: at(1) },
    { role: "user", content: `${fact} Keep that in mind when you suggest anything.`, timestamp: at(2) },
    { role: "assistant", content: "Noted. I will take that into account from now on.", timestamp: at(3) },
    { role: "user", content: more, timestamp: at(4) },
    { role: "assistant", content: done, timestamp: at(5) },
  ]
}

async function talk(at: Opened, sessionId: string, day: number, fact: string): Promise<string> {
  const response = await send(at, "POST", INGEST, { kind: "conversation", session_id: sessionId, messages: chat(day, fact) })
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry_id: string }).entry_id
}

/** Publish the file without running its next extraction. */
async function publishOnly(at: Opened, entryId: string, versionId: string) {
  const published = async () => (await at.fixture.admin.query(
    "SELECT 1 FROM entries WHERE id = $1 AND current_version_id = $2", [entryId, versionId],
  )).rows.length === 1
  for (let step = 0; step < 30 && !await published(); step++) {
    expect(await processOneJob(at.fixture.engine, undefined, { classes: [0] })).toBe(true)
  }
  expect(await published()).toBe(true)
}

describe("memory statements instead of passages", () => {
  test("memory-only search keeps a confirmed file date out while its source is stale or a new edit is pending", async () => {
    const at = await open(EVIDENCE)
    const writer = await at.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    const files = fileClient(at.app, () => writer.token)
    const path = "/launch.md"
    const before = await files.write(path, "The product launch is on March 3.")
    await processUntilIdle(at.fixture.engine)
    const list = await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`)
    expect(list.status).toBe(200)
    const [memory] = (await list.json() as { data: Memory[] }).data
    if (!memory) throw new Error("missing launch memory")
    expect(memory.entry_id).toBe(before.entry.id)
    const route = `/v2/memories/${encodeURIComponent(memory.id)}`
    const review = await send(at, "POST", route + "/review", { decision: "confirm" })
    expect(review.status, await review.clone().text()).toBe(200)
    const request = { query: "product launch", output: "memories" }
    expect((await search(at, request)).memories?.map(item => item.id)).toEqual([memory.id])

    const attached = async () => {
      const response = await send(at, "POST", "/v2/retrieval/context", { task: request.query, tier: "fast" })
      expect(response.status, await response.clone().text()).toBe(200)
      const pack = await response.json() as { items: { memory?: Memory }[] }
      return pack.items.map(item => item.memory?.id)
    }
    expect(await attached()).toContain(memory.id)

    // A stale row may still have a searchable copy of its words. Keep the passage but omit the judgment.
    const stale = await at.fixture.admin.query(
      "UPDATE memory_provenance SET state = 'stale' WHERE memory_id = $1 AND entry_id = $2 AND state = 'live' RETURNING entry_id",
      [memory.id, before.entry.id],
    )
    expect(stale.rows).toHaveLength(1)
    expect.soft((await search(at, request)).memories).toEqual([])
    expect.soft(await attached()).not.toContain(memory.id)
    expect((await search(at, { query: request.query })).data.map(item => item.entry_id)).toContain(before.entry.id)
    await at.fixture.admin.query("UPDATE memory_provenance SET state = 'live' WHERE memory_id = $1 AND entry_id = $2", [memory.id, before.entry.id])
    const point = (await at.fixture.admin.query<{ at: string }>(
      `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
    )).rows[0]?.at
    expect(point).toBeDefined()

    // Exceed the fresh text buffer so the old indexed passage is still served during the edit.
    await files.write(path, "The product launch is on April 8.\n" + "Background.\n".repeat(6_000))
    const pending = await search(at, { query: request.query })
    const passage = pending.data.find(item => item.entry_id === before.entry.id)
    expect(passage).toMatchObject({ version_id: before.version_id, text: expect.stringContaining("March 3") })
    expect(passage).not.toHaveProperty("memory")
    expect(await (await send(at, "GET", route)).json()).toMatchObject({ status: "confirmed" })
    expect.soft((await search(at, request)).memories).toEqual([])
    expect((await search(at, { ...request, as_of: point })).memories?.map(item => item.id)).toEqual([memory.id])

    // A further edit can restore the reviewed wording before either version has been re-extracted.
    const restored = await files.write(path, "Plan. The product launch is on March 3.")
    expect((await search(at, request)).memories).toEqual([])
    await publishOnly(at, before.entry.id, restored.version_id)
    expect((await search(at, request)).memories?.map(item => item.id)).toEqual([memory.id])
    await processUntilIdle(at.fixture.engine)
    expect((await search(at, request)).memories?.map(item => item.text)).toEqual(["The product launch is on March 3."])
  })

  test("a surviving launch quote cannot carry a changed date into search, context or answer evidence", async () => {
    const scheduled = "The product launch has been scheduled."
    const date = "The date is March 3."
    const nextDate = "The date is April 8."
    const rescheduled = "The product launch is on April 8."
    const statement = "The product launch is on March 3."
    const venue = "The launch venue is Oslo."
    const evidence: string[] = []
    const at = await open(EVIDENCE, {
      configured: true,
      extractFacts: (prompt) => {
        const { id, text } = promptEvent(prompt)
        const changed = text.includes(nextDate)
        const source = (quote: string) => ({ rawEventId: id, quote })
        const memoryFacts = [
          {
            id: "date", kind: "event", statement: changed ? rescheduled : statement, validFrom: "2026-02-01T00:00:00Z",
            sources: [source(scheduled), source(changed ? nextDate : date)],
          },
          { id: "venue", kind: "decision", statement: venue, sources: [source(venue)] },
        ]
        return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
      },
    }, {
      async generateAnswer(_question, contexts) {
        evidence.push(...contexts.map(item => item.text))
        return { kind: "generated", answer: `The launch is scheduled [${contexts[0]?.label}].` }
      },
    })
    const files = fileClient(at.app, () => at.admin.token)
    const path = "/launch.md"
    const { entry } = await files.write(path, [scheduled, date, venue].join("\n"))
    await processUntilIdle(at.fixture.engine)
    const query = "product launch"
    const read = async () => {
      const memories = (await search(at, { query, output: "memories" })).memories ?? []
      const context = await send(at, "POST", "/v2/retrieval/context", { task: query, tier: "fast" })
      expect(context.status, await context.clone().text()).toBe(200)
      const pack = await context.json() as { items: { memory?: Memory }[] }
      evidence.length = 0
      const answer = await send(at, "POST", "/v2/retrieval/answer", { question: query, tier: "fast" })
      expect(answer.status, await answer.clone().text()).toBe(200)
      return { memories, attached: pack.items.map(item => item.memory?.text), prompt: evidence.join("\n") }
    }
    const before = await read()
    const memory = before.memories.find(item => item.text === statement)
    if (!memory) throw new Error("missing launch memory")
    expect(before.attached).toContain(statement)
    expect(before.prompt).toContain(statement)

    // An indexed passage may still be served before publication. Its two source sentences
    // never contain the combined memory verbatim, so the prompt distinguishes them.
    await files.write(path, [scheduled, nextDate, venue, "Background.\n".repeat(6_000)].join("\n"))
    const pending = await read()
    expect(pending.memories.map(item => item.text)).not.toContain(statement)
    expect(pending.attached).not.toContain(statement)
    expect(pending.prompt).not.toContain(statement)

    // Publish the file but leave the next distillation queued. One quote survives, the other supplied the date.
    const next = await files.write(path, [scheduled, nextDate, venue].join("\n"))
    await publishOnly(at, entry.id, next.version_id)
    const rows = await at.fixture.admin.query(
      "SELECT state FROM memory_provenance WHERE memory_id = $1 AND entry_id = $2 AND origin = 'source' ORDER BY state",
      [memory.id, entry.id],
    )
    expect(rows.rows).toEqual([{ state: "live" }, { state: "stale" }])
    const after = await read()
    expect.soft(after.memories.map(item => item.text)).toEqual([venue])
    expect.soft(after.attached).not.toContain(statement)
    expect.soft(after.prompt).not.toContain(statement)
    expect(after.prompt).toContain(nextDate)

    await processUntilIdle(at.fixture.engine)
    const refreshed = await read()
    expect(refreshed.memories.map(item => item.text).sort()).toEqual([rescheduled, venue].sort())
    expect(refreshed.attached).toContain(rescheduled)
    expect(refreshed.prompt).toContain(rescheduled)
    expect(refreshed.prompt).not.toContain(statement)
  })

  test("reprocessing a file does not hide a supported statement or revive an old version of its evidence", async () => {
    const at = await open(EVIDENCE)
    const files = fileClient(at.app, () => at.admin.token)
    const text = "The product launch is on March 3."
    const first = await files.write("/launch.md", text)
    await processUntilIdle(at.fixture.engine)
    await files.write("/launch.md", "Plan. " + text)
    await processUntilIdle(at.fixture.engine)
    const read = async () => (await search(at, { query: "product launch", output: "memories" })).memories
    const [memory] = await read() ?? []
    if (!memory) throw new Error("missing confirmed file memory")
    const repeat = await send(at, "POST", `/v2/entries/${first.entry.id}/reprocess`)
    expect(repeat.status, await repeat.clone().text()).toBe(202)
    expect(await read()).toMatchObject([{ id: memory.id }])

    // Retiring an earlier wording does not invalidate the current quote.
    await at.fixture.admin.query(
      `INSERT INTO memory_provenance (tenant, memory_kind, memory_id, entry_id, quote_hash, version_id, state, reason)
       SELECT tenant, memory_kind, memory_id, entry_id, repeat('b', 64), $3, 'retired', 'restated'
         FROM memory_provenance WHERE memory_id = $1 AND entry_id = $2 AND state = 'live'`,
      [memory.id, first.entry.id, first.version_id],
    )
    expect(await read()).toMatchObject([{ id: memory.id }])

    // The ledger covers the published file. It cannot override evidence pointing to the wrong version.
    const updated = await at.fixture.admin.query(
      "UPDATE memory_provenance SET version_id = $1 WHERE memory_id = $2 AND entry_id = $3 AND state = 'live' AND version_id <> $1 RETURNING entry_id",
      [first.version_id, memory.id, first.entry.id],
    )
    expect(updated.rows).toHaveLength(1)
    expect(await read()).toEqual([])

    // Only retired rows remain. Unlike a legacy fact, this has no supporting quote.
    await at.fixture.admin.query("UPDATE memory_provenance SET state = 'retired' WHERE memory_id = $1 AND entry_id = $2", [memory.id, first.entry.id])
    expect(await read()).toEqual([])

    // Before provenance was recorded, the ledger was the only signal.
    await at.fixture.admin.query("DELETE FROM memory_provenance WHERE memory_id = $1 AND entry_id = $2", [memory.id, first.entry.id])
    expect(await read()).toMatchObject([{ id: memory.id }])
  })

  test("each statement once, with its source Entry and times; the ids are the ones /v2/memories serves", async () => {
    const at = await open(EVIDENCE)
    const peanuts = await talk(at, "s-1", 1, "By the way, I am allergic to peanuts.")
    // The same sentence distilled from a second conversation is still one memory in the answer.
    await talk(at, "s-2", 2, "Reminder that I am allergic to peanuts.")
    const found = await search(at, { query: "allergic to peanuts", output: "memories" })
    expect(found.data).toEqual([])
    expect(found.trace_id).toMatch(/^trc_/u)
    const statements = (found.memories ?? []).filter((memory) => memory.text === "User is allergic to peanuts.")
    expect(statements).toHaveLength(1)
    const [memory] = statements
    expect(memory).toMatchObject({ kind: "profile" })
    expect(Object.keys(memory ?? {}).sort()).toEqual(["entry_id", "id", "kind", "modified_at", "occurred_at", "text"])
    expect(memory?.occurred_at?.startsWith("2026-10-0")).toBe(true)
    expect([peanuts].includes(memory?.entry_id ?? "") || memory?.id.startsWith(`distill:${memory.entry_id}:`)).toBe(true)
    const read = await send(at, "GET", `/v2/memories/${encodeURIComponent(memory?.id ?? "")}`)
    expect((await read.json() as { text: string }).text).toBe("User is allergic to peanuts.")
  })

  test("a current value comes before the value it replaced, which says what replaced it", async () => {
    const at = await open(EVIDENCE)
    await talk(at, "s-1", 1, "For context, I live in Shanghai.")
    await talk(at, "s-2", 21, "Big news: I moved to Hangzhou last week.")
    const found = await search(at, { query: "Where do I live? Shanghai or Hangzhou", output: "memories" })
    const texts = (found.memories ?? []).map((memory) => memory.text)
    expect(texts).toEqual(["User moved to Hangzhou.", "User lives in Shanghai."])
    const [current, stale] = found.memories ?? []
    expect(current).not.toHaveProperty("replaced_by")
    expect(stale?.replaced_by).toEqual({ id: current?.id, text: "User moved to Hangzhou." })
    expect(stale?.valid_to).toBeDefined()
  })

  test("works without evidence distillation; with include memory, written memories are listed as themselves; a passage with no memory gives nothing", async () => {
    const at = await open(ENV)
    await talk(at, "s-1", 1, "On trains I prefer window seats.")
    const written = await send(at, "POST", "/v2/memories", { space_id: TREE_SPACE, scope: "project", kind: "decision", text: "Window seats are booked through the travel desk." })
    expect(written.status, await written.clone().text()).toBe(201)
    const writtenId = (await written.json() as { id: string }).id
    const note = await send(at, "POST", INGEST, { kind: "text", text: "Window seats cost four euros more on the night train.", memory_exclude: true })
    expect(note.status).toBe(202)
    await processUntilIdle(at.fixture.engine)

    const passages = await search(at, { query: "window seats", include: ["memory"] })
    expect(passages).not.toHaveProperty("memories")
    expect(passages.data.some((hit) => hit.text.includes("four euros"))).toBe(true)

    // Without `include`, the search is the default one: written memories are not searched.
    const distilledOnly = await search(at, { query: "window seats", output: "memories" })
    expect(distilledOnly.memories?.map((memory) => memory.text)).toEqual(["User prefers window seats on trains."])
    const found = await search(at, { query: "window seats", output: "memories", include: ["memory"] })
    expect(found.data).toEqual([])
    const texts = (found.memories ?? []).map((memory) => memory.text).sort()
    expect(texts).toEqual(["User prefers window seats on trains.", "Window seats are booked through the travel desk."])
    expect(found.memories?.find((memory) => memory.id === writtenId)).toMatchObject({ kind: "decision", entry_id: writtenId })
  })

  test("limit caps the list; fields and max_per_entry do not combine with it; other values are 422", async () => {
    const at = await open(EVIDENCE)
    for (const [index, spec] of FACTS.entries()) await talk(at, `s-${String(index)}`, index + 1, `Something to remember: ${spec.quote}.`)
    const all = await search(at, { query: "Something to remember", output: "memories" })
    expect(all.memories?.length).toBe(FACTS.length)
    const two = await search(at, { query: "Something to remember", output: "memories", limit: 2 })
    expect(two.memories).toHaveLength(2)
    for (const body of [
      { query: "x", output: "memories", fields: ["path"] }, { query: "x", output: "memories", max_per_entry: 1 }, { query: "x", output: "statements" },
    ]) {
      const response = await send(at, "POST", SEARCH, body)
      expect(response.status, JSON.stringify(body)).toBe(422)
      expect((await response.json() as { error: { field?: string } }).error.field).toBe("output")
    }
  })

  test("a memory the caller may not read is not listed", async () => {
    const at = await open(EVIDENCE)
    await talk(at, "s-1", 1, "By the way, I am allergic to peanuts.")
    await at.fixture.admin.query("UPDATE facts SET review_state = 'pending', status = 'deleted' WHERE statement = 'User is allergic to peanuts.'")
    const found = await search(at, { query: "allergic to peanuts", output: "memories" })
    expect(found.memories).toEqual([])
    // The passage itself is still found by the default output.
    expect((await search(at, { query: "allergic to peanuts" })).data.length).toBeGreaterThan(0)
  })
})

describe("the default output is untouched", () => {
  test("omitting output and sending output: passages give the same bytes apart from the trace id", async () => {
    const at = await open(EVIDENCE)
    await talk(at, "s-1", 1, "By the way, I am allergic to peanuts.")
    const strip = (body: SearchBody): unknown => ({ ...body, trace_id: "" })
    const plain = await search(at, { query: "allergic to peanuts" })
    expect(plain).not.toHaveProperty("memories")
    expect(plain.data.length).toBeGreaterThan(0)
    expect(JSON.stringify(strip(await search(at, { query: "allergic to peanuts", output: "passages" })))).toBe(JSON.stringify(strip(plain)))
  })
})

describe("token cost on a local fixture", () => {
  test("memory statements cost a fraction of the passages for the same queries", async () => {
    const at = await open(EVIDENCE)
    for (const [index, spec] of FACTS.entries()) await talk(at, `fixture-${String(index)}`, index + 1, `Before I forget: ${spec.quote}.`)
    const queries = ["Where do I live?", "What am I allergic to?", "Which train seat do I prefer?", "What does my sister Nora do?", "When is the launch?"]
    const rows: { query: string; passages: number; memories: number; hits: number; statements: number }[] = []
    for (const query of queries) {
      const passages = await search(at, { query })
      const memories = await search(at, { query, output: "memories" })
      rows.push({
        query,
        passages: countContextTokens(JSON.stringify(passages.data)), memories: countContextTokens(JSON.stringify(memories.memories)),
        hits: passages.data.length, statements: memories.memories?.length ?? 0,
      })
    }
    const total = rows.reduce((sum, row) => ({ passages: sum.passages + row.passages, memories: sum.memories + row.memories }), { passages: 0, memories: 0 })
    // The measurement quoted in the changelog, left in the temp directory for whoever wants the per-query numbers.
    writeFileSync(join(tmpdir(), "mirabase-search-output-tokens.json"), JSON.stringify({ rows, total, ratio: Number((total.memories / total.passages).toFixed(3)) }, null, 2))
    for (const row of rows) expect(row.statements, row.query).toBeGreaterThan(0)
    expect(total.memories).toBeLessThan(total.passages * 0.5)
  })
})
