import { expect, test, vi } from "vitest"
import type { Db, QueryResult, Transaction } from "@mirabase/database"
import { ContendedRetryError, DeferredRetryError, ProviderRateLimitError, ProviderUnavailableError } from "../processing-contracts.js"
import { renderPrometheus, resetMetrics } from "../observability/metrics.js"
import { blockLeasedJob, failLeasedJob, NOT_CONFIGURED_VERSION_ERROR, reclaimExpiredJobs } from "./transitions.js"
import { writeStatusOf } from "../cloud-api/write-status.js"
import { LeaseTokenSchema, WorkerIdSchema, type JobLease, type JobStage } from "./types.js"

function fixture(stage: JobStage, status: "queued" | "failed", attempts: number) {
  const tx: Transaction = {
    async query<Row>(): Promise<QueryResult<Row>> { return { rows: [] } },
    async exec() { return [] },
  }
  const query = vi.spyOn(tx, "query")
  query.mockImplementation(async (sql) => {
    if (sql.startsWith("UPDATE job_runs")) return { rows: [{ id: "run-a" }] }
    if (sql.startsWith("UPDATE versions")) return { rows: [{ id: "version-a" }] }
    if (sql.includes("owns_lease")) return { rows: [{ status: "running", owns_lease: true, lease_active: true, cancel_requested: false }] }
    if (sql.startsWith("UPDATE jobs")) return { rows: [{ status, attempts: attempts + 1 }] }
    return { rows: [] }
  })
  const db: Db = { ...tx, async transaction(callback) { return callback(tx) }, async close() {} }
  const lease: JobLease = {
    id: "job-a", tenant: "tenant-a", entryId: "entry-a", versionId: "version-a", stage, attempts, claimSequence: 1,
    leaseToken: LeaseTokenSchema.parse("00000000-0000-4000-8000-000000000001"),
    workerId: WorkerIdSchema.parse("00000000-0000-4000-8000-000000000002"),
  }
  return { db, lease, query }
}

test.each(["parse", "index", "publish"] as const)("a transient failure of %s backs off 30 then 300 seconds", async (stage) => {
  for (const [attempts, delay] of [[0, 30], [1, 300]] as const) {
    const { db, lease, query } = fixture(stage, "queued", attempts)
    expect(await failLeasedJob(db, lease, new ProviderUnavailableError("upstream unavailable")))
      .toEqual({ kind: "retried", attempts: attempts + 1 })
    const update = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))
    expect(update?.[1]?.[4]).toBe(delay)
    expect(query.mock.calls.some(([sql]) => sql.startsWith("UPDATE versions SET status"))).toBe(false)
  }
})

test.each([
  ["parse", true], ["index", true], ["publish", true],
  ["relate", false], ["snapshot", false], ["classify", false], ["summarize", false], ["distill", false],
] as const)("whether a terminal failure of %s affects the content version: %s", async (stage, failsVersion) => {
  const { db, lease, query } = fixture(stage, "failed", 2)
  expect(await failLeasedJob(db, lease, new Error("processing failed"))).toEqual({ kind: "failed", attempts: 3 })
  const write = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE versions"))
  expect(write !== undefined).toBe(failsVersion)
  if (failsVersion) expect(write?.[1]?.[1]).toBe("version-a")
})

// The Db port checks the retry decision passed to the atomic state transition. The real SQL is covered by tests against
// PostgreSQL.
test.each(["summarize", "classify", "relate"] as const)("a request-content error ends %s at once", async (stage) => {
  for (const code of [413, 415]) {
    const { db, lease, query } = fixture(stage, "failed", 0)
    await failLeasedJob(db, lease, new DeferredRetryError(`llm status ${code}`, 60))
    const update = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))
    expect(update?.[1]?.[5]).toBe(true)
    expect(query.mock.calls.some(([sql]) => sql.startsWith("UPDATE versions"))).toBe(false)
  }
})

test.each([
  new Error("llm status 400"), new Error("llm status 422"),
  new Error("llm status 400 code=Arrearage"), new Error("llm status 400 code=InvalidApiKey"),
  new Error("llm status 400 code=ModelNotFound"), new Error("llm status 400 code=InvalidParameter"),
  Object.assign(new Error("wrong vector dimension"), { status: 400 }),
  new Error("llm status 401"), new Error("HTTP 403"), new Error("HTTP 404"),
  new Error("HTTP 408"), new Error("HTTP 409"), new Error("HTTP 425"),
  new Error("llm status 500"), new Error("model returned 400 tokens"),
  new ProviderRateLimitError("HTTP 429", undefined),
])("side stages do not treat configuration errors, transient errors or plain numbers as request-content errors: %s", async (error) => {
  const { db, lease, query } = fixture("summarize", "queued", 0)
  await failLeasedJob(db, lease, error)
  expect(query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))?.[1]?.[5]).toBe(false)
})

test("relate reads the provider's structured status, and the main chain does not use the side-stage fast termination", async () => {
  const error = Object.assign(new Error("request rejected"), { status: 413 })
  for (const [stage, permanent] of [["relate", true], ["parse", false]] as const) {
    const { db, lease, query } = fixture(stage, "queued", 0)
    await failLeasedJob(db, lease, error)
    expect(query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))?.[1]?.[5]).toBe(permanent)
  }
})

test.each(["summarize", "classify", "relate"] as const)("%s ends at once only on an explicit content-moderation code", async (stage) => {
  const { db, lease, query } = fixture(stage, "failed", 0)
  await failLeasedJob(db, lease, new DeferredRetryError("llm status 400 code=DataInspectionFailed", 60))
  expect(query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))?.[1]?.[5]).toBe(true)
})

test.each(["parse", "index", "publish"] as const)("an edit whose %s fails for good ends failed like a first version, and the entry keeps pointing at it", async (stage) => {
  const { db, lease, query } = fixture(stage, "failed", 2)
  expect(await failLeasedJob(db, lease, new Error("provider failed"))).toEqual({ kind: "failed", attempts: 3 })
  expect(query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))?.[1]?.[2]).toBe(3)
  expect(query.mock.calls.find(([sql]) => sql.startsWith("UPDATE versions"))?.[0]).toContain("status = 'failed'")
  expect(query.mock.calls.some(([sql]) => /^(?:UPDATE entries|INSERT INTO jobs|DELETE)/u.test(sql))).toBe(false)
})

test("a failure that will be tried again leaves the version's state and stores the reason on it", async () => {
  const { db, lease, query } = fixture("index", "queued", 0)
  await failLeasedJob(db, lease, Object.assign(new Error("canceling statement"), { code: "57014", severity: "ERROR" }))
  const write = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE versions"))
  expect(write?.[0]).not.toContain("SET status")
  expect(write?.[1]?.[0]).toMatch(/^indexing_interrupted: /u)
  // Minutes, not seconds: both retries must not fall into the same incident.
  expect(query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))?.[1]?.[4]).toBe(30)
})

test("the main chain and the side stages have three attempts", async () => {
  for (const stage of ["parse", "summarize"] as const) {
    const { db, lease, query } = fixture(stage, "queued", 1)
    await failLeasedJob(db, lease, new Error("provider failed"))
    expect(query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))?.[1]?.[2]).toBe(3)
  }
})

test("processing failure counts are separate for main chain and side stages and count only committed terminal states", async () => {
  resetMetrics()
  for (const stage of ["parse", "summarize", "purge"] as const) {
    const { db, lease } = fixture(stage, "failed", 2)
    await failLeasedJob(db, lease, new Error("failure"))
  }
  const retry = fixture("index", "queued", 0)
  await failLeasedJob(retry.db, retry.lease, new Error("retryable"))
  const rollback = fixture("classify", "failed", 2)
  const db: Db = { ...rollback.db, async transaction(callback) {
    await rollback.db.transaction(callback)
    throw new Error("commit failed")
  } }
  await expect(failLeasedJob(db, rollback.lease, new Error("failure"))).rejects.toThrow("commit failed")
  const lines = renderPrometheus().split("\n").filter((line) => line.startsWith("mirabase_processing_failures_total{"))
  expect(lines).toEqual([
    'mirabase_processing_failures_total{chain="main",stage="parse"} 1',
    'mirabase_processing_failures_total{chain="side",stage="summarize"} 1',
  ])
})

test("a missing-capability finalization whose lease expires while waiting for the entry lock does not fail the version", async () => {
  const { db, lease, query } = fixture("parse", "failed", 0)
  const original = query.getMockImplementation()!
  let expired = false
  query.mockImplementation(async (sql, params) => {
    if (sql.startsWith("WITH locked")) expired = true
    if (sql.startsWith("UPDATE jobs")) return { rows: expired ? [] : [{ id: lease.id }] }
    return original(sql, params)
  })
  expect(await blockLeasedJob(db, lease, "ocr")).toBe(false)
  expect(query.mock.calls.some(([sql]) => sql.startsWith("UPDATE versions"))).toBe(false)
})

// Issue #336: the version's status must name the missing step, not only the job. `blockLeasedJob` writes the error
// that `GET /v2/versions/{id}/status` reads (`write-status.ts`), so the stored text is fed to that reader here.
test.each([
  ["ocr", /^Text recognition for images is not set up on this deployment\./u],
  ["asr", /^Speech recognition is not set up on this deployment\./u],
] as const)("a version blocked on a missing %s step reports that step in its status", async (slot, expected) => {
  const { db, lease, query } = fixture("parse", "failed", 0)
  expect(await blockLeasedJob(db, lease, slot)).toBe(true)
  const write = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE versions"))
  const stored = write?.[1]?.[0]
  if (typeof stored !== "string") throw new Error("blockLeasedJob wrote no version error")
  const status = writeStatusOf({
    entryId: lease.entryId, versionId: lease.versionId, versionStatus: "failed", versionError: stored, publishedAt: null,
    latestVersionId: lease.versionId, currentVersionId: null, fresh: false, active: [], failures: [],
  })
  expect(status).toMatchObject({ state: "failed", retryable: true, error: { code: "not_configured" } })
  expect(status.error?.message).toMatch(expected)
})

test("a version stored with the old slotless not_configured error still reports the generic message", () => {
  const status = writeStatusOf({
    entryId: "entry-a", versionId: "version-a", versionStatus: "failed", versionError: NOT_CONFIGURED_VERSION_ERROR, publishedAt: null,
    latestVersionId: "version-a", currentVersionId: null, fresh: false, active: [], failures: [],
  })
  expect(status.error).toEqual({
    code: "not_configured",
    message: "A processing step this content needs is not set up on this deployment. The file is stored and readable; reprocess it once that step is enabled.",
  })
})

test.each(["parse", "cleanup", "purge", "projection"] as const)("the reclaimer skips a busy %s resource without spending an attempt", async (stage) => {
  resetMetrics()
  const { db, lease, query } = fixture(stage, "failed", 1)
  query.mockImplementation(async (sql) => {
    if (sql.includes("SELECT id, entry_id, version_id")) return { rows: [{
      id: lease.id, entry_id: lease.entryId, version_id: lease.versionId, tenant: lease.tenant, stage: lease.stage,
      attempts: 1, lease_token: lease.leaseToken, cancel_requested: false,
      expired_at: "2026-11-05 00:00:00+00", skipped_resource: stage === "projection" ? "projection" : "entry", job_locked: false,
    }] }
    if (sql.includes("search_projection_outbox")) return { rows: [{ available: false }] }
    if (sql.startsWith("WITH locked")) return { rows: [{ skipped: true }] }
    return { rows: [] }
  })
  expect(await reclaimExpiredJobs(db)).toEqual({ abandoned: 0, requeued: 0, failed: 0, cancelled: 0 })
  expect(query.mock.calls.some(([sql]) => sql.startsWith("UPDATE"))).toBe(false)
  expect(renderPrometheus()).toContain(`mirabase_job_lease_reclaim_skipped_total{resource="${stage === "projection" ? "projection" : "entry"}"} 1`)
})

function expiredFixture(busy = false) {
  const result = fixture("index", "queued", 0)
  const original = result.query.getMockImplementation()!
  result.query.mockImplementation(async (sql, params) => {
    if (sql.includes("SELECT id, entry_id, version_id")) return { rows: [{
      id: result.lease.id, tenant: result.lease.tenant, entry_id: result.lease.entryId, version_id: result.lease.versionId,
      stage: "index", attempts: 0, lease_token: result.lease.leaseToken, cancel_requested: false,
      expired_at: "2026-11-05 00:00:00+00", skipped_resource: busy ? "entry" : null, job_locked: !busy,
    }] }
    if (busy && sql.startsWith("WITH locked")) return { rows: [{ skipped: true }] }
    return original(sql, params)
  })
  return result
}

test("reclaiming a lease spends one attempt, requeues at once and stores the reason on the version", async () => {
  const { db, query } = expiredFixture()
  expect(await reclaimExpiredJobs(db)).toEqual({ abandoned: 1, requeued: 1, failed: 0, cancelled: 0 })
  const params = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))?.[1]
  expect(params?.[2]).toBe(1)
  expect(query.mock.calls.find(([sql]) => sql.startsWith("UPDATE versions"))?.[1]?.[0]).toBe("indexing_interrupted: lease expired")
})

test("reclaim locks the entry with NO KEY UPDATE and at most 100 jobs per batch", async () => {
  const { db, query } = expiredFixture()
  await reclaimExpiredJobs(db)
  expect(query.mock.calls.find(([sql]) => sql.startsWith("WITH locked"))?.[0]).toContain("FOR NO KEY UPDATE SKIP LOCKED")
  const scan = query.mock.calls.find(([sql]) => sql.includes("SELECT id, entry_id, version_id"))
  expect(scan?.[0]).toContain("FOR NO KEY UPDATE SKIP LOCKED")
  expect(scan?.[0]).toContain("FOR UPDATE OF j SKIP LOCKED")
  expect(scan?.[1]?.[3]).toBe(100)
})

test("a rolled-back reclaim transaction does not count reclaim_skipped", async () => {
  resetMetrics()
  const { db } = expiredFixture(true)
  const rollback: Db = { ...db, async transaction(callback) {
    await db.transaction(callback)
    throw new Error("commit failed")
  } }
  await expect(reclaimExpiredJobs(rollback)).rejects.toThrow("commit failed")
  expect(renderPrometheus()).not.toContain('mirabase_job_lease_reclaim_skipped_total{resource=')
})

test("busy resource locks on the first 100 jobs do not block reclaimable jobs behind them", async () => {
  resetMetrics()
  const { db, lease, query } = fixture("parse", "queued", 0)
  const original = query.getMockImplementation()!
  let windows = 0
  query.mockImplementation(async (sql, params) => {
    if (sql.includes("SELECT id, entry_id, version_id")) {
      const busy = windows++ === 0
      return { rows: Array.from({ length: busy ? 100 : 1 }, (_, n) => ({
        id: busy ? `busy-${n}` : "free", tenant: lease.tenant, entry_id: busy ? "busy-entry" : "free-entry",
        version_id: lease.versionId, stage: "parse", attempts: 0, lease_token: lease.leaseToken, cancel_requested: false,
        // The current query returns the scan cursor and the lock result; the older one returns job columns only.
        ...(sql.includes("job_locked") ? {
          expired_at: "2026-11-05 00:00:00.123456+00", skipped_resource: busy ? "entry" : null, job_locked: !busy,
        } : {}),
      })) }
    }
    if (sql.startsWith("WITH locked") && params?.[0] === "busy-entry") return { rows: [{ skipped: true }] }
    return original(sql, params)
  })
  expect(await reclaimExpiredJobs(db)).toEqual({ abandoned: 1, requeued: 1, failed: 0, cancelled: 0 })
  expect(renderPrometheus()).toContain('mirabase_job_lease_reclaim_skipped_total{resource="entry"} 100\n')
})

test("when the transaction adapter reruns the reclaim closure, only the committed skip and failure counts are kept", async () => {
  resetMetrics()
  const skipped = expiredFixture(true)
  const failed = fixture("parse", "failed", 2)
  const original = failed.query.getMockImplementation()!
  failed.query.mockImplementation(async (sql, params) => {
    if (sql.includes("SELECT id, entry_id, version_id")) return { rows: [{
      id: failed.lease.id, tenant: failed.lease.tenant, entry_id: failed.lease.entryId, version_id: failed.lease.versionId,
      stage: "parse", attempts: 2, lease_token: failed.lease.leaseToken, cancel_requested: false,
      expired_at: "2026-11-05 00:00:00+00", skipped_resource: null, job_locked: true,
    }] }
    return original(sql, params)
  })
  // The PostgreSQL adapter does not rerun transactions; this pins the closure re-entry the Db port allows.
  const replaying: Db = { ...failed.db, async transaction(callback) {
    await skipped.db.transaction(callback)
    await failed.db.transaction(callback)
    return failed.db.transaction(callback)
  } }
  expect(await reclaimExpiredJobs(replaying)).toEqual({ abandoned: 1, requeued: 0, failed: 1, cancelled: 0 })
  expect(renderPrometheus()).not.toContain('mirabase_job_lease_reclaim_skipped_total{resource=')
  expect(renderPrometheus()).toContain('mirabase_processing_failures_total{chain="main",stage="parse"} 1\n')
})

test("a lock wait that hits its limit (ContendedRetryError) spends no attempt and is claimed again after the given delay, while a plain 409 spends one", async () => {
  const contended = fixture("purge", "queued", 2)
  await failLeasedJob(contended.db, contended.lease, new ContendedRetryError("tenant lifecycle purge is already in progress", 2.5))
  const params = contended.query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))?.[1]
  // [4] is the delay in seconds before the next claim, [5] is permanent failure and [6] is "spend no attempt".
  expect([params?.[4], params?.[5], params?.[6]]).toEqual([2.5, false, true])
  const plain = fixture("purge", "queued", 2)
  await failLeasedJob(plain.db, plain.lease, Object.assign(new Error("tenant lifecycle purge is already in progress"), { code: "operation_in_progress" }))
  expect(plain.query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))?.[1]?.[6]).toBe(false)
})
