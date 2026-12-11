import { createHash } from "node:crypto"

import { expect, test } from "vitest"

import { PARSER_VERSION, decodeTextBytes, firstLineTitle, normalizeDocumentText } from "../src/index.js"

/**
 * Golden output of the package's text rules per parser version. When this test fails, stored document text changes:
 * bump `PARSER_VERSION` (`src/domain/version.ts`) and add a row for the new version. Never edit the row of a released
 * version. The engine's own parse rules are covered by the engine-side golden test (`processor-registry.test.ts`).
 */
const GOLDEN: Readonly<Record<string, string>> = {
  "3": "dce7a4d97b50b1e5761c26016f4501af0ea33e16cb051e05f9c96cd448d24041",
}

const SAMPLES = [
  "Shopping list\rmilk\r\reggs",
  "a\r\nb\r\n\r\nc\u200bd\te",
  "---\ntitle: 读书笔记：系统设计\ntags: [reading]\n---\n\n# 别的标题\n\n正文",
  "***\n\n# 标题\n\n  正文　带全角空格  \n\n\n\n多个空行",
]

test("the parser's text rules are pinned to its version", () => {
  const output = SAMPLES.map((text) => ({
    normalized: normalizeDocumentText(text),
    title: firstLineTitle(text) ?? null,
    decoded: decodeTextBytes({ bytes: new TextEncoder().encode(text), filename: "fixture.txt", mime: "text/plain" }),
  }))
  expect({ version: PARSER_VERSION, output: createHash("sha256").update(JSON.stringify(output)).digest("hex") })
    .toEqual({ version: PARSER_VERSION, output: GOLDEN[PARSER_VERSION] })
})
