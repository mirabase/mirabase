/**
 * Core migration `fact-lifecycle-columns`: who owns a fact and where
 * it is in its life, as columns of `facts`, instead of parts of strings.
 *
 * - `facts.entry_id`: the Entry a distilled fact came from. Set only for ids `distill:<entryId>:<extractionId>`, so it is
 *   exactly `split_part(id, ':', 2)` of those ids and nothing else: readers that move to it change no result.
 * - `facts.lifecycle`: `open` or `closed` (`review_state` says closed by supersession; `status` keeps its meaning).
 * - `facts.closed_from`: the `status` a superseded fact had, when known.
 * - `facts.superseded_by_kind` / `facts.superseded_by_ref`: what replaced it, out of
 *   `review_state = 'superseded[-candidate]:<ref>'`: `entry` (an Entry id), `dream` (a dreaming run), `edit` (the fact
 *   an edit wrote), `deleted` (the legacy `superseded:deleted`, no ref).
 *
 * The one derivation from the old columns is `memory-model/fact-lifecycle.ts` (SQL and TS, pinned equal by its test):
 * the writers dual-write through it, and the operator backfill (`ops/column-backfill-cli.ts facts`) fills old rows in
 * batches and puts right the rows an older engine changed. `review_state` keeps being written as before; narrowing it to the review verdict is a
 * later phase.
 *
 * `facts_entry_ix` is built concurrently outside a transaction (`index` step); it serves `entry_id = $n` lookups that
 * replace `split_part(f.id, ':', 2) = $n`.
 *
 * Backward compatible, so a rolling upgrade can run it: five nullable columns without default or constraint, and one
 * index built concurrently whose condition compares a column with NULL. An older engine neither reads nor writes them;
 * rows it writes are found by that backfill (`lifecycle IS NULL`, or a mismatch with the derivation); there is no
 * automatic re-derive job, so run it once after a rolling upgrade.
 *
 * Renumbering: as in `core-capture-size-columns.ts`.
 */
import { CAPTURE_SIZE_COLUMNS_VERSION } from "./core-capture-size-columns.js"
import type { Transaction } from "../db/db-contract.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const FACT_LIFECYCLE_COLUMNS_VERSION = CAPTURE_SIZE_COLUMNS_VERSION + 1

export const FACT_ENTRY_INDEX = "facts_entry_ix"

const SCHEMA = `
ALTER TABLE facts ADD COLUMN entry_id TEXT;
ALTER TABLE facts ADD COLUMN lifecycle TEXT;
ALTER TABLE facts ADD COLUMN closed_from TEXT;
ALTER TABLE facts ADD COLUMN superseded_by_kind TEXT;
ALTER TABLE facts ADD COLUMN superseded_by_ref TEXT;
`

const ENTRY_INDEX = `
CREATE INDEX ${FACT_ENTRY_INDEX} ON facts (tenant, entry_id) WHERE entry_id IS NOT NULL;
`

export const FACT_LIFECYCLE_COLUMNS_SQL = SCHEMA + ENTRY_INDEX

/** For the test drills of `testing/rollback-track-migrations.ts` only. Never run against a database that serves. */
export const FACT_LIFECYCLE_COLUMNS_ROLLBACK_SQL = `
DROP INDEX IF EXISTS ${FACT_ENTRY_INDEX};
ALTER TABLE IF EXISTS facts DROP COLUMN IF EXISTS superseded_by_ref;
ALTER TABLE IF EXISTS facts DROP COLUMN IF EXISTS superseded_by_kind;
ALTER TABLE IF EXISTS facts DROP COLUMN IF EXISTS closed_from;
ALTER TABLE IF EXISTS facts DROP COLUMN IF EXISTS lifecycle;
ALTER TABLE IF EXISTS facts DROP COLUMN IF EXISTS entry_id;
`

// Frozen by core-fact-lifecycle-columns.test.ts.
export const FACT_LIFECYCLE_COLUMNS_CHECKSUM = "05d1e7f9030e2e7673c9872ae8569f14bc0ff2994214028c2cada8579f931b55"

async function verifyFactLifecycleColumns(tx: Transaction): Promise<void> {
  const row = (await tx.query<{ readonly columns: number; readonly indexes: number }>(`
    SELECT
      (SELECT count(*)::int FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'facts' AND is_nullable = 'YES' AND data_type = 'text'
          AND column_name = ANY($1::text[])) AS columns,
      (SELECT count(*)::int FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = $2 AND i.indisvalid AND i.indisready) AS indexes
  `, [["entry_id", "lifecycle", "closed_from", "superseded_by_kind", "superseded_by_ref"], FACT_ENTRY_INDEX])).rows[0]
  if (row?.columns !== 5 || row.indexes !== 1) {
    throw new MigrationVerificationError(FACT_LIFECYCLE_COLUMNS_VERSION, "fact-lifecycle-columns")
  }
}

export const FACT_LIFECYCLE_COLUMNS_MIGRATION: Migration = {
  version: FACT_LIFECYCLE_COLUMNS_VERSION,
  name: "fact-lifecycle-columns",
  sql: FACT_LIFECYCLE_COLUMNS_SQL,
  checksum: FACT_LIFECYCLE_COLUMNS_CHECKSUM,
  steps: [
    { kind: "transaction", sql: SCHEMA },
    { kind: "index", name: FACT_ENTRY_INDEX, sql: ENTRY_INDEX.replace("CREATE INDEX ", "CREATE INDEX CONCURRENTLY ") },
  ],
  verify: verifyFactLifecycleColumns,
  backwardCompatible: true,
}
