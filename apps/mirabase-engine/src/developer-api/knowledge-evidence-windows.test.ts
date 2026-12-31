import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processOneJob, processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { syncFactProvenance } from "../memory/provenance.js"
import { MASKED_SENTENCE } from "../recall/directive-masking.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { recordRoundTrips, statementsOf } from "../testing/round-trips.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// The windows of text around a quote (`GET /v2/knowledge/items/{id}?view=evidence`, `mira.knowledge.get`):
// - forget requests: a window is a passage of a source, so a forget request masks it as it masks the passage in retrieval.
//   The fact "Bob joined in May" survives a request to forget Bob's salary; the sentence next to its quote does not.
// - bounded read: the text of the cited version stays in the database. The statement returns two offsets and a bounded
//   number of bytes around the quote, whatever the size of the document, and the read holds a retrieval slot.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
  MIRABASE_KNOWLEDGE_MAP: "on",
}
const SPACE = `/v2/spaces/${TREE_SPACE}`
const ITEMS = `${SPACE}/knowledge/items`

/** The forget request is said after the files were written (now), as it is in use. */
const YEAR = new Date().getUTCFullYear() + 1
const LATER = `${String(YEAR)}-01-05T09:00:00Z`

/** Quotes that become facts when a document contains them. None of the surviving statements names a salary. */
const QUOTES = [
  "Bob's salary is 100k", "Bob joined in May", "Carol joined in June", "Dave joined in July", "The anchor value is 4417",
  "Erin joined in August",
] as const

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const facts: unknown[] = QUOTES.filter((quote) => event.text.includes(quote)).map((quote, index) => ({
      id: `f${String(index)}`, kind: "decision", statement: quote, polarity: "positive", modality: "stated", explicitness: "explicit",
      sources: [{ rawEventId: event.id, quote }],
    }))
    if (event.text.includes("forget what I told you about the salary")) {
      facts.push({
        id: "forget_pay", kind: "directive", statement: "User asked to forget the salary.", status: "active", validFrom: LATER,
        predicate: { name: "forget", subject: "user", object: "salary", category: "attribute", cardinality: "single" },
        polarity: "positive", modality: "stated", explicitness: "explicit",
        sources: [{ rawEventId: event.id, quote: "forget what I told you about the salary" }],
      })
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

type Json = Record<string, unknown>
type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }
type Evidence = { readonly entry_id: string; readonly version_id: string; readonly quote: string; readonly char_start: number; readonly char_end: number; readonly window_before: string; readonly window_after: string }
type Fact = { readonly id: string; readonly memory_id: string; readonly text: string }

let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(model: FactExtractor = distiller): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller: model },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(ENV), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

function send(at: Opened, method: string, route: string, body?: unknown): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method, headers: keyHeaders(at.admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T = Json>(response: Response): Promise<T> {
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  return await response.json() as T
}

async function write(at: Opened, path: string, text: string): Promise<string> {
  const response = await at.app.request(`${SPACE}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }), body: text,
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry: { id: string } }).entry.id
}

async function facts(at: Opened): Promise<readonly Fact[]> {
  return (await ok<{ data: Fact[] }>(await send(at, "GET", `${ITEMS}?limit=50`))).data
}

async function evidenceOf(at: Opened, text: string, query = "view=evidence"): Promise<Evidence> {
  const fact = (await facts(at)).find((item) => item.text === text)
  if (fact === undefined) throw new Error(`no fact: ${text}`)
  const item = await ok<{ evidence: Evidence[] }>(await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(fact.id)}?${query}`))
  const [first] = item.evidence
  if (first === undefined) throw new Error(`no evidence: ${text}`)
  return first
}

async function mcpEvidence(at: Opened, text: string): Promise<string> {
  const fact = (await facts(at)).find((item) => item.text === text)
  const response = await send(at, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mira.knowledge.get", arguments: { id: fact?.id, view: "evidence" } } })
  const reply = await ok<{ result: { isError?: boolean; content: { text: string }[] } }>(response)
  expect(reply.result.isError, JSON.stringify(reply.result)).not.toBe(true)
  return reply.result.content.map((part) => part.text).join("\n")
}

async function forgetSalary(at: Opened): Promise<void> {
  const response = await send(at, "POST", `${SPACE}/ingest`, {
    kind: "conversation", session_id: "s-forget", messages: [
      { role: "user", content: "Please forget what I told you about the salary.", timestamp: LATER },
      { role: "assistant", content: "Done.", timestamp: LATER },
    ],
  })
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(at.fixture.engine)
}

async function repeatedPlan() {
  const quote = "The release is on Monday 🗓."
  const earlier = "The release is on Tuesday 🗓."
  const approved = "# Approved plan ✅\n\n"
  const prefix = `# Archived plan 📝\n\n${quote}\n\n${"Background for the release team.\n".repeat(205)}\n${approved}`
  let calls = 0
  const at = await open({
    configured: true,
    async extractFacts(prompt) {
      calls += 1
      const event = promptEvent(prompt)
      const date = event.text.includes(earlier) ? earlier : quote
      const memoryFacts = event.text.includes(approved) ? [{
        id: event.text.includes("Original short plan") ? "first" : "release", kind: "decision",
        statement: date, sources: [{ rawEventId: event.id, quote: date }],
      }] : []
      return { kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) }
    },
  })
  const text = prefix + quote
  const range = { quote, char_start: [...prefix].length, char_end: [...text].length }
  return { at, quote, earlier, approved, text, range, calls: () => calls }
}

const locations = ["verified", "different hash", "legacy first match"] as const

async function setLocation(at: Opened, original: string, quote: string, location: typeof locations[number]) {
  if (location === "different hash") {
    await at.fixture.admin.query("UPDATE memory_provenance SET document_hash = repeat('0', 64) WHERE entry_id = $1", [original])
  } else if (location === "legacy first match") {
    const start = Buffer.byteLength("# Archived plan 📝\n\n")
    await at.fixture.admin.query("UPDATE memory_provenance SET span_method = 'first_match', byte_start = $2, byte_end = $3 WHERE entry_id = $1",
      [original, start, start + Buffer.byteLength(quote)])
  }
}

test.each(locations)("an identical copy reuses the cited occurrence without extracting again (%s)", async (location) => {
  const { at, quote, approved, text, range, calls } = await repeatedPlan()
  const original = await write(at, "/private/original.md", text)
  const before = await evidenceOf(at, quote)
  expect(before).toMatchObject({ entry_id: original, ...range })
  const initialCalls = calls()
  expect(initialCalls).toBeGreaterThan(1)
  await setLocation(at, original, quote, location)
  const copy = await write(at, "/team/copy.md", text)
  expect(calls()).toBe(initialCalls)
  expect(copy).not.toBe(original)
  await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: "/team" }))
  const reader = { ...at, admin: await at.fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] }) }
  const [item] = await facts(reader)
  if (item === undefined) throw new Error("missing plan")
  const detail = await ok<{ evidence: Evidence[] }>(await send(reader, "GET", `/v2/knowledge/items/${encodeURIComponent(item.id)}?view=evidence`))
  expect(detail.evidence).toHaveLength(1)
  expect(JSON.stringify(detail)).not.toContain(original)
  const [row] = detail.evidence
  if (!row) throw new Error("missing copy")
  expect(row).toMatchObject({ entry_id: copy, quote, stale: false })
  expect(row.version_id).not.toBe(before.version_id)
  if (location !== "verified") return expectUnlocated(row)
  expect(row).toMatchObject(range)
  expect(row.window_before.endsWith(approved)).toBe(true)
}, 120_000)

test.each(locations)("restoring an unchanged file after cleanup checks the original extraction window (%s)", async (location) => {
  const { at, quote, approved, text, range, calls } = await repeatedPlan()
  const path = "/restore.md"
  const entry = await write(at, path, text)
  const before = await evidenceOf(at, quote)
  expect(before).toMatchObject({ entry_id: entry, ...range })
  const initialCalls = calls()
  const files = fileClient(at.app, () => at.admin.token)
  for (let round = 0; round < 2; round++) {
    const removed = await files.remove(path)
    expect(removed.status, await removed.clone().text()).toBeLessThan(300)
    await processUntilIdle(at.fixture.engine)
    expect(await facts(at)).toEqual([])
    await setLocation(at, entry, quote, location)
    await ok(await send(at, "POST", `/v2/entries/${entry}/restore`))
    await processUntilIdle(at.fixture.engine)
    expect(calls()).toBe(initialCalls)
    const row = await evidenceOf(at, quote)
    expect(row).toMatchObject({ entry_id: entry, version_id: before.version_id, quote, stale: false })
    if (location === "verified") {
      expect(row).toMatchObject(range)
      expect(row.window_before.endsWith(approved)).toBe(true)
    } else {
      expectUnlocated(row)
    }
  }
}, 120_000)

test.each(["carried", "rewritten"] as const)("overwriting a file with an identical donor keeps the occurrence when the id is %s", async (identity) => {
  const { at, quote, earlier, approved, text, range, calls } = await repeatedPlan()
  const donor = await write(at, "/private/original.md", text)
  expect(await evidenceOf(at, quote)).toMatchObject({ entry_id: donor, ...range })
  const path = "/team/copy.md"
  const initial = identity === "carried" ? "Original short plan\n\n" + approved + quote : text.replaceAll(quote, earlier)
  const target = await write(at, path, initial)
  await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: "/team" }))
  const reader = { ...at, admin: await at.fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] }) }
  const [before] = await facts(reader)
  expect(before?.text).toBe(identity === "carried" ? quote : earlier)
  const initialCalls = calls()
  const { version_id } = await fileClient(at.app, () => at.admin.token).write(path, text)
  await processUntilIdle(at.fixture.engine)
  expect(calls()).toBe(initialCalls)
  const after = (await facts(reader)).find((item) => item.text === quote)
  expect(after).toBeDefined()
  expect(after?.memory_id === before?.memory_id).toBe(identity === "carried")
  const row = await evidenceOf(reader, quote)
  expect(row).toMatchObject({ entry_id: target, version_id, stale: false, ...range })
  expect(row.window_before.endsWith(approved)).toBe(true)
  expect(JSON.stringify(row)).not.toContain(donor)
}, 120_000)

describe("forget requests mask evidence windows", () => {
  test("the sentence a user asked to forget is not handed back next to a fact that survived; undoing the request brings it back", async () => {
    const at = await open()
    await write(at, "/hr/bob.md", "# HR notes\n\nBob's salary is 100k. Bob joined in May. Bob sits on floor 3.\n\nEnd of notes.\n")
    // The keyword on the far side of the quote, in the same sentence, before and after it.
    await write(at, "/hr/carol.md", "Carol joined in June on a salary of 90k.\n\nShe leads the support team.\n")
    await write(at, "/hr/dave.md", "With a salary of 80k, Dave joined in July. He leads billing.\n\nEnd of notes.\n")
    const all = async (): Promise<string> => JSON.stringify([
      await evidenceOf(at, "Bob joined in May"), await evidenceOf(at, "Carol joined in June"), await evidenceOf(at, "Dave joined in July"),
      await evidenceOf(at, "Bob joined in May", "view=evidence&window=1000"), await mcpEvidence(at, "Bob joined in May"),
      await mcpEvidence(at, "Carol joined in June"), await mcpEvidence(at, "Dave joined in July"),
    ])

    // Before the request the windows are the text as stored.
    const stored = await evidenceOf(at, "Bob joined in May")
    expect(stored.window_before).toBe("# HR notes\n\nBob's salary is 100k. ")
    expect(stored.window_after).toBe(". Bob sits on floor 3.\n\nEnd of notes.")
    expect(await all()).toMatch(/100k/u)
    expect(await all()).toMatch(/90k/u)
    expect(await all()).toMatch(/80k/u)

    await forgetSalary(at)
    // The salary fact is retired; the facts that do not name it stay, and they are what would have leaked the sentence.
    expect((await facts(at)).map((fact) => fact.text).toSorted()).toEqual(["Bob joined in May", "Carol joined in June", "Dave joined in July"])
    const masked = await all()
    expect(masked).not.toMatch(/100k|90k|80k|salary/u)
    const bob = await evidenceOf(at, "Bob joined in May")
    expect(bob.window_before).toBe(`# HR notes\n\n${MASKED_SENTENCE}`)
    // What the request does not cover is untouched, and the quote keeps its place in the stored text.
    expect(bob.window_after).toBe(stored.window_after)
    expect({ start: bob.char_start, end: bob.char_end, quote: bob.quote }).toEqual({ start: stored.char_start, end: stored.char_end, quote: stored.quote })
    const carol = await evidenceOf(at, "Carol joined in June")
    expect(carol.window_after).toBe(` ${MASKED_SENTENCE}\n\nShe leads the support team.`)
    const dave = await evidenceOf(at, "Dave joined in July")
    expect(dave.window_before).toBe(MASKED_SENTENCE)
    expect(dave.window_after).toBe(". He leads billing.\n\nEnd of notes.")
    // The file itself is the user's document and reads as stored (the rule of `conversation-masking.ts`).
    expect(await (await send(at, "GET", `${SPACE}/files?path=${encodeURIComponent("/hr/bob.md")}`)).text()).toContain("100k")

    const requests = await ok<{ data: { id: string }[] }>(await send(at, "GET", `/v2/forget-requests?space_id=${TREE_SPACE}`))
    expect(requests.data).toHaveLength(1)
    await ok(await send(at, "POST", `/v2/forget-requests/${requests.data[0]?.id ?? ""}/undo`, {}))
    await processUntilIdle(at.fixture.engine)
    expect((await evidenceOf(at, "Bob joined in May")).window_before).toBe(stored.window_before)
  })

  test("a window cut inside a sentence is not shown in part while a request is in effect", async () => {
    const at = await open()
    // The sentence before the quote is longer than the window and than everything read beyond it, so its keyword is
    // out of reach of the read. With a request in effect the fragment is dropped: a sentence is judged whole or not
    // shown, never judged without the half that may hold the keyword.
    const filler = "and the figure was discussed at length ".repeat(120)
    await write(at, "/hr/erin.md", `The salary of 70k was agreed ${filler}in the end. Erin joined in August. The anchor value is 4417.\n\nEnd of notes.\n`)
    const before = await evidenceOf(at, "Erin joined in August", "view=evidence&window=50")
    expect(before.window_before).toBe([...`${filler}in the end. `].slice(-50).join(""))
    await forgetSalary(at)
    // window=50 reads 4,200 bytes before the quote, which ends inside the long sentence: the fragment is dropped.
    // window=1000 reads 8,000, which holds the whole sentence with its keyword: it is masked as a sentence.
    for (const [window, shown] of [[50, " "], [1000, MASKED_SENTENCE]] as const) {
      const after = await evidenceOf(at, "Erin joined in August", `view=evidence&window=${String(window)}`)
      expect(after.window_before, String(window)).toBe(shown)
      // The other side is whole sentences within reach, and unchanged.
      expect(after.window_after, String(window)).toBe(". The anchor value is 4417.\n\nEnd of notes.")
      expect(JSON.stringify(after)).not.toMatch(/70k|discussed/u)
    }
  })
})

function expectUnlocated(row: Evidence): void {
  for (const field of ["char_start", "char_end", "window_before", "window_after"]) expect.soft(row).not.toHaveProperty(field)
}

test("a repeated quote in one passage has no position, while a unique quote in it still does", async () => {
  const at = await open()
  const repeated = "Bob joined in May"
  const unique = "Carol joined in June"
  const prefix = `${repeated}. 📝 ${repeated}. `
  const entry = await write(at, "/same.md", prefix + unique)
  const ambiguous = await evidenceOf(at, repeated)
  expect(ambiguous).toMatchObject({ entry_id: entry, quote: repeated, stale: false })
  expectUnlocated(ambiguous)
  expect(await evidenceOf(at, unique)).toMatchObject({ char_start: [...prefix].length, window_before: prefix })
}, 120_000)

test("two extraction windows citing the same words cannot lend each other a section", async () => {
  const quote = "The release is on Monday 🗓."
  const archived = "# Archived plan 📝"
  const approved = "# Approved plan ✅"
  const history = "The archived plan used Monday."
  const decision = "The approved plan sets Monday."
  const at = await open({
    configured: true,
    async extractFacts(prompt) {
      const event = promptEvent(prompt)
      const statement = event.text.includes(approved) ? decision : history
      const memoryFacts = [{ id: "date", kind: "decision", statement, sources: [{ rawEventId: event.id, quote }] }]
      return { kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) }
    },
  })
  const middle = "Background for the release team.\n".repeat(205)
  const prefix = `${archived}\n\n${quote}\n\n${middle}\n${approved}\n\n`
  const entry = await write(at, "/plans.md", prefix + quote)
  for (const statement of [decision, history]) {
    const row = await evidenceOf(at, statement)
    expect(row).toMatchObject({ entry_id: entry, quote, stale: false })
    expectUnlocated(row)
  }
  expect(await mcpEvidence(at, decision)).not.toContain(archived)

  // When reviewing a batch, a verified hit for one fact cannot locate its sibling.
  const items = await facts(at)
  const id = (text: string) => items.find((item) => item.text === text)?.memory_id
  const decisionId = id(decision)
  const historyId = id(history)
  if (!decisionId || !historyId) throw new Error("missing plan")
  const { version_id } = await evidenceOf(at, decision)
  const anchor = {
    memoryId: decisionId, entryId: entry, versionId: version_id, quote,
    start: [...prefix].length, end: [...(prefix + quote)].length,
  }
  await syncFactProvenance(at.fixture.admin, TREE_TENANT, [decisionId, historyId], [anchor])
  expect(await evidenceOf(at, decision)).toMatchObject({ char_start: anchor.start, char_end: anchor.end })
  expectUnlocated(await evidenceOf(at, history))

  const copy = await write(at, "/copy.md", prefix + quote)
  for (const text of [decision, history]) {
    const detail = JSON.parse(await mcpEvidence(at, text)) as { evidence: Evidence[] }
    const row = detail.evidence.find((hit) => hit.entry_id === copy)
    if (!row) throw new Error("missing copy")
    if (text === decision) expect(row).toMatchObject({ char_start: anchor.start, char_end: anchor.end })
    else expectUnlocated(row)
  }
})

test.each(["verified", "different hash", "split UTF-8", "missing end"] as const)("confirming a candidate checks its repeated quote (%s)", async (location) => {
  const quote = "The release is on Monday 🗓."
  const approved = "# Approved plan ✅\n\n"
  const prefix = `# Archived plan 📝\n\n${quote}\n\n${"Background for the release team.\n".repeat(205)}\n${approved}`
  const at = await open({
    configured: true,
    async extractFacts(prompt) {
      const event = promptEvent(prompt)
      const memoryFacts = event.text.includes(approved) ? [{
        id: "release", kind: "decision", statement: quote, sources: [{ rawEventId: event.id, quote }],
      }] : []
      return { kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) }
    },
  })
  const writer = await at.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
  const { entry, version_id } = await fileClient(at.app, () => writer.token).write("/candidate.md", prefix + quote)
  await processUntilIdle(at.fixture.engine)
  const [candidate] = (await at.fixture.admin.query<{ memory_id: string; byte_start: number; span_method: string }>(
    "SELECT memory_id, byte_start, span_method FROM memory_provenance WHERE entry_id = $1 AND memory_kind = 'fact'", [entry.id],
  )).rows
  if (candidate === undefined) throw new Error("missing candidate")
  expect(candidate).toMatchObject({ byte_start: Buffer.byteLength(prefix), span_method: "window" })
  if (location === "different hash") {
    await at.fixture.admin.query("UPDATE memory_provenance SET document_hash = repeat('0', 64) WHERE entry_id = $1", [entry.id])
  } else if (location === "split UTF-8") {
    const start = Buffer.byteLength("# Archived plan ") + 1
    await at.fixture.admin.query("UPDATE memory_provenance SET byte_start = $2, byte_end = $3 WHERE entry_id = $1",
      [entry.id, start, start + Buffer.byteLength(quote)])
  } else if (location === "missing end") {
    await at.fixture.admin.query("UPDATE memory_provenance SET byte_start = 2147483647, byte_end = NULL WHERE entry_id = $1", [entry.id])
  }
  const route = `/v2/memories/${encodeURIComponent(candidate.memory_id)}/review`
  await ok(await send(at, "POST", route, { decision: "confirm" }))
  const evidence = await evidenceOf(at, quote)
  expect(evidence).toMatchObject({ entry_id: entry.id, version_id, quote, stale: false })
  if (location !== "verified") return expectUnlocated(evidence)
  expect(evidence).toMatchObject({ char_start: [...prefix].length, char_end: [...(prefix + quote)].length })
  expect(evidence.window_before.endsWith(approved)).toBe(true)
  const correct = `/v2/memories/${encodeURIComponent(candidate.memory_id)}/correct`
  for (let round = 0; round < 2; round++) {
    const corrected = await ok<{ id: string }>(await send(at, "POST", correct, { text: "The release is on Friday." }))
    await ok(await send(at, "POST", `/v2/memories/${encodeURIComponent(corrected.id)}/undo`))
    expect(await evidenceOf(at, quote)).toEqual(evidence)
  }
}, 120_000)

test("a repeated quote needs its extraction window to identify the right occurrence", async () => {
  const quote = "The release is on Monday 🗓."
  const archived = "# Archived plan 📝\n\n"
  const approved = "# Approved plan ✅\n\n"
  const prefix = archived + quote + "\n\n" + "Background for the release team.\n".repeat(205) + "\n" + approved
  let calls = 0
  const at = await open({
    configured: true,
    async extractFacts(prompt) {
      calls += 1
      const event = promptEvent(prompt)
      const memoryFacts = event.text.includes(approved) ? [{
        id: "release", kind: "decision", statement: quote, sources: [{ rawEventId: event.id, quote }],
      }] : []
      return { kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) }
    },
  })
  const path = "/release.md"
  const files = fileClient(at.app, () => at.admin.token)
  const entry = await write(at, path, prefix + quote)
  const original = await evidenceOf(at, quote)
  expect(calls).toBe(2)
  expect(original.char_start).toBe([...prefix].length)
  expect(original.window_before.endsWith(approved)).toBe(true)

  // Publish without waiting for the next distillation.
  async function publish(text: string): Promise<Evidence> {
    const { version_id } = await files.write(path, text)
    for (let i = 0; i < 30; i++) {
      const row = await at.fixture.admin.query("SELECT 1 FROM memory_provenance WHERE entry_id = $1 AND version_id = $2", [entry, version_id])
      if (row.rows.length > 0) break
      expect(await processOneJob(at.fixture.engine)).toBe(true)
    }
    const evidence = await evidenceOf(at, quote)
    expect(evidence).toMatchObject({ entry_id: entry, version_id, quote, stale: false })
    return evidence
  }
  expectUnlocated(await publish(archived + quote + "\n\n" + approved + quote))
  const unique = await publish(archived + quote)
  expect(unique).toMatchObject({ char_start: [...archived].length, char_end: [...(archived + quote)].length, window_before: archived })

  const restore = `${SPACE}/files/revert?path=${encodeURIComponent(path)}`
  const restored = await ok<{ latest_version_id: string }>(await send(at, "POST", restore, { version_id: original.version_id }))
  await processUntilIdle(at.fixture.engine)
  const reverted = await evidenceOf(at, quote)
  expect(reverted).toMatchObject({ entry_id: entry, version_id: restored.latest_version_id, quote, stale: false })
  expectUnlocated(reverted)
  expect(calls).toBe(2)
}, 120_000)

describe("the cited text stays in the database", () => {
  test("a quote deep in a large document with multi-byte text: exact offsets and windows from a bounded read", async () => {
    const at = await open()
    const entry = await write(at, "/big/notes.md", "前文结束。The anchor value is 4417。后文开始。\n\nEnd of notes.\n")
    // The document as a long one: about 1.2 MB of three-byte characters before the quote and as much after it, put in
    // place with the quote's byte range moved by the same amount (distilling a text this long takes many model windows,
    // which is not what this test is about).
    const padding = "数据库的每一行都要先过权限再聚合。\n".repeat(22_000)
    await at.fixture.admin.query(
      `WITH doc AS (UPDATE documents SET content = $2 || content || $2 WHERE version_id = (SELECT current_version_id FROM entries WHERE id = $1) RETURNING version_id)
       UPDATE memory_provenance AS p SET byte_start = p.byte_start + octet_length($2), byte_end = p.byte_end + octet_length($2)
         FROM doc WHERE p.version_id = doc.version_id AND p.byte_start IS NOT NULL`,
      [entry, padding],
    )
    const text = (await at.fixture.admin.query<{ readonly content: string }>(
      "SELECT content FROM documents WHERE version_id = (SELECT current_version_id FROM entries WHERE id = $1)", [entry])).rows[0]?.content ?? ""
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(2_000_000)
    const recorder = recordRoundTrips()
    let row: Evidence
    let statements: readonly string[]
    try {
      row = await evidenceOf(at, "The anchor value is 4417", "view=evidence&window=12")
      statements = statementsOf(recorder.take())
    } finally {
      recorder.stop()
    }
    const chars = [...text]
    expect(chars.slice(row.char_start, row.char_end).join("")).toBe("The anchor value is 4417")
    expect(row.char_start).toBeGreaterThan(390_000)
    expect(row.window_before).toBe(chars.slice(row.char_start - 12, row.char_start).join(""))
    expect(row.window_before.endsWith("前文结束。")).toBe(true)
    expect(row.window_after).toBe(chars.slice(row.char_end, row.char_end + 12).join(""))
    // The statement reads the content only inside `convert_to` and returns slices of it, never the column; and it
    // converts only the prefix up to the end of the quote and the window, not the whole document.
    const evidence = statements.find((statement) => statement.includes("/* knowledge-evidence */")) ?? ""
    expect(evidence).toMatch(/convert_to\(left\(d\.content, p\.byte_end \+ \$\d+::int \+ 1\), 'UTF8'\)/u)
    expect(evidence).not.toContain("convert_to(d.content, 'UTF8')")
    expect(evidence).not.toMatch(/SELECT d\.content|doc\.content/u)
    // The widest window returns its characters exactly: the byte slice begins inside a character and is trimmed.
    for (const window of [1, 2, 3, 299, 1000]) {
      const wide = await evidenceOf(at, "The anchor value is 4417", `view=evidence&window=${String(window)}`)
      expect(wide.window_before, String(window)).toBe(chars.slice(row.char_start - window, row.char_start).join(""))
      expect(wide.window_after, String(window)).toBe(chars.slice(row.char_end, row.char_end + window).join(""))
    }
    // window=0: the place of the quote and no text around it, so no window fields at all.
    const none = await evidenceOf(at, "The anchor value is 4417", "view=evidence&window=0")
    expect(none).toMatchObject({ char_start: row.char_start, char_end: row.char_end })
    expect(none).not.toHaveProperty("window_before")
    expect(none).not.toHaveProperty("window_after")
    // A byte range that splits a character, or lies outside the text, gives the quote without a place, not an error.
    for (const shift of ["byte_start = byte_start - 1", "byte_end = 2000000000"]) {
      await at.fixture.admin.query(`UPDATE memory_provenance SET ${shift} WHERE entry_id = $1 AND byte_start IS NOT NULL`, [entry])
      const broken = await evidenceOf(at, "The anchor value is 4417")
      expect(broken.quote).toBe("The anchor value is 4417")
      expect(broken.char_start).toBeUndefined()
      expect(broken.window_before).toBeUndefined()
    }
  }, 120_000)

  test("view=evidence holds a retrieval slot and view=summary does not", async () => {
    const at = await open()
    await write(at, "/a.md", "The anchor value is 4417.\n")
    const fact = (await facts(at)).find((item) => item.text === "The anchor value is 4417")
    const route = `/v2/knowledge/items/${encodeURIComponent(fact?.id ?? "")}`
    // One slot for this key, no waiting: with the slot taken, evidence is refused at once and the summary is served.
    const tight = at.fixture.appWithEnv({ ...ENV, MIRABASE_DEVELOPER_RETRIEVAL_CONCURRENCY: "1", MIRABASE_DEVELOPER_SLOT_WAIT_MS: "1" })
    const request = (path: string): Promise<Response> => Promise.resolve(tight.request(path, { headers: keyHeaders(at.admin.token) }))
    const burst = await Promise.all(Array.from({ length: 6 }, () => request(`${route}?view=evidence`)))
    const statuses = burst.map((response) => response.status)
    expect(statuses.filter((status) => status === 200).length).toBeGreaterThanOrEqual(1)
    expect(statuses, JSON.stringify(statuses)).toContain(429)
    expect(statuses.every((status) => status === 200 || status === 429), JSON.stringify(statuses)).toBe(true)
    const summaries = await Promise.all(Array.from({ length: 6 }, () => request(`${route}?view=summary`)))
    expect(summaries.map((response) => response.status), await summaries[0]?.clone().text()).toEqual([200, 200, 200, 200, 200, 200])
  })
})
