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

test("the console suggests the same first sentences as the server's getting-started hint: the save, then the find", () => {
  // The server's filter (`tryAsking` in the engine's agent guide) for a connection that can do everything.
  const server = (empty: boolean) => guide.tryAsking.filter((line) => !empty || line.when === "any")
  for (const empty of [true, false]) assert.deepEqual(tryLines({ empty, canWrite: true }), server(empty))
  assert.equal(tryLines({ empty: true, canWrite: true })[0]?.en, "Save to Mirabase: our team ships releases on Fridays.")
  assert.deepEqual(tryLines({ empty: false, canWrite: true }).slice(0, 2).map((line) => [line.needs, line.en]), [
    ["save", "Save to Mirabase: our team ships releases on Fridays."],
    ["search", "What day do we ship releases? Check Mirabase."],
  ])
})
