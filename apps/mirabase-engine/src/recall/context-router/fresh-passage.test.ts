import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, test } from "vitest"

import { countContextTokens } from "../../adapters/context-tokenizer.js"
import type { FreshTextHit } from "../fresh-text.js"
import { makeSnippet } from "../search.js"
import { assembleContextPack, type AssembleInput } from "./assemble.js"
import { passageAround } from "./fresh-passage.js"
import { planContext, type ContextPlanInput } from "./plan.js"

// A file that was just saved has no passages yet: its text comes from the fresh buffer (`recall/fresh-text.ts`).

const TASK = "德润医疗有限公司 采购合同的付款截止时间是什么时候？"
const VALUE = "2027-06-16 09:53"
const CONTRACT = `# 德润医疗有限公司 采购合同\n\n合同编号：HT-2026-0033\n\n甲方：澄海集团\n乙方：德润医疗有限公司\n\n## 价款\n\n德润医疗有限公司 采购合同的合同金额为 4,120,077 元，含税。\n\n## 付款\n\n德润医疗有限公司 采购合同的付款截止时间为 ${VALUE}，以银行到账为准。\n`
const filler = (count: number, from = 0): string => Array.from({ length: count }, (_, index) => `第 ${String(from + index)} 条说明仓库的日常安排，内容各不相同。`).join("\n")
const LONG = `# 德润医疗有限公司 采购合同\n\n${filler(400)}\n\n付款截止时间为 ${VALUE}，以银行到账为准。\n\n${filler(400, 400)}\n`

function fresh(id: string, fullText: string, extra: Partial<FreshTextHit> = {}): FreshTextHit {
  return {
    entryId: `ent-${id}`, versionId: `ver-${id}`, spaceId: "col-a", sourceType: "file", title: `${id}.md`, text: makeSnippet(fullText, TASK), fullText,
    score: 1, ftsMatch: true, ftsStrong: true, freshness: "pending_index", ...extra,
  }
}

function assemble(hits: readonly FreshTextHit[], planned: Partial<ContextPlanInput> = {}, overrides: Partial<AssembleInput> = {}) {
  return assembleContextPack({
    plan: planContext({ task: TASK, capabilities: { agentCaller: true }, allowedSpaces: ["col-a"], purpose: "task", ...planned }),
    task: TASK, packId: "ctx_00000000-0000-4000-8000-000000000000", hits: [], taskChunkIds: new Set(), pinnedChunkIds: new Set(), namedEntryIds: new Set(),
    changes: new Map(), skills: new Map(), profileChunkIds: new Set(), fresh: hits, paths: new Map(), memoryView: undefined,
    rerankMinScore: 0.1, rerankApplied: true, floorRemoved: 0, partial: false, ledger: undefined, ...overrides,
  })
}

describe("a just-saved file in a context pack", () => {
  test.each(["compact", "json"] as const)("is given whole when it fits (%s)", (metering) => {
    expect(fresh("a", CONTRACT).text).not.toContain(VALUE)
    const { items } = assemble([fresh("a", CONTRACT)], { metering })
    expect(items).toMatchObject([{ text: CONTRACT.trim(), detail: "full", freshness: "pending_index" }])
  })

  test("a long one is given as whole sentences around the match, and uses the budget", () => {
    const result = assemble([fresh("a", LONG)], { budgetTokens: 2_000 })
    const [item] = result.items
    expect(item).toMatchObject({ detail: "full" })
    expect(item?.text).toContain(`付款截止时间为 ${VALUE}`)
    expect(item?.text).toMatch(/^…第 \d+ 条说明.*。…$/su)
    expect(result.tokens_used).toBeLessThanOrEqual(2_000)
    expect(result.tokens_used).toBeGreaterThan(1_400)
  })

  test("several long ones share the room, and a short one leaves its part to them", () => {
    const result = assemble([fresh("a", LONG), fresh("b", `${LONG}附注一。`), fresh("c", CONTRACT)], { budgetTokens: 3_000, detail: "full" })
    expect(result.items.map((item) => [item.title, item.detail, item.text.includes(VALUE)])).toEqual([["a.md", "full", true], ["b.md", "full", true], ["c.md", "full", true]])
    const [a, b] = result.items.map((item) => countContextTokens(item.text))
    expect(Math.abs((a ?? 0) - (b ?? 0))).toBeLessThan(200)
    expect(result.tokens_used).toBeLessThanOrEqual(3_000)
  })

  test("without room for more than a cut it is a pointer, not `full`", () => {
    const many = Array.from({ length: 12 }, (_, index) => fresh(`n${String(index)}`, `${LONG}附注 ${String(index)}。`))
    for (const detail of ["full", "graded"] as const) {
      const result = assemble(many, { budgetTokens: 600, detail })
      expect(result.tokens_used).toBeLessThanOrEqual(600)
      expect(result.items.length).toBeGreaterThan(0)
      for (const item of result.items) if (item.text.length < 160) expect(item.detail).toBe("pointer")
    }
  })

  test("two copies are one item, however much of each fits", () => {
    const { items } = assemble([fresh("a", LONG), fresh("b", LONG)], { budgetTokens: 1_500 })
    expect(items).toMatchObject([{ entry_id: "ent-a", flags: [{ type: "duplicate", duplicate_of: ["ent-b"] }] }])
  })

  /** An indexed passage; with `memoryKind`, a remembered statement of the memory source. */
  const indexed = (id: string, text: string, memoryKind: string | null = null) => ({
    chunk_id: `chk-${id}`, entry_id: `ent-${id}`, version_id: `ver-${id}`, space_id: "col-a", title: `${id}.md`, text, score: 0.9, source_type: "file", ftsMatch: true,
    context: { content: text, meta: {}, currentVersionId: `ver-${id}`, supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null, memoryKind },
  } as unknown as AssembleInput["hits"][number])
  const beside = (hits: readonly AssembleInput["hits"][number][]) => ({ hits, taskChunkIds: new Set(hits.map((hit) => hit.chunk_id)) })

  test("it leaves half of the free room to indexed passages", () => {
    const { items } = assemble([fresh("a", LONG)], { budgetTokens: 2_000 }, beside([indexed("i", filler(300))]))
    expect(items.map((item) => [item.entry_id, item.detail])).toEqual([["ent-a", "full"], ["ent-i", "full"]])
    expect(items[0]?.text).toContain(VALUE)
  })

  test("one that only shares a word with the task gets only what the indexed passages leave", () => {
    const hits = Array.from({ length: 5 }, (_, index) => indexed(`i${String(index)}`, filler(12, index * 12)))
    const texts = (result: ReturnType<typeof assemble>) => result.items.filter((item) => item.entry_id.startsWith("ent-i")).map((item) => item.text)
    const weak = fresh("a", LONG, { ftsMatch: false, ftsStrong: false, tail: true })
    // The same hit without its whole text comes in as its snippet, as before there were passages.
    const { fullText: _whole, ...snippet } = weak
    for (const budgetTokens of [1_500, 2_500]) {
      const planned = { budgetTokens }
      const result = assemble([weak], planned, beside(hits))
      expect(texts(result)).toEqual(texts(assemble([snippet], planned, beside(hits))))
      expect(result.tokens_used).toBeLessThanOrEqual(budgetTokens)
    }
  })

  test("it takes no room from a remembered statement", () => {
    const memories = [indexed("m1", filler(12), "preference"), indexed("m2", filler(12, 12), "preference")]
    const { items } = assemble([fresh("a", LONG)], { budgetTokens: 1_500 }, beside(memories))
    const { fullText: _whole, ...snippet } = fresh("a", LONG)
    const before = assemble([snippet], { budgetTokens: 1_500 }, beside(memories)).items
    const remembered = (list: typeof items) => list.filter((item) => item.source === "memory").map((item) => item.text)
    expect(remembered(before)).toHaveLength(2)
    expect(remembered(items)).toEqual(remembered(before))
  })
})

describe("passageAround", () => {
  const around = (text: string, maxTokens: number, title = "a.md") => passageAround(text, { task: TASK, title, maxTokens, fits: () => true })

  test("cuts a text without sentence ends, never inside a surrogate pair", () => {
    const text = `${"😀".repeat(500)}付款截止时间${"😀".repeat(500)}`
    const passage = around(text, 600)
    expect(passage).toContain("付款截止时间")
    expect(passage?.isWellFormed()).toBe(true)
  })

  test("words of the file's name do not decide the place", () => {
    const text = `${filler(100)}\n德润医疗有限公司采购合同。\n${filler(100)}\n付款截止时间为 ${VALUE}。\n${filler(100)}`
    expect(around(text, 200, "德润医疗有限公司 采购合同.md")).toContain(VALUE)
  })

  test("nothing when the best piece does not fit", () => {
    expect(around(LONG, 3)).toBeUndefined()
    expect(passageAround(LONG, { task: TASK, title: "a.md", maxTokens: 500, fits: () => false })).toBeUndefined()
  })

  test("measures the passage a few times, however much has to be given back", () => {
    let calls = 0
    const lines = Array.from({ length: 5_000 }, (_, index) => `"k${String(index)}": "",`).join("\n")
    const passage = passageAround(lines, { task: "k2500", title: "a.json", maxTokens: 20_000, fits: (part) => { calls += 1; return part.length <= 2_000 } })
    expect(passage).toContain('"k2500"')
    expect(passage?.length).toBeGreaterThan(1_900)
    expect(calls).toBeLessThan(20)
  })

  test("ignores question words like who and we when choosing the passage for a pending file", () => {
    const dir = resolve(import.meta.dirname, "../../../../../templates/spaces/project-memory")
    const manifest = JSON.parse(readFileSync(resolve(dir, "template.json"), "utf8")) as {
      readonly questions: readonly { readonly ask: string; readonly file: string; readonly answer: string }[]
    }
    const question = manifest.questions.find((item) => item.file === "/progress.md")
    expect(question).toBeDefined()
    const text = readFileSync(resolve(dir, "files/progress.md"), "utf8")
    const excerpt = passageAround(text, { task: question!.ask, title: "progress.md", maxTokens: 150, fits: () => true })
    expect(excerpt).toContain(question!.answer)

    const result = assemble(
      [fresh("progress", text, { title: "progress.md", text: makeSnippet(text, question!.ask) })],
      { task: question!.ask, budgetTokens: 4_000, metering: "json" },
      { task: question!.ask, paths: new Map([["ent-progress", { path: "/progress.md", underSystemRoot: false }]]) },
    )
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({ path: "/progress.md", freshness: "pending_index" })
    expect(result.items[0]?.citation_id).toBeTruthy()
    expect(result.items[0]?.text).toContain(question!.answer)
  })
})
