import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, test } from "vitest"

import { chunkHoldsByteCondition, provenanceChunkJoinSql } from "./provenance-chunks.js"

const SRC = fileURLToPath(new URL("..", import.meta.url))

function sources(dir: string): readonly string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : []
  })
}

describe("provenance-chunks", () => {
  test("a chunk holds the first byte of the range", () => {
    expect(chunkHoldsByteCondition("c", "p.byte_start")).toBe("c.char_start <= p.byte_start AND p.byte_start < c.char_end")
    expect(provenanceChunkJoinSql("c", "p")).toContain("p.byte_start IS NOT NULL")
  })

  // X6 A5: "which chunk supports this fact" has one definition. A chunk byte range compared with the start of a quote or
  // a provenance row anywhere else is a second rule that drifts from it.
  test("no other source file compares a chunk's byte range with a quote or provenance position", () => {
    const pattern = /char_(?:start|end)\s*[<>]=?\s*[\w.${}]*(?:byte_start|quote_?[bB]yte)|(?:byte_start|quote_?[bB]yte)[\w.${}]*\s*[<>]=?\s*[\w.${}]*char_(?:start|end)/u
    const offenders = sources(SRC)
      .filter((path) => !path.endsWith("memory/provenance-chunks.ts"))
      .filter((path) => pattern.test(readFileSync(path, "utf8")))
      .map((path) => relative(SRC, path))
    expect(offenders).toEqual([])
  })
})
