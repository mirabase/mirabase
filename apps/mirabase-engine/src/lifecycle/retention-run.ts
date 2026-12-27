import { log } from "../observability/logger.js"
import { retentionStepDuration, retentionStepRows, retentionStepRuns } from "../observability/metric-defs.js"

/**
 * One step of the hourly retention run (`change-event-retention.ts`). The steps have nothing to do with each other, so
 * none may stop the others, whatever happens to it:
 *
 * - It fails: logged under its own event, tried again by the next run.
 * - It is slow: at its time limit its signal is aborted, and it stops at the end of the batch it is in, as it does when
 *   the worker stops. What it deleted stays deleted; the next run continues there. A step that takes a stop for the end
 *   of the worker (`outlivesLimit`) is not aborted: at its limit the run goes on without it.
 * - It does not stop: after a grace period the run goes on without it. The next runs do not start it a second time while
 *   it is still at work.
 *
 * No step starts once the worker stops.
 */
export type RetentionStep = {
  /** The label of its metrics: a constant, never built from data. */
  readonly name: string
  /** The log event of a failure. */
  readonly failed: string
  /** Default `STEP_LIMIT_MS`. */
  readonly limitMs?: number
  /**
   * Its signal means only that the worker stops. At the limit it is left at work and goes on to its end, which is when
   * its outcome is counted; the runs that start meanwhile skip it.
   */
  readonly outlivesLimit?: boolean
  /** Returns the rows it deleted or cleared, also when the signal made it stop early. */
  readonly run: (signal: AbortSignal) => Promise<number>
}

/** The same limits for every step of a run, instead of each step's own. Tests only. */
export type RetentionLimits = { readonly limitMs?: number; readonly graceMs?: number }

const STEP_LIMIT_MS = 5 * 60_000
/**
 * Longer than a statement may take (`MIRABASE_DB_STATEMENT_TIMEOUT_MS`, 60 s by default): a step in its last batch ends
 * itself.
 */
const STEP_GRACE_MS = 90_000

/** Steps at work, per database: a step left behind by one run is still in here when the next one starts. */
const working = new WeakMap<object, Map<string, Promise<unknown>>>()

/** Resolves once no step is at work on this database, those left behind by an earlier run included. */
export async function retentionStepsSettled(db: object): Promise<void> {
  await Promise.all(working.get(db)?.values() ?? [])
}

type Outcome = "succeeded" | "failed" | "timed_out" | "stopped" | "skipped"

/** Runs one step; never throws. Returns the rows it reported, 0 when it failed, was left behind or did not start. */
export async function runRetentionStep(
  db: object, runSignal: AbortSignal, step: RetentionStep, limits: RetentionLimits = {},
): Promise<number> {
  if (runSignal.aborted) return 0
  const finished = (outcome: Outcome): void => retentionStepRuns.inc({ step: step.name, outcome })
  const atWork = working.get(db) ?? new Map<string, Promise<unknown>>()
  working.set(db, atWork)
  if (atWork.has(step.name)) {
    log.warn("retention.step_skipped", { step: step.name, reason: "still_running" })
    finished("skipped")
    return 0
  }
  const limitMs = limits.limitMs ?? step.limitMs ?? STEP_LIMIT_MS
  const started = performance.now()
  const seconds = (): number => Math.round((performance.now() - started) / 100) / 10
  const limit = new AbortController()
  const limitTimer = step.outlivesLimit === true ? undefined : setTimeout(() => { limit.abort() }, limitMs)
  limitTimer?.unref()
  let graceTimer: NodeJS.Timeout | undefined
  const leftBehind = new Promise<undefined>((resolve) => {
    graceTimer = setTimeout(() => { resolve(undefined) }, step.outlivesLimit === true ? limitMs : limitMs + (limits.graceMs ?? STEP_GRACE_MS))
    graceTimer.unref()
  })
  const work = (async (): Promise<{ readonly rows: number; readonly error?: unknown }> => {
    try {
      const rows = await step.run(AbortSignal.any([runSignal, limit.signal]))
      if (rows > 0) retentionStepRows.inc({ step: step.name }, rows)
      return { rows }
    } catch (error) {
      log.error(step.failed, undefined, error)
      return { rows: 0, error }
    }
  })().finally(() => { atWork.delete(step.name) })
  atWork.set(step.name, work)
  const ended = (result: Awaited<typeof work>): Outcome => runSignal.aborted ? "stopped" : "error" in result ? "failed" : "succeeded"
  const result = await Promise.race([work, leftBehind])
  clearTimeout(limitTimer)
  clearTimeout(graceTimer)
  retentionStepDuration.observe({ step: step.name }, (performance.now() - started) / 1_000)
  if (result === undefined) {
    log[step.outlivesLimit === true ? "warn" : "error"]("retention.step_left_behind", { step: step.name, seconds: seconds() })
    if (step.outlivesLimit !== true) finished("timed_out")
    void work.then((late) => {
      if (step.outlivesLimit === true) finished(ended(late))
      log.info("retention.step_ended_late", { step: step.name, seconds: seconds(), rows: late.rows, failed: "error" in late })
    })
    return 0
  }
  if (!runSignal.aborted && limit.signal.aborted) {
    log.warn("retention.step_timed_out", { step: step.name, seconds: seconds(), rows: result.rows })
    finished("timed_out")
  } else finished(ended(result))
  return result.rows
}
