import type { Pool } from "pg"
import { afterEach, beforeEach, expect, test } from "vitest"

import { runAcrossAllTenants, type Db } from "@mirabase/database"

import { connectPgClient, createPgPool, createPoolDb } from "./db-pg.js"
import { measureLock } from "../observability/lock-metrics.js"
import { renderPrometheus, resetMetrics } from "../observability/metrics.js"
import { createScratchSchema, type ScratchSchema } from "../testing/pg-scratch-schema.js"

// The production pool (`createPoolDb`) closes the hold of a lock taken inside one of its transactions when that
// transaction ends. Tests run on the single-connection test database, which has no such wrapper, so the hold path is
// checked here against a real pool and a real lock held by a second connection.

let scratch: ScratchSchema
let pool: Pool
let pooled: Db

beforeEach(async () => {
  resetMetrics()
  scratch = await createScratchSchema("lockhold")
  pool = createPgPool({ ...scratch.config, poolSize: 2, connectTimeoutMs: 10_000, idleTimeoutMs: 30_000 })
  pooled = createPoolDb(pool)
})

afterEach(async () => {
  await pooled.close()
  await scratch.drop()
})

function sample(name: string, labels: string): number {
  const line = renderPrometheus().split("\n").find((candidate) => candidate.startsWith(`${name}{${labels}}`))
  return line === undefined ? Number.NaN : Number(line.split(" ").at(-1))
}

test("wait covers the time another connection held the lock; hold lasts until COMMIT", async () => {
  const holder = await connectPgClient(scratch.config)
  try {
    await holder.query("BEGIN")
    await holder.query("SELECT pg_advisory_xact_lock(424242)")
    const released = new Promise<void>((resolve) => {
      setTimeout(() => { void holder.query("COMMIT").then(() => resolve()) }, 150)
    })
    await runAcrossAllTenants("test-fixture", () => pooled.transaction(async (tx) => {
      await measureLock("billing", "ledger", "tenant-a", [], () => tx.query("SELECT pg_advisory_xact_lock(424242)"))
      await tx.query("SELECT pg_sleep(0.05)")
    }))
    await released
  } finally {
    await holder.end()
  }
  const labels = 'lock="billing",operation="ledger",outcome='
  expect(sample("mirabase_lock_wait_seconds_count", `${labels}"acquired"`)).toBe(1)
  expect(sample("mirabase_lock_wait_seconds_sum", `${labels}"acquired"`)).toBeGreaterThan(0.1)
  expect(sample("mirabase_lock_hold_seconds_count", `${labels}"commit"`)).toBe(1)
  expect(sample("mirabase_lock_hold_seconds_sum", `${labels}"commit"`)).toBeGreaterThanOrEqual(0.05)
})
