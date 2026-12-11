import { runAcrossAllTenants } from "@mirabase/database"

import type { Engine } from "../engine.js"
import { JOB_RUN_RETENTION_SETTING } from "../migrations/core-job-run-retention.js"

/**
 * Retention of background job run history and retrieval traces.
 *
 * `MIRABASE_HISTORY_RETENTION_DAYS` sets the window: an integer from 7 to 3650, 90 when not set. A wrong value stops
 * the worker at startup (`server-runtime.ts` reads it once before the timers start).
 *
 * What is deleted:
 *
 * - `job_runs`: one row per claim of a job (worker, lease, outcome code). A run is deleted once it finished longer ago
 *   than the window. The run a queued or running job still points to (`jobs.lease_token`) stays. The `jobs` row itself
 *   is not touched: other tables point to it and the queue reads it. In every edition.
 * - `recall_traces`: one row per search, context pack and answer (ids, counts, timings, citations; query and answer
 *   text are cleared much earlier by `request-logs/trace-retention.ts`). The feedback on a context pack cascades with
 *   it. A trace an artifact was derived from (`artifacts.source_table = 'recall_traces'`) stays. Only on the developer
 *   API: in the App line a trace is the user's own history and is exported with the account.
 *
 * Both tables have a lifecycle write fence, so rows of a tenant being deleted are left to tenant deletion. Each batch is
 * one transaction, found through an index on the age (core migration `history-retention`), with `SKIP LOCKED` so
 * replicas take different rows. A run is capped; the rest waits for the next timer run. Deleting job runs also needs
 * the trigger exception of core migration `job-run-retention`.
 */
export const HISTORY_RETENTION_ENV = "MIRABASE_HISTORY_RETENTION_DAYS"
export const DEFAULT_HISTORY_RETENTION_DAYS = 90
const MIN_DAYS = 7
const MAX_DAYS = 3650

/** The switch `protect_job_run` reads; spelled once, in the core migration `job-run-retention`. */
export { JOB_RUN_RETENTION_SETTING }

const RETENTION_BATCH = 2_000
const RETENTION_MAX_BATCHES = 100

export function historyRetentionDays(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[HISTORY_RETENTION_ENV]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_HISTORY_RETENTION_DAYS
  const days = /^\d{1,4}$/u.test(raw) ? Number(raw) : Number.NaN
  if (!(days >= MIN_DAYS && days <= MAX_DAYS)) {
    throw new Error(`${HISTORY_RETENTION_ENV} must be an integer between ${String(MIN_DAYS)} and ${String(MAX_DAYS)}`)
  }
  return days
}

interface SweepInput {
  readonly signal?: AbortSignal
  readonly retentionDays?: number
  readonly batchSize?: number
}

async function inBatches(
  input: SweepInput,
  name: string,
  engine: Pick<Engine, "db">,
  sql: string,
  setup: string | undefined,
  days: number,
): Promise<number> {
  const batchSize = input.batchSize ?? RETENTION_BATCH
  let deleted = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const removed = await runAcrossAllTenants(name, () =>
      engine.db.transaction(async (tx) => {
        if (setup !== undefined) await tx.query(setup)
        return (await tx.query<{ readonly id: string }>(sql, [days, batchSize])).rows.length
      }))
    deleted += removed
    if (removed < batchSize) break
  }
  return deleted
}

/** Deletes finished job runs older than the window, across tenants. Returns the number of rows deleted. */
export async function sweepExpiredJobRuns(engine: Pick<Engine, "db" | "env">, input: SweepInput = {}): Promise<number> {
  const days = input.retentionDays ?? historyRetentionDays(engine.env)
  return inBatches(input, "job-run-retention", engine, `
    WITH expired AS (
      SELECT run.id FROM job_runs AS run
        JOIN jobs AS job ON job.id = run.job_id
       WHERE run.finished_at IS NOT NULL AND run.finished_at < now() - make_interval(days => $1)
         AND (job.lease_token IS DISTINCT FROM run.id OR job.status NOT IN ('queued', 'running', 'not_configured'))
         AND NOT EXISTS (
           SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = job.tenant AND state.state <> 'active'
         )
       ORDER BY run.finished_at
       LIMIT $2
       FOR UPDATE OF run SKIP LOCKED
    )
    DELETE FROM job_runs AS run USING expired WHERE run.id = expired.id
    RETURNING run.id`, `SET LOCAL ${JOB_RUN_RETENTION_SETTING} = 'on'`, days)
}

/**
 * Deletes retrieval traces older than the window, across tenants, with the context-pack feedback that cascades from
 * them. Does nothing without the developer API (`engine.changeFeed.enabled`). Returns the number of traces deleted.
 */
export async function sweepExpiredRecallTraces(
  engine: Pick<Engine, "db" | "env" | "changeFeed">,
  input: SweepInput = {},
): Promise<number> {
  if (!engine.changeFeed.enabled) return 0
  const days = input.retentionDays ?? historyRetentionDays(engine.env)
  return inBatches(input, "recall-trace-retention", engine, `
    WITH expired AS (
      SELECT trace.id FROM recall_traces AS trace
       WHERE trace.created_at < now() - make_interval(days => $1)
         AND NOT EXISTS (
           SELECT 1 FROM artifacts AS artifact WHERE artifact.source_table = 'recall_traces' AND artifact.source_id = trace.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = trace.tenant AND state.state <> 'active'
         )
       ORDER BY trace.created_at
       LIMIT $2
       FOR UPDATE OF trace SKIP LOCKED
    )
    DELETE FROM recall_traces AS trace USING expired WHERE trace.id = expired.id
    RETURNING trace.id`, undefined, days)
}
