/**
 * Core migration `capture-size-columns`: the size and media type of an
 * original as columns of `captures`, instead of keys of the `meta` JSON.
 *
 * - `captures.size_bytes`: bytes of the original, NULL when unknown.
 * - `captures.media_type`: its media type, NULL when unknown.
 *
 * On `captures`, not `versions`: every reader already joins the capture, there are four writers, and `versions` has the
 * metadata immutability trigger. Every writer fills both in the statement that writes `meta`, by the rule the readers
 * apply to `meta` (`entries/original-size.ts`); every reader takes the column and falls back to `meta`. No data is
 * written here: the compatibility check counts a backfill as incompatible, so old rows are filled online by the operator
 * command `ops/column-backfill-cli.ts captures`, in batches, which can be stopped and run again (or not at all: the
 * readers fall back).
 *
 * Backward compatible, so a rolling upgrade can run it: two nullable columns without default or constraint. An older
 * engine neither reads nor writes them; the rows it writes during a rollout keep `meta`, which the readers fall back to.
 * Nothing narrows anything.
 *
 * The number: versions of a track are consecutive, so a branch that merges first takes the lower number. Renumbering
 * touches `CAPTURE_SIZE_COLUMNS_VERSION`, the pins in `core-baseline.test.ts`, `ledger-adoption.test.ts` and
 * `core-capture-size-columns.test.ts`, the order in `open-registry.ts` and `testing/rollback-track-migrations.ts`, and
 * the changelog entry. The checksum covers the SQL alone and does not change.
 */
import { PATH_NODE_ENTRY_SPACE_VERSION } from "./core-path-node-entry-space.js"
import type { Transaction } from "../db/db-contract.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const CAPTURE_SIZE_COLUMNS_VERSION = PATH_NODE_ENTRY_SPACE_VERSION + 1

export const CAPTURE_SIZE_COLUMNS_SQL = `
ALTER TABLE captures ADD COLUMN size_bytes BIGINT;
ALTER TABLE captures ADD COLUMN media_type TEXT;
`

/** For the test drills of `testing/rollback-track-migrations.ts` only. Never run against a database that serves. */
export const CAPTURE_SIZE_COLUMNS_ROLLBACK_SQL = `
ALTER TABLE IF EXISTS captures DROP COLUMN IF EXISTS media_type;
ALTER TABLE IF EXISTS captures DROP COLUMN IF EXISTS size_bytes;
`

// Frozen by core-capture-size-columns.test.ts.
export const CAPTURE_SIZE_COLUMNS_CHECKSUM = "61711300d784e57d0b2772bfc62ba79ac52d454be674f02dd0b99a7bfa0fe6f6"

async function verifyCaptureSizeColumns(tx: Transaction): Promise<void> {
  const row = (await tx.query<{ readonly columns: number }>(`
    SELECT count(*)::int AS columns FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'captures' AND is_nullable = 'YES'
       AND ((column_name = 'size_bytes' AND data_type = 'bigint') OR (column_name = 'media_type' AND data_type = 'text'))
  `)).rows[0]
  if (row?.columns !== 2) throw new MigrationVerificationError(CAPTURE_SIZE_COLUMNS_VERSION, "capture-size-columns")
}

export const CAPTURE_SIZE_COLUMNS_MIGRATION: Migration = {
  version: CAPTURE_SIZE_COLUMNS_VERSION,
  name: "capture-size-columns",
  sql: CAPTURE_SIZE_COLUMNS_SQL,
  checksum: CAPTURE_SIZE_COLUMNS_CHECKSUM,
  steps: [{ kind: "transaction", sql: CAPTURE_SIZE_COLUMNS_SQL }],
  verify: verifyCaptureSizeColumns,
  backwardCompatible: true,
}
