import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { bindDbToScope, type Db } from "@mirabase/database"
import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "../developer-api/file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "../developer-api/tree-test-support.js"
import { renderPrometheus } from "../observability/metrics.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import {
  checkSpaceStorage, createStorageReconciler, readExpectedSpaceStorage, releaseSpaceStorage, REPAIR_FLOOR_BYTES,
  repairThreshold, storageReconcileMode,
} from "./storage-usage.js"

describe("the setting", () => {
  test("off, report or repair; report by default; anything else stops the worker", () => {
    expect(storageReconcileMode({})).toBe("report")
    expect(storageReconcileMode({ MIRABASE_STORAGE_RECONCILE: "off" })).toBe("off")
    expect(storageReconcileMode({ MIRABASE_STORAGE_RECONCILE: "repair" })).toBe("repair")
    expect(() => storageReconcileMode({ MIRABASE_STORAGE_RECONCILE: "fix" })).toThrow(/MIRABASE_STORAGE_RECONCILE/u)
  })

  test("the repair threshold is max(64 MiB, 10% of what the Space holds)", () => {
    expect(repairThreshold(0)).toBe(REPAIR_FLOOR_BYTES)
    expect(repairThreshold(10 * REPAIR_FLOOR_BYTES)).toBe(REPAIR_FLOOR_BYTES)
    expect(repairThreshold(20 * REPAIR_FLOOR_BYTES)).toBe(2 * REPAIR_FLOOR_BYTES)
  })
})

describe("against a Space", () => {
  let fixture: ApiKeyFixture
  let admin: SeededApiKey
  let files: FileClient
  let db: Db

  beforeEach(async () => {
    fixture = await createApiKeyFixture({
      engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    })
    admin = await fixture.seedKey({ principalId: "principal-alice" })
    files = fileClient(fixture.appWithEnv(FILE_ENV), () => admin.token)
    db = bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: TREE_TENANT })
  })

  afterEach(async () => {
    await fixture.close()
  })

  function clamped(): number {
    const line = renderPrometheus().split("\n").find((item) => item.startsWith('mirabase_storage_usage_release_clamped_total{site="entry_purge"}'))
    return line === undefined ? 0 : Number(line.split(" ").at(-1))
  }

  async function counter(): Promise<number> {
    const row = (await fixture.admin.query<{ used: string }>(
      "SELECT used::text FROM api_usage_counters WHERE space_id = $1 AND metric = 'storage_bytes'", [TREE_SPACE],
    )).rows[0]
    return Number(row?.used ?? 0)
  }

  async function setCounter(used: number): Promise<void> {
    await fixture.admin.query(
      "UPDATE api_usage_counters SET used = $2, updated_at = now() WHERE space_id = $1 AND metric = 'storage_bytes'", [TREE_SPACE, used],
    )
  }

  test("what the writes charged is what the Space holds: no difference after writes, an edit and a copy of the bytes", async () => {
    await files.write("/a.md", "hello")
    await files.write("/b.md", "abcdefgh")
    await files.write("/a.md", "hello again")
    await files.write("/c.md", "abcdefgh")
    const expected = await db.transaction((tx) => readExpectedSpaceStorage(tx, TREE_TENANT, TREE_SPACE))
    expect(expected).toBe(await counter())
    const check = await db.transaction((tx) => checkSpaceStorage(tx, { tenant: TREE_TENANT, spaceId: TREE_SPACE, mode: "report" }))
    expect(check).toMatchObject({ delta: 0, stable: false, repaired: false })
  })

  async function episodes(): Promise<readonly { space_id: string; delta_bytes: string; runs: number; repaired: boolean; resolved: boolean }[]> {
    return (await fixture.admin.query<{ space_id: string; delta_bytes: string; runs: number; repaired: boolean; resolved: boolean }>(
      `SELECT space_id, delta_bytes::text, runs, repaired_at IS NOT NULL AS repaired, resolved_at IS NOT NULL AS resolved
         FROM storage_usage_drift ORDER BY first_seen_at, id`,
    )).rows
  }

  test("report never touches the counter; the episode is recorded, and repair (on any reconciler) acts on a stable one", async () => {
    await files.write("/a.md", "hello")
    const held = await counter()
    await setCounter(held + 1000)

    const reporter = createStorageReconciler(fixture.engine, { mode: "report" })
    expect(await reporter.run()).toMatchObject({ drifted: 1, stable: 0, repaired: 0 })
    expect(await reporter.run()).toMatchObject({ drifted: 1, stable: 1, repaired: 0 })
    expect(await counter()).toBe(held + 1000)
    expect(await episodes()).toEqual([{ space_id: TREE_SPACE, delta_bytes: "1000", runs: 2, repaired: false, resolved: false }])

    // A write between two runs: a new episode, not stable yet.
    await files.write("/b.md", "abc")
    await setCounter(held + 3 + 1000)
    // A fresh reconciler (a restart, or another worker) reads the episode from the database.
    const repairer = createStorageReconciler(fixture.engine, { mode: "repair" })
    expect(await repairer.run()).toMatchObject({ drifted: 1, stable: 0, repaired: 0 })
    expect(await createStorageReconciler(fixture.engine, { mode: "repair" }).run()).toMatchObject({ drifted: 1, stable: 1, repaired: 1 })
    expect(await counter()).toBe(held + 3)
    expect(await repairer.run()).toMatchObject({ drifted: 0 })
    expect(await episodes()).toEqual([
      { space_id: TREE_SPACE, delta_bytes: "1000", runs: 2, repaired: false, resolved: true },
      { space_id: TREE_SPACE, delta_bytes: "1000", runs: 2, repaired: true, resolved: true },
    ])
  })

  test("a counter row left on a deleted Space is found, reported, and repaired to nothing whatever its size", async () => {
    await files.write("/a.md", "hello")
    const gone = "col-gone-x5"
    // A deleted Space whose counter row was left behind (the /v1 lifecycle delete did that before it dropped it).
    await fixture.admin.query(
      "INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, $2, 'gone', 'principal-alice')", [gone, TREE_TENANT],
    )
    await fixture.admin.query(
      `INSERT INTO api_usage_counters (tenant, space_id, metric, window_start, used)
       VALUES ($1, $2, 'storage_bytes', 'epoch'::timestamptz, $3)`,
      [TREE_TENANT, gone, REPAIR_FLOOR_BYTES * 3],
    )
    await fixture.admin.query("UPDATE collections SET deleted = TRUE, state = 'deleted', deleted_at = now() WHERE id = $1", [gone])
    const reporter = createStorageReconciler(fixture.engine, { mode: "report" })
    expect(await reporter.run()).toMatchObject({ gone: 1, drifted: 1, stable: 0 })
    const repairer = createStorageReconciler(fixture.engine, { mode: "repair" })
    expect(await repairer.run()).toMatchObject({ gone: 1, stable: 1, repaired: 1 })
    expect((await fixture.admin.query("SELECT 1 FROM api_usage_counters WHERE space_id = $1", [gone])).rows).toEqual([])
    expect(await repairer.run()).toMatchObject({ gone: 0, drifted: 0 })
    const recorded = (await fixture.admin.query<{ space_state: string; delta_bytes: string; repaired: boolean }>(
      "SELECT space_state, delta_bytes::text, repaired_at IS NOT NULL AS repaired FROM storage_usage_drift WHERE space_id = $1", [gone],
    )).rows
    expect(recorded).toEqual([{ space_state: "gone", delta_bytes: String(REPAIR_FLOOR_BYTES * 3), repaired: true }])
  })

  test("a difference above the threshold is reported, never repaired by the worker; the operator mode sets it", async () => {
    await files.write("/a.md", "hello")
    const held = await counter()
    await setCounter(held + REPAIR_FLOOR_BYTES + 1)
    const repairer = createStorageReconciler(fixture.engine, { mode: "repair" })
    await repairer.run()
    expect(await repairer.run()).toMatchObject({ stable: 1, repaired: 0 })
    expect(renderPrometheus()).toMatch(/mirabase_storage_usage_stable_drift_total\{space_state="active",repairable="no"\} [1-9]/u)
    expect(await counter()).toBe(held + REPAIR_FLOOR_BYTES + 1)
    const applied = await db.transaction((tx) => checkSpaceStorage(tx, { tenant: TREE_TENANT, spaceId: TREE_SPACE, mode: "apply" }))
    expect(applied).toMatchObject({ delta: REPAIR_FLOOR_BYTES + 1, repaired: true })
    expect(await counter()).toBe(held)
  })

  test("a pass over more Spaces than one run checks goes on in the next worker process", async () => {
    await fixture.admin.query("INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ('zz-last', $1, 'last', 'principal-alice')", [TREE_TENANT])
    const spaces = (await fixture.admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM collections WHERE deleted = FALSE AND state = 'active'")).rows[0]?.n ?? 0
    // Only that Space has drifted. Every run is a new process that checks one Space, and all of them get their turn.
    await fixture.admin.query(
      `INSERT INTO api_usage_counters (tenant, space_id, metric, window_start, used) VALUES ($1, 'zz-last', 'storage_bytes', 'epoch'::timestamptz, 7)`, [TREE_TENANT])
    const drifted: number[] = []
    for (let run = 0; run < spaces; run += 1) {
      drifted.push((await createStorageReconciler(fixture.engine, { mode: "report", maxSpaces: 1 }).run()).drifted)
    }
    expect(drifted.filter((count) => count > 0)).toEqual([1])
  })

  test("off does nothing", async () => {
    await files.write("/a.md", "hello")
    await setCounter(1)
    expect(await createStorageReconciler(fixture.engine, { mode: "off" }).run()).toMatchObject({ checked: 0 })
  })

  test("a release below zero is still clamped to zero, and now counted", async () => {
    await files.write("/a.md", "hello")
    const before = clamped()
    await db.transaction((tx) => releaseSpaceStorage(tx, { tenantId: TREE_TENANT, spaceId: TREE_SPACE, amount: 1_000_000 }, "entry_purge"))
    expect(await counter()).toBe(0)
    expect(clamped()).toBe(before + 1)
    await files.write("/b.md", "abc")
    expect(await counter()).toBe(3)
    const again = clamped()
    await db.transaction((tx) => releaseSpaceStorage(tx, { tenantId: TREE_TENANT, spaceId: TREE_SPACE, amount: 1 }, "entry_purge"))
    expect(clamped()).toBe(again)
  })
})
