import { describe, expect, test } from "vitest"

import { countContextTokens } from "../../adapters/context-tokenizer.js"
import { renderContextText } from "../../cloud-api/resources/developer-context-render.js"
import type { MemoryContextSection } from "../../contracts/memory-context-contract.js"
import { randomOf, seeded } from "../../testing/seeded-random.js"
import type { ChunkHit } from "../chunk-hit.js"
import { assembleContextPack, SELECTION_REASONS, type AssembleInput, type RoutedContext, type RoutedItem } from "./assemble.js"
import { citationLetterOf, labelledBySource } from "./citation-labels.js"
import { renderCompactContext } from "./compact-render.js"
import { CONTEXT_SOURCES, planContext, type ContextMetering } from "./plan.js"

// Labels by source: the letter says what an item is, a label names exactly one thing in the pack, and nothing else
// about the pack changes, its size in tokens included.

const item = (n: number, extra: Partial<RoutedItem> = {}): RoutedItem => ({
  entry_id: `ent_${String(n)}`, version_id: `ver_${String(n)}`, title: `t${String(n)}`, text: `text ${String(n)}`,
  citation_id: `c${String(n)}`, source: "knowledge", selected_by: "task", detail: "full", ...extra,
})

describe("the letter of an item", () => {
  test("a stored passage is f, extracted knowledge is k, a memory is m", () => {
    expect(citationLetterOf({ source: "files", selected_by: "named_file" })).toBe("f")
    expect(citationLetterOf({ source: "knowledge", selected_by: "task" })).toBe("f")
    expect(citationLetterOf({ source: "changes", selected_by: "recent_change" })).toBe("f")
    expect(citationLetterOf({ source: "skills", selected_by: "skill_index" })).toBe("f")
    expect(citationLetterOf({ source: "files", selected_by: "whole_table" })).toBe("f")
    expect(citationLetterOf({ source: "knowledge", selected_by: "knowledge" })).toBe("k")
    expect(citationLetterOf({ source: "knowledge", selected_by: "knowledge_entity" })).toBe("k")
    // A fact packed in place of a named file's passage is still a fact.
    expect(citationLetterOf({ source: "files", selected_by: "knowledge" })).toBe("k")
    expect(citationLetterOf({ source: "memory", selected_by: "clause:2" })).toBe("m")
    expect(citationLetterOf({ source: "agent_profile", selected_by: "agent_profile" })).toBe("m")
  })

  test("every source and every reason has a letter, and one without a letter throws instead of being labelled wrongly", () => {
    for (const source of CONTEXT_SOURCES) {
      for (const reason of SELECTION_REASONS) expect(citationLetterOf({ source, selected_by: `${reason}:1` })).toMatch(/^[fkm]$/u)
    }
    expect(() => citationLetterOf({ source: "knowledge", selected_by: "web_result" })).toThrow("web_result")
    expect(() => citationLetterOf({ source: "connector" as never, selected_by: "task" })).toThrow("connector")
    expect(() => citationLetterOf({ source: "knowledge", selected_by: "constructor" })).toThrow("constructor")
  })
})

describe("labelledBySource", () => {
  test("numbers within each letter in pack order, and every reference to an item follows it", () => {
    const { items, sequenceIds } = labelledBySource([
      item(1, { newer_source: "c4", flags: [{ type: "conflict", citation_id: "c3" }, { type: "stale" }] }),
      item(2, { selected_by: "knowledge" }), item(3, { source: "memory" }), item(4),
    ], 0, 0)
    expect(items.map((value) => value.citation_id)).toEqual(["f1", "k1", "m1", "f2"])
    expect(items[0]).toMatchObject({ newer_source: "f2", flags: [{ type: "conflict", citation_id: "m1" }, { type: "stale" }] })
    expect([...sequenceIds]).toEqual([["f1", "c1"], ["k1", "c2"], ["m1", "c3"], ["f2", "c4"]])
  })

  test("a label the items or the text around them say themselves is given to no item", () => {
    const { items, quoted } = labelledBySource([
      item(1, { text: "机房面积 [m2] 为 45，见 [f1] 与【f3】" }), item(2, { source: "memory", title: "Keys [m1]" }), item(3), item(4, { path: "/notes/[f5].md" }), item(5),
    ], 0, 0, ["What does [f2] say?"])
    expect(items.map((value) => value.citation_id)).toEqual(["f4", "m3", "f6", "f7", "f8"])
    expect([...quoted].sort()).toEqual(["f1", "f2", "f3", "f5", "m1", "m2"])
    // The memory lines keep m1 and m2: a caller may hold them from an earlier pack.
    expect(labelledBySource([item(1, { source: "memory", text: "45 [m2] [m3]" })], 2, 0)).toMatchObject({ items: [{ citation_id: "m4" }], labels: { viewLines: 2 } })
  })

  test("memories share one counter: the view, then the memories for the task, then the items", () => {
    const { items, labels, memoryLines } = labelledBySource([item(1, { source: "memory" }), item(2, { source: "memory" })], 2, 1)
    expect(items.map((value) => value.citation_id)).toEqual(["m4", "m5"])
    expect({ labels, memoryLines }).toEqual({ labels: { viewLines: 2 }, memoryLines: 3 })
    const section = (text: string) => ({ kind: "preference", text })
    const text = renderCompactContext({
      memory_view: { sections: [section("a"), section("b")] }, memory_for_task: { sections: [section("c")] }, items,
    }, labels)
    expect(labelsShown(text)).toEqual(["m1", "m2", "m3", "m4", "m5"])
    expect(text.split("\n", 1)[0]).toContain("such as [f1].")
    expect(text).not.toMatch(/\[[ct]\d/u)
  })
})

/** The labels at the start of a line, in the order shown. */
function labelsShown(text: string): readonly string[] {
  return [...text.matchAll(/^(?:- )?\[([a-z]\d+)\] /gmu)].map((match) => match[1] ?? "")
}

type Rendering = Readonly<{ compact: string; text: string; json: string }>

const render = (pack: RoutedContext, labels?: ReturnType<typeof labelledBySource>["labels"]): Rendering => ({
  compact: renderCompactContext(pack, labels),
  text: renderContextText(pack as unknown as Parameters<typeof renderContextText>[0], labels),
  json: JSON.stringify({ pack_id: "trc_0123456789abcdef", ...pack }),
})

function section(id: number, words: string): MemoryContextSection {
  return {
    source: "project", kind: "preference", text: words, confidence: 1,
    source_ref: { entry_id: `mem-${String(id)}`, version_id: `memv-${String(id)}`, space_id: "col-a", recorded_at: "2026-11-01T00:00:00.000Z", valid_from: "2026-11-01T00:00:00.000Z" },
  }
}

/** A random pack of every source, with a memory view and memories for the task. */
function randomPack(seed: number, metering: ContextMetering): RoutedContext {
  const random = seeded(seed)
  const words = ["budget", "launch", "预算方案", "cache TTL 300 s", "周三发布", "owner is Tina", "[f1]", "retry policy", "\n- a point"]
  const sentence = () => `${Array.from({ length: 3 + Math.floor(random() * 20) }, () => randomOf(random, words)).join(" ")}.`
  const hits = Array.from({ length: 6 + Math.floor(random() * 14) }, (_, index): ChunkHit => {
    const memory = random() < 0.3
    const content = sentence()
    return {
      chunk_id: `chk-${String(index)}`, entry_id: `ent-${String(index)}`, version_id: `ver-${String(index)}`, seq: 0, text: content,
      title: `Note ${String(index)}`, source_type: "note", source_id: null, space_id: "col-a", tier: "knowledge", content_role: null,
      user_relation: null, relation_reason: null, score: 0.95 - index * 0.03,
      context: {
        content, meta: {}, currentVersionId: random() < 0.9 ? `ver-${String(index)}` : "ver-newer", supersededBy: null, canonicalUrl: null,
        folderIds: [], grantId: null, ...(memory ? { memoryKind: "preference", memoryScope: "project" as const } : {}),
      },
    }
  })
  const named = hits.filter((_, index) => index % 5 === 1)
  const input: AssembleInput = {
    task: "budget launch 预算", packId: "trc_0123456789abcdef", hits,
    plan: planContext({
      task: "budget launch 预算", purpose: "task", tier: "standard", metering, budgetTokens: 600 + Math.floor(random() * 5_000),
      capabilities: { agentCaller: true }, allowedSpaces: ["col-a"],
    }),
    taskChunkIds: new Set(hits.map((hit) => hit.chunk_id)), pinnedChunkIds: new Set(named.map((hit) => hit.chunk_id)),
    namedEntryIds: new Set(named.map((hit) => hit.entry_id)), changes: new Map(), skills: new Map(), profileChunkIds: new Set(),
    fresh: [], paths: new Map(hits.map((hit, index) => [hit.entry_id, { path: `/notes/${String(index)}.md`, underSystemRoot: false }])),
    memoryView: { sections: Array.from({ length: Math.floor(random() * 4) }, (_, index) => section(index, sentence())), etag: "etag-1" } as unknown as AssembleInput["memoryView"],
    rerankMinScore: 0.1, rerankApplied: true, floorRemoved: 0, partial: false, ledger: undefined,
  }
  return assembleContextPack(input)
}

test("property: labels are unique, both renderings show the same pack, and the size in tokens is the same", () => {
  for (const metering of ["compact", "json"] as const) {
    for (let seed = 1; seed <= 40; seed++) {
      const pack = randomPack(seed, metering)
      // A few items as facts: packing decides that from the knowledge layer, which this corpus does not have.
      const items = pack.items.map((value, index) => (index % 4 === 2 && value.source === "knowledge" ? { ...value, selected_by: "knowledge" } : value))
      const before: RoutedContext = { ...pack, items }
      const view = before.memory_view?.sections.length ?? 0
      const labelled = labelledBySource(items, view, 0, [JSON.stringify([before.memory_view])])
      const after: RoutedContext = { ...before, items: labelled.items }
      const ids = [...Array.from({ length: labelled.memoryLines }, (_, index) => `m${String(index + 1)}`), ...labelled.items.map((value) => value.citation_id)]
      expect(new Set(ids).size, `seed ${String(seed)}`).toBe(ids.length)

      const [old, named] = [render(before), render(after, labelled.labels)]
      // The corpus says `[f1]` itself, sometimes at the start of a line: that is the only other label shown, and no item has it.
      expect(labelsShown(named.compact).filter((id) => !ids.includes(id) && !labelled.quoted.has(id)), named.compact).toEqual([])
      expect(labelled.items.filter((value) => labelled.quoted.has(value.citation_id))).toEqual([])
      for (const form of ["compact", "text", "json"] as const) {
        expect(countContextTokens(named[form]), `${form} seed ${String(seed)}`).toBeLessThanOrEqual(countContextTokens(old[form]))
      }
      // `tokens_used` was counted before the labels changed; it is still the count of what is sent.
      if (metering === "compact") expect(countContextTokens(named.compact)).toBe(before.tokens_used)
      const back = named.compact.replaceAll(/\[([fkm]\d+)\]/gu, (whole, id: string) => {
        const sequence = labelled.sequenceIds.get(id)
        return sequence === undefined ? whole : `[${sequence}]`
      })
      const unlabelled = (text: string) => text.replaceAll(/\[[a-z]\d+\]/gu, "[]")
      expect(unlabelled(back)).toBe(unlabelled(old.compact))
    }
  }
})
