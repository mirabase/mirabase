import { afterEach, describe, expect, test } from "vitest"

import { hookRegistry } from "../adapters/registry/hooks.js"
import type { PassageTimes } from "../entries/entry-times.js"
import type { ChunkHit } from "./chunk-hit.js"
import { assembleContextPack, type AssembleInput, type RoutedContext } from "./context-router/assemble.js"
import { applyAfterRetrieveHooks } from "./context-router/after-retrieve.js"
import { planContext } from "./context-router/plan.js"
import { parseQueryIntent, type EvidenceLedger } from "./evidence-ledger.js"

// Two long passages can share almost all of their text and still state different facts: one name, month or word
// differs. A near copy is therefore given too, whole, in the room the rest of the pack leaves; it never takes the place of
// anything else.

const ENDING = " The request goes through the release channel, the decision is written down in the shared log, and the on-call engineer confirms it before the maintenance window opens. Anyone who disagrees raises it in the weekly operations review, where the platform and finance leads are both present and can change the arrangement for the following quarter."
const ENDING_ZH = "。申请通过发布频道提交，决定写入共享日志，值班工程师在维护窗口开始之前确认。有意见的人可以在每周运营例会上提出，平台和财务负责人都会到场，并且可以调整下一季度的安排。相关记录由行政部门统一归档保存，需要查阅的同事可以向行政部门提交申请，经部门主管同意之后借阅，用完及时归还。如果遇到节假日，流程顺延到下一个工作日处理，期间由值班经理代为接收材料，并在恢复办公之后第一时间转交给对应的负责人继续跟进。"

const hit = (text: string, index: number, score = 0.99 - index * 0.03): ChunkHit => ({
  text, chunk_id: `chunk-${String(index)}`, entry_id: `entry-${String(index)}`, version_id: `version-${String(index)}`,
  seq: 0, score, space_id: "space", title: "Note", source_type: "note", source_id: null, tier: "knowledge",
  content_role: null, user_relation: null, relation_reason: null,
})
type Options = {
  readonly budget?: number
  readonly detail?: "graded" | "full" | "card"
  readonly metering?: "compact" | "json"
  readonly input?: Partial<AssembleInput>
}
const TASK = "Who approves a payments rollback?"
const assemble = (hits: readonly ChunkHit[], { budget = 2_000, detail = "graded", metering = "compact", input = {} }: Options = {}, task = TASK): RoutedContext => {
  const plan = planContext({ task, metering, budgetTokens: budget, tier: "standard", allowedSpaces: ["space"], capabilities: { agentCaller: false }, detail })
  const pack = assembleContextPack({
    task, plan, packId: "trc_near_copies", hits, taskChunkIds: new Set(hits.map((item) => item.chunk_id)),
    namedEntryIds: new Set(), pinnedChunkIds: new Set(), paths: new Map(), times: new Map(), changes: new Map(),
    skills: new Map(), profileChunkIds: new Set(), fresh: [], ledger: undefined, memoryView: undefined,
    rerankMinScore: 0.1, rerankApplied: true, floorRemoved: 0, partial: false, ...input,
  })
  expect(pack.tokens_used).toBeLessThanOrEqual(budget)
  expect(pack.route.sources.every((source) => source.used <= source.budget)).toBe(true)
  expect(pack.items.map((item) => item.citation_id)).toEqual(pack.items.map((_, index) => `c${String(index + 1)}`))
  return pack
}
const texts = (pack: RoutedContext): string[] => pack.items.filter((item) => item.detail === "full").map((item) => item.text)
const INTRO = "Rollback approval for payments: the rollback request for payments goes to one named person. That person is "
/** The word that differs is outside the sentence that matches the task, so a one-sentence pointer would not show it. */
const form = (name: string, end = ""): string => `${INTRO}${name}.${ENDING}${end}`
const NAMES = ["Kelly", "Sam", "Robin", "Ada", "Ben", "Cleo", "Dan", "Eve", "Finn"]
const OTHER = "A payments rollback also needs a ticket in the finance queue."

describe("near copies that disagree", () => {
  test.each([
    ["a name", `Rollback approval for payments belongs to Kelly.${ENDING}`, `Rollback approval for payments belongs to Sam.${ENDING}`],
    ["a month", `The rollback window opens at noon in March.${ENDING}`, `The rollback window opens at noon in April.${ENDING}`],
    ["swapped roles", `Kelly reports to Sam.${ENDING}`, `Sam reports to Kelly.${ENDING}`],
    ["can and cannot", `Contractors can start a rollback.${ENDING}`, `Contractors cannot start a rollback.${ENDING}`],
    ["enabled and disabled", `Automatic rollback is enabled.${ENDING}`, `Automatic rollback is disabled.${ENDING}`],
    ["a unit", `The rollback image may use 20 MB.${ENDING}`, `The rollback image may use 20 GB.${ENDING}`],
    ["a comma that reverses the sentence", `No, changes are allowed.${ENDING}`, `No changes are allowed.${ENDING}`],
    ["a leading decimal point", `The dose is .5 mg.${ENDING}`, `The dose is 5 mg.${ENDING}`],
    ["a Chinese name", `回滚审批人是周岚${ENDING_ZH}`, `回滚审批人是沈安${ENDING_ZH}`],
    ["a Chinese prohibition", `外包人员允许发起回滚${ENDING_ZH}`, `外包人员禁止发起回滚${ENDING_ZH}`],
  ])("long passages that differ in %s are both given whole", (_what, left, right) => {
    for (const detail of ["graded", "full"] as const) {
      expect(texts(assemble([hit(left, 0), hit(right, 1)], { detail }))).toEqual([left, right])
      expect(texts(assemble([hit(right, 0), hit(left, 1)], { detail }))).toEqual([right, left])
    }
  })

  test("a copy that differs only in whitespace, case or character width is given once", () => {
    const text = form("Kelly")
    const copies = [text, text.replaceAll(". ", ".\n\n"), text.replace("Kelly", "Ｋｅｌｌｙ"), text.replace("Kelly", "KELLY")]
    expect(assemble(copies.map((copy, index) => hit(copy, index)), { detail: "full" }).items.map((item) => item.text)).toEqual([text])
  })

  test("they come last, best first, each text once", () => {
    const hits = ["Kelly", "Sam", "Robin", "Sam"].map((name, index) => hit(form(name), index))
    expect(texts(assemble([...hits, hit(OTHER, 4)], { detail: "full" }))).toEqual([form("Kelly"), OTHER, form("Sam"), form("Robin")])
  })

  test("memories that disagree are both given", () => {
    const memory = (text: string, index: number): ChunkHit => ({ ...hit(text, index),
      context: { content: text, meta: {}, currentVersionId: `version-${String(index)}`, supersededBy: null, canonicalUrl: null,
        folderIds: [], grantId: null, memoryKind: "decision", memoryScope: "project" } })
    const pack = assemble([memory(form("Kelly"), 0), memory(form("Sam"), 1), memory(OTHER, 2)], { budget: 4_000 })
    expect(pack.items.map((item) => item.text)).toEqual([form("Kelly"), OTHER, form("Sam")])
  })

  test("a forget request also masks them, and one that then says the same is not given", () => {
    const maskItems: AssembleInput["maskItems"] = (items) => items.map((item) => ({ ...item, text: item.text.replace(/is (?:Kelly|Sam)\./u, "is [removed].") }))
    const pack = assemble(["Kelly", "Sam", "Robin"].map((name, index) => hit(form(name), index)), { detail: "full", input: { maskItems } })
    expect(texts(pack)).toEqual([form("Kelly").replace("Kelly", "[removed]"), form("Robin")])
  })

  test("one that is a side of a conflict is not given without its flag", () => {
    const ledger: EvidenceLedger = { version: "test", policies: [], intent: parseQueryIntent(TASK), qualifying: [], excluded: [], duplicateGroups: [], conflictPairs: [["chunk-1", "chunk-2"]] }
    const pack = assemble([hit(form("Kelly"), 0), hit(form("Sam"), 1), hit(OTHER, 2)], { detail: "full", input: { ledger } })
    expect(texts(pack)).toEqual([form("Kelly"), OTHER])
  })
})

describe("near copies take only the room that is left", () => {
  const saved = (item: ChunkHit, page: string): ChunkHit => ({ ...item,
    context: { content: item.text, meta: {}, currentVersionId: item.version_id, supersededBy: null, canonicalUrl: `https://example.test/${page}`, folderIds: [], grantId: null } })
  /**
   * Compares with the pack in which the copies are dropped: the same hits, the copies saved from the first one's page,
   * of which a pack takes one passage. Everything else must be the same, item by item. Returns how many were given.
   */
  const expectNothingElseChanged = (hits: readonly ChunkHit[], original: number, isCopy: (item: ChunkHit) => boolean, options: Options): number => {
    const packWith = (page: (item: ChunkHit) => string) => assemble(hits.map((item, index) => index === original || isCopy(item) ? saved(item, page(item)) : item), options)
    const pack = packWith((item) => item.chunk_id)
    const dropped = packWith(() => "one-page")
    const copies = new Set(hits.filter(isCopy).map((item) => item.entry_id))
    const shown = (of: RoutedContext) => of.items.filter((item) => !copies.has(item.entry_id)).map(({ citation_id, text, detail, source, flags }) => ({ citation_id, text, detail, source, flags }))
    expect(shown(pack)).toEqual(shown(dropped))
    const given = pack.items.filter((item) => copies.has(item.entry_id) && item.detail === "full")
    for (const item of given) expect(hits.map((source) => source.text)).toContain(item.text)
    return given.length
  }
  const copyIndex = (item: ChunkHit): number => Number(item.chunk_id.split("-")[1])
  const budgets = [500, 540, 600, 700, 800, 1_000, 1_500, 2_000, 3_000, 4_000]

  test.each(["graded", "full"] as const)("eight near copies and another fact, detail %s", (detail) => {
    const hits = [...NAMES.map((name, index) => hit(form(name), index)), hit(OTHER, 9)]
    const given = budgets.map((budget) => expectNothingElseChanged(hits, 0, (item) => copyIndex(item) > 0 && copyIndex(item) < 9, { budget, detail }))
    expect(given.at(-1)).toBeGreaterThan(0)
  })

  test("an entry the hits concentrate in keeps the room nobody else claimed", () => {
    const long = (subject: string): string => `${subject} `.concat(`The ${subject.toLowerCase()} step of a payments rollback is described here in detail. `.repeat(7)).trim()
    const chunks = ["Freeze", "Restore", "Verify"].map((subject, index): ChunkHit => ({ ...hit(long(subject), index), entry_id: "entry-lead", version_id: "version-lead", seq: index }))
    const hits = [...chunks, ...NAMES.slice(0, 5).map((name, index) => hit(form(name), index + 3))]
    for (const budget of budgets) for (const metering of ["compact", "json"] as const) expectNothingElseChanged(hits, 3, (item) => copyIndex(item) > 3, { budget, detail: "full", metering })
  })

  test("named files that are near copies leave the knowledge passages whole", () => {
    const facts = [OTHER, "The payments rollback runbook is kept in the operations handbook.", "Every payments rollback is announced to support."]
    const hits = [...NAMES.slice(0, 3).map((name, index) => hit(form(name), index)), ...facts.map((text, index) => hit(text, index + 3))]
    const paths = new Map([0, 1, 2].map((index) => [`entry-${String(index)}`, { path: `/rollback-${String(index)}.md`, underSystemRoot: false }]))
    const input = { paths, namedEntryIds: new Set(paths.keys()), pinnedChunkIds: new Set(["chunk-0", "chunk-1", "chunk-2"]) }
    for (const budget of budgets.slice(2)) expectNothingElseChanged(hits, 0, (item) => [1, 2].includes(copyIndex(item)), { budget, input })
  })

  test("copies whose difference is at the very end are given whole or not at all", () => {
    const late = (name: string): string => `Payments rollback approval follows the standard path.${ENDING} The named approver is ${name}.`
    const hits = NAMES.slice(0, 4).map((name, index) => hit(late(name), index))
    const given = budgets.map((budget) => expectNothingElseChanged(hits, 0, (item) => copyIndex(item) > 0, { budget, detail: "full" }))
    expect(given.at(-1)).toBe(3)
  })

  test("a different passage saved from the same URL as a near copy stays", () => {
    expect(texts(assemble([hit(form("Kelly"), 0), saved(hit(form("Sam"), 1), "rollback"), saved(hit(OTHER, 2), "rollback")], { detail: "full" }))).toEqual([form("Kelly"), OTHER, form("Sam")])
  })
})

describe("near copies and the rest of the pack", () => {
  afterEach(() => { hookRegistry.clear() })

  test("they do not decide which of two packings is returned", () => {
    const short = ["The freeze window for payments opens at noon.", "The rollback images live in Zurich.", "The escrow key sits in the vault.",
      "Support announces each payments rollback.", "The ledger team is paged first.", "Refund retries stay paused.", "Robin keeps the calendar."]
    const hits = [form("Kelly"), ...short, form("Robin")].map((text, index) => hit(text, index))
    const coverageNeeds = [{ query: "escrow location", hits: [hits[3]!] }, { query: "who is Robin", hits: [hits[8]!] }]
    const items = assemble(hits, { budget: 1_000, input: { coverageNeeds } }).items.filter((item) => item.entry_id !== "entry-8")
    const without = assemble(hits.slice(0, 8), { budget: 1_000 }).items
    expect(items.map((item) => [item.text, item.detail])).toEqual(without.map((item) => [item.text, item.detail]))
  })

  test.each(["off", "shadow", "on"] as const)("each carries its own memory when both are in one file, item origin %s", (itemOrigin) => {
    const hits = ["Kelly", "Sam"].map((name, index): ChunkHit => ({ ...hit(form(name), index), entry_id: "entry-one", version_id: "version-one", seq: index * 5 }))
    const factMemories: AssembleInput["factMemories"] = new Map(["Kelly", "Sam"].map((name, index) =>
      [`chunk-${String(index)}`, { id: `fact-${String(index)}`, kind: "fact", text: `${name} approves payment rollbacks.` }]))
    const pack = assemble(hits, { input: { factMemories, itemOrigin } })
    expect(pack.items.map((item) => [item.text, item.memory?.text])).toEqual([
      [form("Kelly"), "Kelly approves payment rollbacks."], [form("Sam"), "Sam approves payment rollbacks."]])
  })

  const LONG_INTRO = "Payments rollback approval for the ledger cluster and the refund queue and the audit shard and the invoice region and the backup token goes to one named person in the platform group whose name follows here, namely "
  test("one that was a shortened pointer is given in its place, not twice", () => {
    const pack = assemble(["Kelly", "Sam"].map((name, index) => hit(`${LONG_INTRO}${name}.${ENDING}`, index)))
    expect(pack.items.map((item) => [item.entry_id, item.detail])).toEqual([["entry-0", "full"], ["entry-1", "full"]])
  })

  test("the pointer to another passage of its file stays", () => {
    const other = `${LONG_INTRO.trimEnd()} ${"as the quota gateway and the archive mirror were deployed with their sensors under a separate ticket. ".repeat(12)}`.trim()
    const inFile = (item: ChunkHit, seq: number): ChunkHit => ({ ...item, entry_id: "entry-file", version_id: "version-file", seq })
    for (const budget of [600, 700, 800, 1_000]) {
      const kelly = hit(`${LONG_INTRO}Kelly.${ENDING}`, 0)
      const pack = assemble([kelly, inFile(hit(other, 1), 0), inFile(hit(`${LONG_INTRO}Sam.${ENDING}`, 2), 9)], { budget })
      const without = assemble([kelly, inFile(hit(other, 1), 0)], { budget })
      expect(pack.items.filter((item) => !item.text.includes("namely Sam")).map((item) => item.text)).toEqual(without.items.map((item) => item.text))
    }
  })

  test("one that was a file card is given in the card's place", () => {
    const cards: AssembleInput["cards"] = new Map([0, 1].map((index) => [`entry-${String(index)}`, { versionId: `version-${String(index)}`, summary: "Rollback approval note.", headings: [] }]))
    const hits = ["Kelly", "Sam"].map((name, index) => hit(form(name), index))
    const pack = assemble(hits, { detail: "card", input: { cards } })
    expect(pack.items.map((item) => [item.entry_id, item.detail])).toEqual([["entry-0", "full"], ["entry-1", "full"]])
  })

  test("a task about the current state leaves out one that is older than the passage it copies", () => {
    const task = "Who currently approves a payments rollback?"
    const hits = ["Kelly", "Sam"].map((name, index) => hit(form(name), index))
    const dated = (first: string, second: string): ReadonlyMap<string, PassageTimes> => new Map([first, second].map((date, index) =>
      [`version-${String(index)}`, { occurred_at: `${date}T00:00:00.000Z`, modified_at: "2026-07-01T00:00:00.000Z" }]))
    const older = { detail: "full" as const, input: { times: dated("2026-06-01", "2024-01-01") } }
    const newer = { detail: "full" as const, input: { times: dated("2024-01-01", "2026-06-01") } }
    expect(texts(assemble(hits, older, task))).toEqual([form("Kelly")])
    expect(texts(assemble(hits, newer, task))).toEqual([form("Kelly"), form("Sam")])
    expect(texts(assemble(hits, older))).toEqual([form("Kelly"), form("Sam")])
    // Also when the passage it copies is itself dropped, as a repeat of a named file.
    const named = { ...hit(form("Kelly"), 2), score: 0.999 }
    const input = { ...older.input, namedEntryIds: new Set(["entry-2"]), pinnedChunkIds: new Set(["chunk-2"]), paths: new Map([["entry-2", { path: "/approvers.md", underSystemRoot: false }]]) }
    expect(texts(assemble([named, ...hits], { detail: "full", input }, task))).toEqual([form("Kelly")])
  })

  test("when a hook makes the pack too long, they go before anything else", async () => {
    hookRegistry.register("test-notes", { afterRetrieve: ({ results }) => results.map((result) => ({ id: result.id, text: `${result.text} ${"Checked by the compliance gateway. ".repeat(40)}` })) }, "test")
    const hits = [hit(form("Kelly"), 0), hit(form("Sam"), 1), hit("The payments rollback queue was renamed.", 5)]
    const input = { changes: new Map([["entry-5", { op: "updated", at: "2026-06-01T00:00:00.000Z" }]]), pinnedChunkIds: new Set(["chunk-5"]), taskChunkIds: new Set(["chunk-0", "chunk-1"]) }
    let trimmed = 0
    for (const budget of [500, 700, 900, 950, 1_000]) {
      const hooked = async (given: readonly ChunkHit[]) => {
        const context = assemble(given, { budget, input })
        return { context, after: (await applyAfterRetrieveHooks({ context, packId: "trc_near_copies", plan: { metering: "compact" }, tenant: "t", task: TASK }))!.context }
      }
      const { context, after } = await hooked(hits)
      const shown = (pack: RoutedContext): string[] => pack.items.map((item) => item.entry_id).filter((id) => id !== "entry-1")
      expect(shown(after)).toEqual(shown((await hooked([hits[0]!, hits[2]!])).after))
      if (context.items.some((item) => item.entry_id === "entry-1" && item.detail === "full") && !after.items.some((item) => item.entry_id === "entry-1") && shown(after).includes("entry-5")) trimmed += 1
    }
    expect(trimmed).toBeGreaterThan(0)
  })
})
