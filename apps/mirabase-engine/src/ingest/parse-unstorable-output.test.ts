import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import type { ParsedDocument } from "@mirabase/document-parsing"

import { hookRegistry } from "../adapters/registry/hooks.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEngine, type Engine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { reprocessEntry } from "../processing/reprocess.js"
import { scriptedClassifier, textParsers } from "./distill-test-support.js"

// What a parser or an ingest hook returns is not the caller's input: characters no database can store are dropped, and
// the document is stored. Refusing it would fail the job on every retry.

let root: string | undefined
let engine: Engine | undefined
let entryId = ""

afterEach(async () => {
  hookRegistry.clear()
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  root = undefined
})

type StoredDocument = { readonly title: string | null; readonly content: string; readonly meta: Record<string, unknown> }

async function storedDocument(document: ParsedDocument): Promise<StoredDocument> {
  root = mkdtempSync(join(tmpdir(), "mirabase-unstorable-output-"))
  engine = await createEngine(
    { l0Dir: join(root, "l0"), env: { MIRABASE_EMBEDDING: "hash", MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY: "off", MIRABASE_AUTO_DISTILL: "off" } },
    { parsers: { ...textParsers(), parseUrl: () => Promise.resolve(document) }, classifier: scriptedClassifier() },
  )
  const receipt = await createEntry(engine, {
    input: { kind: "url", url: "https://example.com/a" }, source: { source_type: "web", tier: "knowledge" },
    options: { dedupe: false }, idempotency_key: "unstorable-output",
  }, KNOWLEDGE_APPEND_AUTHORIZATION)
  entryId = receipt.entry_id
  await processUntilIdle(engine)
  return latestDocument(engine)
}

async function latestDocument(target: Engine): Promise<StoredDocument> {
  const row = (await target.db.query<StoredDocument>(
    "SELECT d.title, d.content, d.meta FROM documents d JOIN entries e ON e.latest_version_id = d.version_id WHERE e.id = $1", [entryId],
  )).rows[0]
  if (row === undefined) throw new Error(JSON.stringify((await target.db.query("SELECT stage, status, error FROM jobs")).rows))
  return row
}

test("NUL and unpaired surrogates in a parser's title, text and metadata are dropped", async () => {
  const stored = await storedDocument({
    title: "Re\u0000port", content: "# Head\ud83d\n\nbody\u0000 text", format: "markdown",
    meta: { author: "A\u0000da", tags: ["x\ud800"], "k\u0000ey": 1, page_ranges: [[0, 5]] },
  })
  expect(stored).toMatchObject({ title: "Report", content: "# Head\ufffd\n\nbody text", meta: { author: "Ada", tags: ["x\ufffd"], key: 1 } })
  expect(stored.meta["outline"]).toEqual([{ level: 1, title: "Head\ufffd", offset: 0 }])
})

test("the same from an ingest hook", async () => {
  hookRegistry.register("cuts", { beforeIngest: () => ({ action: "replace", text: "# Cut\ud83d", title: "Title\ud83d" }) }, "test")
  expect(await storedDocument({ content: "text", format: "markdown" })).toMatchObject({ title: "Title\ufffd", content: "# Cut\ufffd" })
})

/** The engine cuts the titles of an outline at 200 UTF-16 units, here in the middle of the emoji. */
const LONG_HEADING = `# ${"a".repeat(199)}\u{1f600} tail\n\nbody`
const LONG_HEADING_OUTLINE = [{ level: 1, title: "a".repeat(199), offset: 0 }]

test("a heading with an emoji where the outline cuts it", async () => {
  const stored = await storedDocument({ content: LONG_HEADING, format: "markdown" })
  expect(stored).toMatchObject({ content: LONG_HEADING, meta: { outline: LONG_HEADING_OUTLINE } })
})

test("the same when a document parsed before outlines were recorded is processed again", async () => {
  await storedDocument({ content: "# Head\n\nbody", format: "markdown" })
  if (engine === undefined) throw new Error("no engine")
  await reprocessEntry(engine, entryId, { idempotency_key: "whole" })
  await processUntilIdle(engine)
  await engine.db.query("UPDATE documents SET meta = meta - 'outline', content = $1", [LONG_HEADING])

  const again = await reprocessEntry(engine, entryId, { idempotency_key: "index-only", index: { config: { round: 2 } } })
  expect(again.affectedStages).toEqual(["index"])
  expect(await latestDocument(engine)).toMatchObject({ content: LONG_HEADING, meta: { outline: LONG_HEADING_OUTLINE } })
})
