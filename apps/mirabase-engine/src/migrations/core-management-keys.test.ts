import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  MANAGEMENT_KEYS_CHECKSUM, MANAGEMENT_KEYS_MIGRATION, MANAGEMENT_KEYS_SQL, MANAGEMENT_KEYS_VERSION,
} from "./core-management-keys.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/21 `management-keys` is frozen, registered in order and backward compatible: nullable columns only", () => {
  expect(MANAGEMENT_KEYS_VERSION).toBe(21)
  expect(migrationChecksum(MANAGEMENT_KEYS_SQL)).toBe(MANAGEMENT_KEYS_CHECKSUM)
  expect(CORE_MIGRATIONS[MANAGEMENT_KEYS_VERSION - 1]).toBe(MANAGEMENT_KEYS_MIGRATION)
  // An engine from before neither reads nor writes the columns and does not know the token prefix, so it keeps serving
  // during a rolling upgrade and after a rollback, and answers a management key 401.
  expect(MANAGEMENT_KEYS_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(MANAGEMENT_KEYS_MIGRATION)).toEqual([])
  // No row is rewritten: NULL means an ordinary key.
  expect(MANAGEMENT_KEYS_SQL).not.toMatch(/UPDATE|INSERT|DEFAULT|CONSTRAINT|CHECK/iu)
})

test("the columns are nullable, so every row from before stays an ordinary key", async () => {
  const db = await openDb()
  try {
    const columns = await db.query<{ readonly column_name: string; readonly data_type: string; readonly is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND (table_name, column_name) IN (('api_keys', 'management'), ('api_keys', 'agent_use'), ('access_events', 'detail'))
        ORDER BY column_name`,
    )
    expect(columns.rows).toEqual([
      { column_name: "agent_use", data_type: "boolean", is_nullable: "YES" },
      { column_name: "detail", data_type: "jsonb", is_nullable: "YES" },
      { column_name: "management", data_type: "boolean", is_nullable: "YES" },
    ])
  } finally {
    await db.close()
  }
}, 120_000)
