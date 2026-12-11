import { expect, test } from "vitest"

import type { MemoryFusionItem } from "./memory-fusion.js"
import { agentStartMemoryView, contextMemoryReadLimit, deliveredMemoryIds, deliveredViewStillHeld, type VisibleMemories } from "./memory-fusion-read.js"

const now = Date.parse("2026-12-11T00:00:00Z")

function item(id: string, overrides: Partial<MemoryFusionItem> = {}): MemoryFusionItem {
  return {
    source: "agent", kind: "preference", text: `Memory ${id}`, confidence: 1,
    source_ref: { entry_id: id, recorded_at: "2026-12-10T00:00:00Z", valid_from: "2026-12-10T00:00:00Z" },
    status: "active", sensitive: false, pinned: false, superseded: false, ...overrides,
  }
}

function visible(items: readonly MemoryFusionItem[]): VisibleMemories {
  return { memories: items.map((memoryItem) => ({ item: memoryItem, vectorVersionId: null })), observedAt: now }
}

test("the read limit is off unless set to an integer from 1 to 100,000", () => {
  expect(contextMemoryReadLimit({})).toBeUndefined()
  expect(contextMemoryReadLimit({ MIRABASE_CONTEXT_MEMORY_READ_LIMIT: "" })).toBeUndefined()
  expect(contextMemoryReadLimit({ MIRABASE_CONTEXT_MEMORY_READ_LIMIT: " 500 " })).toBe(500)
  expect(contextMemoryReadLimit({ MIRABASE_CONTEXT_MEMORY_READ_LIMIT: "100000" })).toBe(100_000)
  for (const invalid of ["0", "100001", "-1", "1.5", "all", "1e3"]) {
    expect(contextMemoryReadLimit({ MIRABASE_CONTEXT_MEMORY_READ_LIMIT: invalid })).toBeUndefined()
  }
})

test("delivered sections are read back by memory id, or by entry when they have none", () => {
  const sections = agentStartMemoryView(visible([
    item("ent-a"),
    item("acct", { source: "account", kind: "role", source_ref: { memory_id: "mem-1", entry_id: "ent-evidence", recorded_at: "2026-12-10T00:00:00Z", valid_from: "2026-12-10T00:00:00Z" } }),
    item("ent-b", { kind: "decision" }),
  ]), 2000).sections
  expect(deliveredMemoryIds(sections)).toEqual({ memoryIds: ["mem-1"], entryIds: ["ent-a", "ent-b"] })
})

test("a delivered view still holds while each delivered memory is unchanged, whatever else the account gained", () => {
  const delivered = agentStartMemoryView(visible([item("a"), item("b", { kind: "decision" })]), 2000).sections
  expect(delivered).toHaveLength(2)
  expect(deliveredViewStillHeld(delivered, visible([item("a"), item("b", { kind: "decision" })]))).toBe(true)
  // A memory that was not delivered (new, or cut by the budget) does not matter.
  expect(deliveredViewStillHeld(delivered, visible([item("a"), item("b", { kind: "decision" }), item("new", { pinned: true })]))).toBe(true)
  // Only part of the view under a small budget: the read back of those memories alone, with no budget, still holds it.
  const cut = agentStartMemoryView(visible([item("a"), item("b", { kind: "decision", text: "word ".repeat(300) })]), 200).sections
  expect(cut.map((section) => section.source_ref.entry_id)).toEqual(["a"])
  expect(deliveredViewStillHeld(cut, visible([item("a")]))).toBe(true)
})

test("a delivered memory gone, reworded, replaced or expired breaks the view", () => {
  const delivered = agentStartMemoryView(visible([item("a"), item("b", { kind: "decision" })]), 2000).sections
  expect(deliveredViewStillHeld(delivered, visible([item("a")]))).toBe(false)
  expect(deliveredViewStillHeld(delivered, visible([item("a"), item("b", { kind: "decision", text: "Changed" })]))).toBe(false)
  expect(deliveredViewStillHeld(delivered, visible([item("a"), item("b", { kind: "decision", superseded: true })]))).toBe(false)
  expect(deliveredViewStillHeld(delivered, visible([item("a"), item("b", { kind: "decision", valid_until: "2026-12-10T12:00:00Z" })]))).toBe(false)
})
