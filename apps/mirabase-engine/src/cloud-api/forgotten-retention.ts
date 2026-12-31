import { runAcrossAllTenants, type Queryable, type Transaction } from "@mirabase/database"

import type { AuthContext } from "../access/auth/index.js"
import { withEngineTenant, type Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { resolveDeveloperLimits } from "../developer-api/config.js"
import { forgetHolderId, forgetHolderIdSql, forgottenByOf, FORGOTTEN_RELATION } from "../memory/provenance.js"
import { log } from "../observability/logger.js"
import { createDeveloperLimiter } from "./developer-limits.js"
import type { EntryCommandContext } from "./entry-commands.js"
import { eraseForgottenRemains } from "./forgotten-remains.js"
import { eraseMemory } from "./memory-governance.js"
import { jobAuth } from "./tree-jobs/auth.js"

/**
 * Forgotten memories are erased after a retention (security review 1129 #5): `DELETE /v2/memories/{id}` hides a memory
 * and keeps its text so `POST /v2/memories/{id}/restore` can bring it back, for
 * `MIRABASE_DEVELOPER_FORGOTTEN_RETENTION_DAYS` (1 to 365, 30 by default); after that the memory lifecycle sweep
 * (`memory-lifecycle-sweep.ts`, hourly) erases it as `DELETE …?mode=erase` would (`eraseMemory`), with what was forgotten
 * with it. Before, `DELETE` erased at once, and integrations that use it for deletion requests rely on the text
 * going: now it goes within the retention.
 *
 * What is erased is what the forget recorded (`readForgottenWith`), not fresh copies of the sentence that are in effect
 * now. A source entry moved to the trash since does not stop it: privacy wins over
 * the trash (R1).
 *
 * The erase runs as the owner of the memory's Space, rebuilt from the directory as for a background job (`jobAuth`),
 * whether or not the developer account is suspended; when the Space has no owner or the owner principal is gone, as the
 * principal who forgot (`ForgottenBy`). The audit row of the erase names that principal.
 *
 * One stuck memory must not hold up the others:
 * - each run takes at most `PER_TENANT` memories of a tenant, oldest first, and fills the batch round-robin across
 *   tenants;
 * - a failed erase is recorded on the memory's own `forgotten` row (`erase_attempts`, `erase_retry_at`, migration 0141),
 *   which waits `retryDelay` (one hour, doubling up to a day) before it is selected again;
 * - when the memory can no longer be erased by its id (its entry was purged by another route, or no principal is left to
 *   erase as), what its forget still hides is erased by the engine itself, and the record is closed once nothing of it is
 *   left (`forgotten-remains.ts`). An entry still being purged is waited for, not counted as a failure;
 * - a forget is due for as long as anything is recorded under it, including when the memory's own row is gone (a purge
 *   drops it with the fact) and only what was hidden beside it remains;
 * - every run logs `memory.forgotten_retention_overdue` (an error, for the operator's alarm) while any forgotten memory
 *   is more than a day past its erase time, with the count, the number of tenants and the age of the oldest.
 */

const MAX_RETENTION_DAYS = 365
export const DEFAULT_FORGOTTEN_RETENTION_DAYS = 30
export const FORGOTTEN_RETENTION_ENV = "MIRABASE_DEVELOPER_FORGOTTEN_RETENTION_DAYS"

export function forgottenRetentionDays(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[FORGOTTEN_RETENTION_ENV]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_FORGOTTEN_RETENTION_DAYS
  const days = /^\d{1,3}$/u.test(raw) ? Number(raw) : Number.NaN
  if (!(days >= 1 && days <= MAX_RETENTION_DAYS)) {
    throw new Error(`${FORGOTTEN_RETENTION_ENV} must be an integer between 1 and ${String(MAX_RETENTION_DAYS)}`)
  }
  return days
}

/** When a memory forgotten now is erased: the instant the receipt of `DELETE /v2/memories/{id}` reports. */
export function forgottenErasesAt(env: Readonly<Record<string, string | undefined>>, now = new Date()): string {
  return new Date(now.getTime() + forgottenRetentionDays(env) * 86_400_000).toISOString()
}

const SWEEP_BATCH = 200
/** At most this many memories of one tenant per run, so one tenant's backlog cannot fill the batch. */
const PER_TENANT = 50
const RETRY_BASE_MINUTES = 60
const RETRY_MAX_MINUTES = 24 * 60
/** A forgotten memory this long past its erase time is overdue: the operator is alerted. */
export const OVERDUE_GRACE_DAYS = 1

/** How long a memory waits after its `attempts`-th failed erase: one hour, doubling, at most a day. */
export function retryDelayMinutes(attempts: number): number {
  return Math.min(RETRY_MAX_MINUTES, RETRY_BASE_MINUTES * 2 ** Math.max(0, Math.min(attempts - 1, 10)))
}

type Expired = {
  readonly tenant: string
  /** The memory whose forget this is. Its own row may be gone from the record. */
  readonly memory_id: string
  /** The memory whose row carries the age, the maker and the retry state of the forget: `memory_id` while it is on record. */
  readonly anchor_id: string
  /** Keep PostgreSQL's full precision. A JavaScript Date would drop microseconds on the round trip. */
  readonly forgotten_at: string
  readonly owner: string | null
  readonly reason: string | null
  readonly attempts: number
}

/** Which row of a forget is its anchor: the memory's own, else the latest of what is left. Orders rows aliased `r`. */
const ANCHOR_FIRST = `(r.memory_id = ${forgetHolderIdSql("r.related_memory_id")}) DESC, r.created_at DESC, r.related_memory_id`

/** One row per forget on record, its anchor. */
const FORGETS_SQL = `
  SELECT DISTINCT ON (r.tenant, r.memory_id) r.tenant, substr(r.memory_id, ${String(forgetHolderId("").length + 1)}) AS memory_id,
         r.related_memory_id AS anchor_id, r.reason, r.created_at, r.erase_retry_at, COALESCE(r.erase_attempts, 0) AS attempts
    FROM memory_relations r
   WHERE r.relation = '${FORGOTTEN_RELATION}' AND starts_with(r.memory_id, '${forgetHolderId("")}')
     AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = r.tenant AND state.state <> 'active')
   ORDER BY r.tenant, r.memory_id, ${ANCHOR_FIRST}`

const DUE_SQL = `
  SELECT due.tenant, due.memory_id, due.anchor_id, due.created_at::text AS forgotten_at, due.owner, due.reason, due.attempts FROM (
    SELECT f.*, space.owner_principal_id AS owner,
           row_number() OVER (PARTITION BY f.tenant ORDER BY f.created_at, f.memory_id) AS turn
      FROM (${FORGETS_SQL}) AS f
      LEFT JOIN entries e ON e.tenant = f.tenant
       AND e.id = CASE WHEN f.memory_id LIKE 'distill:%' THEN split_part(f.memory_id, ':', 2) ELSE f.memory_id END
      LEFT JOIN collections space ON space.tenant = e.tenant AND space.id = e.collection_id
     WHERE f.created_at < now() - make_interval(days => $1)
       AND (f.erase_retry_at IS NULL OR f.erase_retry_at <= now())
  ) AS due
  WHERE due.turn <= $3
  ORDER BY due.turn, due.created_at, due.tenant
  LIMIT $2`

const OVERDUE_SQL = `
  SELECT count(*)::int AS count, count(DISTINCT f.tenant)::int AS tenants,
         COALESCE(floor(extract(epoch FROM now() - min(f.created_at)) / 86400), 0)::int AS oldest_days
    FROM (${FORGETS_SQL}) AS f
   WHERE f.created_at < now() - make_interval(days => $1)`

export type ForgottenRetentionOverdue = { readonly count: number; readonly tenants: number; readonly oldest_days: number }

/** Forgotten memories more than `OVERDUE_GRACE_DAYS` past their erase time, across tenants. */
export async function readOverdueForgotten(engine: Engine, retentionDays = forgottenRetentionDays(engine.env)): Promise<ForgottenRetentionOverdue> {
  const row = (await runAcrossAllTenants("due-work-scan", () => engine.db.query<ForgottenRetentionOverdue>(
    OVERDUE_SQL, [retentionDays + OVERDUE_GRACE_DAYS],
  ))).rows[0]
  return row ?? { count: 0, tenants: 0, oldest_days: 0 }
}

/** Who erases: the Space owner, else the principal who forgot; undefined when neither exists any more. */
async function eraserOf(db: Queryable, row: Expired): Promise<AuthContext | undefined> {
  const forgotBy = forgottenByOf(row.reason)?.principal_id
  for (const principal of [...new Set([row.owner, forgotBy].filter((id): id is string => typeof id === "string"))]) {
    try {
      return await jobAuth(db, { tenant: row.tenant, principal_id: principal, key_id: null }, { evenIfSuspended: true })
    } catch (error) {
      if (!(error instanceof EngineError && error.status === 404)) throw error
    }
  }
  return undefined
}

/** A restore, a new forget or another worker won the race. There is nothing to retry. */
class ForgetNoLongerDue extends Error {}

/**
 * The batch is only a list of candidates. Check the original forget again inside the erase transaction after
 * taking the same Space and entry locks as restore. A second forget uses the same key with a new creation time.
 */
async function lockExpiredForget(tx: Transaction, row: Expired, days: number): Promise<void> {
  // Every row of the forget, so that nothing joins or leaves it, and the anchor chosen again: the memory may have been
  // restored and forgotten anew since the scan, with an older row still on record beside it.
  const anchor = (await tx.query<{ readonly anchor_id: string; readonly due: boolean }>(
    `SELECT r.related_memory_id AS anchor_id,
            (r.created_at = $3::timestamptz AND r.created_at < now() - make_interval(days => $4)
             AND (r.erase_retry_at IS NULL OR r.erase_retry_at <= now())) AS due
       FROM memory_relations r
      WHERE r.tenant = $1 AND r.memory_id = $2 AND r.relation = '${FORGOTTEN_RELATION}'
      ORDER BY ${ANCHOR_FIRST} FOR UPDATE`,
    [row.tenant, forgetHolderId(row.memory_id), row.forgotten_at, days],
  )).rows[0]
  if (anchor === undefined || anchor.anchor_id !== row.anchor_id || !anchor.due) throw new ForgetNoLongerDue()
}

/** Makes the forget wait before it is selected again. A purge still running is not a failed attempt (`failed: false`). */
async function postpone(db: Queryable, row: Expired, options: { readonly failed: boolean }): Promise<void> {
  const attempts = row.attempts + (options.failed ? 1 : 0)
  await db.query(
    `UPDATE memory_relations SET erase_attempts = $4, erase_retry_at = now() + make_interval(mins => $5)
      WHERE tenant = $1 AND memory_id = $2 AND related_memory_id = $3 AND relation = '${FORGOTTEN_RELATION}'
        AND created_at = $6::timestamptz AND COALESCE(erase_attempts, 0) = $7`,
    [row.tenant, forgetHolderId(row.memory_id), row.anchor_id, attempts, retryDelayMinutes(options.failed ? attempts : 1), row.forgotten_at, row.attempts],
  )
}

/**
 * Erases the memories forgotten longer ago than the retention, across tenants; returns how many were erased. One erase
 * per memory, each its own transaction (the same command as the route). A failure is logged and recorded on the
 * memory, which then waits before it is tried again (see above).
 */
export async function sweepExpiredForgottenMemories(
  engine: Engine,
  input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {},
): Promise<number> {
  const days = input.retentionDays ?? forgottenRetentionDays(engine.env)
  // One row per forget; its age is the forget's (`recordForgotten`).
  const expired = await runAcrossAllTenants("retention-sweep", () => engine.db.query<Expired>(DUE_SQL, [days, SWEEP_BATCH, PER_TENANT]))
  let erased = 0
  if (expired.rows.length > 0) {
    const limits = resolveDeveloperLimits(engine.env)
    const context = { limiter: createDeveloperLimiter(limits), limits }
    for (const row of expired.rows) {
      if (input.signal?.aborted === true) break
      erased += await eraseExpired(engine, context, row, days)
    }
  }
  const overdue = await readOverdueForgotten(engine, days)
  if (overdue.count > 0) log.error("memory.forgotten_retention_overdue", { ...overdue })
  return erased
}

/**
 * Whether the ordinary erase got rid of the memory. False when it has nothing to act on: the memory is not on record
 * under its own id any more, nobody is left to erase it as, or the command finds nothing or may not touch it.
 */
async function eraseById(engine: Engine, auth: AuthContext | undefined, context: EntryCommandContext, row: Expired, days: number): Promise<boolean> {
  if (auth === undefined || row.anchor_id !== row.memory_id) return false
  try {
    await eraseMemory(engine, auth, context, row.memory_id, { checkRetention: (tx) => lockExpiredForget(tx, row, days) })
    return true
  } catch (error) {
    // The command rolled back. The text is owed its erasure whatever the principal may do today.
    if (error instanceof EngineError && (error.status === 404 || error.status === 403)) return false
    throw error
  }
}

async function eraseExpired(engine: Engine, context: EntryCommandContext, row: Expired, days: number): Promise<number> {
  // The erase command also reads the entry before it opens the write transaction. Give that read the same tenant.
  const scoped = withEngineTenant(engine, row.tenant)
  const { db } = scoped
  try {
    const auth = await eraserOf(db, row)
    if (await eraseById(scoped, auth, context, row, days)) return 1
    const outcome = await eraseForgottenRemains(scoped, {
      memoryId: row.memory_id,
      lockDue: (tx) => lockExpiredForget(tx, row, days),
      eraser: { tenant_id: row.tenant, principal_id: auth?.principal_id ?? row.owner ?? forgottenByOf(row.reason)?.principal_id ?? "retention" },
      ...(auth === undefined ? {} : { auth }),
    })
    if (outcome === "closed") return 1
    await postpone(db, row, { failed: false })
    return 0
  } catch (error) {
    if (error instanceof ForgetNoLongerDue) return 0
    log.warn("memory.forgotten_retention_failed", {
      tenant: row.tenant, memory_id: row.memory_id, attempts: row.attempts + 1,
      code: error instanceof EngineError ? error.code : "internal_error",
    })
    await postpone(db, row, { failed: true }).catch((failure: unknown) => log.error("memory.forgotten_retention_record_failed", { tenant: row.tenant }, failure))
    return 0
  }
}
