/**
 * Core migration `error-code-columns`: the machine code of a failure,
 * and why a job is parked, as columns, instead of a `<code>:` prefix of the error text.
 *
 * - `jobs.error_code`, `versions.error_code`: the code at the head of `error` (`processing-contracts/error-code.ts`).
 * - `jobs.park_reason`: `balance` exactly when the error text has the balance-parked prefix, which is what
 *   `parkForBalance` (`jobs/transitions.ts`) writes. In this phase billing still wakes parked jobs by the prefix, through
 *   the one function `balanceParkedSql`; it moves to the column when the readers do (phase 2), once no engine from
 *   before this migration runs.
 *
 * Writers fill them in the statement that writes `error`; readers go through `errorCodeOf`, which falls back to the
 * prefix. The error text keeps its prefix until a later phase. `versions` has a metadata immutability trigger, which
 * guards other columns only.
 *
 * Backward compatible, so a rolling upgrade can run it: three nullable columns without default or constraint. An older
 * engine writes `error` alone, which the readers and the wake condition still understand.
 *
 * Renumbering: as in `core-capture-size-columns.ts`.
 */
import { FACT_LIFECYCLE_COLUMNS_VERSION } from "./core-fact-lifecycle-columns.js"
import type { Transaction } from "../db/db-contract.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const ERROR_CODE_COLUMNS_VERSION = FACT_LIFECYCLE_COLUMNS_VERSION + 1

export const ERROR_CODE_COLUMNS_SQL = `
ALTER TABLE jobs ADD COLUMN error_code TEXT;
ALTER TABLE jobs ADD COLUMN park_reason TEXT;
ALTER TABLE versions ADD COLUMN error_code TEXT;
`

/** For the test drills of `testing/rollback-track-migrations.ts` only. Never run against a database that serves. */
export const ERROR_CODE_COLUMNS_ROLLBACK_SQL = `
ALTER TABLE IF EXISTS versions DROP COLUMN IF EXISTS error_code;
ALTER TABLE IF EXISTS jobs DROP COLUMN IF EXISTS park_reason;
ALTER TABLE IF EXISTS jobs DROP COLUMN IF EXISTS error_code;
`

// Frozen by core-error-code-columns.test.ts.
export const ERROR_CODE_COLUMNS_CHECKSUM = "58dc28e3b06fa1ddd261e2e106f5e765bf9507a5943a8829658b4ea1cae5c1ef"

async function verifyErrorCodeColumns(tx: Transaction): Promise<void> {
  const row = (await tx.query<{ readonly columns: number }>(`
    SELECT count(*)::int AS columns FROM information_schema.columns
     WHERE table_schema = current_schema() AND is_nullable = 'YES' AND data_type = 'text'
       AND ((table_name = 'jobs' AND column_name IN ('error_code', 'park_reason'))
         OR (table_name = 'versions' AND column_name = 'error_code'))
  `)).rows[0]
  if (row?.columns !== 3) throw new MigrationVerificationError(ERROR_CODE_COLUMNS_VERSION, "error-code-columns")
}

export const ERROR_CODE_COLUMNS_MIGRATION: Migration = {
  version: ERROR_CODE_COLUMNS_VERSION,
  name: "error-code-columns",
  sql: ERROR_CODE_COLUMNS_SQL,
  checksum: ERROR_CODE_COLUMNS_CHECKSUM,
  steps: [{ kind: "transaction", sql: ERROR_CODE_COLUMNS_SQL }],
  verify: verifyErrorCodeColumns,
  backwardCompatible: true,
}
