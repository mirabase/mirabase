import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { captureLogs } from "../observability/logger.js"
import { retentionStepRuns } from "../observability/metric-defs.js"
import { runRetentionStep } from "./retention-run.js"

// How one step of the retention run ends. Against the real tables: `developer-api/retention-steps.test.ts`.

const LIMITS = { limitMs: 1_000, graceMs: 500 }

let db: object
let logs: ReturnType<typeof captureLogs>
let outcomes: string[]

beforeEach(() => {
  vi.useFakeTimers()
  db = {}
  logs = captureLogs()
  outcomes = []
  vi.spyOn(retentionStepRuns, "inc").mockImplementation((labels) => { outcomes.push(labels?.["outcome"] ?? "") })
})

afterEach(() => {
  logs.restore()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const running = (): AbortSignal => new AbortController().signal
const events = (): readonly unknown[] => logs.lines().map((line) => line["event"])

/** A step that works in batches of 5 rows, 300 ms each, and looks at its signal between them. */
async function batches(signal: AbortSignal, count: number): Promise<number> {
  let rows = 0
  for (let batch = 0; batch < count && !signal.aborted; batch += 1) {
    await new Promise((resolve) => setTimeout(resolve, 300))
    rows += 5
  }
  return rows
}

test("a step within its limit returns its rows and leaves no timer behind", async () => {
  const result = runRetentionStep(db, running(), { name: "a", failed: "a.failed", run: (signal) => batches(signal, 2) }, LIMITS)
  await vi.advanceTimersByTimeAsync(600)
  expect(await result).toBe(10)
  expect(outcomes).toEqual(["succeeded"])
  expect(vi.getTimerCount()).toBe(0)
})

test("a step at its limit stops after the batch it is in, and what it did counts", async () => {
  const result = runRetentionStep(db, running(), { name: "a", failed: "a.failed", run: (signal) => batches(signal, 100) }, LIMITS)
  await vi.advanceTimersByTimeAsync(1_200)
  expect(await result).toBe(20)
  expect(outcomes).toEqual(["timed_out"])
  expect(logs.lines()).toContainEqual(expect.objectContaining({ event: "retention.step_timed_out", step: "a", seconds: 1.2, rows: 20 }))
})

test("a step's own limit counts when the run sets none", async () => {
  const result = runRetentionStep(db, running(), { name: "a", failed: "a.failed", limitMs: 600, run: (signal) => batches(signal, 100) })
  await vi.advanceTimersByTimeAsync(600)
  expect(await result).toBe(10)
})

test("a step that fails, also before its first await, is logged under its own event and can run again", async () => {
  const step = { name: "a", failed: "a.failed", run: (): Promise<number> => { throw new Error("broken") } }
  expect(await runRetentionStep(db, running(), step, LIMITS)).toBe(0)
  expect(await runRetentionStep(db, running(), step, LIMITS)).toBe(0)
  expect(outcomes).toEqual(["failed", "failed"])
  expect(events()).toEqual(["a.failed", "a.failed"])
})

test("a step that never ends is left behind, is not started twice, and does not hold up another database's", async () => {
  const hanging = { name: "a", failed: "a.failed", run: () => new Promise<number>(() => undefined) }
  const result = runRetentionStep(db, running(), hanging, LIMITS)
  await vi.advanceTimersByTimeAsync(1_500)
  expect(await result).toBe(0)
  expect(await runRetentionStep(db, running(), hanging, LIMITS)).toBe(0)
  expect(await runRetentionStep(db, running(), { ...hanging, name: "b", run: () => Promise.resolve(1) }, LIMITS)).toBe(1)
  expect(await runRetentionStep({}, running(), { ...hanging, run: () => Promise.resolve(1) }, LIMITS)).toBe(1)
  expect(outcomes).toEqual(["timed_out", "skipped", "succeeded", "succeeded"])
})

test("a step that outlives its limit is not aborted: the run goes on at the limit, and the step to its end", async () => {
  const slow = { name: "a", failed: "a.failed", outlivesLimit: true, run: (signal: AbortSignal) => batches(signal, 5) }
  const result = runRetentionStep(db, running(), slow, LIMITS)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(await result).toBe(0)
  expect(outcomes).toEqual([])
  expect(await runRetentionStep(db, running(), slow, LIMITS)).toBe(0)
  await vi.advanceTimersByTimeAsync(500)
  expect(logs.lines()).toContainEqual(expect.objectContaining({ event: "retention.step_ended_late", step: "a", rows: 25, failed: false }))
  // It is counted by how it ended, not as timed out.
  expect(outcomes).toEqual(["skipped", "succeeded"])
  expect(vi.getTimerCount()).toBe(0)

  const failing = runRetentionStep(db, running(), { ...slow, run: (signal) => batches(signal, 5).then(() => Promise.reject(new Error("refused"))) }, LIMITS)
  await vi.advanceTimersByTimeAsync(1_500)
  expect(await failing).toBe(0)
  expect(outcomes.at(-1)).toBe("failed")

  const worker = new AbortController()
  const stopped = runRetentionStep(db, worker.signal, slow, LIMITS)
  await vi.advanceTimersByTimeAsync(100)
  worker.abort()
  await vi.advanceTimersByTimeAsync(200)
  expect(await stopped).toBe(5)
  expect(outcomes.at(-1)).toBe("stopped")
})

test("a worker that stops ends the step at work and starts no other", async () => {
  const worker = new AbortController()
  const result = runRetentionStep(db, worker.signal, { name: "a", failed: "a.failed", run: (signal) => batches(signal, 100) }, LIMITS)
  await vi.advanceTimersByTimeAsync(100)
  worker.abort()
  await vi.advanceTimersByTimeAsync(200)
  expect(await result).toBe(5)
  const next = vi.fn(() => Promise.resolve(1))
  expect(await runRetentionStep(db, worker.signal, { name: "b", failed: "b.failed", run: next }, LIMITS)).toBe(0)
  expect(next).not.toHaveBeenCalled()
  expect(outcomes).toEqual(["stopped"])
})
