import { afterEach, beforeEach, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import {
  DEFAULT_HISTORY_RETENTION_DAYS,
  JOB_RUN_RETENTION_SETTING,
  historyRetentionDays,
  sweepExpiredJobRuns,
  sweepExpiredRecallTraces,
} from "../lifecycle/history-retention.js"
import { JOB_RUN_RETENTION_SQL } from "../migrations/core-job-run-retention.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"

// core migrations `history-retention` and `job-run-retention`).

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  await fileClient(app, () => admin.token).write("/notes/plan.md", "The launch plan mentions the harbour.")
  await processUntilIdle(fixture.engine)
})

afterEach(async () => { await fixture.close() })

/** Records a finished run of an existing job that ended `hoursAgo` hours ago (terminal runs cannot be updated). */
let runSeq = 0
async function oldRun(hoursAgo: number, jobId?: string): Promise<string> {
  runSeq += 1
  const id = `run_retention_${String(runSeq)}`
  await fixture.admin.query(
    `INSERT INTO job_runs (id, job_id, attempt, lease_token, worker_id, status, started_at, heartbeat_at, lease_expires_at, finished_at)
     SELECT $1, COALESCE($3, (SELECT id FROM jobs ORDER BY id LIMIT 1)), 100 + $4, $1 || '-lease', 'worker-test', 'succeeded',
            now() - make_interval(hours => $2 + 1), now() - make_interval(hours => $2 + 1),
            now() - make_interval(hours => $2), now() - make_interval(hours => $2)`,
    [id, hoursAgo, jobId ?? null, runSeq],
  )
  return id
}

async function runIds(): Promise<readonly string[]> {
  return (await fixture.admin.query<{ readonly id: string }>("SELECT id FROM job_runs WHERE finished_at IS NOT NULL ORDER BY id")).rows.map((row) => row.id)
}

async function search(query: string): Promise<string> {
  const response = await app.request("/v2/retrieval/search", { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ query }) })
  expect(response.status).toBe(200)
  return (await response.json() as { trace_id: string }).trace_id
}

test("the window is 90 days by default, an integer from 7 to 3650 when set, and anything else is refused", () => {
  expect(historyRetentionDays({})).toBe(DEFAULT_HISTORY_RETENTION_DAYS)
  expect(DEFAULT_HISTORY_RETENTION_DAYS).toBe(90)
  expect(historyRetentionDays({ MIRABASE_HISTORY_RETENTION_DAYS: " 30 " })).toBe(30)
  expect(historyRetentionDays({ MIRABASE_HISTORY_RETENTION_DAYS: "3650" })).toBe(3650)
  for (const wrong of ["6", "3651", "0", "-1", "1.5", "ninety", "90d"]) {
    expect(() => historyRetentionDays({ MIRABASE_HISTORY_RETENTION_DAYS: wrong })).toThrow(/MIRABASE_HISTORY_RETENTION_DAYS/u)
  }
  // The trigger and the sweep spell the switch the same way.
  expect(JOB_RUN_RETENTION_SQL).toContain(`current_setting('${JOB_RUN_RETENTION_SETTING}', true)`)
})

test("finished job runs older than the window are deleted in batches; newer ones and the job rows stay", async () => {
  const processed = await runIds()
  expect(processed.length).toBeGreaterThan(0)
  const old = [await oldRun(91 * 24), await oldRun(200 * 24)]
  const middle = await oldRun(10 * 24)
  const jobsBefore = (await fixture.admin.query<{ readonly n: number }>("SELECT count(*)::int AS n FROM jobs")).rows[0]?.n

  expect(await sweepExpiredJobRuns(fixture.engine, { batchSize: 1 })).toBe(2)
  const left = await runIds()
  expect(left).not.toContain(old[0])
  expect(left).not.toContain(old[1])
  expect(left).toEqual([...processed, middle].sort())
  expect((await fixture.admin.query<{ readonly n: number }>("SELECT count(*)::int AS n FROM jobs")).rows[0]?.n).toBe(jobsBefore)
  expect(await sweepExpiredJobRuns(fixture.engine)).toBe(0)

  // A shorter window reaches the newer one; the runs of this test's processing finished moments ago and stay.
  expect(await sweepExpiredJobRuns(fixture.engine, { retentionDays: 30 })).toBe(0)
  expect(await sweepExpiredJobRuns(fixture.engine, { retentionDays: 7 })).toBe(1)
  expect(await runIds()).toEqual(processed)
})

test("job run history stays immutable outside the sweep: no switch, or a run finished within a day, is refused", async () => {
  const old = await oldRun(100 * 24)
  const recent = await oldRun(1)
  await expect(fixture.admin.query("DELETE FROM job_runs WHERE id = $1", [old])).rejects.toThrow(/job run history is immutable/u)
  // With the switch, a run finished an hour ago still cannot go, whatever window a caller asks for.
  await expect(fixture.admin.query(`DO $$ BEGIN
      PERFORM set_config('${JOB_RUN_RETENTION_SETTING}', 'on', true);
      PERFORM set_config('mirabase.tenant', '*', true);
      DELETE FROM job_runs WHERE id = '${recent}';
    END $$`)).rejects.toThrow(/job run history is immutable/u)
  expect(await runIds()).toContain(recent)
  expect(await runIds()).toContain(old)
})

test("the run a queued job still points to is kept", async () => {
  const job = (await fixture.admin.query<{ readonly id: string }>("SELECT id FROM jobs ORDER BY id LIMIT 1")).rows[0]!.id
  const run = await oldRun(120 * 24, job)
  await fixture.admin.query("UPDATE jobs SET status = 'queued', lease_token = $2 WHERE id = $1", [job, run])
  expect(await sweepExpiredJobRuns(fixture.engine)).toBe(0)
  expect(await runIds()).toContain(run)
  await fixture.admin.query("UPDATE jobs SET status = 'succeeded' WHERE id = $1", [job])
  expect(await sweepExpiredJobRuns(fixture.engine)).toBe(1)
})

test("a job with no lease (never claimed again, parked as not_configured) does not keep its old runs", async () => {
  const job = (await fixture.admin.query<{ readonly id: string }>("SELECT id FROM jobs ORDER BY id LIMIT 1")).rows[0]!.id
  const run = await oldRun(120 * 24, job)
  await fixture.admin.query("UPDATE jobs SET status = 'not_configured', lease_token = NULL WHERE id = $1", [job])
  expect(await sweepExpiredJobRuns(fixture.engine)).toBe(1)
  expect(await runIds()).not.toContain(run)
})

test("a tenant that is not active is left to tenant deletion: neither runs nor traces are swept", async () => {
  const run = await oldRun(120 * 24)
  const trace = await search("harbour")
  await fixture.admin.query("UPDATE recall_traces SET created_at = now() - interval '120 days' WHERE id = $1", [trace])
  const tenant = (await fixture.admin.query<{ readonly tenant: string }>("SELECT tenant FROM recall_traces WHERE id = $1", [trace])).rows[0]!.tenant
  await fixture.admin.query(
    "INSERT INTO tenant_lifecycle_state (tenant, state) VALUES ($1, 'deleting') ON CONFLICT (tenant) DO UPDATE SET state = 'deleting'", [tenant])
  expect(await sweepExpiredJobRuns(fixture.engine)).toBe(0)
  expect(await sweepExpiredRecallTraces(fixture.engine)).toBe(0)
  expect(await runIds()).toContain(run)
  await fixture.admin.query("UPDATE tenant_lifecycle_state SET state = 'active' WHERE tenant = $1", [tenant])
  expect(await sweepExpiredJobRuns(fixture.engine)).toBe(1)
  expect(await sweepExpiredRecallTraces(fixture.engine)).toBe(1)
})

test("traces older than the window go with their pack feedback; recent ones and those an artifact derives from stay", async () => {
  const old = await search("harbour")
  const cited = await search("launch")
  const fresh = await search("plan")
  await fixture.admin.query(
    `INSERT INTO context_pack_feedback (pack_id, tenant, principal_id, used_citation_ids)
     SELECT id, tenant, 'principal-alice', ARRAY['c1'] FROM recall_traces WHERE id = $1`, [old])
  await fixture.admin.query(
    `INSERT INTO artifacts (id, tenant, entry_id, version_id, kind, boundary, source_table, source_id, content_hash, created_by_run_id)
     SELECT 'art_trace_retention', tenant, entry_id, version_id, 'trace', 'l2_semantic', 'recall_traces', $1, content_hash, created_by_run_id
       FROM artifacts LIMIT 1`, [cited])
  await fixture.admin.query("UPDATE recall_traces SET created_at = now() - interval '91 days' WHERE id = ANY($1::text[])", [[old, cited]])

  // The App line keeps traces as the user's history.
  const appLine = { db: fixture.engine.db, env: fixture.engine.env, changeFeed: { ...fixture.engine.changeFeed, enabled: false } }
  expect(await sweepExpiredRecallTraces(appLine)).toBe(0)

  expect(await sweepExpiredRecallTraces(fixture.engine)).toBe(1)
  const left = (await fixture.admin.query<{ readonly id: string }>("SELECT id FROM recall_traces WHERE id = ANY($1::text[]) ORDER BY id", [[old, cited, fresh]]))
    .rows.map((row) => row.id)
  expect(left).toEqual([cited, fresh].sort())
  expect((await fixture.admin.query("SELECT 1 FROM context_pack_feedback WHERE pack_id = $1", [old])).rows).toEqual([])
  expect((await app.request(`/v2/retrieval/traces/${old}`, { headers: keyHeaders(admin.token) })).status).toBe(404)
  expect(await sweepExpiredRecallTraces(fixture.engine)).toBe(0)
})
