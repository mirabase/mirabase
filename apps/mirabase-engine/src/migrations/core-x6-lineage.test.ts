import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import { STORAGE_USAGE_DRIFT_VERSION } from "./core-storage-usage-drift.js"
import { X6_LINEAGE_CHECKSUM, X6_LINEAGE_MIGRATION, X6_LINEAGE_SQL, X6_LINEAGE_VERSION } from "./core-x6-lineage.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core x6-lineage adds five nullable columns, frozen and declared compatible: the static check passes it", () => {
  expect(migrationChecksum(X6_LINEAGE_SQL)).toBe(X6_LINEAGE_CHECKSUM)
  expect(X6_LINEAGE_VERSION).toBe(STORAGE_USAGE_DRIFT_VERSION + 1)
  expect(CORE_MIGRATIONS[X6_LINEAGE_VERSION - 1]).toBe(X6_LINEAGE_MIGRATION)
  expect(X6_LINEAGE_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(X6_LINEAGE_MIGRATION)).toEqual([])
  // No CHECK, default, function or trigger: a constraint on `span_method` or the `distill` operation is phase B.
  expect(X6_LINEAGE_SQL).not.toMatch(/CHECK|DEFAULT|FUNCTION|TRIGGER|NOT NULL/iu)
})

test("the five columns are in place and nullable", async () => {
  const db = await openDb()
  try {
    const columns = await db.query<{ readonly table_name: string; readonly column_name: string; readonly is_nullable: string; readonly data_type: string }>(
      `SELECT table_name, column_name, is_nullable, data_type FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND ((table_name = 'memory_provenance' AND column_name IN ('document_hash', 'observation_id', 'span_method', 'run_id'))
            OR (table_name = 'processing_runs' AND column_name = 'processor_components'))
        ORDER BY table_name, column_name`,
    )
    expect(columns.rows).toEqual([
      { table_name: "memory_provenance", column_name: "document_hash", is_nullable: "YES", data_type: "text" },
      { table_name: "memory_provenance", column_name: "observation_id", is_nullable: "YES", data_type: "text" },
      { table_name: "memory_provenance", column_name: "run_id", is_nullable: "YES", data_type: "text" },
      { table_name: "memory_provenance", column_name: "span_method", is_nullable: "YES", data_type: "text" },
      { table_name: "processing_runs", column_name: "processor_components", is_nullable: "YES", data_type: "jsonb" },
    ])
  } finally {
    await db.close()
  }
}, 120_000)
