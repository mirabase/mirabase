import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"

import {
  loadConflictCases, meetsBar, parseJudgements, requestOf, savedTexts, scoreConflicts, type ConflictCase, type ConflictJudgement,
} from "./memory-conflicts-eval.js"

const SCRIPT = fileURLToPath(new URL("../../../../scripts/quality/memory-conflicts-eval.mjs", import.meta.url))

/** What a model would send for a case if it always answered `relation`; the neighbours are unrelated. */
function replyOf(one: ConflictCase, relation: string, certain: boolean): ConflictJudgement {
  const { texts, position } = savedTexts(one)
  return {
    case_id: one.id,
    reply: JSON.stringify({
      results: texts.map((text, index) => (index === position && relation !== "unrelated"
        ? { id: `c${String(index + 1)}`, relation, certain, new_quote: one.new, saved_quote: text }
        : { id: `c${String(index + 1)}`, relation: "unrelated", certain: false, new_quote: "", saved_quote: "" })),
    }),
  }
}

/** The answers that agree with the labels. */
function labelled(one: ConflictCase): ConflictJudgement {
  const relation = one.expect === "repeat" ? "repeats" : one.expect === "unrelated" ? "unrelated" : "changes"
  return replyOf(one, relation, one.expect === "replace")
}

describe("the labelled set", () => {
  const cases = loadConflictCases()

  test("has unique cases, half in each language, every category in both halves and languages", () => {
    expect(new Set(cases.map((one) => one.id)).size).toBe(cases.length)
    expect(cases.length).toBeGreaterThanOrEqual(60)
    expect(cases.filter((one) => one.lang === "zh")).toHaveLength(cases.length / 2)
    expect(new Set(cases.map((one) => `${one.lang} ${one.split} ${one.category}`)).size).toBe(2 * 2 * 8)
    expect(new Set(cases.map((one) => `${one.saved}\n${one.new}`)).size).toBe(cases.length)
  })

  test("asks about the case among neighbours, at every position", () => {
    expect(new Set(cases.map((one) => savedTexts(one).position)).size).toBe(5)
    for (const one of cases) {
      const request = JSON.parse(requestOf(one)) as { new: { text: string }; saved: { id: string; text: string }[] }
      expect(request.new.text).toBe(one.new)
      expect(request.saved[savedTexts(one).position]?.text).toBe(one.saved)
      expect(request.saved).toHaveLength(5)
    }
  })

  test("answers that agree with the labels pass the engine's own checks", () => {
    const { all } = scoreConflicts(cases, cases.map(labelled))
    expect(all).toMatchObject({ unusable: 0, wrongReplaceRate: 0, wrongAmongReplaced: 0, wrong: [] })
    expect(all.missed).toEqual([])
    expect(meetsBar(all)).toBe(true)
  })
})

describe("the score", () => {
  const cases = loadConflictCases("dev")
  const [first, second] = cases.filter((one) => one.expect === "replace")
  const kept = cases.find((one) => one.expect === "unrelated")
  if (first === undefined || second === undefined || kept === undefined) throw new Error("the set has no such cases")

  test("counts found, noticed and missed changes, and wrong replacements", () => {
    const report = scoreConflicts([first, second, kept], [
      { case_id: first.id, outcome: "replace" }, { case_id: second.id, outcome: "propose" }, { case_id: kept.id, outcome: "replace" },
    ])
    expect(report.all).toEqual({
      cases: 3, unusable: 0, replaceRecall: 0.5, noticed: 1, wrongReplaceRate: 1, wrongAmongReplaced: 0.5, missed: [second.id], wrong: [kept.id],
    })
    expect(meetsBar(report.all)).toBe(false)
  })

  test("a replaced neighbour is a wrong replacement, also when the change itself was found", () => {
    const { all } = scoreConflicts([first], [{ case_id: first.id, outcome: "replace", neighbour_replaced: true }])
    expect(all).toMatchObject({ replaceRecall: 1, wrongAmongReplaced: 1, wrong: [first.id] })
  })

  test("a missing or unusable answer counts as nothing noticed", () => {
    const { all } = scoreConflicts([first, second], [{ case_id: first.id, reply: "I cannot help with that." }])
    expect(all).toMatchObject({ unusable: 2, replaceRecall: 0, missed: [first.id, second.id] })
  })

  test("an unknown or repeated case, and a line of another shape, are refused", () => {
    expect(() => scoreConflicts(cases, [{ case_id: "en-none", outcome: "none" }])).toThrow("no such case")
    expect(() => scoreConflicts(cases, [{ case_id: first.id, outcome: "none" }, { case_id: first.id, outcome: "none" }])).toThrow("judged twice")
    expect(() => parseJudgements("{\"case_id\":\"a\",\"outcome\":\"maybe\"}")).toThrow("line 1")
    expect(() => parseJudgements("\nnot json")).toThrow("line 2")
  })
})

describe("the command", () => {
  const run = (...args: string[]): string => execFileSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" })

  test("prints requests and cases without the labels, and scores a file", () => {
    const cases = loadConflictCases("held-out")
    const requests = run("requests", "--split", "held-out").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(requests.map((request) => request["case_id"])).toEqual(cases.map((one) => one.id))
    expect(Object.keys(requests[0] ?? {}).sort()).toEqual(["case_id", "prompt", "prompt_version", "system"])
    const plain = run("cases", "--split", "held-out").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(Object.keys(plain[0] ?? {}).sort()).toEqual(["case_id", "new", "saved"])

    const dir = mkdtempSync(join(tmpdir(), "memory-conflicts-"))
    try {
      const file = join(dir, "judgements.jsonl")
      writeFileSync(file, cases.map((one) => JSON.stringify(labelled(one))).join("\n"))
      expect(JSON.parse(run("score", file, "--split", "held-out", "--json"))).toMatchObject({ meets_bar: true, all: { cases: cases.length } })
      expect(run("score", file, "--split", "held-out")).toContain("held-out")
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})
