import { expect, test } from "vitest"

import { lineChanges, MAX_DIFF_LINES, unifiedDiff } from "./unified-diff.js"

// The line counts a version records (`entries/version-edit.ts`): what a unified diff of the two texts would mark with
// `+` and `-`, computed without building the diff.

const label = { before: "a", after: "b" }

function marked(before: string, after: string): { readonly added: number; readonly removed: number } {
  const lines = (unifiedDiff(before, after, label) ?? "").split("\n").filter((line) => !line.startsWith("+++") && !line.startsWith("---"))
  return { added: lines.filter((line) => line.startsWith("+")).length, removed: lines.filter((line) => line.startsWith("-")).length }
}

test("counts the lines a unified diff marks as added and removed", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["", "one\ntwo\n"],
    ["one\ntwo\n", ""],
    ["a\nb\nc\n", "a\nB\nc\nd\n"],
    ["# Plan\n\nShip on Friday.\nRollback is ready.\n", "# Plan\n\nShip on Monday.\nRollback is ready.\nOn call: Ana.\n"],
    ["x\ny\nz\n", "z\ny\nx\n"],
    ["same\n", "same\n"],
  ]
  for (const [before, after] of cases) expect(lineChanges(before, after), JSON.stringify([before, after])).toEqual(marked(before, after))
})

test("a new file is all added lines, and a missing trailing newline is not a change", () => {
  expect(lineChanges("", "a\nb\nc")).toEqual({ added: 3, removed: 0 })
  expect(lineChanges("a\nb", "a\nb\n")).toEqual({ added: 0, removed: 0 })
})

test("over the diff budget the changed block between the common head and tail is counted whole", () => {
  const before = Array.from({ length: 6000 }, (_, index) => `old ${String(index)}`).join("\n")
  const after = Array.from({ length: 6000 }, (_, index) => `new ${String(index)}`).join("\n")
  // Every line differs: the edit distance is beyond the budget, so the counts are the two blocks.
  expect(lineChanges(`head\n${before}\ntail\n`, `head\n${after}\ntail\n`)).toEqual({ added: 6000, removed: 6000 })
  const long = Array.from({ length: MAX_DIFF_LINES + 1 }, (_, index) => String(index)).join("\n")
  expect(lineChanges(long, `${long}\nmore`)).toEqual({ added: 1, removed: 0 })
})
