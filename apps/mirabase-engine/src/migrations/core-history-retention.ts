/**
 * Core migration `history-retention` (`HISTORY_RETENTION_VERSION`): the age indexes the history retention sweep reads,
 * and cancelling a tree job through `/v2`. The expand half of the retention work; the trigger change that lets the
 * sweep delete job runs is the next migration, `job-run-retention` (`core-job-run-retention.ts`).
 *
 * (`lifecycle/history-retention.ts`) deletes in batches by age, so each of the two tables gets an index on that age:
 *
 * - `job_runs_finished_ix`: finished runs (`job_runs`, one row per claim of a job) by `finished_at`. A running row has
 *   none and is never a candidate.
 * - `recall_traces_created_ix`: traces by `created_at`. The partial index of migration 0140 holds only rows that still
 *   carry query text, which the query-text sweep empties long before 90 days.
 *
 * Both are built concurrently outside a transaction (`index` steps), as the tables can be large.
 *
 * `tree_jobs.cancel_requested_at`: `POST /v2/jobs/{job_id}/cancel` on a running tree job records the request here, and
 * the executor stops the job before its next chunk (`cloud-api/tree-jobs/runner.ts`). A queued job is finished by the
 * request itself and never needs the column.
 *
 * Backward compatible, so a rolling upgrade can run it: one nullable column without default or constraint and two
 * indexes built concurrently on plain columns (the partial one compares a column with NULL). None of it narrows
 * anything. An older engine never reads the column: while it still runs the executor during a rollout, or after an
 * image rollback, a cancel recorded on a running tree job is not honoured and the job runs to its end, as it did before
 * cancelling existed.
 *
 * The number: versions of a track are consecutive, so a branch that merges first takes the lower number. Here that is
 * `HISTORY_RETENTION_VERSION`, the pins in `core-baseline.test.ts`, `ledger-adoption.test.ts` and
 * `core-history-retention.test.ts`, the order in `open-registry.ts` and `testing/rollback-track-migrations.ts`, and the
 * changelog entry. The checksum covers the SQL alone and does not change. `job-run-retention` always comes right after.
 */
import type { Transaction } from "../db/db-contract.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const HISTORY_RETENTION_VERSION = 6

export const JOB_RUN_RETENTION_INDEX = "job_runs_finished_ix"
export const RECALL_TRACE_RETENTION_INDEX = "recall_traces_created_ix"

const SCHEMA = `
ALTER TABLE tree_jobs ADD COLUMN cancel_requested_at TIMESTAMPTZ;
`

const JOB_RUN_INDEX = `
CREATE INDEX ${JOB_RUN_RETENTION_INDEX} ON job_runs (finished_at) WHERE finished_at IS NOT NULL;
`

const TRACE_INDEX = `
CREATE INDEX ${RECALL_TRACE_RETENTION_INDEX} ON recall_traces (created_at);
`

export const HISTORY_RETENTION_SQL = SCHEMA + JOB_RUN_INDEX + TRACE_INDEX

/**
 * Undoes this migration's schema changes, for the test drills that take a database back to the moment of the ledger
 * split (`testing/rollback-track-migrations.ts`). Never run against a database that serves.
 */
export const HISTORY_RETENTION_ROLLBACK_SQL = `
DROP INDEX IF EXISTS ${RECALL_TRACE_RETENTION_INDEX};
DROP INDEX IF EXISTS ${JOB_RUN_RETENTION_INDEX};
ALTER TABLE IF EXISTS tree_jobs DROP COLUMN IF EXISTS cancel_requested_at;
`

// Frozen by core-history-retention.test.ts.
export const HISTORY_RETENTION_CHECKSUM = "7c1c996d14101eaeac7560564c910aa3d5d66095f4f13d64e675d224d166ac34"

async function verifyHistoryRetention(tx: Transaction): Promise<void> {
  const row = (await tx.query<{ readonly has_column: boolean; readonly indexes: number }>(`
    SELECT
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
        AND table_name = 'tree_jobs' AND column_name = 'cancel_requested_at' AND is_nullable = 'YES') AS has_column,
      (SELECT count(*)::int FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ANY($1::text[])
          AND i.indisvalid AND i.indisready) AS indexes
  `, [[JOB_RUN_RETENTION_INDEX, RECALL_TRACE_RETENTION_INDEX]])).rows[0]
  if (row?.has_column !== true || row.indexes !== 2) {
    throw new MigrationVerificationError(HISTORY_RETENTION_VERSION, "history-retention")
  }
}

export const HISTORY_RETENTION_MIGRATION: Migration = {
  version: HISTORY_RETENTION_VERSION,
  name: "history-retention",
  sql: HISTORY_RETENTION_SQL,
  checksum: HISTORY_RETENTION_CHECKSUM,
  steps: [
    { kind: "transaction", sql: SCHEMA },
    { kind: "index", name: JOB_RUN_RETENTION_INDEX, sql: JOB_RUN_INDEX.replace("CREATE INDEX ", "CREATE INDEX CONCURRENTLY ") },
    { kind: "index", name: RECALL_TRACE_RETENTION_INDEX, sql: TRACE_INDEX.replace("CREATE INDEX ", "CREATE INDEX CONCURRENTLY ") },
  ],
  verify: verifyHistoryRetention,
  backwardCompatible: true,
}
