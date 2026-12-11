import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import { CAPTURE_SIZE_COLUMNS_CHECKSUM, CAPTURE_SIZE_COLUMNS_MIGRATION, CAPTURE_SIZE_COLUMNS_SQL, CAPTURE_SIZE_COLUMNS_VERSION } from "./core-capture-size-columns.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/9 `capture-size-columns` is frozen, registered in order and declared compatible: the static check passes it", () => {
  expect(migrationChecksum(CAPTURE_SIZE_COLUMNS_SQL)).toBe(CAPTURE_SIZE_COLUMNS_CHECKSUM)
  expect(CORE_MIGRATIONS[CAPTURE_SIZE_COLUMNS_VERSION - 1]).toBe(CAPTURE_SIZE_COLUMNS_MIGRATION)
  expect(CAPTURE_SIZE_COLUMNS_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(CAPTURE_SIZE_COLUMNS_MIGRATION)).toEqual([])
  // Columns only: no function, no trigger, no data written (a backfill would not be compatible).
  expect(CAPTURE_SIZE_COLUMNS_SQL).not.toMatch(/FUNCTION|TRIGGER|UPDATE|INSERT|DEFAULT|(?<!IS )NOT NULL|CHECK/iu)
})

test("the `capture-size-columns` columns are in place and nullable", async () => {
  const db = await openDb()
  try {
    const columns = await db.query<{ readonly table_name: string; readonly column_name: string; readonly data_type: string; readonly is_nullable: string }>(
      `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema() AND (table_name, column_name) IN (('captures', 'media_type'), ('captures', 'size_bytes'))
        ORDER BY table_name, column_name`,
    )
    expect(columns.rows).toEqual([
      { table_name: "captures", column_name: "media_type", data_type: "text", is_nullable: "YES" },
      { table_name: "captures", column_name: "size_bytes", data_type: "bigint", is_nullable: "YES" },
    ])
  } finally {
    await db.close()
  }
}, 120_000)
