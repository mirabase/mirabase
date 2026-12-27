import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  PROCESSING_RETENTION_CHECKSUM, PROCESSING_RETENTION_INDEXES, PROCESSING_RETENTION_MIGRATION, PROCESSING_RETENTION_SQL,
  PROCESSING_RETENTION_VERSION,
} from "./core-processing-retention.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("`processing-retention` only adds indexes, is frozen and declared compatible: a rolling upgrade can run it", () => {
  expect(migrationChecksum(PROCESSING_RETENTION_SQL)).toBe(PROCESSING_RETENTION_CHECKSUM)
  expect(CORE_MIGRATIONS[PROCESSING_RETENTION_VERSION - 1]).toBe(PROCESSING_RETENTION_MIGRATION)
  expect(PROCESSING_RETENTION_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(PROCESSING_RETENTION_MIGRATION)).toEqual([])
  expect(PROCESSING_RETENTION_SQL).not.toMatch(/FUNCTION|TRIGGER|UNIQUE/iu)
})

test("every foreign key that points at a job, a run or an artifact leads an index", async () => {
  const db = await openDb()
  try {
    const indexes = await db.query<{ readonly indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ANY($1::text[])", [[...PROCESSING_RETENTION_INDEXES]])
    expect(indexes.rows.map((row) => row.indexname).sort()).toEqual([...PROCESSING_RETENTION_INDEXES].sort())
    // A later table with such a key would make each deleted row read that whole table.
    const missing = await db.query<{ readonly name: string }>(
      `SELECT con.conrelid::regclass || '.' || att.attname AS name
         FROM pg_constraint con JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
        WHERE con.contype = 'f' AND con.connamespace = current_schema()::regnamespace
          AND con.confrelid IN ('jobs'::regclass, 'processing_runs'::regclass, 'artifacts'::regclass)
          AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = con.conrelid AND i.indkey[0] = con.conkey[1])
        ORDER BY 1`)
    expect(missing.rows).toEqual([])
  } finally {
    await db.close()
  }
}, 120_000)
