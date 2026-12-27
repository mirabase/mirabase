import { runAcrossAllTenants } from "@mirabase/database"

import { reconcileStorage } from "./storage-usage.js"
import type { Engine } from "../engine.js"
import { sweepExpiredBranches } from "./branch-retention.js"
import { sweepExpiredCostAlerts } from "../costs/alert-dispatch.js"
import { sweepExpiredRequestUsage } from "../costs/request-meter.js"
import { log } from "../observability/logger.js"
import { sweepExpiredAccessEvents } from "./access-event-retention.js"
import { sweepExpiredAnswerQuestions } from "./answer-question-log.js"
import { PROVIDER_CALL_RETENTION_DAYS, sweepExpiredProviderCallEvents } from "./provider-call-events.js"
import { sweepExpiredSealedTokens } from "./sealed-token-retention.js"
import { sweepFinishedTreeJobs } from "../tree-jobs/store.js"
import { sweepExportArtifacts } from "../tree-jobs/export-store.js"
import { sweepWebhookDeliveries } from "../webhooks/store.js"
import { sweepDreamingRetention } from "../dreaming/index.js"
import { hostedPorts, type BillingSweepRunner } from "../hosted-seam/ports.js"
import { sweepExpiredRequestLogs } from "../request-logs/store.js"
import { sweepExpiredTraceQueries } from "../request-logs/trace-retention.js"
import { historyRetentionDays, sweepExpiredJobRuns, sweepExpiredRecallTraces } from "./history-retention.js"
import { processingRetentionDays, sweepExpiredJobs, sweepExpiredProcessingRecords } from "./processing-record-retention.js"
import { runRetentionStep, type RetentionLimits, type RetentionStep } from "./retention-run.js"
import { CHANGE_EVENT_RETENTION_DAYS } from "./change-event-retention-days.js"

/** Change events are kept for 90 days (`change-event-retention-days.ts`); an expired cursor gets 410 `cursor_expired`. */
export { CHANGE_EVENT_RETENTION_DAYS }

const RETENTION_BATCH = 1_000
const RETENTION_MAX_BATCHES = 100

/**
 * Deletes expired change events across tenants. `space_change_heads` is untouched and sequence numbers never go back;
 * the read path uses it to detect an expired cursor.
 *
 * The table has a lifecycle write fence: deleting rows of a tenant in deletion would throw and roll back the whole
 * batch, so those tenants are filtered out first. One transaction per batch; `SKIP LOCKED` lets replicas work on
 * different rows.
 */
export async function sweepExpiredChangeEvents(
  engine: Pick<Engine, "db" | "changeFeed">,
  input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {},
): Promise<number> {
  if (!engine.changeFeed.enabled) return 0
  const { db } = engine
  const days = input.retentionDays ?? CHANGE_EVENT_RETENTION_DAYS
  let deleted = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const removed = await runAcrossAllTenants("retention-sweep", () =>
      db.transaction(async (tx) => {
        const result = await tx.query<{ readonly seq: string }>(
          `WITH expired AS (
             SELECT event.tenant, event.space_id, event.seq FROM space_change_events AS event
              WHERE event.created_at < now() - make_interval(days => $1)
                AND NOT EXISTS (
                  SELECT 1 FROM tenant_lifecycle_state AS state
                   WHERE state.tenant = event.tenant AND state.state <> 'active'
                )
              ORDER BY event.created_at
              LIMIT $2
              FOR UPDATE OF event SKIP LOCKED
           )
           DELETE FROM space_change_events AS event USING expired
            WHERE event.tenant = expired.tenant AND event.space_id = expired.space_id AND event.seq = expired.seq
           RETURNING event.seq::text AS seq`,
          [days, RETENTION_BATCH],
        )
        return result.rows.length
      }))
    deleted += removed
    if (removed < RETENTION_BATCH) break
  }
  return deleted
}

const MINUTE_MS = 60_000
/** The steps that walk every file or branch; on a large installation their first runs use all of it. */
const WALK_LIMIT_MS = 15 * MINUTE_MS
const BILLING_LIMIT_MS = 30 * MINUTE_MS

type StepRunner = (name: string, failed: string, run: RetentionStep["run"], limitMs?: number) => Promise<number>

function stepRunner(engine: Engine, signal: AbortSignal, limits: RetentionLimits | undefined): StepRunner {
  return (name, failed, run, limitMs) =>
    runRetentionStep(engine.db, signal, { name, failed, run, ...(limitMs === undefined ? {} : { limitMs }) }, limits)
}

/**
 * The worker's hourly retention run: the ledgers every deployment writes, the developer API's tables, then billing.
 * One step after the other, each on its own (`retention-run.ts`): a failure, a time limit or a hang of one does not stop
 * the next, and the run does not throw.
 */
export async function sweepWorkerRetention(
  engine: Engine, signal: AbortSignal, billing?: BillingSweepRunner, limits?: RetentionLimits,
): Promise<void> {
  const step = stepRunner(engine, signal, limits)
  const calls = await step("provider_calls", "provider_calls.retention_failed", (signal) => sweepExpiredProviderCallEvents(engine.db, { signal }))
  if (calls > 0) log.info("provider_calls.retention_swept", { deleted: calls, retention_days: PROVIDER_CALL_RETENTION_DAYS })
  // Deleting on write covers only tenants that still ask questions; this sweep removes expired questions for the rest.
  const questions = await step("answer_question_log", "answer_question_log.retention_failed", (signal) => sweepExpiredAnswerQuestions(engine.db, { signal }))
  if (questions > 0) log.info("answer_question_log.retention_swept", { deleted: questions })
  await sweepDeveloperRetention(engine, signal, limits)
  const usage = await step("request_usage", "request_usage.retention_failed", (signal) => sweepExpiredRequestUsage(engine.db, { signal }))
  if (usage > 0) log.info("request_usage.retention_swept", { deleted: usage })
  await step("cost_alerts", "cost_alerts.retention_failed", () => sweepExpiredCostAlerts(engine.db))
  await sweepBillingStep(engine, signal, billing, limits)
}

/**
 * Retention for the developer API, one part of `sweepWorkerRetention`. Each step is a no-op when its switch is off.
 *
 * The steps for product analytics and closed-account tombstones belong to the hosted build (`hosted-seam/ports.ts`).
 * The billing sweep is not among them (`sweepBillingStep`).
 */
export async function sweepDeveloperRetention(engine: Engine, runSignal: AbortSignal, limits?: RetentionLimits): Promise<void> {
  const hosted = hostedPorts()
  const step = stepRunner(engine, runSignal, limits)
  /** A step of the developer API's own tables: nothing to do while it is off. */
  const developerStep: StepRunner = (...args) => engine.changeFeed.enabled ? step(...args) : Promise.resolve(0)
  const expiredAccess = await step("access_events", "access_events.retention_failed", (signal) => sweepExpiredAccessEvents(engine, { signal }))
  if (expiredAccess > 0) log.info("access_events.retention_swept", { deleted: expiredAccess })
  const expiredRequests = await developerStep("request_logs", "request_logs.retention_failed", (signal) => sweepExpiredRequestLogs(engine, { signal }))
  if (expiredRequests > 0) log.info("request_logs.retention_swept", { deleted: expiredRequests })
  // The query text of search traces is the caller's content and is kept as long as the request log; the rows stay.
  const clearedQueries = await developerStep("recall_trace_queries", "recall_traces.query_retention_failed", (signal) => sweepExpiredTraceQueries(engine, { signal }))
  if (clearedQueries > 0) log.info("recall_traces.query_retention_swept", { cleared: clearedQueries })
  // Job run history and retrieval traces: 90 days unless `MIRABASE_HISTORY_RETENTION_DAYS` says otherwise. Traces only
  // with the developer API on; job runs in every edition.
  const historyDays = historyRetentionDays(engine.env)
  const expiredRuns = await step("job_runs", "job_runs.retention_failed", (signal) => sweepExpiredJobRuns(engine, { signal, retentionDays: historyDays }))
  if (expiredRuns > 0) log.info("job_runs.retention_swept", { deleted: expiredRuns, retention_days: historyDays })
  const expiredTraces = await step("recall_traces", "recall_traces.retention_failed", (signal) => sweepExpiredRecallTraces(engine, { signal, retentionDays: historyDays }))
  if (expiredTraces > 0) log.info("recall_traces.retention_swept", { deleted: expiredTraces, retention_days: historyDays })
  // What processing left behind for file versions that have been replaced: 30 days unless
  // `MIRABASE_PROCESSING_RETENTION_DAYS` says otherwise, never the current version. In every edition.
  const processingDays = processingRetentionDays(engine.env)
  if (processingDays !== undefined) {
    const records = await step("processing_records", "processing_records.retention_failed", (signal) => sweepExpiredProcessingRecords(engine, { signal, retentionDays: processingDays }), WALK_LIMIT_MS)
    if (records > 0) log.info("processing_records.retention_swept", { deleted: records, retention_days: processingDays })
    const jobs = await step("jobs", "jobs.retention_failed", (signal) => sweepExpiredJobs(engine, { signal, retentionDays: processingDays }), WALK_LIMIT_MS)
    if (jobs > 0) log.info("jobs.retention_swept", { deleted: jobs, retention_days: processingDays })
  }
  // The sealed copies of expired keys (`sealed-token-retention.ts`): revocation deletes a copy in its own statement,
  // expiry has no statement of its own.
  const sealedCopies = await step("sealed_tokens", "api_keys.sealed_token_sweep_failed", (signal) => sweepExpiredSealedTokens(engine, { signal }))
  if (sealedCopies > 0) log.info("api_keys.sealed_tokens_swept", { cleared: sealedCopies })
  const expiredChanges = await step("change_events", "change_events.retention_failed", (signal) => sweepExpiredChangeEvents(engine, { signal }))
  if (expiredChanges > 0) log.info("change_events.retention_swept", { deleted: expiredChanges })
  if (hosted !== undefined) {
    const expiredProductEvents = await step("product_events", "product_events.retention_failed", (signal) => hosted.retention.sweepProductEvents(engine, { signal }))
    if (expiredProductEvents > 0) log.info("product_events.retention_swept", { deleted: expiredProductEvents })
    const expiredLogins = await step("developer_login", "developer_login.retention_failed", (signal) => hosted.retention.sweepConsoleLoginTraces(engine, { signal }))
    if (expiredLogins > 0) log.info("developer_login.retention_swept", { deleted: expiredLogins })
    await developerStep("developer_closed_accounts", "developer_closed_accounts.retention_failed", async () => {
      const closed = await hosted.retention.sweepClosedAccounts(engine.db)
      const total = closed.tombstones + closed.ledgerRows
      if (total > 0) log.info("developer_closed_accounts.retention_swept", { tombstones: closed.tombstones, ledger_rows: closed.ledgerRows })
      return total
    })
    // Whenever the hosted build has the tables, not only where the switch is on: expired codes and tokens left from a
    // time it was on, or written by the API role while this worker has it off, still age out.
    const oauth = await step("mcp_oauth", "mcp_oauth.retention_failed", async () => await hosted.retention.sweepMcpOAuth?.(engine) ?? 0)
    if (oauth > 0) log.info("mcp_oauth.retention_swept", { deleted: oauth })
  }
  await step("branches", "branches.retention_failed", async (signal) => (await sweepExpiredBranches(engine, { signal })).released, WALK_LIMIT_MS)
  // Export artifacts: the object is deleted first, then the columns are cleared; the job row itself is deleted after 7
  // days.
  const artifacts = await developerStep("export_artifacts", "tree_jobs.export_artifacts_retention_failed", (signal) => sweepExportArtifacts(engine.db, engine.objects, signal))
  if (artifacts > 0) log.info("tree_jobs.export_artifacts_swept", { cleared: artifacts })
  const finishedJobs = await developerStep("tree_jobs", "tree_jobs.retention_failed", (signal) => sweepFinishedTreeJobs(engine.db, { signal }))
  if (finishedJobs > 0) log.info("tree_jobs.retention_swept", { deleted: finishedJobs })
  const deliveries = await developerStep("webhook_deliveries", "webhook_deliveries.retention_failed", (signal) => sweepWebhookDeliveries(engine.db, { signal }))
  if (deliveries > 0) log.info("webhook_deliveries.retention_swept", { deleted: deliveries })
  // Dreaming runs are kept 90 days and dangling derived state is swept daily; statements are sent only when both
  // switches are on.
  await step("memory_dream", "memory_dream.retention_failed", (signal) => sweepDreamingRetention(engine, signal))
}

/**
 * The hourly billing sweep, on the same timer as retention: whatever the retention steps do, this runs, and it never
 * throws. Its sub-steps are isolated and retried inside the sweep; the step only catches what escapes them. `billing` is
 * the worker's runner with the operator notification channel; without it the hosted sweep runs with no channel. No hosted
 * build or prepaid tokens off: not a single billing statement.
 *
 * The sweep has many sub-steps and takes an aborted signal for the end of the worker: it leaves out the rest and counts
 * no failure. So the time limit does not abort it. It goes on beside the next runs, which do not start another one.
 *
 * Storage usage is reconciled against what each Space holds first, a step of its own, so billing charges the checked
 * counters.
 */
export async function sweepBillingStep(
  engine: Engine, runSignal: AbortSignal, billing?: BillingSweepRunner, limits?: RetentionLimits,
): Promise<void> {
  await stepRunner(engine, runSignal, limits)("storage_usage", "storage_usage.reconcile_failed", (signal) => reconcileStorage(engine, signal))
  const hosted = hostedPorts()
  if (billing === undefined && hosted === undefined) return
  await runRetentionStep(engine.db, runSignal, {
    name: "billing", failed: "billing.sweep_failed", limitMs: BILLING_LIMIT_MS, outlivesLimit: true,
    run: async (signal) => {
      if (billing !== undefined) await billing(engine, signal)
      else await hosted?.retention.sweepBilling(engine, signal)
      return 0
    },
  }, limits)
}
