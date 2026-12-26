import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { bindDbToScope } from "@mirabase/database"
import type { Db } from "@mirabase/database"
import { afterEach, beforeEach, expect, test } from "vitest"

import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import type { Engine } from "../engine.js"
import { createEngine, withEngineTenant } from "../engine.js"
import { createEntry } from "../entries/entry-create.js"
import { processUntilIdle } from "../ingest.js"
import { renderPrometheus, resetMetrics } from "../observability/metrics.js"
import { projectionReconcileFailureKey } from "../processing-contracts/derived-keys.js"
import { TenantIdSchema } from "../access/auth/model.js"
import { createMirabaseTenantLifecyclePort } from "../tenancy/tenant-lifecycle.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { runProjectionReconcileSweep } from "./reconcile-schedule.js"

// The periodic sweep visits many tenants: one that is closed or fails must not keep the others from their turn.

const INTERVAL = { intervalMs: 60_000 } as const

class FlakyIndex extends FakeSearchIndex {
  readonly listed: string[] = []
  broken: string | undefined
  down = false
  beforeListing: (() => Promise<unknown>) | undefined

  override async listPoints(tenant: string): ReturnType<FakeSearchIndex["listPoints"]> {
    this.listed.push(tenant)
    await this.beforeListing?.()
    return this.down || tenant === this.broken ? Promise.reject(new Error("listing timed out")) : super.listPoints(tenant)
  }

  override hasEntryPoints(tenant: string, entryId: string): Promise<boolean> {
    return this.down ? Promise.reject(new Error("index is down")) : super.hasEntryPoints(tenant, entryId)
  }
}

let engine: Engine
let admin: Db
let root: string
let index: FlakyIndex

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-reconcile-schedule-"))
  index = new FlakyIndex()
  engine = await createEngine(
    { l0Dir: join(root, "l0"), env: { MIRABASE_EMBEDDING: "hash", MIRABASE_RERANK: "none" } },
    { searchIndex: index, entryCentroidIndex: new FakeEntryCentroidIndex(), tenant: "tenant_process" },
  )
  admin = bindDbToScope(engine.db, { kind: "all", reason: "test-fixture" })
  resetMetrics()
})

afterEach(async () => {
  await engine.db.close()
  rmSync(root, { recursive: true, force: true })
  resetMetrics()
})

async function publish(tenant: string): Promise<void> {
  await createEntry(
    withEngineTenant(engine, tenant),
    { input: { kind: "content", content: `a note of ${tenant}` }, source: { source_type: "note" } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await processUntilIdle(engine)
}

test("a tenant that fails is counted and thrown at the end, after the others, and waits its turn in the next sweep", async () => {
  await publish("tenant_a")
  await publish("tenant_b")
  index.broken = "tenant_a"
  await expect(runProjectionReconcileSweep(engine, INTERVAL)).rejects.toThrow("listing timed out")
  expect(index.listed).toEqual(["tenant_a", "tenant_b"])
  expect(renderPrometheus()).toContain('mirabase_projection_reconcile_runs_total{outcome="failed"} 1')

  // A tenant nobody has looked at yet goes before the one that failed.
  await publish("tenant_c")
  index.listed.length = 0
  await expect(runProjectionReconcileSweep(engine, INTERVAL)).rejects.toThrow("listing timed out")
  expect(index.listed).toEqual(["tenant_c", "tenant_a", "tenant_b"])

  index.broken = undefined
  expect(await runProjectionReconcileSweep(engine, INTERVAL)).toMatchObject({ outcome: "succeeded", tenants: 3 })
})

test("an index that is down ends the sweep at the first tenant", async () => {
  await publish("tenant_a")
  await publish("tenant_b")
  index.down = true
  await expect(runProjectionReconcileSweep(engine, INTERVAL)).rejects.toThrow("index is down")
  expect(index.listed).toEqual(["tenant_a"])
  expect(renderPrometheus()).toContain('mirabase_projection_reconcile_runs_total{outcome="failed"} 1')
})

test("a closed tenant is not visited", async () => {
  await publish("tenant_a")
  await publish("tenant_b")
  await admin.query("INSERT INTO tenant_lifecycle_state (tenant, state) VALUES ('tenant_a', 'deleting') ON CONFLICT (tenant) DO UPDATE SET state = 'deleting'")
  expect(await runProjectionReconcileSweep(engine, INTERVAL)).toMatchObject({ outcome: "succeeded", tenants: 1 })
  expect(index.listed).toEqual(["tenant_b"])
})

test("tenant deletion removes the mark of a failed reconciliation", async () => {
  await publish("tenant_a")
  index.broken = "tenant_a"
  await expect(runProjectionReconcileSweep(engine, INTERVAL)).rejects.toThrow("listing timed out")
  const marks = async (): Promise<number> => (await admin.query("SELECT 1 FROM meta WHERE key = $1", [projectionReconcileFailureKey("tenant_a")])).rows.length
  expect(await marks()).toBe(1)
  index.broken = undefined
  await createMirabaseTenantLifecyclePort(engine).deleteTenant({ tenantId: TenantIdSchema.parse("tenant_a") })
  expect(await marks()).toBe(0)
})

test("a tenant deleted while its reconciliation fails gets no mark", async () => {
  await publish("tenant_a")
  index.broken = "tenant_a"
  index.beforeListing = () => admin.query("INSERT INTO tenant_lifecycle_state (tenant, state) VALUES ('tenant_a', 'deleted') ON CONFLICT (tenant) DO UPDATE SET state = 'deleted'")
  await expect(runProjectionReconcileSweep(engine, INTERVAL)).rejects.toThrow("listing timed out")
  expect((await admin.query("SELECT 1 FROM meta WHERE key = $1", [projectionReconcileFailureKey("tenant_a")])).rows).toEqual([])
})
