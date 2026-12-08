import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  BRANCH_NODE_OCCURRED_AT_CHECKSUM,
  BRANCH_NODE_OCCURRED_AT_MIGRATION,
  BRANCH_NODE_OCCURRED_AT_SQL,
  BRANCH_NODE_OCCURRED_AT_VERSION,
} from "./core-branch-node-occurred-at.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/4 adds the branch node time, frozen and declared compatible with what an older engine does", () => {
  expect(migrationChecksum(BRANCH_NODE_OCCURRED_AT_SQL)).toBe(BRANCH_NODE_OCCURRED_AT_CHECKSUM)
  expect(CORE_MIGRATIONS[BRANCH_NODE_OCCURRED_AT_VERSION - 1]).toBe(BRANCH_NODE_OCCURRED_AT_MIGRATION)
  expect(BRANCH_NODE_OCCURRED_AT_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(BRANCH_NODE_OCCURRED_AT_MIGRATION)).toEqual([])
})

test("both node tables have a nullable time column", async () => {
  const db = await openDb()
  try {
    const columns = await db.query<{ readonly table_name: string; readonly data_type: string; readonly is_nullable: string; readonly column_default: string | null }>(
      `SELECT table_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = current_schema() AND column_name = 'occurred_at'
          AND table_name IN ('branch_nodes', 'branch_checkpoint_nodes') ORDER BY table_name`,
    )
    expect(columns.rows).toEqual([
      { table_name: "branch_checkpoint_nodes", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
      { table_name: "branch_nodes", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
    ])
  } finally {
    await db.close()
  }
}, 120_000)
