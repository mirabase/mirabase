import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { runDistillBackfill } from "../consolidation/distill-backfill.js"
import { processOneJob, processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// "File changes → memories follow": the end-to-end sync matrix for files
// written through `/v2`. Every case goes through the real routes, key, database and worker; the distiller is a
// deterministic stand-in that behaves like a model in the ways that matter here:
//
// - one fact per sentence of the form "<subject> is <value>" (or a table row of a CSV), in the sentence's own
//   language, quoting it verbatim;
// - the id is derived from the subject only, so a new value of the same subject comes back under the same id, as real
//   models often do (`withFreshIdentitiesForRewrites` must keep the history anyway);
// - it records every prompt, so the tests can check that a file is distilled as document memory.
//
// The classifier says every file is external material: before the fix that alone kept files from producing memories
// (the attribution gate), which is why only 2 of 19 files had memories in the simulation.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}

const FACT_LINE = /^(.+?) (?:is|are|sets|uses) (.+?)\.?$/u
/** A CSV reaches the distiller as a Markdown table with a row-number column (`| 2 | cache | 300 |`). */
const CSV_LINE = /^\| \d+ \| ([a-z][\w-]*) \| ([^|]+?) \|$/u

let prompts: string[] = []

function slug(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/gu, "")
}

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    prompts.push(prompt)
    const event = promptEvent(prompt)
    const facts: Json[] = []
    for (const raw of event.text.split("\n")) {
      const line = raw.trim()
      const sentence = FACT_LINE.exec(line)
      const row = sentence === null ? CSV_LINE.exec(line) : null
      const subject = sentence?.[1] ?? row?.[1]
      if (subject === undefined || subject.startsWith("/") || subject === "service") continue
      if (facts.some((fact) => fact["id"] === `fact_${slug(subject)}`)) continue
      facts.push({
        id: `fact_${slug(subject)}`, kind: "decision",
        // "<subject> is done on <date>": a finished action, as a model marks it.
        ...(sentence?.[2]?.startsWith("done ") === true ? { status: "completed" } : {}),
        statement: sentence === null ? `${subject} is ${String(row?.[2])}.` : `${line.replace(/\.$/u, "")}.`,
        sources: [{ rawEventId: event.id, quote: line }],
      })
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }
let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
  prompts = []
})

async function open(env: Readonly<Record<string, string>> = ENV, model: FactExtractor = distiller): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier("external"),
    engineOverrides: {
      distiller: model,
      reranker: { model: "sync", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

async function call(o: Opened, method: string, path: string, body?: unknown, contentType = "application/json"): Promise<{ status: number; json: Json }> {
  const response = await o.app.request(path, {
    method, headers: keyHeaders(o.admin.token, { "content-type": contentType }),
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, json: (text === "" ? {} : JSON.parse(text)) as Json }
}

async function ok(o: Opened, method: string, path: string, body?: unknown, contentType?: string): Promise<Json> {
  const { status, json } = await call(o, method, path, body, contentType)
  expect(status, `${method} ${path}: ${JSON.stringify(json)}`).toBeLessThan(300)
  return json
}

const filePath = (path: string, query = "") => `/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}${query}`

/** Writes a file without processing; returns entry and version. */
async function write(o: Opened, path: string, text: string, media = "text/markdown"): Promise<{ entry: string; version: string }> {
  const receipt = await ok(o, "PUT", filePath(path), text, media)
  return { entry: (receipt["entry"] as Json)["id"] as string, version: receipt["version_id"] as string }
}

/** Writes and processes; returns entry, version and the milliseconds until searchable and until memories settled. */
async function sync(o: Opened, path: string, text: string, media?: string): Promise<{ entry: string; version: string }> {
  const written = await write(o, path, text, media)
  await processUntilIdle(o.fixture.engine)
  return written
}

type Memory = { readonly id: string; readonly kind: string; readonly text: string; readonly status: string; readonly entry_id?: string; readonly supersedes?: string; readonly valid_to?: string }

async function memories(o: Opened, query = ""): Promise<readonly Memory[]> {
  return (await ok(o, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100${query}`))["data"] as unknown as readonly Memory[]
}

async function texts(o: Opened, entry: string, status?: string): Promise<readonly string[]> {
  return (await memories(o, status === undefined ? "" : `&status=${status}`)).filter((memory) => memory.entry_id === entry).map((memory) => memory.text).sort()
}

/** Versions the live provenance rows of an entry's memories point at. */
async function provenanceVersions(o: Opened, entry: string): Promise<readonly string[]> {
  return (await o.fixture.admin.query<{ version_id: string }>(
    "SELECT DISTINCT version_id FROM memory_provenance WHERE entry_id = $1 AND state = 'live' ORDER BY version_id", [entry],
  )).rows.map((row) => row.version_id)
}

async function processing(o: Opened, entry: string): Promise<Json> {
  return ok(o, "GET", `/v2/entries/${entry}/processing?include=memory_changes`)
}

async function searchMemories(o: Opened, query: string): Promise<readonly string[]> {
  const found = await ok(o, "POST", "/v2/retrieval/search", { query, space_ids: [TREE_SPACE], output: "memories" })
  return ((found["memories"] ?? []) as readonly { text: string }[]).map((memory) => memory.text)
}

async function searchText(o: Opened, query: string): Promise<string> {
  const found = await ok(o, "POST", "/v2/retrieval/search", { query, space_ids: [TREE_SPACE] })
  return ((found["data"] ?? []) as readonly { text?: string }[]).map((hit) => hit.text ?? "").join("\n")
}

/**
 * A stand-in that behaves like a real model on a second distillation: it numbers its facts afresh on every reply and
 * rewords every statement, including those of sentences that did not change.
 */
function rewordingDistiller(): FactExtractor {
  let round = 0
  return {
    configured: true,
    extractFacts: (prompt: string): Promise<ExtractionResult> => {
      round += 1
      const event = promptEvent(prompt)
      const facts = event.text.split("\n").map((raw) => raw.trim()).filter((line) => FACT_LINE.test(line)).map((line, index) => ({
        id: `r${String(round)}_${String(index + 1)}`, kind: "decision",
        statement: round % 2 === 1 ? line : `The plan says: ${line.replace(/\.$/u, "")}`,
        sources: [{ rawEventId: event.id, quote: line }],
      }))
      return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
    },
  }
}

const PLAN = (ttl: number, extra = "") => `# Cache plan\n\nThe Redis cache TTL is ${String(ttl)} seconds.\nThe session store uses Postgres.\n${extra}`

/** Publish an edit without running the next distillation. */
async function publishEdit(o: Opened, path: string, text: string): Promise<string> {
  const { entry, version } = await write(o, path, text)
  const published = async () => (await o.fixture.admin.query(
    "SELECT 1 FROM entries WHERE id = $1 AND current_version_id = $2", [entry, version],
  )).rows.length === 1
  for (let step = 0; step < 30 && !await published(); step++) {
    expect(await processOneJob(o.fixture.engine, undefined, { classes: [0] })).toBe(true)
  }
  expect(await published()).toBe(true)
  return version
}

describe("file → memory sync matrix", () => {
  test("a file card keeps only facts supported by the version it describes while extraction catches up", async () => {
    const o = await open()
    const path = "/launch.md"
    const oldDate = "The product launch is on March 3."
    const newDate = "The product launch is on April 8."
    const unchanged = "The session store uses Postgres."
    const { entry, version } = await sync(o, path, oldDate + "\n" + unchanged)
    const reviewed = (await memories(o)).find((item) => item.entry_id === entry && item.text === oldDate)
    if (!reviewed) throw new Error("missing launch memory")
    const review = `/v2/memories/${encodeURIComponent(reviewed.id)}`
    if (reviewed.status === "candidate") await ok(o, "POST", review + "/review", { decision: "confirm" })
    const routes = [`/v2/entries/${entry}/card`, `/v2/spaces/${TREE_SPACE}/files/card?path=${encodeURIComponent(path)}`]
    const facts = async (route: string, expectedVersion: string) => {
      const card = await ok(o, "GET", route)
      expect(card["version_id"]).toBe(expectedVersion)
      return (card["key_facts"] as { text: string }[]).map((item) => item.text).sort()
    }
    for (const route of routes) expect(await facts(route, version)).toEqual([oldDate, unchanged])
    const next = await publishEdit(o, path, newDate + "\n" + unchanged)
    expect(await ok(o, "GET", review)).toMatchObject({ text: oldDate, status: "confirmed" })
    const support = await o.fixture.admin.query(
      "SELECT state FROM memory_provenance WHERE entry_id = $1 AND memory_id = $2 AND origin = 'source'", [entry, reviewed.id],
    )
    expect(support.rows).toEqual([{ state: "stale" }])
    for (const route of routes) expect.soft(await facts(route, next)).toEqual([unchanged])
    await processUntilIdle(o.fixture.engine)
    for (const route of routes) expect(await facts(route, next)).toEqual([newDate, unchanged])
  }, 120_000)

  test("a file card needs both quotes when only one states the date", async () => {
    const scheduled = "The product launch has been scheduled."
    const date = "The date is March 3."
    const statement = "The product launch is on March 3."
    const o = await open(ENV, {
      configured: true,
      extractFacts: async (prompt) => {
        const { id } = promptEvent(prompt)
        const sources = [scheduled, date].map(quote => ({ rawEventId: id, quote }))
        const fact = { id: "launch", kind: "decision", statement, sources }
        return { kind: "generated", json: JSON.stringify({ memoryFacts: [fact], episodeRelations: [] }) }
      },
    })
    const path = "/launch.md"
    const { entry } = await sync(o, path, scheduled + "\n" + date)
    const route = `/v2/entries/${entry}/card`
    expect((await ok(o, "GET", route))["key_facts"]).toMatchObject([{ text: statement }])
    const version = await publishEdit(o, path, scheduled + "\nThe date is April 8.")
    const rows = await o.fixture.admin.query(
      `SELECT array_agg(state ORDER BY state) AS states FROM memory_provenance
        WHERE entry_id = $1 AND origin = 'source' GROUP BY memory_id`, [entry],
    )
    expect(rows.rows).toEqual([{ states: ["live", "stale"] }])
    expect(await ok(o, "GET", route)).toMatchObject({ version_id: version, key_facts: [] })
  }, 120_000)

  test("a file card accepts legacy sources for the extraction version but never an explicitly stale quote", async () => {
    const o = await open()
    const legacy = "The API is stable."
    const unversioned = "The index is ready."
    const stale = "The release is on Monday."
    const retired = "The plan is final."
    const { entry } = await sync(o, "/legacy.md", [legacy, unversioned, stale, retired].join("\n"))
    const byText = new Map((await memories(o)).map(item => [item.text, item.id]))
    expect(byText.size).toBe(4)
    await o.fixture.admin.query("DELETE FROM memory_provenance WHERE entry_id = $1 AND memory_id = $2", [entry, byText.get(legacy)])
    await o.fixture.admin.query(
      `UPDATE memory_provenance SET version_id = NULL,
              state = CASE memory_id WHEN $2 THEN 'stale' WHEN $3 THEN 'retired' ELSE 'live' END
        WHERE entry_id = $1`, [entry, byText.get(stale), byText.get(retired)],
    )
    // A previous quote retired by a restatement does not veto the remaining live source.
    await o.fixture.admin.query(
      `INSERT INTO memory_provenance (tenant, memory_kind, memory_id, entry_id, quote_hash, state, reason)
       SELECT tenant, memory_kind, $2, entry_id, quote_hash, 'retired', 'restated' FROM memory_provenance
        WHERE entry_id = $1 AND memory_id = $3`, [entry, byText.get(unversioned), byText.get(retired)],
    )
    const route = `/v2/entries/${entry}/card`
    const card = await ok(o, "GET", route)
    expect((card["key_facts"] as { text: string }[]).map(item => item.text).sort()).toEqual([legacy, unversioned])
    expect(await texts(o, entry)).toEqual([legacy, unversioned, retired, stale])
    const version = await publishEdit(o, "/legacy.md", "The release is on Thursday.")
    expect(await ok(o, "GET", route)).toMatchObject({ version_id: version, key_facts: [] })
  }, 120_000)

  test("create: an English design doc yields English memories about the document, without classification", async () => {
    const o = await open()
    const { entry, version } = await sync(o, "/docs/plan.md", PLAN(300))
    expect(await texts(o, entry)).toEqual(["The Redis cache TTL is 300 seconds.", "The session store uses Postgres."])
    // Document memory: trusted, no attribution in the prompt, facts about the document's subject, in its language.
    const prompt = prompts.at(-1) ?? ""
    expect(prompt).toContain("Document memory:")
    expect(prompt).toContain("English (en)")
    expect(promptEvent(prompt)).toMatchObject({ memoryConfirmed: true })
    expect(promptEvent(prompt).attribution).toBeUndefined()
    expect(await provenanceVersions(o, entry)).toEqual([version])
    // Visibility: the file reports its memory state like a conversation batch does.
    expect((await processing(o, entry))["memory"]).toMatchObject({ state: "ready", count: 2 })
    expect(await searchText(o, "Redis cache TTL")).toContain("300 seconds")
  }, 120_000)

  test("a Chinese document is distilled with the Chinese language line", async () => {
    const o = await open()
    await sync(o, "/docs/zh.md", "# 缓存方案\n\n产品文档里 Redis 缓存的过期时间定为 120 秒，会话存储继续使用 Postgres。\n")
    expect(prompts.at(-1)).toContain("Chinese (zh)")
  }, 120_000)

  test("edit, fact changed: the new value is distilled and the old one is superseded with a link", async () => {
    const o = await open()
    const first = await sync(o, "/docs/plan.md", PLAN(300))
    const old = (await memories(o)).find((memory) => memory.text.includes("300"))
    const second = await sync(o, "/docs/plan.md", PLAN(90))
    expect(second.entry).toBe(first.entry)
    expect(await texts(o, first.entry)).toEqual(["The Redis cache TTL is 90 seconds.", "The session store uses Postgres."])
    const superseded = (await memories(o, "&status=superseded")).filter((memory) => memory.entry_id === first.entry)
    expect(superseded.map((memory) => memory.text)).toEqual(["The Redis cache TTL is 300 seconds."])
    expect(superseded[0]?.id).toBe(old?.id)
    expect(superseded[0]?.valid_to).toBeDefined()
    const current = (await memories(o)).find((memory) => memory.text.includes("90 seconds"))
    expect(current?.supersedes).toBe(old?.id)
    expect(current?.id).not.toBe(old?.id)
    expect(await provenanceVersions(o, first.entry)).toEqual([second.version])
    // The change is reported on the version's processing.
    const changes = (await processing(o, first.entry))["memory_changes"] as readonly Json[]
    expect(changes.find((change) => String(change["text"]).includes("90"))).toMatchObject({
      event: "updated", replaces: { id: old?.id, text: "The Redis cache TTL is 300 seconds." },
    })
    // Retrieval serves the latest only.
    expect(await searchMemories(o, "Redis cache TTL")).not.toContain("The Redis cache TTL is 300 seconds.")
    expect(await searchText(o, "Redis cache TTL")).not.toContain("300 seconds")
  }, 120_000)

  test("edit, fact removed: the memory is retired, not superseded, and not served", async () => {
    const o = await open()
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    await sync(o, "/docs/plan.md", "# Cache plan\n\nThe session store uses Postgres.\n")
    expect(await texts(o, entry)).toEqual(["The session store uses Postgres."])
    expect(await texts(o, entry, "superseded")).toEqual([])
    expect(await searchMemories(o, "Redis cache TTL")).not.toContain("The Redis cache TTL is 300 seconds.")
  }, 120_000)

  test("edit, fact moved within the file: same memory, re-anchored to the new version, no duplicate", async () => {
    const o = await open()
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    const before = (await memories(o)).filter((memory) => memory.entry_id === entry).map((memory) => memory.id).sort()
    const moved = await sync(o, "/docs/plan.md", "# Cache plan\n\nThe session store uses Postgres.\n\nThe Redis cache TTL is 300 seconds.\n")
    expect((await memories(o)).filter((memory) => memory.entry_id === entry).map((memory) => memory.id).sort()).toEqual(before)
    expect(await texts(o, entry, "superseded")).toEqual([])
    expect(await provenanceVersions(o, entry)).toEqual([moved.version])
  }, 120_000)

  test("edit with a model that rewords and renumbers: the memory of the unchanged sentence keeps its id", async () => {
    const o = await open(ENV, rewordingDistiller())
    const first = await sync(o, "/docs/plan.md", PLAN(300))
    const before = (await memories(o)).filter((memory) => memory.entry_id === first.entry)
    const session = before.find((memory) => memory.text.includes("Postgres"))
    const ttl = before.find((memory) => memory.text.includes("300"))
    expect(session).toBeDefined()
    expect(ttl).toBeDefined()
    const second = await sync(o, "/docs/plan.md", PLAN(90))
    const after = (await memories(o)).filter((memory) => memory.entry_id === first.entry)
    // The session store sentence did not change: the same memory, in the model's new wording, at the new version.
    expect(after.find((memory) => memory.text.includes("Postgres"))).toMatchObject({ id: session?.id, text: "The plan says: The session store uses Postgres" })
    expect((await call(o, "GET", `/v2/memories/${String(session?.id)}`)).status).toBe(200)
    expect(after).toHaveLength(2)
    // The TTL changed: the old memory is superseded by the new value, as before.
    expect((await memories(o, "&status=superseded")).filter((memory) => memory.entry_id === first.entry).map((memory) => memory.id)).toEqual([ttl?.id])
    expect(after.find((memory) => memory.text.includes("90 seconds"))?.supersedes).toBe(ttl?.id)
    expect(await provenanceVersions(o, first.entry)).toEqual([second.version])
  }, 120_000)

  test("unrelated edit: memories unchanged, nothing superseded", async () => {
    const o = await open()
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    const before = (await memories(o)).filter((memory) => memory.entry_id === entry).map((memory) => memory.id).sort()
    const edited = await sync(o, "/docs/plan.md", PLAN(300, "\nOpen questions remain for the next review.\n"))
    expect((await memories(o)).filter((memory) => memory.entry_id === entry).map((memory) => memory.id).sort()).toEqual(before)
    expect(await texts(o, entry, "superseded")).toEqual([])
    expect(await provenanceVersions(o, entry)).toEqual([edited.version])
  }, 120_000)

  test("rename and move: the memories stay with the Entry", async () => {
    const o = await open()
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    await ok(o, "POST", `/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [{ op: "move", from: "/docs/plan.md", to: "/archive/cache-plan.md" }] })
    await processUntilIdle(o.fixture.engine)
    expect(await texts(o, entry)).toEqual(["The Redis cache TTL is 300 seconds.", "The session store uses Postgres."])
  }, 120_000)

  test("copy: each Entry has its memories once", async () => {
    const o = await open()
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    await ok(o, "POST", `/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [{ op: "copy", from: "/docs/plan.md", to: "/docs/plan-copy.md" }] })
    await processUntilIdle(o.fixture.engine)
    const copy = (await ok(o, "GET", filePath("/docs/plan-copy.md", "&view=meta")))
    const copyEntry = ((copy["entry"] as Json | undefined)?.["id"] ?? copy["id"]) as string
    expect(copyEntry).not.toBe(entry)
    expect(await texts(o, entry)).toHaveLength(2)
    expect(await texts(o, copyEntry)).toEqual(["The Redis cache TTL is 300 seconds.", "The session store uses Postgres."])
  }, 120_000)

  test("copy: the same bytes reuse the original's facts without a model call; an edit of the copy distills it again", async () => {
    const o = await open()
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    const calls = prompts.length
    await ok(o, "POST", `/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [{ op: "copy", from: "/docs/plan.md", to: "/docs/plan-copy.md" }] })
    await processUntilIdle(o.fixture.engine)
    expect(prompts.length).toBe(calls)
    const copy = (await ok(o, "GET", filePath("/docs/plan-copy.md", "&view=meta")))
    const copyEntry = ((copy["entry"] as Json | undefined)?.["id"] ?? copy["id"]) as string
    expect(await texts(o, copyEntry)).toEqual(await texts(o, entry))
    // The copy's facts cite the copy, and its provenance points at the copy's own version.
    const sources = (await o.fixture.admin.query<{ sources: readonly { rawEventId?: string }[] }>(
      "SELECT sources FROM facts WHERE id LIKE $1", [`distill:${copyEntry}:%`],
    )).rows.flatMap((row) => row.sources.map((source) => source.rawEventId))
    expect(new Set(sources)).toEqual(new Set([copyEntry]))
    expect(await provenanceVersions(o, copyEntry)).toHaveLength(1)
    // The copy is its own file from here on: an edit asks the model, the original keeps its value.
    await sync(o, "/docs/plan-copy.md", PLAN(60))
    expect(prompts.length).toBe(calls + 1)
    expect(await texts(o, copyEntry)).toContain("The Redis cache TTL is 60 seconds.")
    expect(await texts(o, entry)).toContain("The Redis cache TTL is 300 seconds.")
  }, 120_000)

  test("trash hides the memories, restore brings them back without a model call, purge erases them", async () => {
    const o = await open()
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    await ok(o, "DELETE", filePath("/docs/plan.md"))
    await processUntilIdle(o.fixture.engine)
    expect(await texts(o, entry)).toEqual([])
    expect(await searchMemories(o, "Redis cache TTL")).toEqual([])
    const calls = prompts.length
    await ok(o, "POST", `/v2/entries/${entry}/restore`)
    await processUntilIdle(o.fixture.engine)
    expect(await texts(o, entry)).toHaveLength(2)
    expect(prompts.length).toBe(calls)
    await ok(o, "POST", `/v2/entries/${entry}/purge`, {})
    await processUntilIdle(o.fixture.engine)
    expect((await o.fixture.admin.query("SELECT 1 FROM facts WHERE id LIKE $1", [`distill:${entry}:%`])).rows).toEqual([])
  }, 120_000)

  test("revert to an old version: the old value is current again and the reverted-away value is superseded", async () => {
    const o = await open()
    const first = await sync(o, "/docs/plan.md", PLAN(300))
    await sync(o, "/docs/plan.md", PLAN(90))
    await ok(o, "POST", `/v2/spaces/${TREE_SPACE}/files/revert?path=${encodeURIComponent("/docs/plan.md")}`, { version_id: first.version })
    await processUntilIdle(o.fixture.engine)
    expect(await texts(o, first.entry)).toEqual(["The Redis cache TTL is 300 seconds.", "The session store uses Postgres."])
    expect(await texts(o, first.entry, "superseded")).toContain("The Redis cache TTL is 90 seconds.")
    expect(await searchMemories(o, "Redis cache TTL")).not.toContain("The Redis cache TTL is 90 seconds.")
  }, 120_000)

  test("rapid successive edits: only the last version is distilled, one current value", async () => {
    const o = await open()
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    const calls = prompts.length
    await write(o, "/docs/plan.md", PLAN(120))
    await write(o, "/docs/plan.md", PLAN(60))
    const last = await write(o, "/docs/plan.md", PLAN(45))
    await processUntilIdle(o.fixture.engine)
    expect(prompts.length - calls).toBe(1)
    expect(await texts(o, entry)).toEqual(["The Redis cache TTL is 45 seconds.", "The session store uses Postgres."])
    expect(await texts(o, entry, "superseded")).toEqual(["The Redis cache TTL is 300 seconds."])
    expect(await provenanceVersions(o, entry)).toEqual([last.version])
  }, 120_000)

  test("large file: a fact past the first window is distilled and follows an edit there", async () => {
    const o = await open()
    const filler = "This paragraph describes background material without any decision in it at all.\n".repeat(90)
    const { entry } = await sync(o, "/docs/big.md", `${filler}The archive retention is 30 days.\n`)
    expect(await texts(o, entry)).toEqual(["The archive retention is 30 days."])
    await sync(o, "/docs/big.md", `${filler}The archive retention is 90 days.\n`)
    expect(await texts(o, entry)).toEqual(["The archive retention is 90 days."])
    expect(await texts(o, entry, "superseded")).toEqual(["The archive retention is 30 days."])
  }, 120_000)

  test("table (CSV) edit: a changed row supersedes the old row's memory", async () => {
    const o = await open()
    const { entry } = await sync(o, "/data/ttl.csv", "service,ttl\ncache,300\nsessions,3600\n", "text/csv")
    expect(await texts(o, entry)).toEqual(["cache is 300.", "sessions is 3600."])
    await sync(o, "/data/ttl.csv", "service,ttl\ncache,90\nsessions,3600\n", "text/csv")
    expect(await texts(o, entry)).toEqual(["cache is 90.", "sessions is 3600."])
    expect(await texts(o, entry, "superseded")).toEqual(["cache is 300."])
  }, 120_000)

  test("a file below the distill minimum: memory skipped by policy, the write processed and not degraded", async () => {
    const o = await open()
    const { version } = await sync(o, "/notes/tiny.md", "ok.\n")
    expect(prompts).toEqual([])
    const status = await ok(o, "GET", `/v2/versions/${version}/status`)
    expect(status).toMatchObject({ state: "processed", degraded: false, memory: { state: "skipped" }, enrichments: { memory: "skipped" } })
    expect((status["memory"] as Json)["reason"]).toBeUndefined()
  })

  test("MIRABASE_DEVELOPER_FILE_MEMORY=index_only: files are indexed and not distilled", async () => {
    const o = await open({ ...ENV, MIRABASE_DEVELOPER_FILE_MEMORY: "index_only" })
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    expect(prompts).toEqual([])
    expect(await texts(o, entry)).toEqual([])
  }, 120_000)

  test("latency with the stand-in model: write → searchable and write → memory updated, job by job", async () => {
    const o = await open()
    const measure = async (text: string): Promise<{ searchable: number; memory: number; jobs: number }> => {
      const started = performance.now()
      const { entry, version } = await write(o, "/docs/plan.md", text)
      let searchable = Number.NaN
      let memory = Number.NaN
      let jobs = 0
      for (;;) {
        const status = (await ok(o, "GET", `/v2/versions/${version}/status`))
        if (Number.isNaN(searchable) && status["searchable"] === true) searchable = performance.now() - started
        const state = ((await processing(o, entry))["memory"] as Json | undefined)?.["state"]
        if (Number.isNaN(memory) && state === "ready") memory = performance.now() - started
        if (!Number.isNaN(memory) && !Number.isNaN(searchable)) break
        if (!await processOneJob(o.fixture.engine)) break
        jobs += 1
      }
      return { searchable, memory, jobs }
    }
    const created = await measure(PLAN(300))
    const edited = await measure(PLAN(90))
    // In process, delays at 0 and a local model: this measures the pipeline's own work, not production pacing.
    console.log(`sync latency (stand-in, in process): create searchable ${created.searchable.toFixed(0)} ms, memory ${created.memory.toFixed(0)} ms, ${String(created.jobs)} jobs; edit searchable ${edited.searchable.toFixed(0)} ms, memory ${edited.memory.toFixed(0)} ms, ${String(edited.jobs)} jobs`)
    expect(Number.isFinite(created.memory) && Number.isFinite(edited.memory)).toBe(true)
  }, 120_000)

  test("backfill: files distilled before the fix get memories, and --redistill-document-files reruns changed prompts", async () => {
    const o = await open()
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    // As production left them: gated out (no ledger, no memories).
    await o.fixture.admin.query("DELETE FROM entry_distillations WHERE entry_id = $1", [entry])
    await o.fixture.admin.query("UPDATE facts SET status = 'deleted' WHERE id LIKE $1", [`distill:${entry}:%`])
    expect(await texts(o, entry)).toEqual([])
    const dry = await runDistillBackfill(o.fixture.engine, { limit: 10, ratePerMinute: 600, apply: false })
    expect(dry.candidates).toBe(1)
    await runDistillBackfill(o.fixture.engine, { limit: 10, ratePerMinute: 600, apply: true })
    await processUntilIdle(o.fixture.engine)
    expect(await texts(o, entry)).toHaveLength(2)
    // Distilled under an older prompt: only the flag queues it, and the changed fingerprint calls the model.
    await o.fixture.admin.query("UPDATE entry_distillations SET fingerprint = 'older-prompt' WHERE entry_id = $1", [entry])
    expect((await runDistillBackfill(o.fixture.engine, { limit: 10, ratePerMinute: 600, apply: false })).candidates).toBe(0)
    const calls = prompts.length
    await runDistillBackfill(o.fixture.engine, { limit: 10, ratePerMinute: 600, apply: true, redistillDocumentFiles: true })
    await processUntilIdle(o.fixture.engine)
    expect(prompts.length).toBe(calls + 1)
    expect(await texts(o, entry)).toHaveLength(2)
  }, 120_000)
})

// replaced (`withRevisions` in `memory-view.ts`). Only with evidence-based memory on, as every `replaced_by`.
describe("replaced_by on a fact an edit of its file superseded", () => {
  const EVIDENCE = { ...ENV, MIRABASE_MEMORY_EVIDENCE: "on" }
  type Replaced = Memory & { readonly replaced_by?: { readonly id: string; readonly text: string } }

  const superseded = async (o: Opened, entry: string): Promise<readonly Replaced[]> =>
    (await memories(o, "&status=superseded")).filter((memory) => memory.entry_id === entry)
  const current = async (o: Opened, text: string): Promise<Replaced | undefined> =>
    (await memories(o)).find((memory) => memory.text === text)
  const byId = async (o: Opened, id: string, query = ""): Promise<Replaced> =>
    await ok(o, "GET", `/v2/memories/${encodeURIComponent(id)}${query}`) as unknown as Replaced

  test("the old value names the new one in the list and by id; the new one names nothing", async () => {
    const o = await open(EVIDENCE)
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    await sync(o, "/docs/plan.md", PLAN(90))
    const now = await current(o, "The Redis cache TTL is 90 seconds.")
    expect(now?.replaced_by).toBeUndefined()
    const [old] = await superseded(o, entry)
    expect(old).toMatchObject({ text: "The Redis cache TTL is 300 seconds.", replaced_by: { id: now?.id, text: "The Redis cache TTL is 90 seconds." } })
    expect(old?.valid_to).toBeDefined()
    expect(await byId(o, old?.id ?? "")).toMatchObject({ status: "superseded", replaced_by: { id: now?.id, text: "The Redis cache TTL is 90 seconds." } })
    // Unrelated memories of the same file are untouched.
    expect((await current(o, "The session store uses Postgres."))?.replaced_by).toBeUndefined()
  }, 120_000)

  // pack-stale-1202: `/v2` attribute timelines now hold only facts in effect (`TIMELINE_FACT_STATUSES`); an edit of the
  // source is a different path and still supersedes a finished action with its corrected value.
  test("a completed fact an edit corrected still names the corrected value", async () => {
    const o = await open(EVIDENCE)
    const doc = (day: string) => `# Migration log\n\nThe database migration is done on ${day}.\n`
    const { entry } = await sync(o, "/docs/migration.md", doc("2026-03-01"))
    await sync(o, "/docs/migration.md", doc("2026-03-08"))
    const now = await current(o, "The database migration is done on 2026-03-08.")
    expect(now?.replaced_by).toBeUndefined()
    const [old] = await superseded(o, entry)
    expect(old).toMatchObject({ text: "The database migration is done on 2026-03-01.", replaced_by: { id: now?.id, text: now?.text } })
    const facts = await o.fixture.admin.query<{ status: string }>("SELECT status FROM facts WHERE statement = $1", [now?.text ?? ""])
    expect(facts.rows.map((row) => row.status)).toEqual(["completed"])
  }, 120_000)

  test("edited twice: both old values name the current one, through the value in between", async () => {
    const o = await open(EVIDENCE)
    // The stand-in derives the id from the subject; a subject that changes with each revision gives each value its own
    // id, so the chain is 300 → 90 → 60 (with the same id each time the model would overwrite the first value in place).
    const plan = (revision: number, ttl: number) => `# Cache plan\n\nThe Redis cache TTL of revision ${String(revision)} is ${String(ttl)} seconds.\n`
    const { entry } = await sync(o, "/docs/plan.md", plan(1, 300))
    await sync(o, "/docs/plan.md", plan(2, 90))
    await sync(o, "/docs/plan.md", plan(3, 60))
    const now = await current(o, "The Redis cache TTL of revision 3 is 60 seconds.")
    expect(now).toBeDefined()
    const old = await superseded(o, entry)
    expect(old.map((memory) => [memory.text, memory.replaced_by]).sort()).toEqual([
      ["The Redis cache TTL of revision 1 is 300 seconds.", { id: now?.id, text: now?.text }],
      ["The Redis cache TTL of revision 2 is 90 seconds.", { id: now?.id, text: now?.text }],
    ])
  }, 120_000)

  test("the new value forgotten: the old one no longer names it", async () => {
    const o = await open(EVIDENCE)
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    await sync(o, "/docs/plan.md", PLAN(90))
    const now = await current(o, "The Redis cache TTL is 90 seconds.")
    await ok(o, "DELETE", `/v2/memories/${encodeURIComponent(now?.id ?? "")}`)
    await processUntilIdle(o.fixture.engine)
    const [old] = await superseded(o, entry)
    expect(old?.text).toBe("The Redis cache TTL is 300 seconds.")
    expect(old?.replaced_by).toBeUndefined()
  }, 120_000)

  test("as_of before the edit: the old value reads as confirmed and names nothing", async () => {
    const o = await open(EVIDENCE)
    await sync(o, "/docs/plan.md", PLAN(300))
    const old = (await current(o, "The Redis cache TTL is 300 seconds."))?.id ?? ""
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    const before = new Date().toISOString()
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    await sync(o, "/docs/plan.md", PLAN(90))
    const then = await byId(o, old, `?as_of=${encodeURIComponent(before)}`)
    expect(then.status).toBe("confirmed")
    expect(then.replaced_by).toBeUndefined()
    expect((await byId(o, old)).replaced_by?.text).toBe("The Redis cache TTL is 90 seconds.")
  }, 120_000)

  test("evidence-based memory off (the default): no replaced_by, as before", async () => {
    const o = await open()
    const { entry } = await sync(o, "/docs/plan.md", PLAN(300))
    await sync(o, "/docs/plan.md", PLAN(90))
    const [old] = await superseded(o, entry)
    expect(old?.text).toBe("The Redis cache TTL is 300 seconds.")
    expect(old?.replaced_by).toBeUndefined()
  }, 120_000)
})
