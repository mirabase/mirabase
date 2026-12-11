import { createHash } from "node:crypto"

import { expect, test } from "vitest"

import { TOKENIZER_VERSION, chunkIndexText, documentTokens, lexicalQuery, normalizeForMatch, segmentForFts } from "@mirabase/lexical"

/**
 * Golden output of the tokenizer per version. When this test fails, tokens changed: bump `TOKENIZER_VERSION`
 * (`src/domain/version.ts`) and add a row for the new version. Never edit the row of a released version: stored lexemes
 * were computed with it, and the engine finds them by this number (`processing/stale-derivations.ts`).
 */
const GOLDEN: Readonly<Record<string, string>> = {
  "2": "9ead50343d3a01131afec4ff1ff5ff3fc8d9d155966b87cd3ecbc8cf8fefa807",
}

const SAMPLES = [
  "记忆系统把文件变成可以检索的片段",
  "The Quick brown fox's 2nd jump, at 10:30 — naïve café",
  "混合 English 与中文，还有数字 2026-12-11 和符号 #tag @user",
  "“引号里的话”和「另一种引号」",
  "ａｂｃ　全角字符 ＡＢＣ １２３",
  "",
]

test("the tokenizer's output is pinned to its version", () => {
  const output = SAMPLES.map((text) => ({
    document: documentTokens(chunkIndexText("标题 Title", text)),
    query: segmentForFts(text),
    match: normalizeForMatch(text),
    lexical: lexicalQuery(text),
  }))
  expect({ version: TOKENIZER_VERSION, output: createHash("sha256").update(JSON.stringify(output)).digest("hex") })
    .toEqual({ version: TOKENIZER_VERSION, output: GOLDEN[TOKENIZER_VERSION] })
})
