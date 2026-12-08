import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { runDistillBackfill } from "../consolidation/distill-backfill.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// The self-hosted starter begins on a stand-in that is not a language model: its "memories" are sentences copied
// from the file. Once a real model is connected those must be replaceable. The distillation ledger keys on the
// prompt, not on the model, so without a mark of its own a file distilled by the stand-in would never be distilled
// again. `stage-distill.ts` therefore prefixes the fingerprint when the distiller says it is the stand-in.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}

let standIn = true
let calls = 0

/** One fact per line; the stand-in copies the line, the "real model" rewrites it. */
const distiller: FactExtractor = {
  configured: true,
  get standIn() { return standIn },
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    calls += 1
    const event = promptEvent(prompt)
    const facts: Json[] = []
    for (const raw of event.text.split("\n")) {
      const line = raw.trim()
      // The event also carries the title and the heading; only the sentences are facts.
      if (!line.endsWith(".")) continue
      facts.push({
        id: `fact_${String(facts.length)}`, kind: standIn ? "summary" : "decision",
        statement: standIn ? line : `Decided: ${line}`,
        sources: [{ rawEventId: event.id, quote: line }],
      })
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

type Opened = { readonly fixture: ApiKeyFixture; readonly admin: SeededApiKey }
let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
  standIn = true
  calls = 0
})

async function open(): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier("external"),
    engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

async function request(o: Opened, method: string, path: string, body?: string): Promise<Json> {
  const response = await o.fixture.appWithEnv(ENV).request(path, {
    method, headers: keyHeaders(o.admin.token, { "content-type": "text/markdown" }),
    ...(body === undefined ? {} : { body }),
  })
  const text = await response.text()
  expect(response.status, `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text === "" ? {} : JSON.parse(text)) as Json
}

async function memoryTexts(o: Opened, entry: string): Promise<readonly string[]> {
  const page = await request(o, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`)
  return (page["data"] as Json[]).filter((memory) => memory["entry_id"] === entry).map((memory) => memory["text"] as string).sort()
}

async function fingerprints(o: Opened, entry: string): Promise<readonly string[]> {
  return (await o.fixture.admin.query<{ fingerprint: string }>(
    "SELECT fingerprint FROM entry_distillations WHERE entry_id = $1", [entry],
  )).rows.map((row) => row.fingerprint)
}

const redistill = (o: Opened, apply: boolean) =>
  runDistillBackfill(o.fixture.engine, { limit: 10, ratePerMinute: 600, apply, redistillDocumentFiles: true })

describe("memories the stand-in model wrote", () => {
  test("are marked, and a real model replaces them with one re-distill command", async () => {
    const o = await open()
    const receipt = await request(o, "PUT", `/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/notes/plan.md")}`,
      "# Plan\n\nThe launch moves to March.\nTina owns the checklist.\n")
    const entry = (receipt["entry"] as Json)["id"] as string
    await processUntilIdle(o.fixture.engine)

    expect(await memoryTexts(o, entry)).toEqual(["The launch moves to March.", "Tina owns the checklist."])
    const marked = await fingerprints(o, entry)
    expect(marked).toHaveLength(1)
    expect(marked[0]).toMatch(/^stand-in:/u)

    // Still on the stand-in: the re-distill asks nothing, the fingerprint has not changed.
    const before = calls
    await redistill(o, true)
    await processUntilIdle(o.fixture.engine)
    expect(calls).toBe(before)

    // A real model is connected: the same command distills the file again and its facts take over.
    standIn = false
    await redistill(o, true)
    await processUntilIdle(o.fixture.engine)
    expect(calls).toBe(before + 1)
    expect(await memoryTexts(o, entry)).toEqual(["Decided: The launch moves to March.", "Decided: Tina owns the checklist."])
    const real = await fingerprints(o, entry)
    expect(real).toHaveLength(1)
    expect(real[0]).not.toMatch(/^stand-in:/u)

    // And once only: a second run finds the file already distilled by this model.
    await redistill(o, true)
    await processUntilIdle(o.fixture.engine)
    expect(calls).toBe(before + 1)
  }, 120_000)
})
