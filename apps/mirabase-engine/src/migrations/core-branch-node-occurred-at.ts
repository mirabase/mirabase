/**
 * Core migration 4: a file on a branch can carry its own time (`occurred_at`), so a merge lands it on the Entry.
 *
 * On the main line a write may say when the content happened (`occurred_at` on `PUT files`, `files/batch`, upload
 * completion; `cloud-api/entry-attributes.ts`). A branch has no Entry until it is merged, so its writes refused the
 * field, and `mirabase sync` (which writes on a branch and merges) imported a whole library with every file's time
 * being the moment of the import. "Recently" and every other time window then cannot tell the files apart.
 *
 * - `branch_nodes.occurred_at`: the time the last write of this node gave, NULL when none was given. A write that
 *   gives none keeps the earlier value.
 * - `branch_checkpoint_nodes.occurred_at`: the same, so restoring a checkpoint brings the times back with the files.
 *
 * Backward compatible, so a rolling upgrade can run it: two nullable columns without default or constraint, and a time
 * only adds information (it narrows nothing). An older engine during the rollout writes and copies nodes without the
 * column: a node it rewrites keeps a time an earlier write gave, a checkpoint it takes or restores drops the times.
 * Either way the time is a ranking hint, never an access decision.
 */
import type { Transaction } from "../db/db-contract.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const BRANCH_NODE_OCCURRED_AT_VERSION = 4

const TABLES = ["branch_nodes", "branch_checkpoint_nodes"] as const

export const BRANCH_NODE_OCCURRED_AT_SQL = `
ALTER TABLE branch_nodes ADD COLUMN occurred_at TIMESTAMPTZ;
ALTER TABLE branch_checkpoint_nodes ADD COLUMN occurred_at TIMESTAMPTZ;
`

/**
 * Undoes this migration's schema changes, for the test drills that take a database back to the moment of the ledger
 * split (`testing/rollback-track-migrations.ts`). Never run against a database that serves.
 *
 * `IF EXISTS` on the table too: the drills of the old sequence roll further back than the migration that created the
 * branch tables (`testing/rollback-folder-migrations.ts` drops them), and then run this again on the way down.
 */
export const BRANCH_NODE_OCCURRED_AT_ROLLBACK_SQL = TABLES
  .map((table) => `ALTER TABLE IF EXISTS ${table} DROP COLUMN IF EXISTS occurred_at;`)
  .join("\n")

// Frozen by core-branch-node-occurred-at.test.ts.
export const BRANCH_NODE_OCCURRED_AT_CHECKSUM = "3b87f8641c188a7df0cad56d93d612a17fa2ab9cfddc65bbf9a02e68fbc5e964"

async function verifyBranchNodeOccurredAt(tx: Transaction): Promise<void> {
  const columns = await tx.query<{ readonly table_name: string; readonly data_type: string; readonly is_nullable: string }>(
    `SELECT table_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND column_name = 'occurred_at' AND table_name = ANY($1::text[])`,
    [[...TABLES]],
  )
  for (const table of TABLES) {
    const column = columns.rows.find((row) => row.table_name === table)
    if (column?.data_type !== "timestamp with time zone" || column.is_nullable !== "YES") {
      throw new MigrationVerificationError(BRANCH_NODE_OCCURRED_AT_VERSION, `${table}.occurred_at`)
    }
  }
}

export const BRANCH_NODE_OCCURRED_AT_MIGRATION: Migration = {
  version: BRANCH_NODE_OCCURRED_AT_VERSION,
  name: "branch-node-occurred-at",
  sql: BRANCH_NODE_OCCURRED_AT_SQL,
  checksum: BRANCH_NODE_OCCURRED_AT_CHECKSUM,
  verify: verifyBranchNodeOccurredAt,
  backwardCompatible: true,
}
