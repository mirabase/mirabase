import { beforeEach, describe, expect, test } from "vitest"

import { renderPrometheus, resetMetrics } from "../../observability/metrics.js"
import type { ChunkHit } from "../chunk-hit.js"
import type { ContextItem, ContextRequest } from "../../contracts/context-contract.js"
import { packContext } from "../context-pack.js"
import type { ExplainRecorder } from "../retrieval-explain.js"
import type { RoutedItem } from "./assemble.js"
import { asCardOrPointer, withoutWholeTextWhereMasked } from "./graded-detail.js"
import { contextItemOriginMode, ITEM_ORIGIN, originOf, type ItemOrigin, type WithItemOrigin } from "./item-origin.js"
import { explainRoutedItems, servedFactsOf } from "./route-context.js"

// X6 A6: the identity of a packed item travels with it in-process, and the first-sentence rule is checked against it.

function factHit(chunkId: string, factId: string, text: string, seq: number): ChunkHit {
  return {
    chunk_id: chunkId, entry_id: "ent_1", version_id: "ver_1", seq, text, title: null, source_type: "api", source_id: null,
    space_id: null, tier: "memory", content_role: null, user_relation: null, relation_reason: null, score: 0.5,
    projection: { kind: "fact", fact_id: factId, statement: "陈述" },
  }
}

const origin = (chunkIds: readonly string[]): ItemOrigin => ({ versionId: "ver_1", chunkIds, factIds: [] })

const mismatches = (consumer: string): number => {
  const line = renderPrometheus().split("\n").find((row) => row.startsWith(`mirabase_context_item_origin_mismatch_total{consumer="${consumer}"}`))
  return line === undefined ? 0 : Number(line.split(" ").at(-1))
}

beforeEach(() => resetMetrics())

describe("the switch", () => {
  test("defaults to shadow and accepts the three literals only", () => {
    expect(contextItemOriginMode({})).toBe("shadow")
    expect(contextItemOriginMode({ MIRABASE_CONTEXT_ITEM_ORIGIN: " on " })).toBe("on")
    expect(contextItemOriginMode({ MIRABASE_CONTEXT_ITEM_ORIGIN: "off" })).toBe("off")
    expect(() => contextItemOriginMode({ MIRABASE_CONTEXT_ITEM_ORIGIN: "yes" })).toThrow(/MIRABASE_CONTEXT_ITEM_ORIGIN/)
  })
})

describe("packing writes the origin and never serializes it", () => {
  test("each packed item carries its chunks, facts and code-point offset", () => {
    const content = "前言。第一句。第二句。"
    const text = "第一句。第二句。"
    const start = Buffer.byteLength("前言。")
    const hit: ChunkHit = {
      ...factHit("c1", "f1", text, 0),
      locator: { charStart: start, charEnd: start + Buffer.byteLength(text), page: null, startMs: null, endMs: null, modality: "text", dom: null, region: null },
      context: { content, meta: {}, currentVersionId: "ver_1", supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null },
    }
    const packed = packContext({ task: "第一句", budget_tokens: 4_000 } as ContextRequest, [hit])
    const item: ContextItem & WithItemOrigin = packed.items[0]!
    expect(originOf(item)).toEqual({ versionId: "ver_1", chunkIds: ["c1"], factIds: ["f1"], textOffset: { start: 3, end: 11 } })
    expect(JSON.stringify(packed)).not.toContain("itemOrigin")
    expect(JSON.parse(JSON.stringify(item))).toEqual(Object.fromEntries(Object.entries(item)))
  })
})

describe("a repeated first sentence", () => {
  // Two passages of one version open with the same sentence; only the second was packed.
  const hits = [factHit("c1", "distill:ent_1:f1", "重复的开头。第一段。", 0), factHit("c2", "distill:ent_1:f2", "重复的开头。第二段。", 1)]
  const delivered = { entry_id: "ent_1", version_id: "ver_1", text: "重复的开头。第二段。", [ITEM_ORIGIN]: origin(["c2"]) }

  test("shadow keeps the first-sentence answer and counts the disagreement", () => {
    expect(servedFactsOf(hits, undefined, "shadow")([delivered]).toSorted()).toEqual(["distill:ent_1:f1", "distill:ent_1:f2"])
    expect(mismatches("served_facts")).toBe(1)
  })

  test("on answers from the origin", () => {
    expect(servedFactsOf(hits, undefined, "on")([delivered])).toEqual(["distill:ent_1:f2"])
  })

  test("off neither compares nor counts", () => {
    expect(servedFactsOf(hits, undefined, "off")([delivered]).toSorted()).toEqual(["distill:ent_1:f1", "distill:ent_1:f2"])
    expect(mismatches("served_facts")).toBe(0)
  })

  test("an item without an origin is matched by its first sentence in every mode", () => {
    const { [ITEM_ORIGIN]: _origin, ...plain } = delivered
    expect(servedFactsOf(hits, undefined, "on")([plain]).toSorted()).toEqual(["distill:ent_1:f1", "distill:ent_1:f2"])
    expect(mismatches("served_facts")).toBe(0)
  })

  test("explain names only the packed chunk when on, and counts in shadow", () => {
    // c1 was found by the dense branch, c2 by the lexical one: the branches tell which chunks were named.
    const recorder = { hit: (chunkId: string) => ({ found_by: [{ branch: chunkId === "c1" ? "dense" : "lexical", rank: 1 }] }) } as unknown as ExplainRecorder
    expect(explainRoutedItems(recorder, hits, [], "on")([delivered])).toEqual([{ found_by: [{ branch: "lexical", rank: 1 }], origin: { chunk_ids: ["c2"] } }])
    // In shadow the explanation has no origin: the response is as before.
    expect(explainRoutedItems(recorder, hits, [], "shadow")([delivered])[0]).not.toHaveProperty("origin")
    expect(explainRoutedItems(recorder, hits, [], "shadow")([delivered])[0]?.found_by).toHaveLength(2)
    // Both modes compare; only `on` answers from the origin.
    expect(mismatches("explain")).toBe(3)
  })

  test("agreeing answers are not counted", () => {
    const unique = [factHit("c3", "distill:ent_1:f3", "独一的开头。", 2)]
    servedFactsOf(unique, undefined, "shadow")([{ ...delivered, text: "独一的开头。", [ITEM_ORIGIN]: origin(["c3"]) }])
    expect(mismatches("served_facts")).toBe(0)
  })
})

describe("items whose text no longer stands for the packed passage drop the origin", () => {
  const item: RoutedItem = {
    entry_id: "ent_1", version_id: "ver_1", title: "t", text: "原文。", citation_id: "c1", source: "knowledge", [ITEM_ORIGIN]: origin(["c1"]),
  }

  test("a masked item", () => {
    const [masked] = withoutWholeTextWhereMasked([item], [{ ...item, text: "[已遮蔽]" }])
    expect(originOf(masked!)).toBeUndefined()
    const [kept] = withoutWholeTextWhereMasked([item], [item])
    expect(originOf(kept!)).toEqual(origin(["c1"]))
  })

  test("a card", () => {
    const card = asCardOrPointer(item, "任务", new Map([["ent_1", { versionId: "ver_1", summary: "摘要。", headings: [] }]]))
    expect(card.detail).toBe("card")
    expect(originOf(card)).toBeUndefined()
  })
})
