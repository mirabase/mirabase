import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, test } from "vitest"

// Distilled and governed facts are written in one place, `ingestFacts` (memory/facts.ts), and that is where the
// forgetting gate is: a fact withdrawn at the user's request is held there for every caller. These
// scans keep it the only entrance: a new write path either calls `ingestFacts` (and is gated by construction) or is
// listed below with the reason it is not a way back for forgotten content. `facts-forgetting-gate.test.ts` checks the
// gate itself on a real database.

const SRC = fileURLToPath(new URL("..", import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts") ? [path] : []
  })
}

const files = sourceFiles(SRC)
  .map((path) => relative(SRC, path).split("\\").join("/"))
  .filter((path) => !path.startsWith("migrations/") && !path.startsWith("testing/") && !path.endsWith("-test-support.ts"))
const read = (file: string): string => readFileSync(join(SRC, file), "utf8")

/**
 * Writes to `facts` outside `ingestFacts`. None can put back on record a fact withdrawn at the user's request.
 */
const DIRECT_FACT_WRITES: Readonly<Record<string, string>> = {
  "memory/facts.ts": "the entrance itself",
  // Account memory (`fact_<id>`): a new id per memory, inserted once; account memory is erased, not withdrawn (M5).
  "memory-store/service.ts": "account memory: a fresh id, never a withdrawn one",
  // Undo of an account-memory supersede puts the predecessor back; account memory has no withdrawn state.
  "memory-store/deletion.ts": "account memory supersede undo",
  // Writes custom type columns only, never status.
  "memory/fact-custom-fields.ts": "custom type columns only",
  // Moves a closed candidate's review state to its closed form; status stays `deleted`.
  "cloud-api/memory-governance.ts": "closes candidates (review_state only)",
  // Purge strips the purged entry's quotes from facts other entries keep; status untouched.
  "lifecycle/purge-relational.ts": "purge: sources only",
  // X5: the derived owner and lifecycle columns, recomputed from the row's own id and review state; status untouched.
  "memory-model/fact-lifecycle.ts": "derived lifecycle columns only",
}

/** Callers of `ingestFacts` that pass `releaseWithdrawn`: only the undo of the forget itself. */
const RELEASERS = ["cloud-api/forget-requests.ts"]

describe("the write entrance of facts", () => {
  test("the scan sees the engine sources", () => {
    expect(files.length).toBeGreaterThan(500)
    expect(files).toContain("memory/facts.ts")
  })

  test("no other source file inserts into facts or changes their status", () => {
    const offenders = files.filter((file) => {
      const source = read(file)
      const writes = /\bINSERT\s+INTO\s+facts\b/i.test(source) || /\bUPDATE\s+facts\b/i.test(source)
      return writes && DIRECT_FACT_WRITES[file] === undefined
    })
    // Write facts through `ingestFacts` (memory/facts.ts), which holds what the user withdrew. If the new write cannot
    // put a withdrawn fact back on record, list it in DIRECT_FACT_WRITES with the reason.
    expect(offenders).toEqual([])
  })

  test("the listed direct writes keep away from a fact's status, except account memory", () => {
    for (const [file] of Object.entries(DIRECT_FACT_WRITES)) {
      if (!existsSync(join(SRC, file))) continue // not in the open build
      const source = read(file)
      expect(/\bINSERT\s+INTO\s+facts\b/i.test(source) || /\bUPDATE\s+facts\b/i.test(source), file).toBe(true)
      if (file.startsWith("memory-store/") || file === "memory/facts.ts") continue
      for (const match of source.matchAll(/UPDATE\s+facts\b[^`]*`/gi)) expect(match[0], file).not.toMatch(/\bstatus\s*=/)
    }
  })

  test("only the undo of a forget releases what the user withdrew", () => {
    const releasing = files.filter((file) => file !== "memory/facts.ts" && /\breleaseWithdrawn\b/.test(read(file)))
    expect(releasing).toEqual(RELEASERS)
  })

  test("every caller of ingestFacts is a known write path, so a new one is looked at", () => {
    const callers = files.filter((file) => file !== "memory/facts.ts" && /\bingestFacts\(/.test(read(file))).toSorted()
    // Each of these is gated by `ingestFacts`; the list is here so that a new write path shows up in review.
    // The open build ships only some of them (the App line and the consolidation passes it alone runs stay inside).
    expect(callers).toEqual([
      "app/routes/fact-routes.ts",
      "cloud-api/forget-requests.ts",
      "cloud-api/memory-commands.ts",
      "cloud-api/memory-dream-landing.ts",
      "cloud-api/memory-governance.ts",
      "consolidation/consolidate.ts",
      "consolidation/directive-retirement.ts",
      "consolidation/entry-distillation.ts",
      "consolidation/reflect.ts",
      "consolidation/source-profile-distill.ts",
    ].filter((file) => existsSync(join(SRC, file))))
  })
})
