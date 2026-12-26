import { runAcrossAllTenants } from "@mirabase/database"

import { reconcileStorageStep } from "./storage-usage.js"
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

/**
 * Runs one retention step. A failure is logged under `event`, counts as nothing deleted and is tried again by the next
 * run: the steps have nothing to do with each other, so one that keeps failing must not stop the others. No step starts
 * once the run is aborted.
 */
async function isolatedStep(signal: AbortSignal, event: string, step: () => Promise<number>): Promise<number> {
  if (signal.aborted) return 0
  try {
    return await step()
  } catch (error) {
    log.error(event, undefined, error)
    return 0
  }
}

/**
 * The worker's hourly retention run: the ledgers every deployment writes, the developer API's tables, then billing.
 * Each step is isolated (`isolatedStep`), so the run does not throw; a failure is in the log under the step's event.
 */
export async function sweepWorkerRetention(engine: Engine, signal: AbortSignal, billing?: BillingSweepRunner): Promise<void> {
  const calls = await isolatedStep(signal, "provider_calls.retention_failed", () => sweepExpiredProviderCallEvents(engine.db, { signal }))
  if (calls > 0) log.info("provider_calls.retention_swept", { deleted: calls, retention_days: PROVIDER_CALL_RETENTION_DAYS })
  // Deleting on write covers only tenants that still ask questions; this sweep removes expired questions for the rest.
  const questions = await isolatedStep(signal, "answer_question_log.retention_failed", () => sweepExpiredAnswerQuestions(engine.db, { signal }))
  if (questions > 0) log.info("answer_question_log.retention_swept", { deleted: questions })
  await sweepDeveloperRetention(engine, signal)
  const usage = await isolatedStep(signal, "request_usage.retention_failed", () => sweepExpiredRequestUsage(engine.db, { signal }))
  if (usage > 0) log.info("request_usage.retention_swept", { deleted: usage })
  await isolatedStep(signal, "cost_alerts.retention_failed", () => sweepExpiredCostAlerts(engine.db))
  await sweepBillingStep(engine, signal, billing)
}

/**
 * Retention for the developer API, one part of `sweepWorkerRetention`. Each step is isolated, and a no-op when its switch
 * is off.
 *
 * The steps for product analytics and closed-account tombstones belong to the hosted build (`hosted-seam/ports.ts`).
 * The billing sweep is not part of this chain: `sweepBillingStep` runs it as its own step.
 */
export async function sweepDeveloperRetention(engine: Engine, signal: AbortSignal): Promise<void> {
  const hosted = hostedPorts()
  const step = (event: string, run: () => Promise<number>): Promise<number> => isolatedStep(signal, event, run)
  /** A step of the developer API's own tables: nothing to do while it is off. */
  const developerStep = (event: string, run: () => Promise<number>): Promise<number> => engine.changeFeed.enabled ? step(event, run) : Promise.resolve(0)
  const expiredAccess = await step("access_events.retention_failed", () => sweepExpiredAccessEvents(engine, { signal }))
  if (expiredAccess > 0) log.info("access_events.retention_swept", { deleted: expiredAccess })
  const expiredRequests = await developerStep("request_logs.retention_failed", () => sweepExpiredRequestLogs(engine, { signal }))
  if (expiredRequests > 0) log.info("request_logs.retention_swept", { deleted: expiredRequests })
  // The query text of search traces is the caller's content and is kept as long as the request log; the rows stay.
  const clearedQueries = await developerStep("recall_traces.query_retention_failed", () => sweepExpiredTraceQueries(engine, { signal }))
  if (clearedQueries > 0) log.info("recall_traces.query_retention_swept", { cleared: clearedQueries })
  // Job run history and retrieval traces: 90 days unless `MIRABASE_HISTORY_RETENTION_DAYS` says otherwise. Traces only
  // with the developer API on; job runs in every edition.
  const historyDays = historyRetentionDays(engine.env)
  const expiredRuns = await step("job_runs.retention_failed", () => sweepExpiredJobRuns(engine, { signal, retentionDays: historyDays }))
  if (expiredRuns > 0) log.info("job_runs.retention_swept", { deleted: expiredRuns, retention_days: historyDays })
  const expiredTraces = await step("recall_traces.retention_failed", () => sweepExpiredRecallTraces(engine, { signal, retentionDays: historyDays }))
  if (expiredTraces > 0) log.info("recall_traces.retention_swept", { deleted: expiredTraces, retention_days: historyDays })
  // What processing left behind for file versions that have been replaced: 30 days unless
  // `MIRABASE_PROCESSING_RETENTION_DAYS` says otherwise, never the current version. In every edition.
  const processingDays = processingRetentionDays(engine.env)
  if (processingDays !== undefined) {
    const records = await step("processing_records.retention_failed", () => sweepExpiredProcessingRecords(engine, { signal, retentionDays: processingDays }))
    if (records > 0) log.info("processing_records.retention_swept", { deleted: records, retention_days: processingDays })
    const jobs = await step("jobs.retention_failed", () => sweepExpiredJobs(engine, { signal, retentionDays: processingDays }))
    if (jobs > 0) log.info("jobs.retention_swept", { deleted: jobs, retention_days: processingDays })
  }
  // The sealed copies of expired keys (`sealed-token-retention.ts`): revocation deletes a copy in its own statement,
  // expiry has no statement of its own.
  const sealedCopies = await step("api_keys.sealed_token_sweep_failed", () => sweepExpiredSealedTokens(engine, { signal }))
  if (sealedCopies > 0) log.info("api_keys.sealed_tokens_swept", { cleared: sealedCopies })
  const expiredChanges = await step("change_events.retention_failed", () => sweepExpiredChangeEvents(engine, { signal }))
  if (expiredChanges > 0) log.info("change_events.retention_swept", { deleted: expiredChanges })
  if (hosted !== undefined) {
    const expiredProductEvents = await step("product_events.retention_failed", () => hosted.retention.sweepProductEvents(engine, { signal }))
    if (expiredProductEvents > 0) log.info("product_events.retention_swept", { deleted: expiredProductEvents })
    const expiredLogins = await step("developer_login.retention_failed", () => hosted.retention.sweepConsoleLoginTraces(engine, { signal }))
    if (expiredLogins > 0) log.info("developer_login.retention_swept", { deleted: expiredLogins })
    await developerStep("developer_closed_accounts.retention_failed", async () => {
      const closed = await hosted.retention.sweepClosedAccounts(engine.db)
      const total = closed.tombstones + closed.ledgerRows
      if (total > 0) log.info("developer_closed_accounts.retention_swept", { tombstones: closed.tombstones, ledger_rows: closed.ledgerRows })
      return total
    })
    // Whenever the hosted build has the tables, not only where the switch is on: expired codes and tokens left from a
    // time it was on, or written by the API role while this worker has it off, still age out.
    const oauth = await step("mcp_oauth.retention_failed", async () => await hosted.retention.sweepMcpOAuth?.(engine) ?? 0)
    if (oauth > 0) log.info("mcp_oauth.retention_swept", { deleted: oauth })
  }
  await step("branches.retention_failed", async () => (await sweepExpiredBranches(engine, { signal })).released)
  // Export artifacts: the object is deleted first, then the columns are cleared; the job row itself is deleted after 7
  // days.
  const artifacts = await developerStep("tree_jobs.export_artifacts_retention_failed", () => sweepExportArtifacts(engine.db, engine.objects, signal))
  if (artifacts > 0) log.info("tree_jobs.export_artifacts_swept", { cleared: artifacts })
  const finishedJobs = await developerStep("tree_jobs.retention_failed", () => sweepFinishedTreeJobs(engine.db, { signal }))
  if (finishedJobs > 0) log.info("tree_jobs.retention_swept", { deleted: finishedJobs })
  const deliveries = await developerStep("webhook_deliveries.retention_failed", () => sweepWebhookDeliveries(engine.db, { signal }))
  if (deliveries > 0) log.info("webhook_deliveries.retention_swept", { deleted: deliveries })
  // Dreaming runs are kept 90 days and dangling derived state is swept daily; statements are sent only when both
  // switches are on.
  await step("memory_dream.retention_failed", async () => {
    await sweepDreamingRetention(engine, signal)
    return 0
  })
}

/**
 * The hourly billing sweep as a step of its own, on the same timer as retention but outside its chain:
 * whatever the retention steps do, this runs, and it never throws. Its sub-steps are isolated and retried inside the
 * sweep; this only catches what escapes them. `billing` is the worker's runner with the
 * operator notification channel; without it the hosted sweep runs with no channel. No hosted build or prepaid tokens off:
 * not a single billing statement.
 *
 * Storage usage is reconciled against what each Space holds first, so billing charges the checked
 * counters; that step is isolated too and never throws.
 */
export async function sweepBillingStep(engine: Engine, signal: AbortSignal, billing?: BillingSweepRunner): Promise<void> {
  await reconcileStorageStep(engine, signal)
  try {
    if (billing !== undefined) await billing(engine, signal)
    else await hostedPorts()?.retention.sweepBilling(engine, signal)
  } catch (error) {
    log.error("billing.sweep_failed", undefined, error)
  }
}
