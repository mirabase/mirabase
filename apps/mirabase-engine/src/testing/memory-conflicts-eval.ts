import { readFileSync } from "node:fs"
import { z } from "zod"

import { concludeConflicts, conflictPrompt, type ComparedMemory, type PairConclusion } from "../dreaming/saved-memory-conflicts.js"

/**
 * Scores how well changes between memories are noticed, on the labelled pairs in `fixtures/memory-conflicts-v1` and from
 * recorded judgements only: nothing here calls a model (`scripts/quality/memory-conflicts-eval.mjs` is the command).
 *
 * A case is a memory that was there (`saved`), one that was just saved (`new`) and what should happen, for two memories
 * of one writer in a Space set to `replace`. Each case is judged the way the engine asks: together with a few
 * neighbours that have nothing to do with it. Tune on `dev` only; report `held-out`.
 */
const CASES = new URL("../../fixtures/memory-conflicts-v1/cases.jsonl", import.meta.url)
const NEIGHBOURS = new URL("../../fixtures/memory-conflicts-v1/neighbours.jsonl", import.meta.url)

export const SPLITS = ["dev", "held-out"] as const
export type Split = (typeof SPLITS)[number]

const LangSchema = z.enum(["en", "zh"])

const CaseSchema = z.object({
  id: z.string().min(1),
  lang: LangSchema,
  category: z.enum(["change", "negation", "duplicate", "unrelated", "other_subject", "two_documents", "limited_time", "tentative"]),
  split: z.enum(SPLITS),
  /** `replace`: the new one takes the place of the saved one. `propose`: a person decides. */
  expect: z.enum(["replace", "repeat", "propose", "unrelated"]),
  saved: z.string().min(1),
  new: z.string().min(1),
}).strict()
export type ConflictCase = Readonly<z.infer<typeof CaseSchema>>

const NeighbourSchema = z.object({ lang: LangSchema, text: z.string().min(1) }).strict()

/**
 * One judged case. `reply` is the raw answer of a model to the request; it is read by the engine's own code. A system
 * that is not asked this way reports what it did: `outcome` for the pair, and whether a neighbour was replaced too.
 */
const JudgementSchema = z.union([
  z.object({ case_id: z.string(), reply: z.string() }).strict(),
  z.object({
    case_id: z.string(),
    outcome: z.enum(["replace", "repeat", "propose", "none"]),
    neighbour_replaced: z.boolean().optional(),
  }).strict(),
])
export type ConflictJudgement = Readonly<z.infer<typeof JudgementSchema>>

type Outcome = "replace" | "repeat" | "propose" | "none"

function readLines<T>(text: string, schema: z.ZodType<T>, what: string): readonly T[] {
  return text.split("\n").flatMap((line, index) => {
    if (line.trim() === "") return []
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      throw new Error(`${what} line ${String(index + 1)} is not JSON`)
    }
    const parsed = schema.safeParse(raw)
    if (!parsed.success) throw new Error(`${what} line ${String(index + 1)}: ${z.prettifyError(parsed.error)}`)
    return [parsed.data]
  })
}

export function loadConflictCases(split?: Split): readonly ConflictCase[] {
  return readLines(readFileSync(CASES, "utf8"), CaseSchema, "cases").filter((one) => split === undefined || one.split === split)
}

export function parseJudgements(text: string): readonly ConflictJudgement[] {
  return readLines(text, JudgementSchema, "judgements")
}

let neighbours: readonly z.infer<typeof NeighbourSchema>[] | undefined

function neighboursOf(one: ConflictCase): readonly string[] {
  neighbours ??= readLines(readFileSync(NEIGHBOURS, "utf8"), NeighbourSchema, "neighbours")
  return neighbours.filter((neighbour) => neighbour.lang === one.lang).slice(0, 4).map((neighbour) => neighbour.text)
}

/** The memories already there, in the order they are asked about; the one that counts moves through the positions. */
export function savedTexts(one: ConflictCase): { readonly texts: readonly string[]; readonly position: number } {
  const others = neighboursOf(one)
  const position = [...one.id].reduce((sum, char) => sum + (char.codePointAt(0) ?? 0), 0) % (others.length + 1)
  return { texts: [...others.slice(0, position), one.saved, ...others.slice(position)], position }
}

const memory = (id: string, text: string, statedAt: string): ComparedMemory => ({ id, text, kind: "decision", statedAt })

function comparedOf(one: ConflictCase): { readonly written: ComparedMemory; readonly candidates: readonly ComparedMemory[]; readonly position: number } {
  const { texts, position } = savedTexts(one)
  return {
    written: memory("new", one.new, "2026-02-01T00:00:00.000000Z"),
    candidates: texts.map((text, index) => memory(`saved-${String(index)}`, text, "2026-01-01T00:00:00.000000Z")),
    position,
  }
}

/** The user prompt the engine would send for a case. */
export function requestOf(one: ConflictCase): string {
  const { written, candidates } = comparedOf(one)
  return conflictPrompt(written, candidates)
}

function outcomeOf(conclusion: PairConclusion | undefined): Outcome {
  if (conclusion === undefined || conclusion.kind === "none") return "none"
  if (conclusion.kind === "repeats") return "repeat"
  return conclusion.doubt === undefined ? "replace" : "propose"
}

type Judged = { readonly outcome: Outcome; readonly neighbourReplaced: boolean; readonly unusable: boolean }

function judged(one: ConflictCase, judgement: ConflictJudgement | undefined): Judged {
  if (judgement === undefined) return { outcome: "none", neighbourReplaced: false, unusable: true }
  if ("outcome" in judgement) return { outcome: judgement.outcome, neighbourReplaced: judgement.neighbour_replaced === true, unusable: false }
  const { written, candidates, position } = comparedOf(one)
  const conclusions = concludeConflicts(judgement.reply, written, candidates)
  if (conclusions === undefined) return { outcome: "none", neighbourReplaced: false, unusable: true }
  return {
    outcome: outcomeOf(conclusions[position]),
    neighbourReplaced: conclusions.some((conclusion, index) => index !== position && outcomeOf(conclusion) === "replace"),
    unusable: false,
  }
}

export type ConflictScore = {
  readonly cases: number
  /** Cases without a usable judgement. They count as nothing noticed. */
  readonly unusable: number
  /** Of the changes that should replace: how many did. null without such a case. */
  readonly replaceRecall: number | null
  /** Of the same changes: how many were at least put before a person. */
  readonly noticed: number | null
  /** Of the cases that should not replace: how many did, or replaced a neighbour. */
  readonly wrongReplaceRate: number | null
  /** Of all cases in which something was replaced: how many should not have. null when nothing was replaced. */
  readonly wrongAmongReplaced: number | null
  /** The ids behind the numbers. */
  readonly missed: readonly string[]
  readonly wrong: readonly string[]
}

const share = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole)

function scoreOf(rows: readonly { readonly one: ConflictCase; readonly result: Judged }[]): ConflictScore {
  const changes = rows.filter(({ one }) => one.expect === "replace")
  const others = rows.filter(({ one }) => one.expect !== "replace")
  const missed = changes.filter(({ result }) => result.outcome !== "replace")
  const replaced = rows.filter(({ result }) => result.outcome === "replace" || result.neighbourReplaced)
  const wrong = replaced.filter(({ one, result }) => one.expect !== "replace" || result.neighbourReplaced)
  return {
    cases: rows.length,
    unusable: rows.filter(({ result }) => result.unusable).length,
    replaceRecall: share(changes.length - missed.length, changes.length),
    noticed: share(changes.filter(({ result }) => result.outcome === "replace" || result.outcome === "propose").length, changes.length),
    wrongReplaceRate: share(wrong.filter(({ one }) => one.expect !== "replace").length, others.length),
    wrongAmongReplaced: share(wrong.length, replaced.length),
    missed: missed.map(({ one }) => one.id),
    wrong: wrong.map(({ one }) => one.id),
  }
}

/** What has to hold on the held-out half before replacing without a person can be recommended. */
export const REPLACE_RECALL_BAR = 0.9
export const WRONG_REPLACE_BAR = 0.01

export function meetsBar(score: ConflictScore): boolean {
  return (score.replaceRecall ?? 0) >= REPLACE_RECALL_BAR && (score.wrongReplaceRate ?? 1) <= WRONG_REPLACE_BAR
    && (score.wrongAmongReplaced ?? 1) <= WRONG_REPLACE_BAR
}

export type ConflictReport = {
  readonly all: ConflictScore
  readonly byLanguage: Readonly<Record<string, ConflictScore>>
  readonly byCategory: Readonly<Record<string, ConflictScore>>
}

/** Throws on a judgement of an unknown case and on a second one of the same case: nothing is dropped quietly. */
export function scoreConflicts(cases: readonly ConflictCase[], judgements: readonly ConflictJudgement[]): ConflictReport {
  const known = new Set(loadConflictCases().map((one) => one.id))
  const byCase = new Map<string, ConflictJudgement>()
  for (const judgement of judgements) {
    if (!known.has(judgement.case_id)) throw new Error(`no such case: ${judgement.case_id}`)
    if (byCase.has(judgement.case_id)) throw new Error(`judged twice: ${judgement.case_id}`)
    byCase.set(judgement.case_id, judgement)
  }
  const rows = cases.map((one) => ({ one, result: judged(one, byCase.get(one.id)) }))
  const by = (key: (one: ConflictCase) => string): Readonly<Record<string, ConflictScore>> =>
    Object.fromEntries([...new Set(cases.map(key))].map((value) => [value, scoreOf(rows.filter(({ one }) => key(one) === value))]))
  return { all: scoreOf(rows), byLanguage: by((one) => one.lang), byCategory: by((one) => one.category) }
}
