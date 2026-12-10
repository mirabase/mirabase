import { expect, test } from "vitest"

import { createThinkTagFilter } from "./think-tags.js"

/** Feeds the text in pieces of `size` characters and returns what came out and how much was dropped. */
function filtered(text: string, size: number): { out: string; dropped: number } {
  let out = ""
  const filter = createThinkTagFilter((chunk) => { out += chunk })
  for (let at = 0; at < text.length; at += size) filter.push(text.slice(at, at + size))
  filter.end()
  return { out, dropped: filter.dropped() }
}

const SIZES = [1, 2, 3, 5, 7, 64, 10_000]

test("a leading think block is dropped however the stream is cut", () => {
  const text = "<think>\nThe user wants {\"a\": 1}. Let me think.\n</think>\n\n{\"memoryFacts\":[]}"
  for (const size of SIZES) {
    const { out, dropped } = filtered(text, size)
    expect(out).toBe("{\"memoryFacts\":[]}")
    expect(dropped).toBe(text.length - out.length)
  }
})

test("whitespace before the block does not hide it", () => {
  for (const size of SIZES) expect(filtered("\n  <think>x</think>answer", size).out).toBe("answer")
})

test("a reply without the tag passes through unchanged, leading whitespace included", () => {
  for (const text of ["plain answer", "  {\"a\":1}", "<", "<thin", "<thinking>not the tag</thinking>", "", "   ", "<b>bold</b>"]) {
    for (const size of SIZES) {
      const { out, dropped } = filtered(text, size)
      expect(out).toBe(text)
      expect(dropped).toBe(0)
    }
  }
})

test("a tag later in the reply is content", () => {
  const text = "The file discusses <think>tags</think> in prompts."
  for (const size of SIZES) expect(filtered(text, size).out).toBe(text)
})

test("only the first block is dropped", () => {
  for (const size of SIZES) expect(filtered("<think>a</think>one <think>b</think> two", size).out).toBe("one <think>b</think> two")
})

// Review 2026-12-10: a reply that opened with the tag and never closed it was dropped whole and failed as an empty
// completion, although nothing showed that it was reasoning.
test("a block that never closes is emitted as it arrived when the stream ends, and nothing counts as dropped", () => {
  for (const text of [
    "<think>the output cap ran out while reasoning </thi",
    "\n <think>\nAn answer that happens to open with the tag.",
    "<think>",
    "<think></thin",
  ]) {
    for (const size of SIZES) expect(filtered(text, size)).toEqual({ out: text, dropped: 0 })
  }
})

test("an unclosed block is held back until the stream ends, in case it closes", () => {
  const seen: string[] = []
  const filter = createThinkTagFilter((chunk) => seen.push(chunk))
  filter.push("<think>reasoning so far")
  filter.push(" and more")
  expect(seen).toEqual([])
  filter.end()
  expect(seen).toEqual(["<think>reasoning so far and more"])
  expect(filter.dropped()).toBe(0)
})

test("text after the block is emitted as it arrives, not held to the end", () => {
  const seen: string[] = []
  const filter = createThinkTagFilter((chunk) => seen.push(chunk))
  filter.push("<think>r</think>")
  filter.push("first")
  expect(seen).toEqual(["first"])
  filter.push(" second")
  expect(seen).toEqual(["first", " second"])
})
