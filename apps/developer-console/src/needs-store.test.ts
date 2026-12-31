// What needs a person (shell/needs-store.ts): one read for every Space, counts per Space that are true or marked as
// lower bounds, failed files set aside left out, and independent reads for files and memories. And the modal layer
// count (shell/modal-store.ts), by which the frame learns to make its sidebar and bar inert.
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { modalOpen, openModalLayer } from "./shell/modal-store.ts"
import { loadNeeds, needCount, NEEDS_FRESH_MS, needsNow, refreshNeeds, resetNeeds, viewNeeds, watchTab, type NeedsApi } from "./shell/needs-store.ts"

type Page = { data: unknown[]; next_cursor?: string }
function delayedPage() {
  let resolve!: (page: Page) => void
  let reject!: (error: Error) => void
  const promise = new Promise<Page>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function api(failed: Page, review: Page) {
  const asked: unknown[] = []
  const client = {
    asked,
    entriesEverywhere: async (query: unknown) => { asked.push(query); return failed },
    memoriesEverywhere: async (query: unknown) => { asked.push(query); return review },
  }
  return client as typeof client & NeedsApi
}
const entry = (id: string, space: string) => ({ id, space_id: space })
const memory = (id: string, space: string) => ({ id, space_id: space })
const tick = () => new Promise((resolve) => { setTimeout(resolve, 0) })

beforeEach(() => { resetNeeds() })

test("one read asks for failed files and for memories to review, across every Space", async () => {
  const client = api({ data: [entry("e1", "a"), entry("e2", "b")] }, { data: [memory("m1", "a")] })
  const needs = await loadNeeds(client)
  assert.deepEqual(client.asked, [{ state: "failed" }, { status: "candidate" }])
  assert.ok(needs)
  assert.equal(needs.complete, true)
  assert.deepEqual(needCount(needs, "a"), { failed: { n: 1, exact: true }, review: { n: 1, exact: true } })
  assert.deepEqual(needCount(needs, "b"), { failed: { n: 1, exact: true }, review: { n: 0, exact: true } })
  assert.deepEqual(needCount(needs, "nowhere"), { failed: { n: 0, exact: true }, review: { n: 0, exact: true } })
})

test("a list with a further page makes every count a lower bound", async () => {
  const needs = await loadNeeds(api({ data: [entry("e1", "a")], next_cursor: "next" }, { data: [memory("m1", "a"), memory("m2", "a")] }))
  assert.ok(needs)
  assert.equal(needs.complete, false)
  assert.deepEqual(needCount(needs, "a"), { failed: { n: 1, exact: false }, review: { n: 2, exact: false } })
})

test("when another Space fills the page, the Space in view is read on its own and its counts are exact", async () => {
  const everywhere = api({ data: [entry("b1", "b"), entry("b2", "b")], next_cursor: "next" }, { data: [] })
  const asked: string[] = []
  const client = { ...everywhere,
    findEntries: async (space: string) => { asked.push(`failed ${space}`); return { data: space === "a" ? [entry("a1", "a")] : [entry("b1", "b"), entry("b2", "b"), entry("b3", "b")] } },
    findMemories: async (space: string) => { asked.push(`review ${space}`); return { data: [memory("m1", space)] } },
  } as unknown as NeedsApi
  viewNeeds("a")
  const needs = await loadNeeds(client)
  assert.ok(needs)
  assert.deepEqual(needCount(needs, "a"), { failed: { n: 1, exact: true }, review: { n: 1, exact: true } })
  assert.deepEqual(needCount(needs, "b"), { failed: { n: 2, exact: false }, review: { n: 0, exact: false } })
  viewNeeds("b")
  await tick()
  assert.deepEqual(asked, ["failed a", "review a", "failed b", "review b"])
  const after = needsNow(client)
  assert.ok(after)
  assert.deepEqual(needCount(after, "b"), { failed: { n: 3, exact: true }, review: { n: 1, exact: true } })
  viewNeeds(undefined)
})

test("failed files a person set aside are not counted; memories are", async () => {
  const needs = await loadNeeds(api({ data: [entry("e1", "a"), entry("e2", "a"), entry("e3", "a")] }, { data: [memory("e1", "a")] }))
  assert.ok(needs)
  assert.deepEqual(needCount(needs, "a", ["e1", "e3", "gone"]), { failed: { n: 1, exact: true }, review: { n: 1, exact: true } })
})

test("if both reads fail the first time, nothing is drawn; later the last counts stay, marked incomplete", async () => {
  let fail = true
  const client = {
    entriesEverywhere: async () => { if (fail) throw new Error("unreachable"); return { data: [entry("e1", "a")] } },
    memoriesEverywhere: async () => { if (fail) throw new Error("unreachable"); return { data: [] } },
  } as unknown as NeedsApi
  assert.equal(await loadNeeds(client), undefined, "unknown, not zero")
  fail = false
  const read = await loadNeeds(client)
  assert.equal(read?.failed.length, 1)
  fail = true
  refreshNeeds()
  await tick()
  const kept = await loadNeeds(client)
  assert.equal(kept?.failed.length, 1, "the counts stay as they were")
  assert.equal(kept?.complete, false)
  assert.equal(kept?.failedUnavailable, true)
  assert.equal(kept?.reviewUnavailable, true)
})

test("files arrive while review is pending; a review failure leaves the files visible and Retry clears the error", async () => {
  const delayed = delayedPage()
  let retry = false
  const client = {
    entriesEverywhere: async () => ({ data: [entry("e1", "a")] }),
    memoriesEverywhere: () => retry ? Promise.resolve({ data: [memory("m1", "a")] }) : delayed.promise,
  } as unknown as NeedsApi
  const loading = loadNeeds(client)
  await tick()
  const early = needsNow(client)
  assert.equal(early?.failed[0]?.id, "e1")
  assert.equal(early?.reviewPending, true)
  assert.ok(!early?.reviewUnavailable)
  assert.equal(early?.complete, false)
  delayed.reject(new Error("timeout"))
  const partial = await loading
  assert.ok(partial)
  assert.equal(partial.failed[0]?.id, "e1")
  assert.ok(!partial.reviewPending)
  assert.equal(partial.reviewUnavailable, true)
  assert.equal(needCount(partial, "a").review.exact, false)
  retry = true
  const recovered = await loadNeeds(client)
  assert.equal(recovered?.complete, true)
  assert.ok(!recovered?.reviewUnavailable)
  assert.equal(recovered?.review[0]?.id, "m1")
})

test("a refresh over complete lists keeps the exact counts until both lists arrived", async () => {
  const delayed = delayedPage()
  let again = false
  const client = {
    entriesEverywhere: async () => ({ data: again ? [entry("e1", "a"), entry("e2", "a")] : [entry("e1", "a")] }),
    memoriesEverywhere: () => again ? delayed.promise : Promise.resolve({ data: [memory("m1", "a")] }),
  } as unknown as NeedsApi
  await loadNeeds(client)
  again = true
  const loading = loadNeeds(client)
  await tick()
  const during = needsNow(client)
  assert.ok(during)
  assert.equal(during.complete, true)
  assert.ok(!during.reviewPending)
  assert.deepEqual(needCount(during, "a"), { failed: { n: 1, exact: true }, review: { n: 1, exact: true } })
  delayed.resolve({ data: [] })
  const after = await loading
  assert.ok(after)
  assert.deepEqual(needCount(after, "a"), { failed: { n: 2, exact: true }, review: { n: 0, exact: true } })
})

test("memories arrive before files and stay current if a later file read fails", async () => {
  const delayed = delayedPage()
  let retry = false
  const client = {
    entriesEverywhere: () => { if (retry) throw new Error("timeout"); return delayed.promise },
    memoriesEverywhere: async () => ({ data: [memory(retry ? "m2" : "m1", "a")] }),
  } as unknown as NeedsApi
  const loading = loadNeeds(client)
  await tick()
  const early = needsNow(client)
  assert.equal(early?.review[0]?.id, "m1")
  assert.equal(early?.failedPending, true)
  assert.equal(early?.complete, false)
  delayed.resolve({ data: [entry("e1", "a")] })
  assert.equal((await loading)?.complete, true)
  retry = true
  const partial = await loadNeeds(client)
  assert.equal(partial?.review[0]?.id, "m2")
  assert.equal(partial?.failed[0]?.id, "e1")
  assert.equal(partial?.failedUnavailable, true)
  assert.equal(partial?.complete, false)
})

test("an empty successful list cannot turn an unavailable list into an exact zero", async () => {
  const client = {
    entriesEverywhere: async () => { throw new Error("timeout") },
    memoriesEverywhere: async () => ({ data: [] }),
  } as unknown as NeedsApi
  const partial = await loadNeeds(client)
  assert.ok(partial)
  assert.equal(partial.failedUnavailable, true)
  assert.ok(!partial.reviewUnavailable)
  assert.equal(needCount(partial, "a").failed.exact, false)
})

test("Retry can recover while the other check is still pending, ignoring late results", async () => {
  const held = delayedPage()
  let attempt = 0
  const client = {
    entriesEverywhere: async () => { if (++attempt === 1) throw new Error("timeout"); return { data: [entry("ok", "a")] } },
    memoriesEverywhere: () => attempt === 1 ? held.promise : Promise.resolve({ data: [memory("new", "a")] }),
  } as unknown as NeedsApi
  const earlier = loadNeeds(client)
  await tick()
  refreshNeeds()
  refreshNeeds()
  await tick()
  assert.equal(attempt, 2)
  assert.equal(needsNow(client)?.complete, true)
  held.resolve({ data: [memory("obsolete", "a")] })
  await earlier
  assert.equal(needsNow(client)?.review[0]?.id, "new")
})

test("a hung source cannot block its replacement or contribute old counts when the new read is partial", async () => {
  const delayed = delayedPage()
  const old = {
    entriesEverywhere: async () => ({ data: [entry("old", "a")] }),
    memoriesEverywhere: () => delayed.promise,
  } as unknown as NeedsApi
  const current = {
    entriesEverywhere: async () => { throw new Error("timeout") },
    memoriesEverywhere: async () => ({ data: [memory("new", "a")] }),
  } as unknown as NeedsApi
  const loading = loadNeeds(old)
  await tick()
  const latest = await loadNeeds(current)
  assert.equal(latest?.review[0]?.id, "new")
  assert.deepEqual(latest?.failed, [])
  assert.equal(latest?.failedUnavailable, true)
  assert.equal(needsNow(old), undefined)
  delayed.resolve({ data: [memory("late", "a")] })
  assert.equal(await loading, undefined)
  assert.equal(needsNow(current), latest)
})

test("reset isolates successive accounts even when the same client is reused and the old read finishes last", async () => {
  const delayed = delayedPage()
  let first = true
  const client = {
    entriesEverywhere: async () => ({ data: [entry(first ? "old" : "new", "a")] }),
    memoriesEverywhere: () => first ? delayed.promise : Promise.resolve({ data: [] }),
  } as unknown as NeedsApi
  const loading = loadNeeds(client)
  await tick()
  resetNeeds()
  first = false
  const latest = await loadNeeds(client)
  assert.equal(latest?.failed[0]?.id, "new")
  delayed.reject(new Error("late failure"))
  assert.equal(await loading, undefined)
  assert.equal(needsNow(client), latest)
  assert.equal(latest?.complete, true)
})

test("refresh reads again from the same API; reset drops the counts and the API", async () => {
  const page: Page = { data: [entry("e1", "a")] }
  const client = api(page, { data: [] })
  await loadNeeds(client)
  page.data.push(entry("e2", "a"))
  refreshNeeds()
  await tick()
  await tick()
  assert.equal(client.asked.length, 4)
  resetNeeds()
  refreshNeeds()
  await tick()
  assert.equal(client.asked.length, 4, "nothing is read after a reset")
})

test("several refreshes at one moment are one read: the verb and the frame both hear that a decision was sent", async () => {
  const client = api({ data: [] }, { data: [] })
  await loadNeeds(client)
  refreshNeeds()
  refreshNeeds()
  refreshNeeds()
  await tick()
  await tick()
  assert.equal(client.asked.length, 4, "two requests for the first read, two for all three refreshes")
  refreshNeeds()
  await tick()
  await tick()
  assert.equal(client.asked.length, 6, "a later one reads again")
})

test("the tab comes back after a while: the counts are read again; after a moment they are not", async () => {
  let shown: (() => void) | undefined
  const page = { visibilityState: "visible", addEventListener: (name: string, listener: () => void) => { if (name === "visibilitychange") shown = listener } }
  Object.defineProperty(globalThis, "document", { value: page, configurable: true, writable: true })
  const now = Date.now
  try {
    const client = api({ data: [] }, { data: [] })
    watchTab()
    await loadNeeds(client)
    shown?.()
    await tick()
    assert.equal(client.asked.length, 2, "read a moment ago")
    Date.now = () => now() + NEEDS_FRESH_MS
    page.visibilityState = "hidden"
    shown?.()
    await tick()
    assert.equal(client.asked.length, 2, "going away reads nothing")
    page.visibilityState = "visible"
    shown?.()
    await tick()
    await tick()
    assert.equal(client.asked.length, 4)
  } finally {
    Date.now = now
    Reflect.deleteProperty(globalThis, "document")
  }
})

test("modal layers are counted: open while any is, and closing one twice closes it once", () => {
  assert.equal(modalOpen(), false)
  const first = openModalLayer()
  const second = openModalLayer()
  assert.equal(modalOpen(), true)
  first()
  first()
  assert.equal(modalOpen(), true, "the second layer is still open")
  second()
  assert.equal(modalOpen(), false)
})
