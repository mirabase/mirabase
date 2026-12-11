import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { Db } from "../db/db-contract.js"
import { openDb } from "../db/db.js"
import { captureColumnsBackfillSql, captureColumnsOfMetaSql, captureMediaTypeSql, captureSizeSql, storedBytesSql } from "./original-size.js"

// The size and media type of an original are read through `original-size.ts` only. These tests pin the
// one parsing rule and fail when another source file reads `meta ->> 'size'` or `meta ->> 'mime'` again.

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

/** `meta ->> 'size'`, `meta->'mime'` and the like, through any alias. */
const META_SIZE_OR_MIME = /\bmeta\s*->>?\s*'(size|mime)'/u

describe("one reader for the size and media type of an original", () => {
  const files = sourceFiles(SRC)
    .map((path) => relative(SRC, path).split("\\").join("/"))
    // Migrations are frozen SQL (the queue functions read `meta ->> 'mime'` inside the database); test support builds
    // fixtures; the statement-parity support maps the column reads back to the text they replaced, so it spells it.
    .filter((path) => path !== "entries/original-size.ts" && path !== "developer-api/column-statement-test-support.ts"
      && !path.startsWith("migrations/") && !path.startsWith("testing/"))

  test("the scan sees the engine sources", () => {
    expect(files.length).toBeGreaterThan(500)
    expect(files).toContain("paths/tree.ts")
  })

  test("no other source file parses meta.size or meta.mime in SQL", () => {
    const offenders = files.filter((file) => META_SIZE_OR_MIME.test(readFileSync(join(SRC, file), "utf8")))
    // Use `captureSizeSql`, `captureMediaTypeSql` or `storedBytesSql` (entries/original-size.ts).
    expect(offenders).toEqual([])
  })

  test("the detector catches the copies this replaced", () => {
    for (const sql of [
      "(cap.meta ->> 'size')::bigint AS file_size",
      "CASE WHEN meta ->> 'size' ~ '^[0-9]{1,18}$' THEN (meta ->> 'size')::bigint ELSE 0 END",
      "SELECT id, kind, l0_path, meta->>'mime' AS media_type FROM captures",
    ]) expect(META_SIZE_OR_MIME.test(sql), sql).toBe(true)
  })
})

describe("the parsing rule", () => {
  let db: Db
  beforeAll(async () => {
    db = await openDb()
  }, 120_000)
  afterAll(async () => {
    await db.close()
  })

  async function evaluate(
    kind: string, meta: unknown, columns: { readonly size?: number; readonly mime?: string } = {},
  ): Promise<{ size: string | null; mime: string | null; stored: string }> {
    const row = (await db.query<{ size: string | null; mime: string | null; stored: string }>(
      `SELECT ${captureSizeSql("cap")}::text AS size, ${captureMediaTypeSql("cap")} AS mime, (${storedBytesSql("cap")})::text AS stored
         FROM (SELECT $1::text AS kind, $2::jsonb AS meta, $3::bigint AS size_bytes, $4::text AS media_type) AS cap`,
      [kind, JSON.stringify(meta), columns.size ?? null, columns.mime ?? null],
    )).rows[0]
    if (row === undefined) throw new Error("no row")
    return row
  }

  test("an integer of 1 to 18 digits is the size; anything else is unknown, never an error", async () => {
    expect(await evaluate("file", { size: 1234, mime: "text/plain" })).toEqual({ size: "1234", mime: "text/plain", stored: "1234" })
    expect(await evaluate("file", { size: "77" })).toEqual({ size: "77", mime: null, stored: "77" })
    // The two direct casts (`paths/tree.ts`, `developer-entry.ts`) failed the whole statement on these.
    expect(await evaluate("file", { size: "abc" })).toEqual({ size: null, mime: null, stored: "0" })
    expect(await evaluate("file", { size: 12.5 })).toEqual({ size: null, mime: null, stored: "0" })
    expect(await evaluate("file", { size: -3 })).toEqual({ size: null, mime: null, stored: "0" })
    // 19 digits overflowed `bigint` in the readers that accepted any run of digits.
    expect(await evaluate("file", { size: "9999999999999999999" })).toEqual({ size: null, mime: null, stored: "0" })
    expect(await evaluate("file", {})).toEqual({ size: null, mime: null, stored: "0" })
  })

  test("the columns win over meta; meta is the fallback for rows written before them", async () => {
    expect(await evaluate("file", { size: 1, mime: "a/b" }, { size: 99, mime: "text/csv" })).toEqual({ size: "99", mime: "text/csv", stored: "99" })
    expect(await evaluate("file", { size: 1, mime: "a/b" }, { mime: "text/csv" })).toEqual({ size: "1", mime: "text/csv", stored: "1" })
  })

  test("writers derive the columns from meta by the readers' rule, so a new row reads the same either way", async () => {
    for (const meta of [{ size: 1234, mime: "text/plain" }, { size: "abc" }, { size: "9999999999999999999", mime: "" }, {}, { mime: "image/png" }]) {
      const written = (await db.query<{ size_bytes: string | null; media_type: string | null }>(
        `SELECT size_bytes::text, media_type FROM (SELECT ${captureColumnsOfMetaSql("$1::jsonb")}) AS derived (size_bytes, media_type)`,
        [JSON.stringify(meta)],
      )).rows[0]
      const read = await evaluate("file", meta)
      expect({ size: written?.size_bytes ?? null, mime: written?.media_type ?? null }, JSON.stringify(meta)).toEqual({ size: read.size, mime: read.mime })
    }
  })

  test("the backfill condition picks rows with something to copy and no column written yet", async () => {
    const pending = async (meta: unknown, size: number | null, mime: string | null): Promise<boolean> => (await db.query<{ p: boolean }>(
      `SELECT ${captureColumnsBackfillSql("cap").pending} AS p FROM (SELECT $1::jsonb AS meta, $2::bigint AS size_bytes, $3::text AS media_type) AS cap`,
      [JSON.stringify(meta), size, mime],
    )).rows[0]?.p === true
    expect(await pending({ size: 5 }, null, null)).toBe(true)
    expect(await pending({ mime: "a/b" }, null, null)).toBe(true)
    expect(await pending({ size: "abc" }, null, null)).toBe(false)
    expect(await pending({ size: 5 }, 5, null)).toBe(false)
    expect(await pending({}, null, null)).toBe(false)
  })

  test("a URL counts its reservation, not its size", async () => {
    expect((await evaluate("url", { reserved_bytes: 1048576, size: 5 })).stored).toBe("1048576")
    expect((await evaluate("url", { size: 5 })).stored).toBe("0")
    expect((await evaluate("url", { reserved_bytes: "x" })).stored).toBe("0")
  })
})
