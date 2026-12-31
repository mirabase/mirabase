import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { bindDrafts, clearDrafts, DRAFT_PREFIX, dropDraft, readDraft, writeDraft } from "./drafts.ts"

function storage(): Storage & { readonly data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    get length() { return data.size },
    key: (at) => [...data.keys()][at] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value) },
    removeItem: (key) => { data.delete(key) },
    clear: () => { data.clear() },
  }
}
let tab = storage()
let lasting = storage()
beforeEach(() => {
  tab = storage()
  lasting = storage()
  Object.defineProperty(globalThis, "sessionStorage", { value: tab, configurable: true })
  Object.defineProperty(globalThis, "localStorage", { value: lasting, configurable: true })
  clearDrafts()
})

test("a draft is one principal's, one Space's and one record's, and never leaves the tab", () => {
  bindDrafts("tnt:ana")
  assert.equal(writeDraft("correct", "s1", "mem:1", { text: "typed", base: "was" }), true)
  assert.deepEqual(readDraft("correct", "s1", "mem:1"), { text: "typed", base: "was" })
  for (const [kind, space, id] of [["correct", "s2", "mem:1"], ["correct", "s1", "mem:2"], ["note", "s1", "mem:1"], ["correct", "s1:mem", "1"]] as const) assert.equal(readDraft(kind, space, id), undefined)
  assert.equal(lasting.data.size, 0, "localStorage outlives the person")
})

test("somebody else signs in: no draft of the one before is left in the tab", () => {
  bindDrafts("tnt:ana")
  writeDraft("memory", "s1", "", { text: "private" })
  tab.setItem("another-key", "kept")
  bindDrafts("tnt:ben")
  assert.deepEqual([...tab.data.keys()], ["another-key"])
  // A name that begins like another's is somebody else too.
  writeDraft("memory", "s1", "", { text: "ben's" })
  bindDrafts("tnt:be")
  assert.deepEqual([...tab.data.keys()], ["another-key"])
})

test("the same person after a reload finds the draft; sign-out leaves nothing and keeps nothing more", () => {
  bindDrafts("tnt:ana")
  writeDraft("note", "s1", "", { text: "a note" })
  bindDrafts("tnt:ana")
  assert.equal(readDraft("note", "s1")?.text, "a note")
  clearDrafts()
  assert.equal(tab.data.size, 0)
  assert.equal(writeDraft("note", "s1", "", { text: "written by a form still drawn" }), false)
  assert.equal(tab.data.size, 0)
})

test("a browser without room keeps no older text in the place of the newer one; broken data is no draft", () => {
  bindDrafts("tnt:ana")
  writeDraft("file", "s1", "/a.md", { text: "old" })
  tab.setItem = () => { throw new Error("quota") }
  assert.equal(writeDraft("file", "s1", "/a.md", { text: "new and long" }), false)
  assert.equal(readDraft("file", "s1", "/a.md"), undefined)
  tab.data.set(`${DRAFT_PREFIX}:tnt%3Aana:s1:note:`, "{")
  assert.equal(readDraft("note", "s1"), undefined)
  dropDraft("note", "s1")
  assert.equal(tab.data.size, 0)
})
