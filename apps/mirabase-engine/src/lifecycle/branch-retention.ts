import { runAcrossAllTenants } from "@mirabase/database"

import { reclaimReleasedBlob } from "../branches/blobs.js"
import { reclaimBranch } from "../branches/erase.js"
import { resolveDeveloperLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import type { CaptureOriginRow } from "../entries/capture-origin.js"
import { log } from "../observability/logger.js"

const SWEEP_BATCH = 200
const SWEEP_MAX_BATCHES = 50

/**
 * How long one run may spend on rows it cannot delete. Rows that are refused cost next to nothing, so many of them never
 * keep the run from the rows behind; while the store is down each one costs a request timeout, and the run stops here
 * instead of holding up the retention steps after it.
 */
const SWEEP_FAILING_MS = 5 * 60_000

/**
 * Deletes one row at a time and goes on after a failure. A failed row is left out of the run's later batches (`failed`),
 * so a run meets it once; the row stays, and the next run tries it again. `report` logs a run's failures as one line.
 */
class RowByRow {
  readonly failed: string[] = []
  private firstError: unknown
  private failingMs = 0

  /** Whether the row was deleted. */
  async attempt(id: string, remove: () => Promise<void>): Promise<boolean> {
    const started = performance.now()
    try {
      await remove()
      return true
    } catch (error) {
      if (this.failed.length === 0) this.firstError = error
      this.failed.push(id)
      this.failingMs += performance.now() - started
      return false
    }
  }

  get exhausted(): boolean {
    return this.failingMs >= SWEEP_FAILING_MS
  }

  report(event: string): void {
    if (this.failed.length > 0) log.error(event, { failed: this.failed.length, first_id: this.failed[0] }, this.firstError)
  }
}

type ReleasedBlob = CaptureOriginRow & { readonly tenant: string; readonly id: string }

/**
 * Two-phase branch reclaim: a branch expires after 30 days without writes by default and becomes `abandoned`, then is
 * reclaimed 7 days later. `merged` branches follow the same retention.
 *
 * Tenants that are not `active` are skipped: these tables have a lifecycle fence and touching them would roll back the
 * whole batch. Entering the terminal state is one statement with `SKIP LOCKED`; a branch whose write lock is
 * unavailable waits for the next run.
 */
export async function sweepExpiredBranches(
  engine: Engine,
  input: { readonly signal?: AbortSignal } = {},
): Promise<{ readonly abandoned: number; readonly reclaimed: number; readonly released: number }> {
  if (!engine.changeFeed.enabled) return { abandoned: 0, reclaimed: 0, released: 0 }
  const { db } = engine
  const stopped = (): boolean => input.signal?.aborted === true
  let abandoned = 0
  for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch += 1) {
    if (stopped()) break
    const closed = await runAcrossAllTenants("retention-sweep", () => db.transaction(async (tx) => {
      const rows = await tx.query(
        `WITH expired AS (
           SELECT branch.tenant, branch.id FROM branches AS branch
            WHERE branch.state = 'active' AND branch.expires_at <= now()
              AND NOT EXISTS (
                SELECT 1 FROM tenant_lifecycle_state AS state
                 WHERE state.tenant = branch.tenant AND state.state <> 'active'
              )
            ORDER BY branch.expires_at LIMIT $1
            FOR UPDATE OF branch SKIP LOCKED
         )
         UPDATE branches AS branch SET state = 'abandoned', closed_at = now(), updated_at = now()
           FROM expired WHERE branch.tenant = expired.tenant AND branch.id = expired.id
         RETURNING branch.id`,
        [SWEEP_BATCH],
      )
      return rows.rows.length
    }))
    abandoned += closed
    if (closed < SWEEP_BATCH) break
  }
  const { branchReclaimDays } = resolveDeveloperLimits(engine.env)
  let reclaimed = 0
  const reclaims = new RowByRow()
  for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch += 1) {
    if (stopped() || reclaims.exhausted) break
    const due = await runAcrossAllTenants("retention-sweep", () => db.query<{ readonly tenant: string; readonly id: string; readonly space_id: string }>(
      `SELECT branch.tenant, branch.id, branch.space_id FROM branches AS branch
        WHERE branch.closed_at <= now() - make_interval(days => $1)
          AND NOT EXISTS (
            SELECT 1 FROM tenant_lifecycle_state AS state
             WHERE state.tenant = branch.tenant AND state.state <> 'active'
          )
          AND branch.id <> ALL ($3::text[])
        ORDER BY branch.closed_at LIMIT $2`,
      [branchReclaimDays, SWEEP_BATCH, reclaims.failed],
    ))
    for (const branch of due.rows) {
      if (stopped() || reclaims.exhausted) break
      if (await reclaims.attempt(branch.id, () => reclaimBranch(engine, branch.tenant, branch))) reclaimed += 1
    }
    if (due.rows.length < SWEEP_BATCH) break
  }
  reclaims.report("branches.reclaim_failed")
  const released = await sweepReleasedBlobs(engine, stopped)
  if (abandoned > 0 || reclaimed > 0 || released > 0) log.info("branches.retention_swept", { abandoned, reclaimed, released })
  return { abandoned, reclaimed, released }
}

/**
 * Released bytes (`branch_released_blobs`). Locations are never reused, so once nothing refers to one no new reference
 * can appear; if something still does, only the record is removed and the owner of that reference deletes the bytes
 * later. Bytes are deleted before rows: after a crash the row is still there and deleting an object is idempotent.
 *
 * Random order: records that time out on every run must not keep the run from reaching the others.
 */
async function sweepReleasedBlobs(engine: Engine, stopped: () => boolean): Promise<number> {
  let released = 0
  const releases = new RowByRow()
  for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch += 1) {
    if (stopped() || releases.exhausted) break
    const due = await runAcrossAllTenants("retention-sweep", () => engine.db.query<ReleasedBlob>(
      `SELECT blob.tenant, blob.id, blob.l0_path, blob.object_ref FROM branch_released_blobs AS blob
        WHERE NOT EXISTS (
          SELECT 1 FROM tenant_lifecycle_state AS state
           WHERE state.tenant = blob.tenant AND state.state <> 'active'
        )
          AND blob.id <> ALL ($2::text[])
        ORDER BY random() LIMIT $1`,
      [SWEEP_BATCH, releases.failed],
    ))
    for (const blob of due.rows) {
      if (stopped() || releases.exhausted) break
      if (await releases.attempt(blob.id, () => reclaimReleasedBlob(engine, blob.tenant, blob))) released += 1
    }
    if (due.rows.length < SWEEP_BATCH) break
  }
  releases.report("branches.released_blobs_failed")
  return released
}
