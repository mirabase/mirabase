import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"

import { ENTRY, memoryKit, row, type Call, type Kit } from "./memory-dom-kit.ts"

// The Memory page reads the files only to name where a memory came from: a slow or failed file list never holds back
// the memories, is never said to be a failure of the memories, and is read again by its own Retry.

let kit: Kit
before(async () => { kit = await memoryKit("memory-files-dom") })
after(async () => { await kit.close() })
beforeEach(async () => { await kit.reset() })

const ROWS = [
  row("distill:ent_a:one", "confirmed", "The launch is on Friday", 20, { entry_id: "ent_a" }),
  row("mem_two", "confirmed", "The team has six people", 10, { origin: "direct" }),
]
const PATH = /notes\/plan\.md/u
const text = (host: HTMLElement) => host.querySelector(".x-mem-table")?.textContent ?? ""
const line = (host: HTMLElement) => host.querySelector(".x-mem-unread") as unknown as HTMLElement | null
const fileReads = (calls: readonly Call[]) => calls.filter((call) => call.path === "/v2/entries" && !call.search.includes("state=")).length
const files = (count: number) => [...Array.from({ length: count }, (_unused, at) => ({ ...ENTRY, id: `ent_${String(at)}`, file: { ...ENTRY.file, path: `/notes/${String(at)}.md` } })), ENTRY]

test("the memories are shown while the files are still being read, and the paths follow", async () => {
  const { api, calls, gate } = kit.engine(ROWS)
  let release = (): void => undefined
  const held = new Promise<void>((resolve) => { release = resolve })
  gate.wait = (call) => (call.path === "/v2/entries" ? held : undefined)
  const host = await kit.mount(api, "/memory")
  await kit.until("the memories", () => kit.rows(host).length === 2)
  assert.equal(kit.count(host), "2 in effect")
  assert.doesNotMatch(text(host), PATH)
  assert.equal(line(host), null, "a read on its way is not a failure")
  release()
  await kit.until("the path", () => PATH.test(text(host)))
  assert.equal(calls.some((call) => call.path.endsWith("/tree")), false, "the page draws nothing of the file tree")
})

test("files that arrive before the memories are kept", async () => {
  const { api, gate } = kit.engine(ROWS)
  let release = (): void => undefined
  const held = new Promise<void>((resolve) => { release = resolve })
  gate.wait = (call) => (call.path === "/v2/memories" ? held : undefined)
  const host = await kit.mount(api, "/memory")
  await kit.pause(100)
  release()
  await kit.until("the path", () => PATH.test(text(host)))
})

test("a file list that times out leaves the memories, says that paths are missing, and Retry reads the files alone", async () => {
  const { api, calls, failing } = kit.engine(ROWS)
  failing.add("entries")
  const host = await kit.mount(api, "/memory")
  await kit.until("the line", () => line(host) !== null)
  assert.equal(kit.rows(host).length, 2)
  assert.equal(kit.count(host), "2 in effect")
  assert.match(line(host)?.textContent ?? "", /Some source paths could not be loaded\./u)
  assert.doesNotMatch(host.textContent ?? "", /timed out|Memories could not be loaded|Some memories/u)
  const memoryReads = () => calls.filter((call) => call.path === "/v2/memories" && call.search.includes("space_id")).length
  const before = [memoryReads(), fileReads(calls)]
  await kit.click(kit.button(line(host) as HTMLElement, "Retry"))
  await kit.until("the second refusal", () => fileReads(calls) === (before[1] ?? 0) + 1 && line(host)?.querySelector("[aria-disabled]") === null)
  assert.notEqual(line(host), null, "still said after a Retry that failed")
  failing.clear()
  await kit.click(kit.button(line(host) as HTMLElement, "Retry"))
  await kit.until("the path", () => PATH.test(text(host)))
  assert.equal(line(host), null)
  assert.equal(memoryReads(), before[0], "the memories are not read again")
})

test("a later page of files that fails keeps the files of the pages before it", async () => {
  const entries = files(150)
  const { api, failing } = kit.engine([...ROWS, row("distill:ent_5:x", "confirmed", "The budget is 40,000", 5, { entry_id: "ent_5" })], { entries })
  failing.add("entries:100")
  const host = await kit.mount(api, "/memory")
  await kit.until("the line", () => line(host) !== null)
  assert.match(text(host), /notes\/5\.md/u)
  assert.doesNotMatch(text(host), PATH)
  failing.clear()
  await kit.click(kit.button(line(host) as HTMLElement, "Retry"))
  await kit.until("the other path", () => PATH.test(text(host)))
  assert.match(text(host), /notes\/5\.md/u)
})

test("where no memory in view cites a file, failed files are not mentioned", async () => {
  const { api, calls, failing } = kit.engine(ROWS.slice(1))
  failing.add("entries")
  const host = await kit.mount(api, "/memory")
  await kit.until("the memory", () => kit.rows(host).length === 1 && fileReads(calls) === 1)
  await kit.pause(100)
  assert.equal(line(host), null)
})

test("a memory list that timed out is said to have; a list of Spaces that did is not said to be the memories", async () => {
  const { api, failing } = kit.engine(ROWS)
  failing.add("timeout")
  const host = await kit.mount(api, "/memory")
  await kit.until("the error", () => /memory list timed out/u.test(host.textContent ?? ""))
  assert.equal(line(host), null, "one error at a time")
  failing.clear()
  failing.add("spaces")
  await kit.click(kit.button(host, "Retry"))
  await kit.until("the other error", () => /took too long/u.test(host.textContent ?? ""))
  assert.doesNotMatch(host.textContent ?? "", /memory list timed out/u)
  failing.clear()
  await kit.click(kit.button(host, "Retry"))
  await kit.until("the memories", () => kit.rows(host).length === 2)
})
