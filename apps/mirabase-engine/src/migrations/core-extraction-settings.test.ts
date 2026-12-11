import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  EXTRACTION_SETTINGS_CHECKSUM,
  EXTRACTION_SETTINGS_MIGRATION,
  EXTRACTION_SETTINGS_SQL,
  EXTRACTION_SETTINGS_VERSION,
} from "./core-extraction-settings.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/5 adds the extraction settings and the custom type, frozen and declared compatible with what an older engine does", () => {
  expect(migrationChecksum(EXTRACTION_SETTINGS_SQL)).toBe(EXTRACTION_SETTINGS_CHECKSUM)
  expect(EXTRACTION_SETTINGS_CHECKSUM).toBe("ba1a9168f48ac8dc53eb4ae78ff01052ff473caec51acefcad387d9ff8cf73ef")
  expect(CORE_MIGRATIONS[EXTRACTION_SETTINGS_VERSION - 1]).toBe(EXTRACTION_SETTINGS_MIGRATION)
  expect(EXTRACTION_SETTINGS_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(EXTRACTION_SETTINGS_MIGRATION)).toEqual([])
})

test("the three columns are nullable and have no default: nothing is set until a Space owner sets it", async () => {
  const db = await openDb()
  try {
    const columns = await db.query<{ readonly table_name: string; readonly column_name: string; readonly data_type: string; readonly is_nullable: string; readonly column_default: string | null }>(
      `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND ((table_name = 'collections' AND column_name = 'extraction_settings')
            OR (table_name = 'facts' AND column_name IN ('custom_type', 'custom_attributes')))
        ORDER BY table_name, column_name`,
    )
    expect(columns.rows).toEqual([
      { table_name: "collections", column_name: "extraction_settings", data_type: "jsonb", is_nullable: "YES", column_default: null },
      { table_name: "facts", column_name: "custom_attributes", data_type: "jsonb", is_nullable: "YES", column_default: null },
      { table_name: "facts", column_name: "custom_type", data_type: "text", is_nullable: "YES", column_default: null },
    ])
  } finally {
    await db.close()
  }
}, 120_000)
