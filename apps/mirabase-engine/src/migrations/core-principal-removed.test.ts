import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  PRINCIPAL_REMOVED_CHECKSUM, PRINCIPAL_REMOVED_MIGRATION, PRINCIPAL_REMOVED_SQL, PRINCIPAL_REMOVED_VERSION,
} from "./core-principal-removed.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/22 `principal-removed` is frozen, registered in order and backward compatible: one nullable column", () => {
  expect(PRINCIPAL_REMOVED_VERSION).toBe(22)
  expect(migrationChecksum(PRINCIPAL_REMOVED_SQL)).toBe(PRINCIPAL_REMOVED_CHECKSUM)
  expect(CORE_MIGRATIONS[PRINCIPAL_REMOVED_VERSION - 1]).toBe(PRINCIPAL_REMOVED_MIGRATION)
  expect(PRINCIPAL_REMOVED_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(PRINCIPAL_REMOVED_MIGRATION)).toEqual([])
  // No row is rewritten: NULL means not removed.
  expect(PRINCIPAL_REMOVED_SQL).not.toMatch(/UPDATE|INSERT|DEFAULT|CONSTRAINT|CHECK/iu)
})

test("the column is nullable, so nobody from before counts as removed", async () => {
  const db = await openDb()
  try {
    expect((await db.query(
      `SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'principals' AND column_name = 'removed_at'`,
    )).rows).toEqual([{ data_type: "timestamp with time zone", is_nullable: "YES" }])
  } finally {
    await db.close()
  }
}, 120_000)
