import { z } from "zod"

import { runAcrossAllTenants, type Queryable, type Transaction } from "@mirabase/database"

import { tryAcquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { withEngineTenant, type Engine } from "../engine.js"
import { storedBytesSql } from "../entries/original-size.js"
import { newId } from "../ids.js"
import {
  storageReleaseClamped, storageUsageDriftBytes, storageUsageDriftSpaces, storageUsageRepairs, storageUsageStableDrift,
} from "../observability/metric-defs.js"
import { log } from "../observability/logger.js"
import { readSweepCursor, writeSweepCursor, type SweepCursor } from "./sweep-cursor.js"

/**
 * Storage usage (`api_usage_counters`, metric `storage_bytes`) against what a Space actually holds.
 *
 * The counter is the only figure billing reads for storage (the hosted build charges the sum of every `storage_bytes`
 * row of a tenant daily) and the storage quota checks it on every write. It is only ever added to (on
 * write) and subtracted from (on purge and branch reclaim), never recomputed, so a path that charges without refunding,
 * or the other way round, drifts it for good. This module holds:
 *
 * - the one definition of what a Space should be charged (`EXPECTED_SPACE_STORAGE_SQL`): per live entry, the bytes of
 *   its originals counted once each (`storedBytesSql`, the same as the purge refund `storedBytesOf`), plus per branch
 *   the bytes it holds counted once per sha256 (the same as `heldBytes`, which branch reclaim refunds). A counter row
 *   whose Space is deleted or missing should be 0: deleting a Space drops its row (`dropSpaceStorageUsage`), and billing
 *   would otherwise keep charging it;
 * - the subtraction every refund goes through (`releaseSpaceStorage`), which says when it was clamped at 0: that is drift
 *   already happened, and the earliest signal of it;
 * - the reconciler (`createStorageReconciler`), run by the worker on the retention timer before the billing step, and the
 *   record of what it found (`storage_usage_drift`, core migration `storage-usage-drift`).
 *
 * Each check is one short transaction per Space. It takes a transaction-level advisory lock on the Space (`SKIP` when
 * another worker is checking it) and reads the Space's state, its counter and the expected figure in one statement, so
 * all three come from one snapshot; it takes no row lock, so writes to the Space never wait for it, and a statement
 * timeout bounds it (`RECONCILE_STATEMENT_TIMEOUT_MS`). Every difference is written to `storage_usage_drift` as an
 * episode (the same difference, with the counter row untouched, seen on consecutive runs), which is also how the next
 * run, on any worker and after a restart, knows whether a difference is stable. `MIRABASE_STORAGE_RECONCILE`:
 *
 * - `report` (default): record, log and count each difference;
 * - `repair`: also correct the counter when the difference is stable (seen on two runs, counter row untouched in
 *   between) and either the Space is gone (the row is deleted: its figure is 0 whatever its size) or the difference is
 *   within `max(64 MiB, 10% of expected)`. Larger differences of a live Space are only reported (warn log, metric
 *   `mirabase_storage_usage_stable_drift_total{repairable="no"}`), for an operator to look at with
 *   `column-backfill storage --tenant --space [--apply]` (`ops/column-backfill-cli.ts`);
 * - `off`: no statement.
 *
 * A correction never overwrites a concurrent charge: it is conditional on the counter row still holding the value and
 * `updated_at` the check read (`used = <observed> AND updated_at = <observed>`), so a charge or refund that committed in
 * between makes it a no-op (`repair_skipped`), and one that commits after it applies on top. It therefore does not rely on
 * every charge path holding the Space lock.
 *
 * It runs only with the developer API on (`engine.changeFeed.enabled`): App-line writes do not charge the counter, so on
 * an App database every Space would differ. Nothing is charged or refunded backwards: a corrected counter is billed from
 * the next daily charge on, and the episode rows are the input for any back-charge or refund decision.
 */

export const STORAGE_RECONCILE_ENV = "MIRABASE_STORAGE_RECONCILE"
export type StorageReconcileMode = "off" | "report" | "repair"
const MODES: readonly StorageReconcileMode[] = ["off", "report", "repair"]

/** A wrong value stops the worker at startup (`server-runtime.ts` reads it once before the timers start). */
export function storageReconcileMode(env: Readonly<Record<string, string | undefined>>): StorageReconcileMode {
  const raw = env[STORAGE_RECONCILE_ENV]?.trim()
  if (raw === undefined || raw === "") return "report"
  const mode = MODES.find((candidate) => candidate === raw)
  if (mode === undefined) throw new Error(`${STORAGE_RECONCILE_ENV} must be one of off, report, repair`)
  return mode
}

const COUNTER_ROW_OF = (alias: string): string =>
  `${alias}.tenant = $1 AND ${alias}.space_id = $2 AND ${alias}.metric = 'storage_bytes' AND ${alias}.window_start = 'epoch'::timestamptz`
const COUNTER_ROW = `tenant = $1 AND space_id = $2 AND metric = 'storage_bytes' AND window_start = 'epoch'::timestamptz`

/** `$1` tenant, `$2` Space, `$3` bytes; returns the counter as it was before (`before`). */
export const RELEASE_SPACE_STORAGE_SQL = `WITH prior AS (SELECT used FROM api_usage_counters WHERE ${COUNTER_ROW} FOR UPDATE)
     UPDATE api_usage_counters AS counter
        SET used = GREATEST(counter.used - $3::bigint, 0), updated_at = now()
       FROM prior
      WHERE ${COUNTER_ROW_OF("counter")}
      RETURNING prior.used AS before`

/** Where a refund came from, for the clamp metric. A closed set: a label. */
export type StorageReleaseSite = "entry_purge" | "branch" | "branch_erase"

/**
 * Subtracts `amount` from a Space's storage usage, in the caller's transaction and under its Space lock. The counter
 * never goes below 0 (a CHECK holds it); when the subtraction would, it is clamped as before, and now also counted
 * (`mirabase_storage_usage_release_clamped_total`) and logged: the counter was already smaller than what it refunds.
 */
export async function releaseSpaceStorage(
  tx: Queryable,
  input: { readonly tenantId: string; readonly spaceId: string; readonly amount: number },
  site: StorageReleaseSite,
): Promise<void> {
  if (input.amount <= 0) return
  // The CTE locks the row and reads it as it is now (READ COMMITTED re-reads a row after waiting for its lock), so
  // `before` is the value this UPDATE subtracts from. It must be joined (`FROM prior`), not read in `RETURNING`: read
  // there it runs after the update and finds the row already changed by this statement, so `before` is NULL.
  const row = (await tx.query<{ readonly before: string | number }>(
    RELEASE_SPACE_STORAGE_SQL,
    [input.tenantId, input.spaceId, input.amount],
  )).rows[0]
  const before = row === undefined ? 0 : Number(row.before)
  if (before >= input.amount) return
  storageReleaseClamped.inc({ site })
  log.warn("storage_usage.release_clamped", {
    tenant: input.tenantId, space_id: input.spaceId, site, counter_before: before, released: input.amount,
  })
}

/**
 * Removes the storage counter of a Space being deleted, in the deleting transaction: the tenant total is the sum over
 * Spaces, so a row left behind keeps being billed. Both deletions use it: `/v2` (`cloud-api/space-delete.ts`) and the
 * `/v1` lifecycle purge (`spaces/space-lifecycle.ts`).
 */
export async function dropSpaceStorageCounter(tx: Queryable, tenantId: string, spaceId: string): Promise<void> {
  await tx.query(
    "DELETE FROM api_usage_counters WHERE tenant = $1 AND space_id = $2 AND metric = 'storage_bytes'",
    [tenantId, spaceId],
  )
}

/**
 * Moves the storage counter of a Space whose entries move to another Space (the `/v1` lifecycle relocate), in the same
 * transaction: what was charged for those bytes is now charged to the destination, once. No quota check: the bytes are
 * already held. Returns the bytes moved.
 */
export async function moveSpaceStorageCounter(
  tx: Queryable,
  input: { readonly tenantId: string; readonly fromSpaceId: string; readonly toSpaceId: string },
): Promise<number> {
  const moved = (await tx.query<{ readonly used: string | number }>(
    `DELETE FROM api_usage_counters WHERE tenant = $1 AND space_id = $2 AND metric = 'storage_bytes'
      AND window_start = 'epoch'::timestamptz RETURNING used`,
    [input.tenantId, input.fromSpaceId],
  )).rows.reduce((sum, row) => sum + Number(row.used), 0)
  if (moved > 0) {
    await tx.query(
      `INSERT INTO api_usage_counters (tenant, space_id, metric, window_start, used)
       VALUES ($1, $2, 'storage_bytes', 'epoch'::timestamptz, $3::bigint)
       ON CONFLICT (tenant, space_id, metric, window_start) DO UPDATE SET used = api_usage_counters.used + EXCLUDED.used, updated_at = now()`,
      [input.tenantId, input.toSpaceId, moved],
    )
  }
  return moved
}

/** The bytes an entry holds: each original counted once (revert and reprocess share bytes). `$1` is the entry id. */
export const ENTRY_STORED_BYTES_SQL = `SELECT COALESCE(sum(size), 0)::bigint AS bytes FROM (
       SELECT DISTINCT ON (COALESCE(c.object_ref, c.l0_path)) ${storedBytesSql("c")} AS size
         FROM captures AS c
         JOIN versions AS v ON v.id = c.version_id
        WHERE v.entry_id = $1
        ORDER BY COALESCE(c.object_ref, c.l0_path), c.id
     ) AS origins`

/** The bytes one entry holds, what its purge refunds (`storedBytesOf`). */
export async function entryStoredBytes(q: Queryable, entryId: string): Promise<number> {
  const row = (await q.query<{ readonly bytes: string | number }>(ENTRY_STORED_BYTES_SQL, [entryId])).rows[0]
  return Number(row?.bytes ?? 0)
}


/**
 * What a live Space should be charged, as a scalar expression: `$1` tenant, `$2` Space. Entries whose purge was
 * requested are already refunded (`purgeEntryCommand`); entries in the trash still hold their bytes. Branch rows are
 * deleted only by reclaim, which refunds them, so every branch row still counts.
 */
const EXPECTED_SPACE_STORAGE_EXPRESSION = `(
       (SELECT COALESCE(sum(size), 0) FROM (
          SELECT DISTINCT ON (v.entry_id, COALESCE(c.object_ref, c.l0_path)) ${storedBytesSql("c")} AS size
            FROM entries AS e
            JOIN versions AS v ON v.entry_id = e.id
            JOIN captures AS c ON c.version_id = v.id
           WHERE e.tenant = $1 AND e.collection_id = $2 AND e.deletion_mode IS DISTINCT FROM 'purge'
           ORDER BY v.entry_id, COALESCE(c.object_ref, c.l0_path), c.id
        ) AS origins)
     + (SELECT COALESCE(sum(size_bytes), 0) FROM (
          SELECT held.branch_id, held.sha256, max(held.size_bytes) AS size_bytes FROM (
            SELECT node.branch_id, node.sha256, node.size_bytes FROM branch_nodes AS node
              JOIN branches AS branch ON branch.tenant = node.tenant AND branch.id = node.branch_id
             WHERE node.tenant = $1 AND branch.space_id = $2 AND node.sha256 IS NOT NULL
            UNION ALL
            SELECT checkpoint.branch_id, node.sha256, node.size_bytes
              FROM branch_checkpoint_nodes AS node
              JOIN branch_checkpoints AS checkpoint ON checkpoint.tenant = node.tenant AND checkpoint.id = node.checkpoint_id
              JOIN branches AS branch ON branch.tenant = checkpoint.tenant AND branch.id = checkpoint.branch_id
             WHERE node.tenant = $1 AND branch.space_id = $2 AND node.sha256 IS NOT NULL
            UNION ALL
            SELECT object.branch_id, object.sha256, object.size_bytes FROM branch_objects AS object
              JOIN branches AS branch ON branch.tenant = object.tenant AND branch.id = object.branch_id
             WHERE object.tenant = $1 AND branch.space_id = $2
          ) AS held GROUP BY held.branch_id, held.sha256
        ) AS branch_held))::bigint`

/** What a live Space should be charged: `$1` tenant, `$2` Space. */
export const EXPECTED_SPACE_STORAGE_SQL = `SELECT ${EXPECTED_SPACE_STORAGE_EXPRESSION} AS expected`

export async function readExpectedSpaceStorage(q: Queryable, tenantId: string, spaceId: string): Promise<number> {
  const row = (await q.query<{ readonly expected: string | number }>(EXPECTED_SPACE_STORAGE_SQL, [tenantId, spaceId])).rows[0]
  return Number(row?.expected ?? 0)
}

/** `active` serves; `gone` is deleted or missing (expected 0); `busy` is in a transition (relocation), not checked. */
export type SpaceStorageState = "active" | "gone" | "busy"

/**
 * One statement, so one snapshot: the Space's state, its counter row (value and `updated_at`) and, for a live Space, the
 * expected figure. `$1` tenant, `$2` Space.
 */
export const OBSERVE_SPACE_STORAGE_SQL = `SELECT
       CASE WHEN space.id IS NULL OR space.deleted OR space.state = 'deleted' THEN 'gone'
            WHEN space.state = 'active' THEN 'active' ELSE 'busy' END AS space_state,
       COALESCE(counter.used, 0)::bigint AS used,
       counter.updated_at::text AS updated_at,
       CASE WHEN space.id IS NOT NULL AND NOT space.deleted AND space.state = 'active'
            THEN ${EXPECTED_SPACE_STORAGE_EXPRESSION} ELSE 0 END AS expected
  FROM (SELECT 1) AS one
  LEFT JOIN collections AS space ON space.tenant = $1 AND space.id = $2
  LEFT JOIN api_usage_counters AS counter ON ${COUNTER_ROW_OF("counter")}`

/** The largest difference `repair` corrects by itself on a live Space: 64 MiB, or 10% of the expected figure when that is more. */
export const REPAIR_FLOOR_BYTES = 64 * 1024 * 1024
export const REPAIR_SHARE = 0.1

export function repairThreshold(expected: number): number {
  return Math.max(REPAIR_FLOOR_BYTES, Math.floor(expected * REPAIR_SHARE))
}

/** Bounds every statement of one check (the expected-figure scan of a large Space above all). */
export const RECONCILE_STATEMENT_TIMEOUT_MS = 30_000

export type SpaceStorageCheck = {
  readonly tenant: string
  readonly spaceId: string
  readonly spaceState: "active" | "gone"
  readonly counter: number
  readonly expected: number
  /** `counter - expected`: positive means the account is charged for more than it holds. */
  readonly delta: number
  /** Runs in a row (this one included) that saw the same difference with the counter row untouched; 0 when none. */
  readonly runs: number
  /** Seen on at least two runs in a row with the counter row untouched. */
  readonly stable: boolean
  /** `repair` would correct it by itself (a gone Space, or within the threshold). */
  readonly repairable: boolean
  readonly repaired: boolean
  /** A correction was due but the counter row changed after the check read it: nothing was written. */
  readonly repairSkipped: boolean
  /** The `storage_usage_drift` episode, when there is a difference. */
  readonly episodeId: string | undefined
}

type Observation = {
  readonly spaceState: SpaceStorageState
  readonly used: number
  readonly updatedAt: string | null
  readonly expected: number
}

async function observe(tx: Queryable, tenant: string, spaceId: string): Promise<Observation> {
  const row = (await tx.query<{
    readonly space_state: SpaceStorageState
    readonly used: string | number
    readonly updated_at: string | null
    readonly expected: string | number
  }>(OBSERVE_SPACE_STORAGE_SQL, [tenant, spaceId])).rows[0]
  if (row === undefined) return { spaceState: "gone", used: 0, updatedAt: null, expected: 0 }
  return { spaceState: row.space_state, used: Number(row.used), updatedAt: row.updated_at, expected: Number(row.expected) }
}

/**
 * Brings the open episode of a Space up to date with this observation, and returns how many runs in a row saw it.
 * The episode row is locked (`FOR UPDATE`), and two workers cannot check one Space at once (advisory lock).
 */
async function recordEpisode(
  tx: Queryable,
  tenant: string,
  spaceId: string,
  seen: Observation & { readonly spaceState: "active" | "gone" },
): Promise<{ readonly episodeId: string | undefined; readonly runs: number }> {
  const open = (await tx.query<{ readonly id: string; readonly same: boolean; readonly runs: number }>(
    `SELECT id, runs,
            (delta_bytes = $3::bigint AND space_state = $4 AND counter_updated_at IS NOT DISTINCT FROM $5::timestamptz) AS same
       FROM storage_usage_drift
      WHERE tenant = $1 AND space_id = $2 AND resolved_at IS NULL
      ORDER BY first_seen_at DESC, id DESC
      FOR UPDATE`,
    [tenant, spaceId, seen.used - seen.expected, seen.spaceState, seen.updatedAt],
  )).rows
  const delta = seen.used - seen.expected
  const current = open[0]
  const stale = open.filter((row) => delta === 0 || row !== current || !row.same).map((row) => row.id)
  if (stale.length > 0) {
    await tx.query(
      "UPDATE storage_usage_drift SET resolved_at = now() WHERE tenant = $1 AND id = ANY($2::text[])",
      [tenant, stale],
    )
  }
  if (delta === 0) return { episodeId: undefined, runs: 0 }
  if (current !== undefined && current.same) {
    await tx.query(
      "UPDATE storage_usage_drift SET runs = runs + 1, last_seen_at = now() WHERE tenant = $1 AND id = $2",
      [tenant, current.id],
    )
    return { episodeId: current.id, runs: current.runs + 1 }
  }
  const id = newId("sud")
  await tx.query(
    `INSERT INTO storage_usage_drift (tenant, id, space_id, space_state, counter_bytes, expected_bytes, delta_bytes, counter_updated_at)
     VALUES ($1, $2, $3, $4, $5::bigint, $6::bigint, $7::bigint, $8::timestamptz)`,
    [tenant, id, spaceId, seen.spaceState, seen.used, seen.expected, delta, seen.updatedAt],
  )
  return { episodeId: id, runs: 1 }
}

/**
 * Sets the counter to the expected figure, only if the row still holds what the check read: `true` when written. A
 * gone Space's row is deleted (as `dropSpaceStorageUsage` does); a live Space without a row gets one.
 */
async function correctCounter(tx: Queryable, tenant: string, spaceId: string, seen: Observation): Promise<boolean> {
  if (seen.spaceState === "gone") {
    const deleted = await tx.query(
      `DELETE FROM api_usage_counters WHERE ${COUNTER_ROW} AND used = $3::bigint AND updated_at IS NOT DISTINCT FROM $4::timestamptz RETURNING 1`,
      [tenant, spaceId, seen.used, seen.updatedAt],
    )
    return deleted.rows.length > 0
  }
  if (seen.updatedAt === null) {
    const inserted = await tx.query(
      `INSERT INTO api_usage_counters (tenant, space_id, metric, window_start, used)
       VALUES ($1, $2, 'storage_bytes', 'epoch'::timestamptz, $3::bigint)
       ON CONFLICT (tenant, space_id, metric, window_start) DO NOTHING RETURNING 1`,
      [tenant, spaceId, seen.expected],
    )
    return inserted.rows.length > 0
  }
  const updated = await tx.query(
    `UPDATE api_usage_counters SET used = $3::bigint, updated_at = now()
      WHERE ${COUNTER_ROW} AND used = $4::bigint AND updated_at = $5::timestamptz RETURNING 1`,
    [tenant, spaceId, seen.expected, seen.used, seen.updatedAt],
  )
  return updated.rows.length > 0
}

/**
 * Checks one Space (or a counter row whose Space is gone), records the difference, and in `repair` mode corrects a
 * stable one that `repair` may correct; `apply` corrects whatever the difference (the operator command's `--apply`).
 * Returns undefined when another worker is checking the same Space or the Space is in a transition.
 */
export async function checkSpaceStorage(
  tx: Transaction,
  input: { readonly tenant: string; readonly spaceId: string; readonly mode: "report" | "repair" | "apply" },
): Promise<SpaceStorageCheck | undefined> {
  const { tenant, spaceId } = input
  await guardTenantLifecycleWrite(tx, tenant)
  if (!await tryAcquireAdvisoryXactLock(tx, ["storage-reconcile", tenant, spaceId])) return undefined
  await tx.query("SELECT set_config('statement_timeout', $1, TRUE)", [String(RECONCILE_STATEMENT_TIMEOUT_MS)])
  const seen = await observe(tx, tenant, spaceId)
  if (seen.spaceState === "busy") return undefined
  const settled = { ...seen, spaceState: seen.spaceState }
  const delta = seen.used - seen.expected
  const episode = await recordEpisode(tx, tenant, spaceId, settled)
  const stable = episode.runs >= 2
  const repairable = delta !== 0 && (seen.spaceState === "gone" || Math.abs(delta) <= repairThreshold(seen.expected))
  const due = delta !== 0 && (input.mode === "apply" || (input.mode === "repair" && stable && repairable))
  const repaired = due && await correctCounter(tx, tenant, spaceId, seen)
  if (repaired && episode.episodeId !== undefined) {
    await tx.query(
      "UPDATE storage_usage_drift SET repaired_at = now(), resolved_at = now() WHERE tenant = $1 AND id = $2",
      [tenant, episode.episodeId],
    )
  }
  return {
    tenant, spaceId, spaceState: settled.spaceState, counter: seen.used, expected: seen.expected, delta,
    runs: episode.runs, stable, repairable, repaired, repairSkipped: due && !repaired, episodeId: episode.episodeId,
  }
}

export type StorageReconcileSummary = {
  readonly checked: number
  readonly skippedBusy: number
  readonly failed: number
  readonly drifted: number
  readonly stable: number
  readonly repaired: number
  /** Counter rows checked whose Space is deleted or missing. */
  readonly gone: number
  /** The full list was walked to the end on this run; the next run starts again from the first Space. */
  readonly wrapped: boolean
}

export type StorageReconcilerOptions = {
  readonly mode: StorageReconcileMode
  /** At most this many live Spaces, and this many orphaned counter rows, per run (default 200 each). */
  readonly maxSpaces?: number
  /** Stop starting new Spaces after this long (default 20 seconds). */
  readonly maxMillis?: number
  /** Called once per run with the stable differences that were not corrected (an operator notice). */
  readonly onStableDrift?: (drifts: readonly SpaceStorageCheck[]) => Promise<void>
}

export type StorageReconciler = {
  run(signal?: AbortSignal): Promise<StorageReconcileSummary>
}

const DEFAULT_MAX_SPACES = 200
const DEFAULT_MAX_MILLIS = 20_000

type Candidate = { readonly tenant: string; readonly space_id: string }

/** Tenant and Space id; the lists are in this order. */
type SpaceCursor = readonly [string, string]
const SpaceCursorSchema = z.tuple([z.string(), z.string()])

function parseSpaceCursor(value: string | undefined): SpaceCursor | undefined {
  return value === undefined ? undefined : SpaceCursorSchema.parse(JSON.parse(value))
}

/** Live Spaces, in (tenant, id) order after the cursor. */
const LIVE_SPACES_SQL = `SELECT space.tenant, space.id AS space_id FROM collections AS space
  WHERE space.deleted = FALSE AND space.state = 'active'
    AND ($1::text IS NULL OR (space.tenant, space.id) > ($1::text, $2::text))
    AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = space.tenant AND state.state <> 'active')
  ORDER BY space.tenant, space.id
  LIMIT $3`

/**
 * Storage counter rows that still hold bytes while their Space is deleted or missing: billing sums every row of a
 * tenant, so each is charged. A Space in a transition (`transitioning`) is not gone. `space_id = ''` is left alone.
 */
const GONE_COUNTERS_SQL = `SELECT counter.tenant, counter.space_id FROM api_usage_counters AS counter
  WHERE counter.metric = 'storage_bytes' AND counter.window_start = 'epoch'::timestamptz AND counter.used > 0
    AND counter.space_id <> ''
    AND ($1::text IS NULL OR (counter.tenant, counter.space_id) > ($1::text, $2::text))
    AND NOT EXISTS (SELECT 1 FROM collections AS space
                     WHERE space.tenant = counter.tenant AND space.id = counter.space_id
                       AND space.deleted = FALSE AND space.state <> 'deleted')
    AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = counter.tenant AND state.state <> 'active')
  ORDER BY counter.tenant, counter.space_id
  LIMIT $3`

/**
 * The reconciler keeps nothing in memory. A full pass takes as many runs as it needs (with the hourly timer and 200
 * Spaces a run, 4,800 Spaces a day); where the last run stopped (`sweep-cursor.ts`) and what earlier runs saw
 * (`storage_usage_drift`) is in the database, shared by every worker and kept across restarts.
 */
export function createStorageReconciler(engine: Engine, options: StorageReconcilerOptions): StorageReconciler {
  const maxSpaces = options.maxSpaces ?? DEFAULT_MAX_SPACES
  const maxMillis = options.maxMillis ?? DEFAULT_MAX_MILLIS
  return {
    async run(signal?: AbortSignal): Promise<StorageReconcileSummary> {
      const empty = { checked: 0, skippedBusy: 0, failed: 0, drifted: 0, stable: 0, repaired: 0, gone: 0, wrapped: false }
      if (options.mode === "off" || !engine.changeFeed.enabled) return empty
      const started = Date.now()
      let goneCursor = parseSpaceCursor(await readSweepCursor(engine.db, "retention:storage_gone"))
      let liveCursor = parseSpaceCursor(await readSweepCursor(engine.db, "retention:storage_live"))
      const saveCursor = async (name: SweepCursor, before: SpaceCursor | undefined, after: SpaceCursor | undefined): Promise<void> => {
        if (before !== after) await writeSweepCursor(engine.db, name, after === undefined ? undefined : JSON.stringify(after))
      }
      const list = (sql: string, cursor: SpaceCursor | undefined) => runAcrossAllTenants(
        "due-work-scan",
        () => engine.db.query<Candidate>(sql, [cursor?.[0] ?? null, cursor?.[1] ?? null, maxSpaces]),
      )
      const goneRows = (await list(GONE_COUNTERS_SQL, goneCursor)).rows
      const liveRows = (await list(LIVE_SPACES_SQL, liveCursor)).rows
      let checked = 0
      let skippedBusy = 0
      let failed = 0
      let drifted = 0
      let repaired = 0
      let gone = 0
      let stable = 0
      const unrepaired: SpaceStorageCheck[] = []
      const walk = async (rows: readonly Candidate[], advance: (row: Candidate) => void): Promise<number> => {
        let walked = 0
        for (const space of rows) {
          if (signal?.aborted === true || Date.now() - started > maxMillis) break
          walked += 1
          advance(space)
          try {
            const result = await withEngineTenant(engine, space.tenant).db.transaction((tx) => checkSpaceStorage(tx, {
              tenant: space.tenant, spaceId: space.space_id, mode: options.mode === "repair" ? "repair" : "report",
            }))
            if (result === undefined) {
              skippedBusy += 1
              continue
            }
            checked += 1
            if (result.spaceState === "gone") gone += 1
            if (result.delta === 0) continue
            drifted += 1
            storageUsageDriftSpaces.inc({ direction: result.delta > 0 ? "over" : "under" })
            storageUsageDriftBytes.observe({}, Math.abs(result.delta))
            if (result.stable) {
              stable += 1
              storageUsageStableDrift.inc({ space_state: result.spaceState, repairable: result.repairable ? "yes" : "no" })
            }
            if (result.repaired) {
              repaired += 1
              storageUsageRepairs.inc()
            } else if (result.stable) {
              unrepaired.push(result)
            }
            const fields = {
              tenant: result.tenant, space_id: result.spaceId, space_state: result.spaceState, counter: result.counter,
              expected: result.expected, delta: result.delta, runs: result.runs, stable: result.stable,
              episode_id: result.episodeId,
            }
            if (result.repaired) log.warn("storage_usage.repaired", fields)
            else if (result.repairSkipped) log.info("storage_usage.repair_skipped", fields)
            // A stable difference the worker will not correct by itself: over the threshold, or repair is not on.
            else if (result.stable && (!result.repairable || result.spaceState === "gone")) {
              log.warn("storage_usage.drift_unrepaired", { ...fields, repairable: result.repairable })
            } else log.info("storage_usage.drift", fields)
          } catch (error) {
            failed += 1
            log.warn("storage_usage.check_failed", { tenant: space.tenant, space_id: space.space_id }, error)
          }
        }
        return walked
      }
      const goneFrom = goneCursor
      const goneWalked = await walk(goneRows, (row) => { goneCursor = [row.tenant, row.space_id] })
      if (goneWalked === goneRows.length && goneRows.length < maxSpaces) goneCursor = undefined
      await saveCursor("retention:storage_gone", goneFrom, goneCursor)
      const liveFrom = liveCursor
      const liveWalked = await walk(liveRows, (row) => { liveCursor = [row.tenant, row.space_id] })
      const wrapped = liveWalked === liveRows.length && liveRows.length < maxSpaces
      if (wrapped) liveCursor = undefined
      await saveCursor("retention:storage_live", liveFrom, liveCursor)
      if (unrepaired.length > 0 && options.onStableDrift !== undefined) {
        await options.onStableDrift(unrepaired).catch((error: unknown) => {
          log.warn("storage_usage.notify_failed", undefined, error)
        })
      }
      return { checked, skippedBusy, failed, drifted, stable, repaired, gone, wrapped }
    },
  }
}

/** The operator notice of a run: one warn line with the stable differences the worker did not correct. */
async function warnStableDrift(drifts: readonly SpaceStorageCheck[]): Promise<void> {
  log.warn("storage_usage.stable_drift", {
    spaces: drifts.length,
    over_threshold: drifts.filter((drift) => !drift.repairable).length,
    gone: drifts.filter((drift) => drift.spaceState === "gone").length,
    largest_delta: Math.max(...drifts.map((drift) => Math.abs(drift.delta))),
  })
}

/**
 * The reconciliation step of the worker's retention run, before the billing step. Returns the number of counters it
 * corrected. `MIRABASE_STORAGE_RECONCILE` was validated at startup.
 */
export async function reconcileStorage(engine: Engine, signal: AbortSignal): Promise<number> {
  const reconciler = createStorageReconciler(engine, { mode: storageReconcileMode(engine.env), onStableDrift: warnStableDrift })
  const summary = await reconciler.run(signal)
  if (summary.checked + summary.failed > 0) log.info("storage_usage.reconciled", summary)
  return summary.repaired
}
