import { runInTenantScope } from "@mirabase/database"

import { noteUnrecordedChange } from "../change-feed/feed.js"
import type { Db } from "../db/db.js"
import { isTenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import { log } from "../observability/logger.js"
import { errorCodeSql } from "../processing-contracts/error-code.js"
import { INTERRUPTED_FAILURE_CODES } from "../processing-contracts/index-failure.js"
import { MAX_JOB_ATTEMPTS } from "./fencing.js"
import { MAIN_CHAIN_STAGES, STAGE_ENTRY_STATUS, type MainChainStage } from "./main-chain.js"
import { signalJobReadyOnce } from "./wakeup.js"

const MINUTE = 60
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Delay before the nth automatic retry of a version whose processing gave up for a reason that is not the content's
 * (index = retries so far). About six days in all; after the last one the version stays `failed` until somebody
 * reprocesses it. The bound is for content that kills the worker each time: that looks like an interruption too.
 */
export const PROCESSING_RETRY_DELAYS_SECONDS = [5 * MINUTE, 15 * MINUTE, HOUR, 4 * HOUR, 12 * HOUR, DAY, DAY, DAY, DAY, DAY] as const

type DueJob = { readonly id: string; readonly tenant: string; readonly entry_id: string; readonly version_id: string; readonly stage: MainChainStage }

/**
 * Starts the latest version of an entry again at the step that gave up (`INTERRUPTED_FAILURE_CODES`), one attempt per
 * round. The write was confirmed and nobody may be watching it, so a passing outage must not need a person. A version
 * that is not the latest any more is left alone, and so is any failure that would end the same way again.
 *
 * Call inside `runAcrossAllTenants`. Returns how many were requeued.
 */
export async function retryInterruptedProcessing(db: Db, limit: number): Promise<number> {
  // `jobs_attention_ix` (partial index on failed jobs and dead letters): scans pending failures only, not history. The
  // jobs of a tenant being deleted can never be requeued; they would stay the oldest and fill the limit in every sweep.
  const due = await db.query<DueJob>(
    `SELECT j.id, j.tenant, j.entry_id, j.version_id, j.stage
       FROM jobs j
       JOIN entries e ON e.id = j.entry_id AND e.latest_version_id = j.version_id AND e.deleted = FALSE
       JOIN versions v ON v.id = j.version_id AND v.status = 'failed' AND ${errorCodeSql("v.error")} = ANY($2::text[])
      WHERE (j.status = 'failed' OR (j.status = 'dead' AND j.dead_reason IS NOT NULL)) AND j.stage = ANY($1::text[])
        AND j.updated_at <= now() - make_interval(secs => ($3::int[])[j.retry_rounds + 1])
        AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state lifecycle WHERE lifecycle.tenant = j.tenant AND lifecycle.state <> 'active')
      ORDER BY j.updated_at, j.id LIMIT $4`,
    [[...MAIN_CHAIN_STAGES], [...INTERRUPTED_FAILURE_CODES], [...PROCESSING_RETRY_DELAYS_SECONDS], limit],
  )
  let retried = 0
  for (const job of due.rows) {
    try {
      if (!await runInTenantScope(job.tenant, () => requeue(db, job))) continue
      retried += 1
      log.info("queue.processing_retried", { tenant: job.tenant, entry_id: job.entry_id, version_id: job.version_id, job_id: job.id, stage: job.stage })
    } catch (error) {
      // One job must not keep the others from being retried; a tenant being deleted rejects the write.
      if (!isTenantLifecycleWriteRejected(error)) log.error("queue.processing_retry_failed", { tenant: job.tenant, job_id: job.id }, error)
    }
  }
  return retried
}

async function requeue(db: Db, job: DueJob): Promise<boolean> {
  return db.transaction(async (tx) => {
    // The entry lock is the one writes, deletes and the manual reprocess take. These rows are not
    // waited for, so the order cannot deadlock with a worker (job first); a busy row is left to the next sweep. Only the
    // row of the Space's change number is waited for, last, after the callback: the order of every write to the feed
    // (`change-feed/feed.ts`), which takes no lock after it.
    const entry = await tx.query(
      `SELECT 1 FROM entries WHERE id = $1 AND latest_version_id = $2 AND deleted = FALSE FOR NO KEY UPDATE SKIP LOCKED`,
      [job.entry_id, job.version_id],
    )
    if (entry.rows.length === 0) return false
    const locked = await tx.query(
      `SELECT 1 FROM jobs WHERE id = $1 AND status IN ('failed', 'dead') FOR UPDATE SKIP LOCKED`,
      [job.id],
    )
    if (locked.rows.length === 0) return false
    // `error` stays until the version is published, as for a manual reprocess (`entries/entry-retry.ts`).
    const version = await tx.query(
      `UPDATE versions SET status = $2, updated_at = now()
        WHERE id = $1 AND status = 'failed' AND ${errorCodeSql("error")} = ANY($4::text[])
          AND NOT EXISTS (SELECT 1 FROM jobs other WHERE other.version_id = $1 AND other.stage = ANY($3::text[])
                            AND other.status IN ('queued', 'running', 'not_configured'))
        RETURNING id`,
      [job.version_id, STAGE_ENTRY_STATUS[job.stage], [...MAIN_CHAIN_STAGES], [...INTERRUPTED_FAILURE_CODES]],
    )
    if (version.rows.length === 0) return false
    // One attempt per round: the delay between rounds is the backoff.
    await tx.query(
      `UPDATE jobs SET status = 'queued', dead_reason = NULL, attempts = $2, retry_rounds = retry_rounds + 1, run_after = now(), updated_at = now()
        WHERE id = $1`,
      [job.id, MAX_JOB_ATTEMPTS - 1],
    )
    await signalJobReadyOnce(tx)
    noteUnrecordedChange(tx, job.entry_id)
    return true
  })
}
