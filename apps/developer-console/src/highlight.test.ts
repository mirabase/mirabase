import assert from "node:assert/strict"
import { test } from "node:test"

import { highlight } from "./observe/playground-model.ts"

test("highlight keeps offsets aligned when lowercasing expands a letter", () => {
  assert.deepEqual(highlight("İstanbul guide", ["guide"]), [
    { text: "İstanbul ", match: false },
    { text: "guide", match: true },
  ])
  assert.deepEqual(highlight("İa b", ["b"]), [
    { text: "İa ", match: false },
    { text: "b", match: true },
  ])
  assert.deepEqual(highlight("İstanbul guide", ["İstanbul"]), [
    { text: "İstanbul", match: true },
    { text: " guide", match: false },
  ])
})

test("highlight still handles plain ASCII and overlapping matches", () => {
  assert.deepEqual(highlight("Launch plan", ["launch", "plan"]), [
    { text: "Launch", match: true },
    { text: " ", match: false },
    { text: "plan", match: true },
  ])
})
