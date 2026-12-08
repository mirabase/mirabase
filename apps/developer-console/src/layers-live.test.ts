import assert from "node:assert/strict"
import { test } from "node:test"

import type { DossierVersion } from "./knowledge-api.ts"
import { historySteps, recordsWriteKind } from "./layers/file-history.ts"
import { decayOf, hasServing, lifeEvents, withLiveServing } from "./layers/memory-life.ts"
import type { Memory } from "./space-data.ts"

// The live fields of 2026-12-04: `last_served_at` and `dormant.marked_at` on memories,
// `edit` on versions. The views switch from demo-only to live when the field or the feature is present.

const NOW = Date.parse("2026-12-04T00:00:00Z")
const memory = (id: string, extra: Partial<Memory> = {}): Memory => ({
  id, scope: "project", kind: "fact", status: "confirmed", text: id, pinned: false,
  created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z", ...extra,
} as Memory)

test("serving: without dreaming nothing is added; with it, every distilled memory is reported on", () => {
  const list = [memory("distill:e1:a", { last_served_at: "2026-12-01T08:30:00Z" }), memory("distill:e1:b"), memory("mem_account")]
  assert.equal(hasServing(withLiveServing(list, false)), false)
  const live = withLiveServing(list, true)
  assert.equal(decayOf(live[0]!, NOW), "week")
  assert.equal(decayOf(live[1]!, NOW), "never")
  assert.equal(decayOf(live[2]!, NOW), undefined)
  assert.deepEqual(lifeEvents(live[0]!).map((event) => event.kind), ["recorded", "served"])
  // The demo's own `served` (with a count) is kept as it is.
  const demo = memory("distill:e1:c", { served: { count: 3, last_served_at: "2026-11-30T00:00:00Z" } })
  assert.equal(withLiveServing([demo], true)[0], demo)
})

test("a dated dormant mark is an event on the lane", () => {
  const marked = memory("distill:e1:a", { dormant: { reason: "quote_missing", dream_id: "drm_1", marked_at: "2026-11-20T03:00:00Z" } })
  assert.deepEqual(lifeEvents(marked).map((event) => [event.kind, event.at]), [["recorded", "2026-11-01T00:00:00Z"], ["dormant", "2026-11-20T03:00:00Z"]])
})

test("file history: a first version draws no write mark; patch and rewrite do; older versions say nothing", () => {
  const version = (id: string, at: string, edit?: DossierVersion["edit"]): DossierVersion =>
    ({ version_id: id, written_at: at, operation: id === "v1" ? "create" : "update", ...(edit === undefined ? {} : { edit }) } as DossierVersion)
  const steps = historySteps([
    version("v1", "2026-12-01T00:00:00Z", { kind: "create", size_bytes: 100, bytes_changed: 100 }),
    version("v2", "2026-12-02T00:00:00Z", { kind: "patch", edits: 2, bytes_changed: 10, size_bytes: 100, previous_size_bytes: 98 }),
    version("v3", "2026-12-03T00:00:00Z", { kind: "rewrite", size_bytes: 120, previous_size_bytes: 100 }),
    version("v4", "2026-12-03T01:00:00Z"),
  ])
  assert.deepEqual(steps.map((step) => [step.write, step.changed]), [[undefined, undefined], ["patch", 0.1], ["rewrite", undefined], [undefined, undefined]])
  assert.equal(recordsWriteKind([version("v1", "2026-12-01T00:00:00Z", { kind: "create" })]), false)
})
