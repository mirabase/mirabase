/**
 * Core migration `processing-retention` (`PROCESSING_RETENTION_VERSION`): indexes on the foreign keys that point at
 * processing runs, artifacts and jobs, for the sweep that deletes old rows of those tables
 * (`lifecycle/processing-record-retention.ts`).
 *
 * PostgreSQL checks each foreign key that points at a deleted row with one lookup by the referencing column. Without
 * an index that lookup reads the whole referencing table, once per deleted row. The keys that already lead an index
 * (`artifact_derivations.input_artifact_id` and `output_artifact_id`, `artifact_invalidations.artifact_id`,
 * `processing_dependencies.consumer_run_id`, `job_runs.job_id`, `reprocess_jobs.job_id`) are not repeated here.
 *
 * Backward compatible, so a rolling upgrade can run it: indexes on plain columns of existing tables, built concurrently
 * outside a transaction; the partial ones compare a column with NULL. Nothing is narrowed, and an older engine neither
 * reads them by name nor deletes these rows by age. No function or trigger changes: the sweep uses the exception the
 * immutability triggers already have.
 *
 * The number: versions of a track are consecutive, so a branch that merges first takes the lower number. Moving this
 * one means its place in `open-registry.ts`, the version it is counted from below, the pins in
 * `core-baseline.test.ts` and the changelog entry. The checksum covers the SQL alone and does not change.
 */
import type { Transaction } from "../db/db-contract.js"
import { PRINCIPAL_REMOVED_VERSION } from "./core-principal-removed.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const PROCESSING_RETENTION_VERSION = PRINCIPAL_REMOVED_VERSION + 1

const INDEXES = [
  ["artifacts_run_ix", "artifacts (created_by_run_id)"],
  ["artifact_derivations_run_ix", "artifact_derivations (run_id)"],
  ["artifact_invalidations_run_ix", "artifact_invalidations (invalidated_by_run_id) WHERE invalidated_by_run_id IS NOT NULL"],
  ["processing_cache_run_ix", "processing_cache (run_id)"],
  ["processing_cache_artifact_ix", "processing_cache (artifact_id)"],
  ["processing_dependencies_artifact_ix", "processing_dependencies (artifact_id)"],
  ["upload_ledger_job_ix", "upload_ledger (job_id) WHERE job_id IS NOT NULL"],
  ["memory_candidates_confirmed_job_ix", "memory_candidates (confirmed_job_id) WHERE confirmed_job_id IS NOT NULL"],
] as const

export const PROCESSING_RETENTION_INDEXES: readonly string[] = INDEXES.map(([name]) => name)

export const PROCESSING_RETENTION_SQL = `\n${INDEXES.map(([name, on]) => `CREATE INDEX ${name} ON ${on};`).join("\n")}\n`

/** Undoes this migration, for test drills. Never run against a database that serves. */
export const PROCESSING_RETENTION_ROLLBACK_SQL = `\n${INDEXES.map(([name]) => `DROP INDEX IF EXISTS ${name};`).join("\n")}\n`

// Frozen by core-processing-retention.test.ts.
export const PROCESSING_RETENTION_CHECKSUM = "9f84a97555d82cc5320f95a84cdcee3099bc0e5a96d7f3682f9a35b95276a9b8"

async function verifyProcessingRetention(tx: Transaction): Promise<void> {
  const row = (await tx.query<{ readonly indexes: number }>(`
    SELECT count(*)::int AS indexes FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ANY($1::text[])
       AND i.indisvalid AND i.indisready
  `, [[...PROCESSING_RETENTION_INDEXES]])).rows[0]
  if (row?.indexes !== PROCESSING_RETENTION_INDEXES.length) {
    throw new MigrationVerificationError(PROCESSING_RETENTION_VERSION, "processing-retention")
  }
}

export const PROCESSING_RETENTION_MIGRATION: Migration = {
  version: PROCESSING_RETENTION_VERSION,
  name: "processing-retention",
  sql: PROCESSING_RETENTION_SQL,
  checksum: PROCESSING_RETENTION_CHECKSUM,
  steps: INDEXES.map(([name, on]) => ({ kind: "index", name, sql: `CREATE INDEX CONCURRENTLY ${name} ON ${on};` })),
  verify: verifyProcessingRetention,
  backwardCompatible: true,
}
