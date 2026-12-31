import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

// The box around a list does not scroll where the page does. With `overscroll-behavior: contain` it took the wheel and
// the finger all the same, and the rows below the first screen could not be reached.

const rule = (file: string, selector: string): string => {
  const css = readFileSync(new URL(file, import.meta.url), "utf8")
  const line = css.split("\n").find((text) => text.startsWith(`${selector} {`))
  assert.ok(line, `no rule for ${selector}`)
  return line
}

test("a list hands the wheel and the finger on to the page that scrolls it", () => {
  assert.doesNotMatch(rule("./x/x.css", ".x-list-scroll"), /overscroll-behavior[a-z-]*: (?:contain|none)/u)
  assert.doesNotMatch(rule("./pages/knowledge/knowledge.css", ".x-kn-rows"), /overscroll-behavior[a-z-]*: (?:contain|none)/u)
})
