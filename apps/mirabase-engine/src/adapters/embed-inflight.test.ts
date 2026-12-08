import { expect, test } from "vitest"

import { runWithJobSignal } from "../jobs/job-signal.js"
import { createEmbedInflight, interactiveEmbedCall } from "./embedding.js"

/** A piece of work that finishes when the test says so, and the order in which the limiter started each one. */
function harness(limit: number) {
  const inflight = createEmbedInflight(limit)
  const started: string[] = []
  const finish = new Map<string, () => void>()
  const run = (name: string, call?: { interactive?: boolean; signal?: AbortSignal }): Promise<string> =>
    inflight.run(() => new Promise<string>((resolve) => {
      started.push(name)
      finish.set(name, () => resolve(name))
    }), call)
  const done = async (name: string): Promise<void> => {
    finish.get(name)?.()
    // Let the release and the next admission run.
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { run, done, started }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

test("a waiting query starts before indexing batches that queued earlier", async () => {
  const { run, done, started } = harness(1)
  const first = run("index-1")
  const second = run("index-2")
  const third = run("index-3")
  const query = run("query", { interactive: true })
  await tick()
  expect(started).toEqual(["index-1"])

  await done("index-1")
  expect(started).toEqual(["index-1", "query"])
  await done("query")
  expect(started).toEqual(["index-1", "query", "index-2"])
  await done("index-2")
  await done("index-3")
  expect(await Promise.all([first, second, third, query])).toEqual(["index-1", "index-2", "index-3", "query"])
})

test("with two or more slots, one is never given to indexing", async () => {
  const { run, done, started } = harness(2)
  void run("index-1")
  void run("index-2")
  await tick()
  // The second slot is free and stays free for a query.
  expect(started).toEqual(["index-1"])

  void run("query", { interactive: true })
  await tick()
  expect(started).toEqual(["index-1", "query"])

  // A query may use every slot; indexing still gets at most `limit - 1`.
  void run("query-2", { interactive: true })
  await done("index-1")
  expect(started).toEqual(["index-1", "query", "query-2"])
  await done("query")
  expect(started).toEqual(["index-1", "query", "query-2", "index-2"])
  await done("query-2")
  await done("index-2")
})

test("indexing uses limit - 1 slots at once", async () => {
  const { run, done, started } = harness(4)
  for (const name of ["a", "b", "c", "d", "e"]) void run(name)
  await tick()
  expect(started).toEqual(["a", "b", "c"])
  await done("b")
  expect(started).toEqual(["a", "b", "c", "d"])
  for (const name of ["a", "c", "d"]) await done(name)
  await done("e")
  expect(started).toEqual(["a", "b", "c", "d", "e"])
})

test("queries keep their own order", async () => {
  const { run, done, started } = harness(1)
  void run("index")
  void run("q1", { interactive: true })
  void run("q2", { interactive: true })
  await tick()
  await done("index")
  await done("q1")
  await done("q2")
  expect(started).toEqual(["index", "q1", "q2"])
})

test("an aborted waiter leaves the queue and never takes a slot", async () => {
  const { run, done, started } = harness(1)
  void run("index-1")
  const gone = new AbortController()
  const waiting = run("query", { interactive: true, signal: gone.signal })
  const refused = waiting.then(() => "ran", (error: unknown) => error)
  void run("index-2")
  await tick()

  gone.abort(new DOMException("deadline", "TimeoutError"))
  const error = await refused
  expect(error).toBeInstanceOf(DOMException)
  expect((error as DOMException).name).toBe("TimeoutError")

  await done("index-1")
  // The slot goes to the next waiter, not to the caller that left.
  expect(started).toEqual(["index-1", "index-2"])
  await done("index-2")
})

test("a signal that is already aborted does not queue", async () => {
  const { run, started } = harness(1)
  const gone = new AbortController()
  gone.abort()
  await expect(run("query", { interactive: true, signal: gone.signal })).rejects.toBeDefined()
  expect(started).toEqual([])
})

test("a failing piece of work frees its slot", async () => {
  const inflight = createEmbedInflight(1)
  await expect(inflight.run(() => Promise.reject(new Error("upstream")))).rejects.toThrow("upstream")
  expect(await inflight.run(() => Promise.resolve("next"))).toBe("next")
})

test("only a query on the request path is interactive", async () => {
  expect(interactiveEmbedCall("query")).toBe(true)
  expect(interactiveEmbedCall("document")).toBe(false)
  // A query embedded by a job (relating entries, consolidation) waits with the indexing work.
  const inJob = await runWithJobSignal(new AbortController().signal, () => Promise.resolve(interactiveEmbedCall("query")))
  expect(inJob).toBe(false)
})
