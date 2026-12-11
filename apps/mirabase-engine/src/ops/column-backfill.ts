import { bindDbToScope, type Db, type Transaction } from "@mirabase/database"

import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { captureColumnsBackfillSql } from "../entries/original-size.js"
import { checkSpaceStorage, type SpaceStorageCheck } from "../lifecycle/storage-usage.js"
import { factLifecycleSetSql, factLifecycleStaleSql } from "../memory-model/fact-lifecycle.js"
import { BALANCE_PARKED_PREFIX } from "../processing-contracts/balance-insufficient.js"
import { errorCodeSql } from "../processing-contracts/error-code.js"

/**
 * The online backfills of the columns, and the operator side of storage reconciliation. Run by
 * `ops/column-backfill-cli.ts`; nothing here runs on its own.
 *
 * Each backfill writes rows the new code already writes for new data, from the old strings, by the same derivation the
 * writers use. A dry run counts what is left; `apply` writes in batches, one short transaction per tenant and batch,
 * skipping locked rows, and can be stopped and run again at any point. Batches walk the rows by id (keyset: each batch
 * starts after the last id the previous one looked at), so a tenant with N rows costs about N / batch index range
 * scans, not N / batch scans from the start. A row skipped because it was locked is left for the next run: run the dry
 * run again until it reports 0.
 *
 * Tenants that are not `active` are skipped (their rows have a lifecycle write fence); their rows are counted on their
 * own (`inactive_pending`), so "nothing left" means `pending` and `inactive_pending` both 0 (or those tenants are
 * deleted first).
 *
 * - `captures`: `size_bytes`, `media_type` from `meta` (core migration `capture-size-columns`), batched per Space under
 *   the Space's write lock (`SKIP LOCKED`: a busy Space waits for the next run); every entry has a Space
 *   (`entries.collection_id` is NOT NULL), so the per-Space walk sees every capture. Every changed capture bumps the Space's
 *   publication revision (trigger of migration 0044), so a publish or fork running at that moment retries; skip this
 *   backfill when that matters, the readers fall back to `meta`.
 * - `facts`: owner and lifecycle columns (core migration `fact-lifecycle-columns`), every row whose columns differ from
 *   the derivation, which also puts right rows an older engine wrote during a rolling upgrade: run it once after the
 *   rollout completes.
 * - `errors`: `jobs.error_code`, `jobs.park_reason`, `versions.error_code` (core migration `error-code-columns`), every row
 *   whose columns differ from the derivation; `versions` bumps the publication revision too. An older engine (rolling
 *   upgrade, or a rollback to an image from before the migration) changes `error` without the columns: before any
 *   reader moves to the columns (phase 2), this backfill must report 0 stale after the last older engine stopped.
 */

export type BackfillKind = "captures" | "facts" | "errors"

export type BackfillOptions = {
  readonly apply: boolean
  readonly tenant?: string
  /** Rows per transaction (default 500). */
  readonly batchSize?: number
}

export type BackfillReport = {
  readonly kind: BackfillKind
  readonly applied: boolean
  /** Rows of active tenants that still need the backfill (before it ran, in a dry run). */
  readonly pending: number
  /** Rows of tenants that are not active (suspended, deleting): never written here, counted so they are not missed. */
  readonly inactive_pending: number
  readonly written: number
  readonly busy: number
}

const DEFAULT_BATCH = 500

/** The active tenants with rows in `table` (only `tenant` when given, and only if it is active). */
async function activeTenants(db: Db, tenant: string | undefined, table: string): Promise<readonly string[]> {
  const scan = bindDbToScope(db, { kind: "all", reason: "operator" })
  const rows = await scan.query<{ readonly tenant: string }>(
    `SELECT DISTINCT t.tenant FROM ${table} AS t
      WHERE ($1::text IS NULL OR t.tenant = $1)
        AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS gone WHERE gone.tenant = t.tenant AND gone.state <> 'active')
      ORDER BY 1`,
    [tenant ?? null],
  )
  return rows.rows.map((row) => row.tenant)
}

/**
 * Rows that need the backfill in tenants that are not active. `rows` is a FROM list exposing `tenant` (the owning
 * tenant) and `stale` (the condition), `$1` the tenant filter (NULL for all).
 */
async function inactivePending(db: Db, tenant: string | undefined, rows: string): Promise<number> {
  const scan = bindDbToScope(db, { kind: "all", reason: "operator" })
  const row = (await scan.query<{ readonly pending: string | number }>(
    `SELECT count(*) AS pending FROM ${rows}
      WHERE ($1::text IS NULL OR owner_tenant = $1)
        AND EXISTS (SELECT 1 FROM tenant_lifecycle_state AS gone WHERE gone.tenant = owner_tenant AND gone.state <> 'active')`,
    [tenant ?? null],
  )).rows[0]
  return Number(row?.pending ?? 0)
}

/**
 * Runs `statement` batch by batch along the id order. The statement takes `$1` tenant, `$2` the last id seen (`''` at
 * the start), `$3` the batch size, and the extra parameters after; it returns one row `{last, picked, written}`.
 */
async function keyset(
  scoped: Db,
  tenant: string,
  batch: number,
  statement: string,
  extra: readonly unknown[] = [],
  lock?: (tx: Transaction) => Promise<boolean>,
): Promise<{ readonly written: number; readonly busy: boolean }> {
  let last = ""
  let written = 0
  for (;;) {
    const step = await scoped.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, tenant)
      if (lock !== undefined && !await lock(tx)) return undefined
      const row = (await tx.query<{ readonly last: string | null; readonly picked: string | number; readonly written: string | number }>(
        statement, [tenant, last, batch, ...extra],
      )).rows[0]
      return { last: row?.last ?? null, picked: Number(row?.picked ?? 0), written: Number(row?.written ?? 0) }
    })
    if (step === undefined) return { written, busy: true }
    written += step.written
    if (step.picked < batch || step.last === null) return { written, busy: false }
    last = step.last
  }
}

/**
 * One keyset batch over `table` (alias `pick`): pick the next stale ids after `$2`, lock the ones nobody holds, update
 * those. `from` and `where` select the candidate rows (with `pick`), `set` is the SET list of `UPDATE <table> AS target`.
 */
function batchSql(input: { readonly table: string; readonly from: string; readonly where: string; readonly set: string }): string {
  return `WITH picked AS (
       SELECT pick.id FROM ${input.from} WHERE ${input.where} AND pick.id > $2 ORDER BY pick.id LIMIT $3
     ), locked AS (
       SELECT held.id FROM ${input.table} AS held WHERE held.id IN (SELECT id FROM picked) FOR UPDATE SKIP LOCKED
     ), changed AS (
       UPDATE ${input.table} AS target SET ${input.set} WHERE target.id IN (SELECT id FROM locked) RETURNING 1
     )
     SELECT (SELECT max(id) FROM picked) AS last, (SELECT count(*) FROM picked) AS picked, (SELECT count(*) FROM changed) AS written`
}

const CAPTURE_PICK = captureColumnsBackfillSql("pick")

async function backfillCaptures(db: Db, options: BackfillOptions): Promise<BackfillReport> {
  const batch = options.batchSize ?? DEFAULT_BATCH
  let pending = 0
  let written = 0
  let busy = 0
  const set = captureColumnsBackfillSql("target").set
  const from = "captures AS pick JOIN versions AS v ON v.id = pick.version_id JOIN entries AS e ON e.id = v.entry_id"
  for (const tenant of await activeTenants(db, options.tenant, "entries")) {
    const scoped = bindDbToScope(db, { kind: "tenant", tenant })
    // One group per Space. `entries.collection_id` is NOT NULL, so every capture of the tenant is in one of them.
    const spaces = await scoped.query<{ readonly space_id: string; readonly pending: number }>(
      `SELECT e.collection_id AS space_id, count(*)::int AS pending FROM ${from}
        WHERE e.tenant = $1 AND ${CAPTURE_PICK.pending}
        GROUP BY e.collection_id ORDER BY e.collection_id`,
      [tenant],
    )
    for (const space of spaces.rows) {
      pending += space.pending
      if (!options.apply) continue
      const spaceId = space.space_id
      const result = await keyset(scoped, tenant, batch, batchSql({
        table: "captures", from, set, where: `e.tenant = $1 AND e.collection_id = $4 AND ${CAPTURE_PICK.pending}`,
      }), [spaceId], async (tx) => (await tx.query(
        "SELECT 1 FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE SKIP LOCKED", [tenant, spaceId],
      )).rows.length > 0)
      written += result.written
      if (result.busy) busy += 1
    }
  }
  const inactive = await inactivePending(db, options.tenant,
    `(SELECT e.tenant AS owner_tenant FROM ${from} WHERE ${CAPTURE_PICK.pending}) AS stale`)
  return { kind: "captures", applied: options.apply, pending, inactive_pending: inactive, written, busy }
}

async function backfillFacts(db: Db, options: BackfillOptions): Promise<BackfillReport> {
  const batch = options.batchSize ?? DEFAULT_BATCH
  let pending = 0
  let written = 0
  for (const tenant of await activeTenants(db, options.tenant, "facts")) {
    const scoped = bindDbToScope(db, { kind: "tenant", tenant })
    pending += (await scoped.query<{ readonly pending: number }>(
      `SELECT count(*)::int AS pending FROM facts AS f WHERE f.tenant = $1 AND ${factLifecycleStaleSql("f")}`, [tenant],
    )).rows[0]?.pending ?? 0
    if (!options.apply) continue
    written += (await keyset(scoped, tenant, batch, batchSql({
      table: "facts", from: "facts AS pick", where: `pick.tenant = $1 AND ${factLifecycleStaleSql("pick")}`,
      set: factLifecycleSetSql("target"),
    }))).written
  }
  const inactive = await inactivePending(db, options.tenant,
    `(SELECT f.tenant AS owner_tenant FROM facts AS f WHERE ${factLifecycleStaleSql("f")}) AS stale`)
  return { kind: "facts", applied: options.apply, pending, inactive_pending: inactive, written, busy: 0 }
}

/** `park_reason` of a job row `alias`, by the rule the writers use (`errorColumnsSql`). */
function jobParkSql(alias: string): string {
  return `CASE WHEN starts_with(${alias}.error, '${BALANCE_PARKED_PREFIX}') THEN 'balance' END`
}

/** A job row whose columns differ from its `error` text. */
function jobStaleSql(alias: string): string {
  return `(${alias}.error_code IS DISTINCT FROM ${errorCodeSql(`${alias}.error`)} OR ${alias}.park_reason IS DISTINCT FROM ${jobParkSql(alias)})`
}

/** A version row whose column differs from its `error` text. */
function versionStaleSql(alias: string): string {
  return `(${alias}.error_code IS DISTINCT FROM ${errorCodeSql(`${alias}.error`)})`
}

async function backfillErrors(db: Db, options: BackfillOptions): Promise<BackfillReport> {
  const batch = options.batchSize ?? DEFAULT_BATCH
  let pending = 0
  let written = 0
  for (const tenant of await activeTenants(db, options.tenant, "jobs")) {
    const scoped = bindDbToScope(db, { kind: "tenant", tenant })
    pending += (await scoped.query<{ readonly pending: number }>(
      `SELECT (SELECT count(*) FROM jobs AS j WHERE j.tenant = $1 AND ${jobStaleSql("j")})
            + (SELECT count(*) FROM versions AS v JOIN entries AS e ON e.id = v.entry_id WHERE e.tenant = $1 AND ${versionStaleSql("v")}) AS pending`,
      [tenant],
    )).rows.map((row) => Number(row.pending))[0] ?? 0
    if (!options.apply) continue
    written += (await keyset(scoped, tenant, batch, batchSql({
      table: "jobs", from: "jobs AS pick", where: `pick.tenant = $1 AND ${jobStaleSql("pick")}`,
      set: `error_code = ${errorCodeSql("target.error")}, park_reason = ${jobParkSql("target")}`,
    }))).written
    written += (await keyset(scoped, tenant, batch, batchSql({
      table: "versions", from: "versions AS pick JOIN entries AS e ON e.id = pick.entry_id",
      where: `e.tenant = $1 AND ${versionStaleSql("pick")}`,
      set: `error_code = ${errorCodeSql("target.error")}`,
    }))).written
  }
  const inactive = await inactivePending(db, options.tenant,
    `(SELECT j.tenant AS owner_tenant FROM jobs AS j WHERE ${jobStaleSql("j")}
      UNION ALL
      SELECT e.tenant AS owner_tenant FROM versions AS v JOIN entries AS e ON e.id = v.entry_id WHERE ${versionStaleSql("v")}) AS stale`)
  return { kind: "errors", applied: options.apply, pending, inactive_pending: inactive, written, busy: 0 }
}

export async function runBackfill(db: Db, kind: BackfillKind, options: BackfillOptions): Promise<BackfillReport> {
  if (kind === "captures") return backfillCaptures(db, options)
  if (kind === "facts") return backfillFacts(db, options)
  return backfillErrors(db, options)
}

/**
 * The operator command for one Space whose storage difference is above the repair threshold, any Space, or a counter
 * row whose Space is gone: compares and records the difference (`storage_usage_drift`), and with `apply` sets the
 * counter to the expected figure (deletes it for a gone Space), unless the counter changed meanwhile
 * (`repairSkipped`). Nothing is charged or refunded backwards.
 */
export async function reconcileSpaceStorage(
  db: Db,
  input: { readonly tenant: string; readonly spaceId: string; readonly apply: boolean },
): Promise<SpaceStorageCheck | "busy"> {
  const scoped = bindDbToScope(db, { kind: "tenant", tenant: input.tenant })
  const result = await scoped.transaction((tx) => checkSpaceStorage(tx, {
    tenant: input.tenant, spaceId: input.spaceId, mode: input.apply ? "apply" : "report",
  }))
  return result ?? "busy"
}
