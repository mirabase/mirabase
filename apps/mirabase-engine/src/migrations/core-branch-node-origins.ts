/**
 * Core migration `branch-node-origins` (`BRANCH_NODE_ORIGINS_VERSION`): a branch file remembers which main-line Entries
 * its content came from, so a permanent deletion on main finds it after it was moved.
 *
 * `branch_nodes.base_entry_id` is the Entry at the row's own path, which is what merge compares with. A move writes the
 * file under another path, with the base of that path; once the file was also edited, neither the base nor the bytes led
 * back to the Entry it came from, and its content outlived the permanent deletion of that Entry until the branch was
 * deleted.
 *
 * - `branch_nodes.origin_entry_ids`: the Entries a move brought the content from, NULL when none did (the
 *   content is then that of the base). Only `branches/erase.ts` acts on it.
 * - `branch_checkpoint_nodes.origin_entry_ids`: the same for the rows a checkpoint holds, so a restore brings it back.
 * - A partial GIN index on each, for the lookup by Entry. Rows without origins are not in it.
 *
 * Existing rows are not filled in: for a file already moved and edited nothing says where it came from.
 *
 * Backward compatible, so a rolling upgrade can run it: nullable columns without default or constraint, and indexes
 * built concurrently. An older engine during the rollout moves files, copies checkpoints and erases without the column,
 * so a deletion it handles, or of a file it moved, reaches as far as before this migration.
 *
 * The number: versions of a track are consecutive, so a branch that merges first takes the lower number. Moving this
 * one means its place in `open-registry.ts`, the version it is counted from below, the pins in `core-baseline.test.ts`
 * and the changelog entry. The checksum covers the SQL alone and does not change.
 */
import type { Transaction } from "../db/db-contract.js"
import { PROCESSING_RETENTION_VERSION } from "./core-processing-retention.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const BRANCH_NODE_ORIGINS_VERSION = PROCESSING_RETENTION_VERSION + 1

const TABLES = ["branch_nodes", "branch_checkpoint_nodes"] as const

const COLUMNS = `\n${TABLES.map((table) => `ALTER TABLE ${table} ADD COLUMN origin_entry_ids TEXT[];`).join("\n")}\n`

const INDEXES = TABLES.map((table) => ({
  name: `${table}_origins_ix`,
  sql: `\nCREATE INDEX ${table}_origins_ix ON ${table} USING gin (origin_entry_ids) WHERE origin_entry_ids IS NOT NULL;\n`,
}))

export const BRANCH_NODE_ORIGINS_SQL = COLUMNS + INDEXES.map((index) => index.sql).join("")

/** Undoes this migration, for test drills. Never run against a database that serves. */
export const BRANCH_NODE_ORIGINS_ROLLBACK_SQL = TABLES
  .map((table) => `ALTER TABLE IF EXISTS ${table} DROP COLUMN IF EXISTS origin_entry_ids;`)
  .join("\n")

// Frozen by core-branch-node-origins.test.ts.
export const BRANCH_NODE_ORIGINS_CHECKSUM = "f83bd44497748fb7b5220e2fcc1540cf506036c992d5caa99b6d934c9e600031"

async function verifyBranchNodeOrigins(tx: Transaction): Promise<void> {
  const row = (await tx.query<{ readonly columns: number; readonly indexes: number }>(`
    SELECT
      (SELECT count(*)::int FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = ANY($1::text[]) AND column_name = 'origin_entry_ids'
          AND data_type = 'ARRAY' AND udt_name = '_text' AND is_nullable = 'YES') AS columns,
      (SELECT count(*)::int FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ANY($2::text[]) AND i.indisvalid AND i.indisready) AS indexes
  `, [[...TABLES], INDEXES.map((index) => index.name)])).rows[0]
  if (row?.columns !== TABLES.length || row.indexes !== INDEXES.length) {
    throw new MigrationVerificationError(BRANCH_NODE_ORIGINS_VERSION, "branch-node-origins")
  }
}

export const BRANCH_NODE_ORIGINS_MIGRATION: Migration = {
  version: BRANCH_NODE_ORIGINS_VERSION,
  name: "branch-node-origins",
  sql: BRANCH_NODE_ORIGINS_SQL,
  checksum: BRANCH_NODE_ORIGINS_CHECKSUM,
  steps: [
    { kind: "transaction", sql: COLUMNS },
    ...INDEXES.map((index) => ({
      kind: "index" as const, name: index.name, sql: index.sql.replace("CREATE INDEX ", "CREATE INDEX CONCURRENTLY "),
    })),
  ],
  verify: verifyBranchNodeOrigins,
  backwardCompatible: true,
}
