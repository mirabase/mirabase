import { afterEach, beforeEach, expect, test } from "vitest"

import type { Engine } from "../engine.js"
import { sweepDeveloperRetention, sweepWorkerRetention } from "../lifecycle/change-event-retention.js"
import { captureLogs } from "../observability/logger.js"
import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// The hourly retention run: a step that fails must not stop the ones after it.

let fixture: ApiKeyFixture
let logs: ReturnType<typeof captureLogs>

beforeEach(async () => {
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

test("a developer step that fails is logged and the later steps still run; the next run tries it again", async () => {
  await seedExpired()
  await refuseDeletes("access_events")
  await sweepDeveloperRetention(fixture.engine, signal())
  expect(await rows("access_events")).toBe(1)
  expect(await rows("webhook_deliveries")).toBe(0)
  expect(events()).toContain("access_events.retention_failed")

  await fixture.admin.query("DROP TRIGGER refuse_delete ON access_events")
  await sweepDeveloperRetention(fixture.engine, signal())
  expect(await rows("access_events")).toBe(0)
})

test("the worker's run goes on after a failure in its own steps too, with one log line per failed step", async () => {
  await seedExpired()
  await fixture.admin.query(
    `INSERT INTO provider_call_events (id, stage, provider, model, input_tokens, units, unit, estimated, outcome, created_at)
     VALUES ('pce_old', 'embed_query', 'p', 'm', 1, 1, 'calls', true, 'ok', now() - interval '4000 days')`)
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
  const engine: Engine = {
    ...fixture.engine,
    db: new Proxy(fixture.engine.db, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key)
        if (typeof value !== "function") return value
        return (...args: readonly unknown[]): unknown => {
          controller.abort()
          return Reflect.apply(value, target, args)
        }
      },
    }),
  }
  await sweepDeveloperRetention(engine, controller.signal)
  expect(await rows("access_events")).toBe(0)
  expect(await rows("webhook_deliveries")).toBe(1)
  expect(events().filter((event) => String(event).endsWith("_failed"))).toEqual([])
})
