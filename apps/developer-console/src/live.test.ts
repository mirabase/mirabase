// The change feed of the Space in view (live.ts): what is asked for and in which order when an engine has less, what
// ends the reading, how one connection serves every tab, and how changes are collected before a page is told.
import assert from "node:assert/strict"
import { afterEach, test } from "node:test"

import { ApiError, type SpaceChange, type SpaceChanges } from "./api.ts"
import { collector, connect, follow, OPS, PENDING_MAX, resetLive, setLivePaused, WAIT_SECONDS, type FollowInput, type LiveBatch } from "./live.ts"

type Asked = { readonly cursor?: string; readonly wait: number; readonly ops?: readonly string[] }
const change = (seq: number, op: SpaceChange["op"] = "update"): SpaceChange => ({ seq, op, entry_id: `e${String(seq)}`, path: `/a/${String(seq)}.md`, created_at: "2026-12-24T10:00:00Z" })

/** Runs `follow` over prepared answers and stops when they are used up. */
async function run(answers: readonly (SpaceChanges | Error)[], cursor?: string) {
  const asked: Asked[] = []
  const told: Parameters<FollowInput["tell"]>[0][] = []
  const slept: number[] = []
  const stop = new AbortController()
  let at = 0
  await follow({
    cursor, ops: 0, signal: stop.signal,
    read: async (query) => {
      const answer = answers[at]
      at += 1
      if (answer === undefined) { stop.abort(); throw new Error("no more") }
      asked.push(query)
      if (answer instanceof Error) throw answer
      return answer
    },
    tell: (heard) => { told.push(heard) },
    sleep: async (ms) => { slept.push(ms) },
    now: () => 0,
  })
  return { asked, told, slept }
}

afterEach(() => { setLivePaused(false); resetLive() })

test("the first read takes the cursor of now, the next ones wait on it", async () => {
  const { asked, told } = await run([{ data: [], cursor: "c1" }, { data: [change(1)], cursor: "c2", has_more: true }, { data: [change(2)], cursor: "c3" }])
  assert.deepEqual(asked.map(({ cursor, wait }) => ({ cursor, wait })), [{ cursor: undefined, wait: 0 }, { cursor: "c1", wait: WAIT_SECONDS }, { cursor: "c2", wait: WAIT_SECONDS }])
  assert.deepEqual(told.map((heard) => [heard.changes.length, heard.cursor, heard.state]), [[0, "c1", "on"], [1, "c2", "on"], [1, "c3", "on"]])
})

test("an engine that does not have memory or processing events on is asked for less, and that is remembered", async () => {
  const refused = new ApiError(422, "validation_error", "ops", "ops")
  const { asked, told, slept } = await run([refused, refused, refused, { data: [], cursor: "c1" }, { data: [change(1)], cursor: "c2" }])
  assert.deepEqual(asked.map((query) => query.ops), [...OPS, undefined])
  assert.equal(told.at(-1)?.ops, OPS.length - 1)
  assert.deepEqual(slept, [], "asking for less is not a failure to wait after")
})

test("a refusal or a missing route turns the feed off: nothing more is asked", async () => {
  for (const [status, code] of [[403, "api_key_required"], [404, "not_found"], [405, "method_not_allowed"]] as const) {
    const { asked, told } = await run([new ApiError(status, code, ""), { data: [], cursor: "never" }])
    assert.equal(asked.length, 1, code)
    assert.deepEqual(told.map((heard) => heard.state), ["off"])
  }
})

test("an answer that is not a feed turns it off instead of being asked for again and again", async () => {
  const { asked, told } = await run([{ data: [] } as unknown as SpaceChanges, { data: [], cursor: "never" }])
  assert.equal(asked.length, 1)
  assert.equal(told.at(-1)?.state, "off")
})

test("an expired cursor makes the pages read everything again and starts from now", async () => {
  const { asked, told } = await run([new ApiError(410, "cursor_expired", ""), { data: [], cursor: "c9" }], "old")
  assert.equal(asked[1]?.cursor, undefined)
  assert.equal(told[0]?.reset, true)
})

test("failures are tried again, each a little later, from the same cursor; a full house waits for a place", async () => {
  const { asked, told, slept } = await run([new ApiError(0, "network_error", ""), new ApiError(502, "unexpected_response", ""), new ApiError(429, "too_many_waiters", ""), { data: [change(1)], cursor: "c2" }], "c1")
  assert.deepEqual(asked.map((query) => query.cursor), ["c1", "c1", "c1", "c1"])
  assert.deepEqual(slept, [2000, 4000, 30_000])
  assert.ok(told.every((heard) => !heard.reset))
})

test("a proxy that answers at once instead of waiting is not asked without a break", async () => {
  const { slept } = await run([{ data: [], cursor: "c1" }, { data: [], cursor: "c1" }, { data: [], cursor: "c1" }])
  assert.deepEqual(slept, [5000, 5000])
})

const settle = () => new Promise((resolve) => { setTimeout(resolve, 20) })

test("one tab asks for all: the lock is taken once, and the next holder goes on from the last cursor", async () => {
  const lines = new Map<string, Set<{ onmessage: ((event: { data: unknown }) => void) | null }>>()
  class Channel {
    onmessage: ((event: { data: unknown }) => void) | null = null
    readonly name: string
    constructor(name: string) { this.name = name; lines.set(name, (lines.get(name) ?? new Set()).add(this)) }
    postMessage(data: unknown) { for (const other of lines.get(this.name) ?? []) if (other !== this) other.onmessage?.({ data }) }
    close() { lines.get(this.name)?.delete(this) }
  }
  let tail: Promise<unknown> = Promise.resolve()
  const names = new Set<string>()
  const locks = {
    request: (name: string, _options: unknown, work: () => Promise<unknown>) => {
      names.add(name)
      const mine = tail.then(work)
      tail = mine.catch(() => undefined)
      return mine
    },
  }
  const before = { channel: Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel"), locks: Object.getOwnPropertyDescriptor(navigator, "locks") }
  Object.defineProperty(globalThis, "BroadcastChannel", { value: Channel, configurable: true })
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true })
  try {
    const asked: (string | undefined)[][] = [[], []]
    const tab = (at: number) => ({
      changes: async (_space: string, query: Asked, signal?: AbortSignal): Promise<SpaceChanges> => {
        asked[at]?.push(query.cursor)
        if (query.cursor === undefined) return { data: [], cursor: "c1" }
        return new Promise((_resolve, reject) => { signal?.addEventListener("abort", () => { reject(new Error("aborted")) }) })
      },
    })
    const closeFirst = connect(tab(0) as never, "team:me", "s1")
    const closeSecond = connect(tab(1) as never, "team:me", "s1")
    await settle()
    assert.deepEqual(asked, [[undefined, "c1"], []], "only the first tab asks")
    closeFirst()
    await settle()
    assert.deepEqual(asked[1], ["c1"], "the second goes on where the first was")
    assert.deepEqual([...names], ["mirabase-live:team:me:s1"], "one lock per account and Space")
    closeSecond()
  } finally {
    if (before.channel === undefined) Reflect.deleteProperty(globalThis, "BroadcastChannel")
    else Object.defineProperty(globalThis, "BroadcastChannel", before.channel)
    if (before.locks === undefined) Reflect.deleteProperty(navigator, "locks")
    else Object.defineProperty(navigator, "locks", before.locks)
  }
})

const batch = (changes: readonly SpaceChange[], reset = false): LiveBatch => ({ spaceId: "s1", changes, reset })

test("changes are collected: a burst is one, the next comes after the gap, and unwanted ones are not told", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const got: LiveBatch[] = []
  const collect = collector((what) => { got.push(what) }, () => ({ wants: (item) => item.op !== "move" }))
  collect.hear(batch([change(1), change(2)]))
  collect.hear(batch([change(3), change(4, "move")]))
  context.mock.timers.tick(300)
  assert.deepEqual(got.map((item) => item.changes.length), [3])
  collect.hear(batch([change(5)]))
  context.mock.timers.tick(2900)
  assert.equal(got.length, 1, "not within three seconds of the last")
  context.mock.timers.tick(200)
  assert.equal(got.length, 2)
  collect.hear(batch([change(6, "move")]))
  context.mock.timers.tick(10_000)
  assert.equal(got.length, 2)
  collect.stop()
})

test("a flood, or a lost cursor, is one reading of everything", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const got: LiveBatch[] = []
  const collect = collector((what) => { got.push(what) }, () => ({}))
  for (let page = 0; page < 8; page += 1) collect.hear(batch(Array.from({ length: 100 }, (_, at) => change(page * 100 + at))))
  assert.ok(800 > PENDING_MAX)
  context.mock.timers.tick(300)
  assert.deepEqual(got, [batch([], true)])
  collect.stop()
})

test("paused, or held by the page: nothing is told, nothing is lost", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const got: LiveBatch[] = []
  let busy = false
  const collect = collector((what) => { got.push(what) }, () => ({ hold: () => busy }))
  setLivePaused(true)
  collect.hear(batch([change(1)]))
  context.mock.timers.tick(20_000)
  assert.equal(got.length, 0)
  setLivePaused(false)
  busy = true
  collect.hear(batch([change(2)]))
  context.mock.timers.tick(20_000)
  assert.equal(got.length, 0)
  busy = false
  context.mock.timers.tick(1000)
  assert.deepEqual(got.map((item) => item.changes.map((one) => one.seq)), [[1, 2]])
  collect.stop()
})
