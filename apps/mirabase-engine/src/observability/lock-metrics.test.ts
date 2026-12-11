import type { Db, Transaction } from "@mirabase/database"
import { afterEach, beforeEach, expect, test } from "vitest"

import {
  MAX_TRACKED,
  OVERFLOW_KEY,
  TOP_N,
  WINDOW_MS,
  flushLockHoldTopForTests,
  measureLock,
  setLockClockForTests,
  withLockHoldScopes,
} from "./lock-metrics.js"
import { captureLogs } from "./logger.js"
import { renderPrometheus, resetMetrics } from "./metrics.js"

let clock = 0

beforeEach(() => {
  resetMetrics()
  clock = 0
  setLockClockForTests(() => clock)
})

afterEach(() => {
  setLockClockForTests(undefined)
})

const tx: Transaction = {
  query: async () => ({ rows: [] }),
  exec: async () => [],
}

/** A `Db` whose transaction runs the callback and then advances the clock by `commitMs` (the time to COMMIT). */
function fakeDb(commitMs = 0): Db {
  return {
    query: async () => ({ rows: [] }),
    exec: async () => [],
    close: async () => {},
    transaction: async (callback) => {
      const result = await callback(tx)
      clock += commitMs
      return result
    },
  }
}

function sample(text: string, name: string, labels: string, suffix: "count" | "sum"): number | undefined {
  const line = text.split("\n").find((candidate) => candidate.startsWith(`${name}_${suffix}{${labels}}`))
  return line === undefined ? undefined : Number(line.split(" ").at(-1))
}

test("wait and hold are observed per lock, operation and outcome, without a tenant label", async () => {
  const db = withLockHoldScopes(fakeDb(5))
  await db.transaction(async () => {
    await measureLock("space", "entry:update", "tenant-a", ["space-1"], async () => {
      clock += 40
    })
    clock += 100
  })
  const text = renderPrometheus()
  const labels = 'lock="space",operation="entry:update",outcome='
  expect(sample(text, "mirabase_lock_wait_seconds", `${labels}"acquired"`, "count")).toBe(1)
  expect(sample(text, "mirabase_lock_wait_seconds", `${labels}"acquired"`, "sum")).toBeCloseTo(0.04)
  expect(sample(text, "mirabase_lock_hold_seconds", `${labels}"commit"`, "count")).toBe(1)
  expect(sample(text, "mirabase_lock_hold_seconds", `${labels}"commit"`, "sum")).toBeCloseTo(0.105)
  expect(text).not.toContain("tenant-a")
  expect(text).not.toContain("space-1")
})

test("a rolled-back transaction records its hold as rollback and rethrows unchanged", async () => {
  const db = withLockHoldScopes(fakeDb())
  const failure = new Error("boom")
  await expect(db.transaction(async () => {
    await measureLock("billing", "ledger", "tenant-a", [], async () => {})
    clock += 7
    throw failure
  })).rejects.toBe(failure)
  expect(sample(renderPrometheus(), "mirabase_lock_hold_seconds", 'lock="billing",operation="ledger",outcome="rollback"', "sum"))
    .toBeCloseTo(0.007)
})

test("a failed lock statement records a failed wait, no hold, and rethrows", async () => {
  const db = withLockHoldScopes(fakeDb())
  const timeout = Object.assign(new Error("lock timeout"), { code: "55P03" })
  await expect(db.transaction(async () => {
    await measureLock("space", "entry:create", "tenant-a", ["space-1"], async () => {
      clock += 2000
      throw timeout
    })
  })).rejects.toBe(timeout)
  const text = renderPrometheus()
  expect(sample(text, "mirabase_lock_wait_seconds", 'lock="space",operation="entry:create",outcome="failed"', "sum")).toBe(2)
  expect(text).not.toContain("mirabase_lock_hold_seconds_count")
})

test("taking the same lock again in one transaction is not counted twice", async () => {
  const db = withLockHoldScopes(fakeDb())
  await db.transaction(async () => {
    await measureLock("billing", "ledger", "tenant-a", [], async () => {})
    await measureLock("billing", "ledger", "tenant-a", [], async () => {})
  })
  expect(sample(renderPrometheus(), "mirabase_lock_hold_seconds", 'lock="billing",operation="ledger",outcome="commit"', "count")).toBe(1)
})

test("outside a transaction scope only the wait is recorded and the result passes through", async () => {
  const result = await measureLock("space", "entry:create", "tenant-a", ["space-1"], async () => 42)
  expect(result).toBe(42)
  expect(renderPrometheus()).not.toContain("mirabase_lock_hold_seconds_count")
})

test("per-tenant and per-Space totals go to the log as the top N once the window has passed", async () => {
  const captured = captureLogs()
  try {
    const db = withLockHoldScopes(fakeDb())
    const hold = async (tenant: string, space: string, ms: number): Promise<void> => {
      await db.transaction(async () => {
        await measureLock("space", "entry:update", tenant, [space], async () => {})
        clock += ms
      })
    }
    for (let index = 0; index < TOP_N + 3; index += 1) await hold(`tenant-${index}`, `space-${index}`, 10 * (index + 1))
    await hold("tenant-0", "space-0", 1000)
    expect(captured.lines().filter((line) => line["event"] === "lock.hold_top")).toHaveLength(0)
    clock += WINDOW_MS
    await hold("tenant-late", "space-late", 1)
    const top = captured.lines().filter((line) => line["event"] === "lock.hold_top")
    const tenants = top.filter((line) => line["scope"] === "tenant")
    expect(tenants).toHaveLength(TOP_N)
    expect(tenants[0]).toMatchObject({ rank: 1, tenant: "tenant-0", holds: 2, lock: "space" })
    expect(tenants[0]?.["hold_seconds_max"]).toBeCloseTo(1)
    expect(tenants[1]).toMatchObject({ rank: 2, tenant: `tenant-${TOP_N + 2}` })
    const spaces = top.filter((line) => line["scope"] === "space")
    expect(spaces).toHaveLength(TOP_N)
    expect(spaces[0]).toMatchObject({ tenant: "tenant-0", space_id: "space-0" })
    expect(top.some((line) => line["tenant"] === "tenant-late")).toBe(false)
  } finally {
    captured.restore()
  }
})

test("tracking is bounded: tenants beyond the cap fold into one overflow entry", async () => {
  const captured = captureLogs()
  try {
    const db = withLockHoldScopes(fakeDb())
    for (let index = 0; index < MAX_TRACKED + 50; index += 1) {
      await db.transaction(async () => {
        await measureLock("space", "entry:create", `tenant-${index}`, ["space"], async () => {})
        clock += index < MAX_TRACKED ? 1 : 1000
      })
    }
    flushLockHoldTopForTests()
    const first = captured.lines().find((line) => line["event"] === "lock.hold_top" && line["scope"] === "tenant")
    expect(first).toMatchObject({ tenant: OVERFLOW_KEY, holds: 50, tracked: MAX_TRACKED + 1 })
  } finally {
    captured.restore()
  }
})
