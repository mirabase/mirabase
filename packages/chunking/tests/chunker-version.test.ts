import { createHash } from "node:crypto"

import { expect, test } from "vitest"

import { CHUNKER_PARAMS, CHUNKER_VERSION, chunkSpans } from "@mirabase/chunking"

/**
 * Golden output of the chunker per version. When this test fails, the chunker's output changed: bump `CHUNKER_VERSION`
 * (`src/domain/version.ts`) and add a row for the new version. Never edit the row of a version that was released: the
 * engine finds versions indexed with an older chunker by this number (`processing/stale-derivations.ts`).
 */
const GOLDEN: Readonly<Record<string, string>> = {
  "2": "e028d5df30bd528aaf61064f589bd0f763a678609211aee4ebcf45f78644c6e0",
}

const FIXTURE = [
  "# 设计说明\n\n" + "记忆系统把文件变成可以检索的片段。".repeat(40),
  "The second paragraph is English. It has sentences; and clauses, with a link https://example.com/a/b?c=d. ".repeat(12),
  "```ts\nconst answer = 42\n```",
  "短段落。",
  "第三段没有句号但是很长" + "，然后继续写".repeat(200),
  "## References\n\n[1] A. Author. A paper. 2024.\n[2] B. Author. Another paper. 2025.",
].join("\n\n")

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

test("the chunker's output is pinned to its version", () => {
  expect({ version: CHUNKER_VERSION, output: digest(chunkSpans(FIXTURE)), params: digest(CHUNKER_PARAMS) })
    .toEqual({ version: CHUNKER_VERSION, output: GOLDEN[CHUNKER_VERSION], params: PARAMS_GOLDEN[CHUNKER_VERSION] })
})

/** The parameters are part of the version: a changed parameter with an unchanged version fails here. */
const PARAMS_GOLDEN: Readonly<Record<string, string>> = {
  "2": "008c9db1bbf9b415634633388069714bd0bd4e690006bc6db488accfa755ba6b",
}
