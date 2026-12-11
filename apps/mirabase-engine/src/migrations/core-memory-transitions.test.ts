import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  MEMORY_TRANSITIONS_CHECKSUM,
  MEMORY_TRANSITIONS_MIGRATION,
  MEMORY_TRANSITIONS_SQL,
  MEMORY_TRANSITIONS_VERSION,
} from "./core-memory-transitions.js"
import { X6_LINEAGE_VERSION } from "./core-x6-lineage.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

type TestDb = Awaited<ReturnType<typeof openDb>>

test("the memory transitions table (core/14) follows x6-lineage, frozen and declared compatible with an older engine", () => {
  expect(MEMORY_TRANSITIONS_VERSION).toBe(X6_LINEAGE_VERSION + 1)
  expect(migrationChecksum(MEMORY_TRANSITIONS_SQL)).toBe(MEMORY_TRANSITIONS_CHECKSUM)
  expect(CORE_MIGRATIONS[MEMORY_TRANSITIONS_VERSION - 1]).toBe(MEMORY_TRANSITIONS_MIGRATION)
  expect(MEMORY_TRANSITIONS_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(MEMORY_TRANSITIONS_MIGRATION)).toEqual([])
  // An older engine's delete of a fact cascades into this table: a trigger here would run code it does not know.
  expect(MEMORY_TRANSITIONS_SQL).not.toMatch(/CREATE TRIGGER/iu)
})

async function seedFact(db: TestDb, id: string): Promise<void> {
  await db.query("INSERT INTO facts (id, tenant, kind, statement) VALUES ($1, 'tenant-mt', 'profile', 'User lives in Paris')", [id])
}

function insert(db: TestDb, factId: string, reason: string, statementBefore: string | null): Promise<unknown> {
  return db.query(
    `INSERT INTO memory_transitions (tenant, fact_id, entry_id, reason, review_state_before, review_state_after, statement_before)
     VALUES ('tenant-mt', $1, 'ent_mt', $2, 'pending', NULL, $3)`,
    [factId, reason, statementBefore],
  )
}

test("row-level security is forced; reasons and wordings are bounded; rows go with their fact", async () => {
  const db = await openDb()
  try {
    const flags = await db.query<{ readonly rls: boolean; readonly forced: boolean }>(
      "SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE oid = 'memory_transitions'::regclass",
    )
    expect(flags.rows).toEqual([{ rls: true, forced: true }])

    await seedFact(db, "fact:ent_mt:a")
    await seedFact(db, "fact:ent_mt:b")
    await insert(db, "fact:ent_mt:a", "review", null)
    await insert(db, "fact:ent_mt:a", "rewrite", "User lived in Lyon")
    await insert(db, "fact:ent_mt:b", "close", null)
    await expect(insert(db, "fact:ent_mt:a", "edit", null)).rejects.toThrow(/memory_transitions_reason_ck/u)
    // Only a rewrite keeps the wording before it, and a rewrite always does.
    await expect(insert(db, "fact:ent_mt:a", "review", "old wording")).rejects.toThrow(/memory_transitions_statement_ck/u)
    await expect(insert(db, "fact:ent_mt:a", "rewrite", null)).rejects.toThrow(/memory_transitions_statement_ck/u)
    await expect(insert(db, "fact:missing", "review", null)).rejects.toThrow(/memory_transitions_fact_id_fkey/u)

    // Forgetting and erasure delete the fact; its rows, and the older wording, go with it.
    await db.query("DELETE FROM facts WHERE id = 'fact:ent_mt:a'")
    expect((await db.query("SELECT fact_id, reason FROM memory_transitions")).rows).toEqual([{ fact_id: "fact:ent_mt:b", reason: "close" }])
    const at = await db.query<{ readonly later: boolean }>("SELECT at <= clock_timestamp() AS later FROM memory_transitions")
    expect(at.rows).toEqual([{ later: true }])
  } finally {
    await db.close()
  }
}, 120_000)
