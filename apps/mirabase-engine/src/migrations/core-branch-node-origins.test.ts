import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  BRANCH_NODE_ORIGINS_CHECKSUM, BRANCH_NODE_ORIGINS_MIGRATION, BRANCH_NODE_ORIGINS_SQL, BRANCH_NODE_ORIGINS_VERSION,
} from "./core-branch-node-origins.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("branch-node-origins is frozen, in its place and compatible with what an older engine does", () => {
  expect(migrationChecksum(BRANCH_NODE_ORIGINS_SQL)).toBe(BRANCH_NODE_ORIGINS_CHECKSUM)
  expect(CORE_MIGRATIONS[BRANCH_NODE_ORIGINS_VERSION - 1]).toBe(BRANCH_NODE_ORIGINS_MIGRATION)
  expect(BRANCH_NODE_ORIGINS_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(BRANCH_NODE_ORIGINS_MIGRATION)).toEqual([])
})

test("both node tables have the nullable column and its partial index", async () => {
  const db = await openDb()
  try {
    const columns = await db.query(
      `SELECT table_name, udt_name, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = current_schema() AND column_name = 'origin_entry_ids' ORDER BY table_name`,
    )
    expect(columns.rows).toEqual([
      { table_name: "branch_checkpoint_nodes", udt_name: "_text", is_nullable: "YES", column_default: null },
      { table_name: "branch_nodes", udt_name: "_text", is_nullable: "YES", column_default: null },
    ])
    const indexes = await db.query<{ readonly indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE '%\\_origins\\_ix' ORDER BY indexname",
    )
    expect(indexes.rows.map((row) => row.indexdef.replace(/ ON \S+\./u, " ON "))).toEqual([
      "CREATE INDEX branch_checkpoint_nodes_origins_ix ON branch_checkpoint_nodes USING gin (origin_entry_ids) WHERE (origin_entry_ids IS NOT NULL)",
      "CREATE INDEX branch_nodes_origins_ix ON branch_nodes USING gin (origin_entry_ids) WHERE (origin_entry_ids IS NOT NULL)",
    ])
  } finally {
    await db.close()
  }
}, 120_000)
