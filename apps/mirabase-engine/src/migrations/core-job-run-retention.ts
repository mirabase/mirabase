/**
 * Core migration `job-run-retention` (`JOB_RUN_RETENTION_VERSION`): lets the history retention sweep delete old job
 * runs. Comes right after `history-retention` (`core-history-retention.ts`), which builds the index the sweep reads.
 *
 * `protect_job_run` keeps job run history immutable. It gains one exception besides tenant teardown: the retention
 * sweep (`lifecycle/history-retention.ts`) sets `mirabase.job_run_retention` to `on` for its own transaction, and then
 * a finished run older than one day may be deleted. The floor of one day is a second guard: no setting of the window
 * can reach a run that recent. The body is otherwise the baseline's (last rewritten by 0051).
 *
 * Not backward compatible: it rewrites a trigger function, and the static check (`backward-compatibility.ts`) allows no
 * function, so the upgrade that carries this migration takes the downtime path, like core/3. An older engine would in
 * fact keep working on the new function (it never sets the switch, and without it the function behaves as before);
 * that is an argument for the reviewer, not something the check can verify. It is a migration of its own so that the
 * compatible `history-retention` before it does not inherit the flag: a release can carry that one alone and roll,
 * leaving this one to a release that stops the engine anyway. Without it the job run sweep finds nothing it may delete
 * and fails each run (`job_runs.retention_failed`, logged; the other retention steps still run).
 *
 * The number is `history-retention`'s plus one; see the note there on what moves when it changes.
 */
import type { Transaction } from "../db/db-contract.js"
import { HISTORY_RETENTION_VERSION } from "./core-history-retention.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const JOB_RUN_RETENTION_VERSION = HISTORY_RETENTION_VERSION + 1

/** The setting the retention sweep sets with `SET LOCAL` before deleting job runs. */
export const JOB_RUN_RETENTION_SETTING = "mirabase.job_run_retention"

/** The trigger function, with or without the retention exception. The rest is the baseline body. */
function protectJobRunSql(retention: boolean): string {
  const exception = retention
    ? `
    IF current_setting('${JOB_RUN_RETENTION_SETTING}', true) = 'on'
       AND OLD.status <> 'running' AND OLD.finished_at < now() - interval '1 day' THEN
      RETURN OLD;
    END IF;`
    : ""
  return `CREATE OR REPLACE FUNCTION protect_job_run() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  row_tenant TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT tenant INTO row_tenant FROM jobs WHERE id = OLD.job_id;
    IF current_setting('mirabase.tenant_teardown', true) = row_tenant
       AND current_setting('mirabase.tenant', true) = row_tenant THEN
      RETURN OLD;
    END IF;${exception}
    RAISE EXCEPTION 'job run history is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.status <> 'running' THEN
    RAISE EXCEPTION 'terminal job run is immutable' USING ERRCODE = '55000';
  END IF;
  IF ROW(NEW.id, NEW.job_id, NEW.attempt, NEW.lease_token, NEW.worker_id, NEW.started_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.job_id, OLD.attempt, OLD.lease_token, OLD.worker_id, OLD.started_at) THEN
    RAISE EXCEPTION 'job run identity is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.heartbeat_at < OLD.heartbeat_at OR NEW.lease_expires_at < OLD.lease_expires_at THEN
    RAISE EXCEPTION 'job run lease time cannot move backwards' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;`
}

export const JOB_RUN_RETENTION_SQL = `
${protectJobRunSql(true)}
`

/**
 * Undoes this migration, for the test drills that take a database back to the moment of the ledger split
 * (`testing/rollback-track-migrations.ts`). Never run against a database that serves.
 */
export const JOB_RUN_RETENTION_ROLLBACK_SQL = `
${protectJobRunSql(false)}
`

// Frozen by core-job-run-retention.test.ts.
export const JOB_RUN_RETENTION_CHECKSUM = "d4c128e1200b4d8217f10a63995f724bbfdece37ac31c72a5c8b143fabee7195"

async function verifyJobRunRetention(tx: Transaction): Promise<void> {
  const row = (await tx.query<{ readonly has_exception: boolean }>(`
    SELECT EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace
      AND p.proname = 'protect_job_run' AND strpos(p.prosrc, $1) > 0) AS has_exception
  `, [JOB_RUN_RETENTION_SETTING])).rows[0]
  if (row?.has_exception !== true) {
    throw new MigrationVerificationError(JOB_RUN_RETENTION_VERSION, "job-run-retention")
  }
}

export const JOB_RUN_RETENTION_MIGRATION: Migration = {
  version: JOB_RUN_RETENTION_VERSION,
  name: "job-run-retention",
  sql: JOB_RUN_RETENTION_SQL,
  checksum: JOB_RUN_RETENTION_CHECKSUM,
  verify: verifyJobRunRetention,
}
