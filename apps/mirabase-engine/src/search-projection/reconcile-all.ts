/**
 * One reconcile pass over every tenant that has a projection ledger, for recovery.
 *
 * The periodic sweep (`reconcile-schedule.ts`) visits 50 tenants per run under a cluster lease, oldest first: right for
 * steady-state drift, too slow after the vector index lost its data or PostgreSQL was restored to a point in time,
 * where every tenant is affected at once. This walks all of them in tenant order, in pages, without the lease (the
 * operator runs it while deciding when), and keeps going past a tenant that fails so that one broken tenant does not
 * leave the rest unrepaired.
 *
 * It only schedules repair jobs (`reconcileSearchProjection`); workers must be running for the index to fill. An empty
 * index reads as "everything missing", so the same pass is the full rebuild: start Qdrant on an empty volume (the
 * collections are created at engine start-up), run this, let the workers drain the queue. Points of tenants that no
 * longer exist in PostgreSQL (created after a restore point) are not visited; starting from an empty index is what
 * removes them. Read-time rechecks against PostgreSQL keep any such point from being served meanwhile.
 */

import { runAcrossAllTenants } from "@mirabase/database"

import type { ProjectionScope } from "../engine.js"
import { withProjectionTenant } from "../engine.js"
import type { ProjectionReconciliationReport } from "./service.js"
import { reconcileSearchProjection } from "./service.js"

export type TenantReconcileOutcome =
  | { readonly tenant: string; readonly report: ProjectionReconciliationReport }
  | { readonly tenant: string; readonly error: unknown }

export type ReconcileAllOptions = {
  readonly pageSize?: number
  readonly signal?: AbortSignal
  /** Called after each tenant, for progress output. */
  readonly onTenant?: (outcome: TenantReconcileOutcome) => void
  /** Overrides the per-tenant pass (tests). */
  readonly reconcile?: (engine: ProjectionScope) => Promise<ProjectionReconciliationReport>
}

export type ReconcileAllSummary = {
  readonly tenants: number
  readonly failed: readonly string[]
  readonly scheduled: number
  readonly aborted: boolean
}

const DEFAULT_PAGE = 200

/** Lists ledgered tenants after `after` in tenant order. */
async function tenantsAfter(engine: ProjectionScope, after: string, limit: number): Promise<readonly string[]> {
  const result = await runAcrossAllTenants("due-work-scan", () => engine.db.query<{ readonly tenant: string }>(
    `SELECT DISTINCT tenant FROM search_projection_outbox WHERE tenant > $1 ORDER BY tenant LIMIT $2`,
    [after, limit],
  ))
  return result.rows.map((row) => row.tenant)
}

export async function reconcileAllTenants(engine: ProjectionScope, options: ReconcileAllOptions = {}): Promise<ReconcileAllSummary> {
  const pageSize = options.pageSize ?? DEFAULT_PAGE
  const reconcile = options.reconcile ?? ((scoped: ProjectionScope) => reconcileSearchProjection(scoped, options.signal === undefined ? {} : { signal: options.signal }))
  const failed: string[] = []
  let tenants = 0
  let scheduled = 0
  let cursor = ""
  // A function, not a property read: TypeScript would narrow a repeated read to the first result.
  const aborted = (): boolean => options.signal?.aborted === true
  for (;;) {
    if (aborted()) return { tenants, failed, scheduled, aborted: true }
    const page = await tenantsAfter(engine, cursor, pageSize)
    if (page.length === 0) return { tenants, failed, scheduled, aborted: false }
    for (const tenant of page) {
      if (aborted()) return { tenants, failed, scheduled, aborted: true }
      tenants += 1
      try {
        const report = await reconcile(withProjectionTenant(engine, tenant))
        scheduled += report.scheduled
        options.onTenant?.({ tenant, report })
      } catch (error) {
        failed.push(tenant)
        options.onTenant?.({ tenant, error })
      }
    }
    cursor = page[page.length - 1] ?? cursor
  }
}
