import { AsyncLocalStorage } from "node:async_hooks"

import type { Db } from "@mirabase/database"

import { log } from "./logger.js"
import { histogram, type Histogram } from "./metrics.js"

/**
 * How long writes wait for and hold the root locks that serialize them.
 *
 * Two locks are measured:
 * - `space`: the Space row lock taken by `lockWriteSpaces` (`FOR UPDATE` on `collections`), which serializes every
 *   authorized write to a Space until the transaction ends.
 * - `billing`: the tenant's prepaid-ledger advisory lock (`enterBillingLedger`), taken in the middle of a write
 *   transaction when billing is on and held to commit. Billing is off by default, so this series stays empty then.
 *
 * Wait is the duration of the locking statement. Hold is from the moment the lock was granted to the end of the
 * transaction (after COMMIT or ROLLBACK, when PostgreSQL releases it). Hold needs the end of the transaction, which
 * only the `Db` knows: `withLockHoldScopes` wraps `transaction` and opens a scope in `AsyncLocalStorage`; a lock noted
 * outside such a scope records its wait only.
 *
 * Cardinality. Metric labels are finite enumerations only (`metric-defs.ts` rule: never the tenant):
 * - `lock` = space|billing (2)
 * - `operation` = the 11 `WriteOperation`s of `authority/write-authority.ts`, or `ledger` for the billing lock (12)
 * - wait `outcome` = acquired|failed (2; failed is mostly `lock_timeout`, i.e. 409 `space_busy` on `/v2`)
 * - hold `outcome` = commit|rollback (2)
 * Upper bound 48 series per metric. The per-tenant and per-Space dimension goes to the structured log instead: each
 * process keeps the totals of one window (`WINDOW_MS`) for at most `MAX_TRACKED` tenants and `MAX_TRACKED` Spaces
 * (others fold into `__overflow__`), and when the window has passed, the next observation logs the top
 * `TOP_N` of each as `lock.hold_top`. An idle process therefore reports its last window late; that is the cost of not
 * running a timer.
 *
 * The histograms are registered on first use, like `mirabase_db_pool_wait_seconds`, so that `/metrics` of a process
 * that never takes these locks is unchanged.
 */

export type LockKind = "space" | "billing"

/** Finer than request-latency buckets at the low end (normal holds are milliseconds); 2 s is the `/v2` lock_timeout. */
export const LOCK_BUCKETS_SECONDS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30] as const

let waitHistogram: Histogram | undefined
let holdHistogram: Histogram | undefined

function waitMetric(): Histogram {
  waitHistogram ??= histogram(
    "mirabase_lock_wait_seconds",
    "Time a write waited for a root lock (Space row lock or tenant billing lock), by lock, write operation and outcome.",
    ["lock", "operation", "outcome"],
    LOCK_BUCKETS_SECONDS,
  )
  return waitHistogram
}

function holdMetric(): Histogram {
  holdHistogram ??= histogram(
    "mirabase_lock_hold_seconds",
    "Time a root lock (Space row lock or tenant billing lock) was held, from grant to transaction end, by lock, write operation and outcome.",
    ["lock", "operation", "outcome"],
    LOCK_BUCKETS_SECONDS,
  )
  return holdHistogram
}

type Hold = {
  readonly lock: LockKind
  readonly operation: string
  readonly tenant: string
  readonly spaceIds: readonly string[]
  readonly waitSeconds: number
  readonly grantedAt: number
}

type Scope = {
  readonly holds: Hold[]
  /** `lock` + tenant (+ Spaces): a lock taken again in the same transaction is already held and is not counted twice. */
  readonly keys: Set<string>
}

const scopes = new AsyncLocalStorage<Scope>()

/** A time source the tests can replace. Milliseconds, monotonic. */
let now: () => number = () => performance.now()

/**
 * Wraps `db.transaction` so that locks noted inside the callback get their hold time at the end of the transaction.
 * Observation only: the callback, its result and its error are passed through unchanged.
 */
export function withLockHoldScopes(db: Db): Db {
  return {
    query: (sql, params) => db.query(sql, params),
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
    transaction: async (callback) => {
      const scope: Scope = { holds: [], keys: new Set() }
      let outcome: "commit" | "rollback" = "rollback"
      try {
        const result = await scopes.run(scope, () => db.transaction(callback))
        outcome = "commit"
        return result
      } finally {
        if (scope.holds.length > 0) finishScope(scope, outcome)
      }
    },
  }
}

/**
 * Runs `acquire` (the locking statement) and records how long it waited; when it succeeds inside a scope, the hold is
 * recorded when the transaction ends. Errors of `acquire` are rethrown unchanged.
 */
export async function measureLock<T>(
  lock: LockKind,
  operation: string,
  tenant: string,
  spaceIds: readonly string[],
  acquire: () => Promise<T>,
): Promise<T> {
  const scope = scopes.getStore()
  const key = `${lock}\u0000${tenant}\u0000${spaceIds.join("\u0000")}`
  if (scope?.keys.has(key) === true) return acquire()
  const started = now()
  let result: T
  try {
    result = await acquire()
  } catch (error) {
    safely(() => waitMetric().observe({ lock, operation, outcome: "failed" }, (now() - started) / 1000))
    throw error
  }
  const grantedAt = now()
  const waitSeconds = (grantedAt - started) / 1000
  safely(() => {
    waitMetric().observe({ lock, operation, outcome: "acquired" }, waitSeconds)
    if (scope === undefined) return
    scope.keys.add(key)
    scope.holds.push({ lock, operation, tenant, spaceIds: [...spaceIds], waitSeconds, grantedAt })
  })
  return result
}

function finishScope(scope: Scope, outcome: "commit" | "rollback"): void {
  safely(() => {
    const ended = now()
    for (const hold of scope.holds) {
      const seconds = (ended - hold.grantedAt) / 1000
      holdMetric().observe({ lock: hold.lock, operation: hold.operation, outcome }, seconds)
      holdWindow.add(hold, seconds, ended)
    }
  })
}

/** Measurement must never turn a write into an error. */
function safely(work: () => void): void {
  try {
    work()
  } catch (error) {
    log.error("lock_metrics.observe_failed", undefined, error)
  }
}

export const WINDOW_MS = 60_000
export const MAX_TRACKED = 1000
export const TOP_N = 5
export const OVERFLOW_KEY = "__overflow__"

type Totals = {
  readonly lock: LockKind
  readonly tenant: string
  readonly spaceId: string | undefined
  holds: number
  holdSeconds: number
  maxHoldSeconds: number
  waitSeconds: number
}

/** Bounded per-window totals by tenant and by Space, flushed to the log as the top `TOP_N` of each. */
class HoldWindow {
  private startedAt: number | undefined
  private readonly tenants = new Map<string, Totals>()
  private readonly spaces = new Map<string, Totals>()

  add(hold: Hold, seconds: number, at: number): void {
    if (this.startedAt === undefined) this.startedAt = at
    else if (at - this.startedAt >= WINDOW_MS) {
      this.flush(at)
      this.startedAt = at
    }
    this.bump(this.tenants, `${hold.lock}\u0000${hold.tenant}`, hold.lock, hold.tenant, undefined, hold, seconds)
    for (const spaceId of hold.spaceIds) {
      this.bump(this.spaces, `${hold.lock}\u0000${hold.tenant}\u0000${spaceId}`, hold.lock, hold.tenant, spaceId, hold, seconds)
    }
  }

  private bump(
    map: Map<string, Totals>,
    key: string,
    lock: LockKind,
    tenant: string,
    spaceId: string | undefined,
    hold: Hold,
    seconds: number,
  ): void {
    let totals = map.get(key)
    if (totals === undefined) {
      const full = map.size >= MAX_TRACKED
      const slot = full ? `${lock}\u0000${OVERFLOW_KEY}` : key
      totals = map.get(slot)
      if (totals === undefined) {
        totals = {
          lock,
          tenant: full ? OVERFLOW_KEY : tenant,
          spaceId: full && spaceId !== undefined ? OVERFLOW_KEY : spaceId,
          holds: 0, holdSeconds: 0, maxHoldSeconds: 0, waitSeconds: 0,
        }
        map.set(slot, totals)
      }
    }
    totals.holds += 1
    totals.holdSeconds += seconds
    totals.maxHoldSeconds = Math.max(totals.maxHoldSeconds, seconds)
    totals.waitSeconds += hold.waitSeconds
  }

  /** Logs the top entries of the window that ends at `at` and starts a new one. */
  flush(at: number): void {
    const started = this.startedAt
    if (started === undefined) return
    const windowSeconds = Math.round((at - started) / 1000)
    for (const [scope, map] of [["tenant", this.tenants], ["space", this.spaces]] as const) {
      const ranked = [...map.values()].sort((a, b) => b.holdSeconds - a.holdSeconds).slice(0, TOP_N)
      ranked.forEach((totals, index) => {
        log.info("lock.hold_top", {
          window_seconds: windowSeconds,
          scope,
          rank: index + 1,
          lock: totals.lock,
          tenant: totals.tenant,
          space_id: totals.spaceId,
          holds: totals.holds,
          hold_seconds_total: round(totals.holdSeconds),
          hold_seconds_max: round(totals.maxHoldSeconds),
          wait_seconds_total: round(totals.waitSeconds),
          tracked: map.size,
        })
      })
      map.clear()
    }
    this.startedAt = undefined
  }

  reset(): void {
    this.startedAt = undefined
    this.tenants.clear()
    this.spaces.clear()
  }
}

function round(seconds: number): number {
  return Math.round(seconds * 1e6) / 1e6
}

const holdWindow = new HoldWindow()

/** Test helper: logs the current window now instead of at the next observation after `WINDOW_MS`. */
export function flushLockHoldTopForTests(): void {
  holdWindow.flush(now())
}

/** Test helper: replaces the clock (milliseconds) and clears the window. Pass undefined to restore. */
export function setLockClockForTests(clock: (() => number) | undefined): void {
  now = clock ?? (() => performance.now())
  holdWindow.reset()
}
