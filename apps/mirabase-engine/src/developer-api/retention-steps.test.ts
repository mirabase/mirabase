import { afterEach, beforeEach, expect, test } from "vitest"

import type { Engine } from "../engine.js"
import { sweepDeveloperRetention, sweepWorkerRetention } from "../lifecycle/change-event-retention.js"
import { captureLogs } from "../observability/logger.js"
import { renderPrometheus, resetMetrics } from "../observability/metrics.js"
import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// The hourly retention run: a step that fails must not stop the ones after it.

let fixture: ApiKeyFixture
let logs: ReturnType<typeof captureLogs>

beforeEach(async () => {
  resetMetrics()
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV })
  logs = captureLogs()
})

afterEach(async () => {
  logs.restore()
  await fixture.close()
})

/** Makes every DELETE on `table` fail, as a broken table or a lock timeout would. */
async function refuseDeletes(table: string): Promise<void> {
  await fixture.admin.query(`CREATE OR REPLACE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`)
  await fixture.admin.query(`CREATE TRIGGER refuse_delete BEFORE DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_delete()`)
}

/** The engine with every call to its database going through `around`. */
function engineWith(around: (call: () => unknown) => unknown): Engine {
  const db = new Proxy(fixture.engine.db, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key)
      if (typeof value !== "function") return value
      return (...args: readonly unknown[]): unknown => around(() => Reflect.apply(value, target, args))
    },
  })
  return { ...fixture.engine, db }
}

async function seedProviderCall(): Promise<void> {
  await fixture.admin.query(
    `INSERT INTO provider_call_events (id, stage, provider, model, input_tokens, units, unit, estimated, outcome, created_at)
     VALUES ('pce_old', 'embed_query', 'p', 'm', 1, 1, 'calls', true, 'ok', now() - interval '4000 days')`)
}

/** One row past its retention in the first table of the developer steps, one in a late one, and one after them. */
async function seedExpired(): Promise<void> {
  await fixture.admin.query(
    `INSERT INTO access_events (id, tenant, principal_id, action, resource_kind, created_at)
     VALUES ('acc_old', $1, 'principal-alice', 'read', 'entry', now() - interval '4000 days')`, [TREE_TENANT])
  await fixture.admin.query(
    `INSERT INTO webhooks (tenant, id, space_id, url, ops, principal_id, secret_ciphertext, secret_nonce, cursor_seq, next_attempt_at)
     VALUES ($1, 'whk_old', $2, 'https://hooks.example.com/in', ARRAY['create'], 'principal-alice', decode(repeat('ab', 32), 'hex'),
             decode(repeat('cd', 12), 'hex'), 0, now())`, [TREE_TENANT, TREE_SPACE])
  await fixture.admin.query(
    `INSERT INTO webhook_deliveries (tenant, id, webhook_id, delivery_id, first_seq, last_seq, event_count, attempt, outcome, http_status, duration_ms, created_at)
     VALUES ($1, 'whd_old', 'whk_old', 'dlv_old', 1, 1, 1, 1, 'delivered', 200, 5, now() - interval '400 days')`, [TREE_TENANT])
  await fixture.admin.query(
    "INSERT INTO request_usage_hourly (tenant, hour, route, requests) VALUES ($1, now() - interval '4000 days', '/v2/search', 1)", [TREE_TENANT])
}

async function rows(table: string): Promise<number> {
  return (await fixture.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE created_at < now() - interval '300 days'`)).rows[0]?.n ?? -1
}

async function usageRows(): Promise<number> {
  return (await fixture.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM request_usage_hourly WHERE hour < now() - interval '3000 days'")).rows[0]?.n ?? -1
}

const events = (): readonly unknown[] => logs.lines().map((line) => line["event"])
const signal = (): AbortSignal => new AbortController().signal

/** The value of `mirabase_retention_<name>{step="<step>",...}`; undefined without such a series. */
function metric(name: string, labels: string): number | undefined {
  const line = renderPrometheus().split("\n").find((candidate) => candidate.startsWith(`mirabase_retention_${name}{${labels}} `))
  return line === undefined ? undefined : Number(line.split(" ").at(-1))
}
const outcomes = (step: string, outcome: string): number | undefined => metric("step_runs_total", `step="${step}",outcome="${outcome}"`)

test("a developer step that fails is logged and the later steps still run; the next run tries it again", async () => {
  await seedExpired()
  await refuseDeletes("access_events")
  await sweepDeveloperRetention(fixture.engine, signal())
  expect(await rows("access_events")).toBe(1)
  expect(await rows("webhook_deliveries")).toBe(0)
  expect(events()).toContain("access_events.retention_failed")
  expect(outcomes("access_events", "failed")).toBe(1)
  expect(outcomes("webhook_deliveries", "succeeded")).toBe(1)
  expect(metric("step_rows_total", 'step="webhook_deliveries"')).toBe(1)

  await fixture.admin.query("DROP TRIGGER refuse_delete ON access_events")
  await sweepDeveloperRetention(fixture.engine, signal())
  expect(await rows("access_events")).toBe(0)
})

test("the worker's run goes on after a failure in its own steps too, with one log line per failed step", async () => {
  await seedExpired()
  await seedProviderCall()
  await refuseDeletes("provider_call_events")
  await refuseDeletes("webhook_deliveries")
  let billed = 0
  await sweepWorkerRetention(fixture.engine, signal(), async () => { billed += 1 })
  expect(await rows("access_events")).toBe(0)
  expect(await usageRows()).toBe(0)
  expect(billed).toBe(1)
  expect(events().filter((event) => String(event).endsWith("_failed"))).toEqual(["provider_calls.retention_failed", "webhook_deliveries.retention_failed"])
})

test("no further step starts once the run is aborted", async () => {
  await seedExpired()
  const controller = new AbortController()
  // The stop arrives while the first step is at work.
  const engine = engineWith((call) => {
    controller.abort()
    return call()
  })
  await sweepDeveloperRetention(engine, controller.signal)
  expect(await rows("access_events")).toBe(0)
  expect(await rows("webhook_deliveries")).toBe(1)
  expect(events().filter((event) => String(event).endsWith("_failed"))).toEqual([])
})

test("a step that hangs is left behind after its time limit; the others run, and the next run does not start it twice", async () => {
  await seedExpired()
  await seedProviderCall()
  let release = (): void => undefined
  const released = new Promise<void>((resolve) => { release = resolve })
  // The first statement of the run, in its first step, hangs.
  let calls = 0
  const engine = engineWith((call) => {
    calls += 1
    return calls === 1 ? released.then(call) : call()
  })
  const limits = { limitMs: 2_000, graceMs: 200 }
  let billed = 0
  const run = (): Promise<void> => sweepWorkerRetention(engine, signal(), async () => { billed += 1 }, limits)
  await run()
  expect(await rows("access_events")).toBe(0)
  expect(await usageRows()).toBe(0)
  expect(billed).toBe(1)
  expect(outcomes("provider_calls", "timed_out")).toBe(1)
  expect(events()).toContain("retention.step_left_behind")

  await run()
  expect(billed).toBe(2)
  expect(outcomes("provider_calls", "timed_out")).toBe(1)
  expect(outcomes("provider_calls", "skipped")).toBe(1)

  // It ends on its own once the cause is gone, and the next run starts it again.
  release()
  await expect.poll(() => events()).toContain("retention.step_ended_late")
  await run()
  expect(outcomes("provider_calls", "succeeded")).toBe(1)
  expect(await rows("provider_call_events")).toBe(0)
}, 20_000)

test("a billing sweep over its time limit goes on to its end beside the later runs, and stops with the worker", async () => {
  let release = (): void => undefined
  const released = new Promise<void>((resolve) => { release = resolve })
  // As the hosted sweep does: chores one after the other, and none starts once the signal is aborted.
  const chores: string[] = []
  const signals: AbortSignal[] = []
  const billing = async (_engine: Engine, signal: AbortSignal): Promise<void> => {
    signals.push(signal)
    for (const chore of ["slow", "holds", "lots"]) {
      if (signal.aborted) return
      if (chore === "slow") await released
      chores.push(chore)
    }
  }
  const limits = { limitMs: 2_000, graceMs: 200 }
  const worker = new AbortController()
  await sweepWorkerRetention(fixture.engine, worker.signal, billing, limits)
  expect(events()).toContain("retention.step_left_behind")
  expect(outcomes("billing", "timed_out")).toBeUndefined()

  await seedExpired()
  await sweepWorkerRetention(fixture.engine, worker.signal, billing, limits)
  expect(await rows("access_events")).toBe(0)
  expect(outcomes("billing", "skipped")).toBe(1)
  expect(signals.map((signal) => signal.aborted)).toEqual([false])

  release()
  await expect.poll(() => events()).toContain("retention.step_ended_late")
  expect(chores).toEqual(["slow", "holds", "lots"])
  expect(outcomes("billing", "succeeded")).toBe(1)
  worker.abort()
  expect(signals.map((signal) => signal.aborted)).toEqual([true])
}, 20_000)

test("memory dreaming: runs that cannot be deleted do not keep the daily state sweep from running, and a failed one is tried again within the day", async () => {
  await fixture.admin.query(
    `INSERT INTO memory_dream_runs (tenant, id, space_id, cell, trigger, status, created_at, finished_at)
     VALUES ($1, 'drm_old', $2, 'project', 'schedule', 'succeeded', now() - interval '400 days', now() - interval '400 days')`, [TREE_TENANT, TREE_SPACE])
  // How often a memory was served, of a memory that is gone.
  await fixture.admin.query("INSERT INTO memory_served (tenant, fact_id, space_id) VALUES ($1, 'fact_gone', $2)", [TREE_TENANT, TREE_SPACE])
  await refuseDeletes("memory_dream_runs")
  await refuseDeletes("memory_served")
  const served = async (): Promise<number> => (await fixture.admin.query("SELECT 1 FROM memory_served")).rows.length
  const engine: Engine = { ...fixture.engine, env: { ...fixture.engine.env, MIRABASE_MEMORY_DREAMING: "on" } }
  await sweepDeveloperRetention(engine, signal())
  expect(events()).toContain("memory_dream.retention_failed")
  expect(await served()).toBe(1)

  await fixture.admin.query("DROP TRIGGER refuse_delete ON memory_served")
  await sweepDeveloperRetention(engine, signal())
  expect(await served()).toBe(0)
  expect(await rows("memory_dream_runs")).toBe(1)
})
