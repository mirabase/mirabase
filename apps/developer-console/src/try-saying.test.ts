import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { TRY_EMPTY_FOLLOWUP, TRY_LINES, tryLines } from "./components/try-saying.ts"

const guide = JSON.parse(readFileSync(new URL("../../../docs/agent-guide.json", import.meta.url), "utf8")) as {
  tryAsking: { needs: string; when: string; en: string; zh: string }[]
  emptyFollowup: { en: string; zh: string }
}

test("the lines are the agent guide's, not a copy that can drift", () => {
  assert.deepEqual([...TRY_LINES], guide.tryAsking)
  assert.deepEqual(TRY_EMPTY_FOLLOWUP, guide.emptyFollowup)
})

test("an empty library gets only the lines that need nothing saved", () => {
  const lines = tryLines({ empty: true, canWrite: true })
  assert.ok(lines.length > 0)
  assert.ok(lines.every((line) => line.when === "any"))
  assert.ok(!lines.some((line) => line.needs === "search" || line.needs === "list"))
})

test("once something is saved, every line is offered", () => {
  assert.equal(tryLines({ empty: false, canWrite: true }).length, guide.tryAsking.length)
})

test("a connection that cannot save is not asked to remember or save", () => {
  const lines = tryLines({ empty: false, canWrite: false })
  assert.ok(lines.length > 0)
  assert.ok(lines.every((line) => line.needs !== "remember" && line.needs !== "save"))
})

test("every line is in English and Chinese, and names Mirabase when it saves", () => {
  for (const line of guide.tryAsking) {
    assert.ok(line.en !== "" && line.zh !== "")
    if (line.needs === "remember" || line.needs === "save") {
      assert.ok(line.en.includes("Mirabase"), line.en)
      assert.ok(line.zh.includes("Mirabase"), line.zh)
    }
  }
})
