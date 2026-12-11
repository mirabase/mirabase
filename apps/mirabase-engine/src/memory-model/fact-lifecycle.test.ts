import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, expect, test } from "vitest"

import type { Db } from "../db/db-contract.js"
import { openDb } from "../db/db.js"
import { deriveFactLifecycle, factLifecycleSetSql, factLifecycleStaleSql, type FactLifecycleColumns } from "./fact-lifecycle.js"

const SAMPLES: readonly { readonly id: string; readonly review_state: string | null }[] = [
  { id: "distill:ent_a:ext_1", review_state: null },
  { id: "distill:ent_a:ext_1", review_state: "confirmed" },
  { id: "distill:ent_a:ext_1", review_state: "pending" },
  { id: "distill:ent_a:ext_1", review_state: "rejected" },
  { id: "distill:ent_a:ext_1", review_state: "superseded:ent_b" },
  { id: "distill:ent_a:ext_1", review_state: "superseded-candidate:ent_b" },
  { id: "distill:ent_a:ext_1", review_state: "superseded:dream:drm_1" },
  { id: "distill:ent_a:ext_1", review_state: "superseded-candidate:dream:drm_1" },
  { id: "distill:ent_a:ext_1", review_state: "superseded:edit:distill:ent_a:ext_2" },
  { id: "distill:ent_a:ext_1", review_state: "superseded:edit:" },
  { id: "distill:ent_a:ext_1", review_state: "superseded:deleted" },
  { id: "distill:ent_a:ext_1", review_state: "superseded:" },
  { id: "distill::ext_1", review_state: null },
  { id: "distill:", review_state: null },
  { id: "fact_abc", review_state: "confirmed" },
  { id: "fact_reflect_x", review_state: "superseded:ent_c" },
  { id: "other:ent_a:x", review_state: null },
  { id: "DISTILL:ent_a:x", review_state: null },
  { id: "distill:ent_ü:x", review_state: "superseded:ent_ü" },
]

let db: Db
beforeAll(async () => {
  db = await openDb()
}, 120_000)
afterAll(async () => {
  await db.close()
})

async function derivedInSql(sample: { readonly id: string; readonly review_state: string | null }): Promise<FactLifecycleColumns> {
  // The SET list evaluated as a SELECT over a row with the two strings and NULL columns.
  const set = factLifecycleSetSql("f").split(/, (?=entry_id = |lifecycle = |closed_from = |superseded_by_kind = |superseded_by_ref = )/u)
  const select = set.map((item) => {
    const [column, ...expression] = item.split(" = ")
    return `${expression.join(" = ")} AS ${String(column)}`
  }).join(", ")
  const row = (await db.query<FactLifecycleColumns>(
    `SELECT ${select} FROM (SELECT $1::text AS id, $2::text AS review_state) AS f`, [sample.id, sample.review_state],
  )).rows[0]
  if (row === undefined) throw new Error("no row")
  return row
}

test("the SQL derivation equals the TS reference on every shape of id and review_state", async () => {
  for (const sample of SAMPLES) expect(await derivedInSql(sample), JSON.stringify(sample)).toEqual(deriveFactLifecycle(sample))
})

test("entry_id is exactly the old split_part of distill: ids, and nothing for any other id", async () => {
  for (const sample of SAMPLES) {
    const old = (await db.query<{ readonly owner: string | null }>(
      "SELECT CASE WHEN $1 LIKE 'distill:%' THEN split_part($1, ':', 2) END AS owner", [sample.id],
    )).rows[0]?.owner ?? null
    expect(deriveFactLifecycle(sample).entry_id, sample.id).toBe(old === "" ? null : old)
  }
})

test("a row whose columns match its derivation is not stale; any difference is", async () => {
  const stale = async (columns: Partial<FactLifecycleColumns>): Promise<boolean> => (await db.query<{ readonly s: boolean }>(
    `SELECT ${factLifecycleStaleSql("f")} AS s FROM (SELECT 'distill:ent_a:x'::text AS id, 'superseded:ent_b'::text AS review_state,
       $1::text AS entry_id, $2::text AS lifecycle, $3::text AS closed_from, $4::text AS superseded_by_kind, $5::text AS superseded_by_ref) AS f`,
    [columns.entry_id ?? null, columns.lifecycle ?? null, columns.closed_from ?? null, columns.superseded_by_kind ?? null, columns.superseded_by_ref ?? null],
  )).rows[0]?.s === true
  const right = deriveFactLifecycle({ id: "distill:ent_a:x", review_state: "superseded:ent_b" })
  expect(await stale(right)).toBe(false)
  expect(await stale({})).toBe(true)
  expect(await stale({ ...right, superseded_by_ref: "ent_z" })).toBe(true)
})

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

test("every source that writes a fact's id or review_state also re-derives the lifecycle columns", () => {
  const writes = /INSERT INTO facts\b|UPDATE facts\s+SET\s+[^`]*\breview_state\s*=/u
  const offenders = sourceFiles(SRC)
    .map((path) => ({ file: relative(SRC, path).split("\\").join("/"), text: readFileSync(path, "utf8") }))
    .filter(({ file }) => !file.startsWith("migrations/") && !file.startsWith("testing/") && !file.endsWith("test-support.ts"))
    .filter(({ file }) => file !== "memory-model/fact-lifecycle.ts" && file !== "ops/column-backfill.ts")
    .filter(({ text }) => writes.test(text) && !text.includes("syncFactLifecycle("))
    .map(({ file }) => file)
  // Call `syncFactLifecycle(tx, tenant, ids)` after the write, in the same transaction.
  expect(offenders).toEqual([])
})
