// Home's Just changed (pages/home/feed-model.ts): what is one row, what is folded, and which row stands in which
// place; and that every text of Home exists in the three languages.
import assert from "node:assert/strict"
import { test } from "node:test"

import { caughtUp, changedPart, feedRows, fileEvent, firstPlaces, foldedStates, folderOfPath, momentText, nextStep, PLACES, type FeedInput, type Place } from "./pages/home/feed-model.ts"
import { HOME_STRINGS } from "./pages/home/strings.ts"
import type { Entry, Memory } from "./space-data.ts"
import { stringsProblems } from "./x/strings-check.ts"

const at = (hour: number, minute = 0, day = 22): string => new Date(2026, 11, day, hour, minute).toISOString()
const NOW = new Date(2026, 11, 22, 10, 42)

const file = (id: string, path: string, created: string, modified = created, state = "indexed"): Entry => ({
  id, space_id: "sp_a", title: path, created_at: created, file: { path, modified_at: modified }, knowledge: { state },
}) as unknown as Entry
const memory = (id: string, created: string, more: Record<string, unknown> = {}): Memory => ({ id, text: `text ${id}`, status: "confirmed", space_id: "sp_a", created_at: created, ...more }) as unknown as Memory
const input = (over: Partial<FeedInput> = {}): FeedInput => ({
  spaceId: "sp_a", entries: [], memories: [], superseded: [], actors: undefined, ...over,
})
const shape = (over: Partial<FeedInput>): string[] => feedRows(input(over)).map((row) => row.type === "files" ? `files:${row.folder}:${String(row.entries.length)}`
  : row.type === "file" ? `${row.what}:${row.entry.id}` : `memory:${row.memory.id}`)

test("a file is added when its content is as old as the file, changed otherwise", () => {
  assert.deepEqual(fileEvent(file("a", "/a.md", at(9))), { at: at(9), what: "added" })
  assert.deepEqual(fileEvent(file("a", "/a.md", at(9, 0, 20), at(9))), { at: at(9), what: "changed" })
})

test("files added to one folder within an hour of each other are one row; a change is its own row", () => {
  const rows = shape({ entries: [
    file("t1", "/support/transcripts/1.txt", at(8, 50)), file("t2", "/support/transcripts/2.txt", at(8, 20)), file("t3", "/support/transcripts/3.txt", at(7, 40)),
    file("old", "/support/transcripts/0.txt", at(5)), file("p", "/policies/returns.md", at(9), at(9)), file("edit", "/support/transcripts/9.txt", at(8, 0, 1), at(8, 30)),
  ] })
  assert.deepEqual(rows, ["added:p", "files:support/transcripts/:3", "changed:edit", "added:old"])
})

test("files of two folders in the same hour are two rows", () => {
  assert.deepEqual(shape({ entries: [file("a", "/x/a.md", at(9)), file("b", "/y/b.md", at(9, 1)), file("c", "/x/c.md", at(9, 2))] }), ["files:x/:2", "added:b"])
})

test("who changed a file is named only where the edition records it", () => {
  const entries = [file("a", "/a.md", at(8, 0, 20), at(9))]
  const cloud = feedRows(input({ entries }))[0]
  const local = feedRows(input({ entries, actors: new Map([["a", "Dana"]]) }))[0]
  assert.ok(cloud?.type === "file" && local?.type === "file")
  assert.equal(cloud.actor, undefined)
  assert.equal(local.actor, "Dana")
})

test("a memory stays on Home until its end time", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-22T10:00:00Z") })
  const memories = [
    memory("current", at(9), { valid_to: "2026-12-22T18:00:00.001+08:00" }),
    memory("ended", at(8), { valid_to: "2026-12-22T10:00:00Z" }),
    memory("older", at(7), { valid_to: "2026-12-22T09:59:59Z" }),
  ]
  assert.deepEqual(shape({ memories }), ["memory:current"])
  t.mock.timers.tick(1)
  assert.deepEqual(shape({ memories }), [])
})

test("a memory row names its source and the value it replaced; the replaced value is not a row", () => {
  const rows = feedRows(input({
    entries: [file("e1", "/policies/returns.md", at(6))],
    memories: [memory("new", at(9), { supersedes: "old", entry_id: "e1" }), memory("chat", at(8), { origin: "conversation" }), memory("stale", at(7), { replaced_by: "x" }), memory("other", at(7), { space_id: "sp_b" })],
    superseded: [memory("old", at(5), { text: "30 days" })],
  })).filter((row) => row.type === "memory")
  assert.deepEqual(rows.map((row) => [row.memory.id, row.was, row.from]), [
    ["new", "30 days", { entryId: "e1", name: "returns.md" }], ["chat", undefined, "conversation"],
  ])
})

const KEEP = () => false
/** Every step from `places` to rest, as the places that changed. */
function run(places: readonly Place[], rows: ReturnType<typeof feedRows>, held: (at: number) => boolean = KEEP): { readonly places: readonly Place[]; readonly moved: readonly number[] } {
  const moved: number[] = []
  for (let now = places; ;) {
    const step = nextStep(now, rows, held)
    if (step === undefined) return { places: now, moved }
    assert.ok(moved.length < 50, "it comes to rest")
    now = step.places
    moved.push(step.at)
  }
}
const keys = (places: readonly Place[]) => places.map((row) => row?.key.replace(/^file:/u, ""))
const files = (n: number, from = 0) => Array.from({ length: n }, (_, i) => file(`f${String(from + i)}`, `/d${String(from + i)}/a.md`, at(1, from + i)))

test("the places are filled newest first; what is read again unchanged moves nothing", () => {
  const rows = feedRows(input({ entries: files(12) }))
  const places = firstPlaces(rows)
  assert.equal(places.length, PLACES)
  assert.deepEqual(keys(places), ["f11", "f10", "f9", "f8", "f7", "f6", "f5", "f4"])
  assert.equal(nextStep(places, feedRows(input({ entries: files(12) })), KEEP), undefined)
})

test("a new change takes the place of the oldest, one step each; the others stay where they are", () => {
  const before = firstPlaces(feedRows(input({ entries: files(8) })))
  const { places, moved } = run(before, feedRows(input({ entries: files(10) })))
  assert.deepEqual(moved, [7, 6])
  assert.deepEqual(keys(places), ["f7", "f6", "f5", "f4", "f3", "f2", "f9", "f8"])
})

test("a page opened again catches up at once, and what still stands keeps its place", () => {
  const before = firstPlaces(feedRows(input({ entries: files(8) })))
  const rows = feedRows(input({ entries: files(10) }))
  assert.deepEqual(keys(caughtUp(before, rows, KEEP)), ["f7", "f6", "f5", "f4", "f3", "f2", "f9", "f8"])
  // Nothing stood yet: the newest first.
  assert.deepEqual(keys(caughtUp(firstPlaces([]), rows, KEEP)), keys(firstPlaces(rows)))
  // Everything is another file by now.
  assert.deepEqual(new Set(keys(caughtUp(before, feedRows(input({ entries: files(8, 20) })), KEEP))), new Set(keys(firstPlaces(feedRows(input({ entries: files(8, 20) }))))))
  // The place under the pointer is left alone.
  assert.equal(keys(caughtUp(before, rows, (at) => at === 7))[7], "f0")
})

test("a file that changes again changes in its place", () => {
  const before = firstPlaces(feedRows(input({ entries: files(8) })))
  const again = files(8).map((entry) => (entry.id === "f3" ? file("f3", "/d3/a.md", at(1, 3), at(9)) : entry))
  const { places, moved } = run(before, feedRows(input({ entries: again })))
  assert.deepEqual(moved, [4])
  assert.deepEqual(keys(places), keys(before))
  assert.ok(places[4]?.type === "file" && places[4].what === "changed")
})

test("one more file in a folder makes its row grow where it is", () => {
  const two = [file("a", "/x/a.md", at(9)), file("b", "/x/b.md", at(9, 1)), file("c", "/c.md", at(9, 5))]
  const { places, moved } = run(firstPlaces(feedRows(input({ entries: two }))), feedRows(input({ entries: [file("n", "/x/n.md", at(9, 9)), ...two] })))
  assert.deepEqual(moved, [1])
  assert.ok(places[1]?.type === "files" && places[1].entries.length === 3)
})

test("a memory takes the place of the one it replaced", () => {
  const old = memory("old", at(9), { text: "30 days" })
  const before = firstPlaces(feedRows(input({ entries: files(4), memories: [old] })))
  assert.equal(before[0]?.key, "memory:old")
  const { places, moved } = run(before, feedRows(input({ entries: files(4), memories: [memory("new", at(10), { supersedes: "old" })], superseded: [old] })))
  assert.deepEqual(moved, [0])
  assert.ok(places[0]?.type === "memory" && places[0].was === "30 days")
})

test("the place under the pointer is left alone, and the news waits for another one", () => {
  const before = firstPlaces(feedRows(input({ entries: files(8) })))
  const { places } = run(before, feedRows(input({ entries: files(9) })), (place) => place === 7)
  // The oldest is held and everything else is still among the newest: nothing moves until it is let go.
  assert.deepEqual(keys(places), keys(before))
  assert.deepEqual(run(before, feedRows(input({ entries: files(9) }))).moved, [7])
  assert.deepEqual(run(before, feedRows(input({ entries: files(10) })), (place) => place === 7).moved, [6])
})

test("hundreds of changes at once are at most one step a place", () => {
  const before = firstPlaces(feedRows(input({ entries: files(8) })))
  const flood = [...files(8), ...Array.from({ length: 400 }, (_, i) => file(`z${String(i)}`, `/z${String(i)}/a.md`, new Date(2026, 11, 22, 12, 0, i).toISOString()))]
  const { places, moved } = run(before, feedRows(input({ entries: flood })))
  assert.equal(moved.length, PLACES)
  assert.ok(places.every((row) => row?.key.startsWith("file:z")))
})

test("a row that is gone leaves its place empty when nothing takes it", () => {
  const before = firstPlaces(feedRows(input({ entries: files(3) })))
  const { places } = run(before, feedRows(input({ entries: files(3).filter((entry) => entry.id !== "f1") })))
  assert.deepEqual(keys(places).slice(0, 3), ["f2", undefined, "f0"])
})

test("what a newer text changed is told by whole words; a text that is new altogether is not cut", () => {
  assert.deepEqual(changedPart("Returns are accepted within 30 days.", "Returns are accepted within 45 days."), { before: "Returns are accepted within ", was: "30", is: "45", after: " days." })
  assert.deepEqual(changedPart("周会在周一开", "周会在周二开"), { before: "周会在周", was: "一", is: "二", after: "开" })
  assert.equal(changedPart("The meeting is on Monday.", "Prices are given without tax."), undefined)
  assert.equal(changedPart("Prices", "Prices are given"), undefined, "only added to: there is no old value to strike")
})

test("paths, folders and the states of a folded row", () => {
  assert.equal(folderOfPath("/support/transcripts/1.txt"), "support/transcripts/")
  assert.equal(folderOfPath("/a.md"), "/")
  assert.deepEqual(foldedStates([file("a", "/a", at(1)), file("b", "/b", at(1), at(1), "searchable"), file("c", "/c", at(1), at(1), "failed"), file("d", "/d", at(1), at(1), "readable")]), { ready: 1, processing: 2, failed: 1 })
})

test("dates are said in the person's language", () => {
  assert.notEqual(momentText(at(9, 0, 20), NOW, "en"), momentText(at(9, 0, 20), NOW, "zh"))
})

test("every text of Home exists in English, Chinese and Spanish, with the same placeholders", () => {
  assert.deepEqual(stringsProblems(HOME_STRINGS), [])
})
