import { createHash } from "node:crypto"

import { expect, test } from "vitest"

import { LOCATOR_VERSION, chunkLocatorColumns, chunkLocatorSets } from "../src/index.js"

/**
 * Golden output of the chunk locators per version. When this test fails, locators of stored chunks change: bump
 * `LOCATOR_VERSION` (`src/domain/version.ts`) and add a row for the new version. Never edit the row of a released
 * version: the engine finds versions indexed with older locators by this number (`processing/stale-derivations.ts`).
 */
const GOLDEN: Readonly<Record<string, string>> = {
  "2": "28488a152e0b9e4b9570e57c667bed879c39a60178a07955911888c9532ea6cf",
}

const PAGE_ONE = "# 第一章\n\n第一页的正文。".repeat(20)
const PAGE_TWO = "## 第二节\n\nSecond page text. ".repeat(30)
const CONTENT = `${PAGE_ONE}\n\n${PAGE_TWO}`
const SPANS = [
  { text: CONTENT.slice(0, 120), start: 0, end: 120 },
  { text: CONTENT.slice(100, PAGE_ONE.length), start: 100, end: PAGE_ONE.length },
  { text: CONTENT.slice(PAGE_ONE.length + 2, PAGE_ONE.length + 300), start: PAGE_ONE.length + 2, end: PAGE_ONE.length + 300 },
  { text: CONTENT.slice(PAGE_ONE.length + 250), start: PAGE_ONE.length + 250, end: CONTENT.length },
]
const METAS = [
  {},
  {
    modality: "pdf",
    pages: 2,
    page_ranges: [{ page: 1, start: 0, end: PAGE_ONE.length }, { page: 2, start: PAGE_ONE.length + 2, end: CONTENT.length }],
  },
]

test("the chunk locators are pinned to their version", () => {
  const output = METAS.map((meta) => ({ sets: chunkLocatorSets(CONTENT, SPANS, meta), columns: chunkLocatorColumns(CONTENT, SPANS, meta) }))
  expect({ version: LOCATOR_VERSION, output: createHash("sha256").update(JSON.stringify(output)).digest("hex") })
    .toEqual({ version: LOCATOR_VERSION, output: GOLDEN[LOCATOR_VERSION] })
})
