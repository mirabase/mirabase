import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { Db } from "../db/db-contract.js"
import { openDb } from "../db/db.js"
import { BALANCE_PARKED_PREFIX } from "./balance-insufficient.js"
import { errorCodeOf, errorCodePrefix, errorCodeSql, errorColumnsSql } from "./error-code.js"

const SRC = fileURLToPath(new URL("..", import.meta.url))

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(path))
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(path)
  }
  return out
}

/** The `code: message` prefix pattern, as the eight copies wrote it. */
const PREFIX_PATTERN = "[a-z][a-z0-9_]*):"

describe("errorCodeOf", () => {
  test("reads the prefix, else the fallback; a blank message is no message", () => {
    expect(errorCodeOf({ message: "parse_failed: bad bytes" }, "job_failed")).toBe("parse_failed")
    expect(errorCodeOf({ message: "Parse_Failed: bad bytes" }, "job_failed")).toBe("Parse_Failed")
    expect(errorCodeOf({ message: "bad bytes" }, "job_failed")).toBe("job_failed")
    expect(errorCodeOf({ message: "   " }, "job_failed")).toBe("job_failed")
    expect(errorCodeOf({ message: null }, "purge_failed")).toBe("purge_failed")
    expect(errorCodeOf({ message: undefined }, undefined)).toBeUndefined()
    expect(errorCodeOf({ message: " parse_failed: leading space" }, undefined)).toBeUndefined()
    expect(errorCodePrefix("9lives: x")).toBeUndefined()
  })

  test("a stored code wins over the prefix", () => {
    expect(errorCodeOf({ message: "parse_failed: x", code: "balance_insufficient" }, "job_failed")).toBe("balance_insufficient")
    expect(errorCodeOf({ message: "parse_failed: x", code: null }, "job_failed")).toBe("parse_failed")
    expect(errorCodeOf({ message: "parse_failed: x", code: "" }, "job_failed")).toBe("parse_failed")
    expect(errorCodeOf({ message: null, code: "cancelled" }, undefined)).toBe("cancelled")
  })

  test("no other source file carries its own copy of the prefix rule", () => {
    const files = sourceFiles(SRC)
      .map((path) => relative(SRC, path).split("\\").join("/"))
      .filter((path) => path !== "processing-contracts/error-code.ts")
    expect(files.length).toBeGreaterThan(500)
    // Use `errorCodeOf` / `errorCodePrefix` (processing-contracts/error-code.ts).
    expect(files.filter((file) => readFileSync(join(SRC, file), "utf8").includes(PREFIX_PATTERN))).toEqual([])
  })
})

describe("every writer of jobs.error and versions.error writes the code columns too", () => {
  // An `UPDATE jobs` or `UPDATE versions` statement up to the end of its string; in it, a line assigning `error`.
  const STATEMENT = /UPDATE (?:jobs|versions)\b[^`"]*/gu
  const ASSIGNMENT = /(?<![a-z_.])error = [^\n]*/gu

  test("no UPDATE of the error column without errorColumnsSql", () => {
    const offenders: string[] = []
    for (const path of sourceFiles(SRC)) {
      const file = relative(SRC, path).split("\\").join("/")
      if (file.startsWith("migrations/") || file.startsWith("testing/") || file.endsWith("test-support.ts")) continue
      for (const statement of readFileSync(path, "utf8").match(STATEMENT) ?? []) {
        for (const assignment of statement.match(ASSIGNMENT) ?? []) {
          if (!assignment.includes("${errorColumnsSql")) offenders.push(`${file}: ${assignment.trim()}`)
        }
      }
    }
    // Append `${errorColumnsSql(<same expression>, "jobs" | "versions")}` right after the assignment.
    expect(offenders).toEqual([])
  })
})

describe("the SQL rule", () => {
  let db: Db
  beforeAll(async () => {
    db = await openDb()
  }, 120_000)
  afterAll(async () => {
    await db.close()
  })

  test("errorCodeSql reads the same code as errorCodePrefix", async () => {
    for (const message of [
      "parse_failed: no text", "Document_Too_Large: 12 MiB", "balance_insufficient: top up", "no code here", ": x", "9abc: x",
      "a: b", "abc :x", "", "code_only:", "url parsing failed",
    ]) {
      const row = (await db.query<{ readonly code: string | null }>(`SELECT ${errorCodeSql("$1::text")} AS code`, [message])).rows[0]
      expect(row?.code ?? undefined, message).toBe(errorCodePrefix(message))
    }
  })

  test("errorColumnsSql writes park_reason exactly when the text has the balance-parked prefix", async () => {
    const set = errorColumnsSql("$1::text", "jobs").replace("/* error-code-columns */, ", "").replace("/* /error-code-columns */", "")
    const select = set.replace("error_code = ", "").replace(", park_reason = ", " AS error_code, ") + " AS park_reason"
    for (const [message, park] of [[`${BALANCE_PARKED_PREFIX} top up`, "balance"], ["parse_failed: x", null], [null, null]] as const) {
      const row = (await db.query<{ readonly park_reason: string | null }>(`SELECT ${select}`, [message])).rows[0]
      expect(row?.park_reason ?? null, String(message)).toBe(park)
    }
  })
})
