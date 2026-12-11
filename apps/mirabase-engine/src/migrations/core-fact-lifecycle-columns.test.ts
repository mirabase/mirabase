import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import { FACT_LIFECYCLE_COLUMNS_CHECKSUM, FACT_LIFECYCLE_COLUMNS_MIGRATION, FACT_LIFECYCLE_COLUMNS_SQL, FACT_LIFECYCLE_COLUMNS_VERSION } from "./core-fact-lifecycle-columns.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/10 `fact-lifecycle-columns` is frozen, registered in order and declared compatible: the static check passes it", () => {
  expect(migrationChecksum(FACT_LIFECYCLE_COLUMNS_SQL)).toBe(FACT_LIFECYCLE_COLUMNS_CHECKSUM)
  expect(CORE_MIGRATIONS[FACT_LIFECYCLE_COLUMNS_VERSION - 1]).toBe(FACT_LIFECYCLE_COLUMNS_MIGRATION)
  expect(FACT_LIFECYCLE_COLUMNS_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(FACT_LIFECYCLE_COLUMNS_MIGRATION)).toEqual([])
  // Columns only: no function, no trigger, no data written (a backfill would not be compatible).
  expect(FACT_LIFECYCLE_COLUMNS_SQL).not.toMatch(/FUNCTION|TRIGGER|UPDATE|INSERT|DEFAULT|(?<!IS )NOT NULL|CHECK/iu)
})

test("the `fact-lifecycle-columns` columns are in place and nullable", async () => {
  const db = await openDb()
  try {
    const columns = await db.query<{ readonly table_name: string; readonly column_name: string; readonly data_type: string; readonly is_nullable: string }>(
      `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema() AND (table_name, column_name) IN (('facts', 'closed_from'), ('facts', 'entry_id'), ('facts', 'lifecycle'), ('facts', 'superseded_by_kind'), ('facts', 'superseded_by_ref'))
        ORDER BY table_name, column_name`,
    )
    expect(columns.rows).toEqual([
      { table_name: "facts", column_name: "closed_from", data_type: "text", is_nullable: "YES" },
      { table_name: "facts", column_name: "entry_id", data_type: "text", is_nullable: "YES" },
      { table_name: "facts", column_name: "lifecycle", data_type: "text", is_nullable: "YES" },
      { table_name: "facts", column_name: "superseded_by_kind", data_type: "text", is_nullable: "YES" },
      { table_name: "facts", column_name: "superseded_by_ref", data_type: "text", is_nullable: "YES" },
    ])
  } finally {
    await db.close()
  }
}, 120_000)

test("the entry index is built concurrently and named", async () => {
  const { FACT_ENTRY_INDEX } = await import("./core-fact-lifecycle-columns.js")
  const db = await openDb()
  try {
    const rows = await db.query<{ readonly indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1",
      [FACT_ENTRY_INDEX],
    )
    expect(rows.rows.map((row) => row.indexdef.replace(/^.* USING /u, ""))).toEqual(["btree (tenant, entry_id) WHERE (entry_id IS NOT NULL)"])
  } finally {
    await db.close()
  }
}, 120_000)
