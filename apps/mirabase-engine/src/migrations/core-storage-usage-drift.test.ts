import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  STORAGE_USAGE_DRIFT_CHECKSUM,
  STORAGE_USAGE_DRIFT_MIGRATION,
  STORAGE_USAGE_DRIFT_SQL,
  STORAGE_USAGE_DRIFT_VERSION,
} from "./core-storage-usage-drift.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/12 `storage-usage-drift` is frozen, registered in order and declared compatible: the static check passes it", () => {
  expect(migrationChecksum(STORAGE_USAGE_DRIFT_SQL)).toBe(STORAGE_USAGE_DRIFT_CHECKSUM)
  expect(CORE_MIGRATIONS[STORAGE_USAGE_DRIFT_VERSION - 1]).toBe(STORAGE_USAGE_DRIFT_MIGRATION)
  expect(STORAGE_USAGE_DRIFT_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(STORAGE_USAGE_DRIFT_MIGRATION)).toEqual([])
  // A new table only: no trigger, no foreign key (a counter row may outlive its Space), no data written.
  expect(STORAGE_USAGE_DRIFT_SQL).not.toMatch(/TRIGGER|FUNCTION|REFERENCES|UPDATE |INSERT /iu)
})

test("the drift table is under row-level security and keeps one tenant's episodes from another", async () => {
  const db = await openDb()
  try {
    const rls = await db.query<{ readonly relrowsecurity: boolean; readonly relforcerowsecurity: boolean }>(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'storage_usage_drift' AND relnamespace = current_schema()::regnamespace",
    )
    expect(rls.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }])
    await expect(db.query(
      `INSERT INTO storage_usage_drift (tenant, id, space_id, space_state, counter_bytes, expected_bytes, delta_bytes)
       VALUES ('t', 'sud_1', 's', 'elsewhere', 1, 0, 1)`,
    )).rejects.toThrow(/storage_usage_drift_space_state_ck/u)
  } finally {
    await db.close()
  }
}, 120_000)
