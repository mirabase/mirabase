import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import { ERROR_CODE_COLUMNS_CHECKSUM, ERROR_CODE_COLUMNS_MIGRATION, ERROR_CODE_COLUMNS_SQL, ERROR_CODE_COLUMNS_VERSION } from "./core-error-code-columns.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/11 `error-code-columns` is frozen, registered in order and declared compatible: the static check passes it", () => {
  expect(migrationChecksum(ERROR_CODE_COLUMNS_SQL)).toBe(ERROR_CODE_COLUMNS_CHECKSUM)
  expect(CORE_MIGRATIONS[ERROR_CODE_COLUMNS_VERSION - 1]).toBe(ERROR_CODE_COLUMNS_MIGRATION)
  expect(ERROR_CODE_COLUMNS_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(ERROR_CODE_COLUMNS_MIGRATION)).toEqual([])
  // Columns only: no function, no trigger, no data written (a backfill would not be compatible).
  expect(ERROR_CODE_COLUMNS_SQL).not.toMatch(/FUNCTION|TRIGGER|UPDATE|INSERT|DEFAULT|(?<!IS )NOT NULL|CHECK/iu)
})

test("the `error-code-columns` columns are in place and nullable", async () => {
  const db = await openDb()
  try {
    const columns = await db.query<{ readonly table_name: string; readonly column_name: string; readonly data_type: string; readonly is_nullable: string }>(
      `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema() AND (table_name, column_name) IN (('jobs', 'error_code'), ('jobs', 'park_reason'), ('versions', 'error_code'))
        ORDER BY table_name, column_name`,
    )
    expect(columns.rows).toEqual([
      { table_name: "jobs", column_name: "error_code", data_type: "text", is_nullable: "YES" },
      { table_name: "jobs", column_name: "park_reason", data_type: "text", is_nullable: "YES" },
      { table_name: "versions", column_name: "error_code", data_type: "text", is_nullable: "YES" },
    ])
  } finally {
    await db.close()
  }
}, 120_000)
