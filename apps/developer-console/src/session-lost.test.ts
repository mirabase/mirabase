import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

const data = new Map<string, string>()
Object.defineProperty(globalThis, "sessionStorage", {
  value: {
    get length() { return data.size }, key: (at: number) => [...data.keys()][at] ?? null, getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) }, removeItem: (key: string) => { data.delete(key) },
  }, configurable: true,
})
const { loseSession, sessionKept } = await import("./session-lost.ts")
const { guardLeave } = await import("./unsaved.ts")
const { bindDrafts, clearDrafts, dropDraft, writeDraft } = await import("./drafts.ts")
const { currentNotice, dismissNotice } = await import("./shell/notice-store.ts")

const words = () => ({ text: "This session has ended.", again: "Reconnect" })
beforeEach(() => { clearDrafts(); dismissNotice() })

test("with nothing typed the console starts over at once", () => {
  let started = 0
  loseSession(() => { started += 1 }, words)
  assert.equal(started, 1)
  assert.equal(currentNotice(), undefined)
})

test("with typed text the page stays, says it once, and starts over when the person asks", () => {
  let started = 0
  const free = guardLeave(() => true)
  const start = () => { started += 1 }
  loseSession(start, words)
  const first = currentNotice()
  loseSession(start, words)
  assert.equal(started, 0)
  assert.equal(currentNotice() === first, true, "one notice for every refused read")
  first?.action?.run()
  assert.equal(started, 1)
  free()
  assert.equal(started, 1, "started over once")
})

test("once the text is saved or thrown away, the console starts over by itself", () => {
  let started = 0
  const free = guardLeave(() => true)
  loseSession(() => { started += 1 }, words)
  free()
  assert.equal(started, 1)
  assert.equal(currentNotice(), undefined)
})

test("a correction on its way when the session ended holds the page by its draft", () => {
  let started = 0
  bindDrafts("tnt:me")
  writeDraft("correct", "s1", "m1", { text: "typed" })
  loseSession(() => { started += 1 }, words)
  assert.equal(started, 0)
  dropDraft("correct", "s1", "m1")
  loseSession(() => { started += 1 }, words)
  assert.equal(started, 1)
})

test("a session that came back in place ends the notice, and saving the text no longer starts the console over", () => {
  let started = 0
  const free = guardLeave(() => true)
  loseSession(() => { started += 1 }, words)
  sessionKept()
  assert.equal(currentNotice(), undefined)
  free()
  assert.equal(started, 0)
  const again = guardLeave(() => true)
  loseSession(() => { started += 1 }, words)
  assert.ok(currentNotice()?.action, "a later loss is said again")
  again()
  assert.equal(started, 1)
})
