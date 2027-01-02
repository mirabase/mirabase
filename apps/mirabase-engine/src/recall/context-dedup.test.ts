import { describe, expect, test } from "vitest"

import type { ChunkHit } from "./chunk-hit.js"
import { deduplicateContext } from "./context-dedup.js"
import type { ContextPassage } from "./context-passages.js"

function passage(id: string, text: string, score: number): ContextPassage {
  const hit: ChunkHit = {
    chunk_id: `chk_${id}`,
    entry_id: id,
    version_id: `${id}-v1`,
    seq: 0,
    text,
    title: null,
    source_type: "note",
    source_id: null,
    space_id: "col_one",
    tier: "knowledge",
    content_role: null,
    user_relation: null,
    relation_reason: null,
    score,
  }
  return { hit, text }
}

const ISSUE_PREFIX = Array.from({ length: 30 }, (_, index) => `Step ${index} validated. `).join("")
// Distinct sentences so the shared 5-gram set stays large enough that a single differing word still exceeds 0.96 overlap.
const HIGH_OVERLAP_PREFIX = Array.from(
  { length: 40 },
  (_, index) => `Журнал этапа ${index.toString(36)}-${(index * 17 + 3).toString(36)} подтверждён и записан. `,
).join("")

describe("deduplicateContext: Russian negation markers", () => {
  test.each([
    ["не", "Отправка согласована.", "Отправка не согласована."],
    ["capitalized Не", "Согласована отправка.", "Не согласована отправка."],
    ["punctuation-wrapped не", "Отправка согласована.", "Отправка «не» согласована."],
    ["нет", "Согласование есть.", "Согласования нет."],
    ["нет at end of string", "Согласование есть", "Согласования нет"],
    ["ни", "Подтверждение есть.", "Ни подтверждение есть."],
    ["никогда", "Отправка выполняется.", "Отправка никогда выполняется."],
    ["нельзя", "Отправлять можно.", "Отправлять нельзя."],
    ["без", "Отправка с проверкой.", "Отправка без проверки."],
  ])("preserves both passages when a long prefix ends with opposite %s polarity", (_name, affirmative, negated) => {
    const pair = [
      passage("a", HIGH_OVERLAP_PREFIX + affirmative, 1),
      passage("b", HIGH_OVERLAP_PREFIX + negated, 0.9),
    ]
    expect(deduplicateContext(pair).map((item) => item.hit.entry_id)).toEqual(["a", "b"])
  })

  test("preserves both passages from the issue reproduction regardless of which side scores higher", () => {
    const affirmativeFirst = [
      passage("a", `${ISSUE_PREFIX}Отправка согласована.`, 1),
      passage("b", `${ISSUE_PREFIX}Отправка не согласована.`, 0.9),
    ]
    const negatedFirst = [
      passage("a", `${ISSUE_PREFIX}Отправка согласована.`, 0.9),
      passage("b", `${ISSUE_PREFIX}Отправка не согласована.`, 1),
    ]
    expect(deduplicateContext(affirmativeFirst).map((item) => item.hit.entry_id)).toEqual(["a", "b"])
    expect(deduplicateContext(negatedFirst).map((item) => item.hit.entry_id)).toEqual(["b", "a"])
  })

  test("still deduplicates genuine Russian duplicates, including negated ones", () => {
    const negatedDuplicate = [
      passage("a", `${ISSUE_PREFIX}Отправка не согласована.`, 1),
      passage("b", `${ISSUE_PREFIX}Отправка не согласована.`, 0.9),
    ]
    const caseOnlyNegation = [
      passage("a", `${HIGH_OVERLAP_PREFIX}Не согласована отправка.`, 1),
      passage("b", `${HIGH_OVERLAP_PREFIX}не согласована отправка.`, 0.9),
    ]
    expect(deduplicateContext(negatedDuplicate).map((item) => item.hit.entry_id)).toEqual(["a"])
    expect(deduplicateContext(caseOnlyNegation).map((item) => item.hit.entry_id)).toEqual(["a"])
  })

  test.each([
    ["не inside неделе", "Отправка на неделе.", "Отправка на декаде."],
    ["нет inside интернете", "Отчёт в интернете.", "Отчёт в интрасети."],
    ["ни inside линии", "Сбой на линии.", "Сбой на узле."],
    ["без inside безопасности", "Аудит безопасности.", "Аудит доступности."],
  ])("does not treat %s as a negation marker", (_name, withLetters, withoutLetters) => {
    const pair = [
      passage("a", HIGH_OVERLAP_PREFIX + withLetters, 1),
      passage("b", HIGH_OVERLAP_PREFIX + withoutLetters, 0.9),
    ]
    expect(deduplicateContext(pair).map((item) => item.hit.entry_id)).toEqual(["a"])
  })
})
