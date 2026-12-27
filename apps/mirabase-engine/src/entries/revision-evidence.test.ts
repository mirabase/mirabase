import { expect, test } from "vitest"

import { isEarlierVersion, replacesNothing, sameDocumentName } from "./revision-evidence.js"
import { REVISION_PAIRS } from "./revision-pairs-test-support.js"

test.each(REVISION_PAIRS)("$truth: $name", ({ older, newer, hidden }) => {
  expect(isEarlierVersion(older, newer)).toBe(hidden)
})

test("the pair set covers both sides, and no twin is ever hidden", () => {
  const twins = REVISION_PAIRS.filter((pair) => pair.truth === "twin")
  expect(twins.length).toBeGreaterThanOrEqual(12)
  expect(REVISION_PAIRS.length - twins.length).toBeGreaterThanOrEqual(12)
  // Which of two twins is the newer one is chance, so neither order may hide a document.
  for (const { name, older, newer } of twins) {
    expect(isEarlierVersion(older, newer), name).toBe(false)
    expect(isEarlierVersion(newer, older), `${name}, reversed`).toBe(false)
  }
})

test("names: marks for copies and versions belong to one document, everything else tells documents apart", () => {
  const named = (path: string): { path: string; title: string } => ({ path, title: path })
  const same = (older: string, newer: string): boolean => sameDocumentName(named(older), named(newer))
  expect(same("/a/plan.md", "/a/plan (2).md")).toBe(true)
  expect(same("/a/plan.md", "/a/Plan copy.docx")).toBe(true)
  expect(same("/a/plan v1.9.md", "/a/plan-v1.10.md")).toBe(true)
  expect(same("/a/plan v2 draft.md", "/a/plan v2 final.md")).toBe(true)
  expect(same("/a/计划 初稿.md", "/a/计划定稿.md")).toBe(true)
  // An older version uploaded later does not hide the newer one.
  expect(same("/a/plan-v3.md", "/a/plan-v2.md")).toBe(false)
  expect(same("/a/plan final.md", "/a/plan draft.md")).toBe(false)
  expect(same("/a/plan-v2.md", "/a/plan.md")).toBe(false)
  expect(same("/a/plan.md", "/b/plan.md")).toBe(false)
  expect(same("/a/report-2026-09.md", "/a/report-2026-10.md")).toBe(false)
  expect(same("/a/report september.md", "/a/report october.md")).toBe(false)
  expect(sameDocumentName({ title: "plan.md" }, named("/plan.md"))).toBe(false)
})

test("a value inside a line is a fact in every form: number, date, name, identifier, sign", () => {
  const text = (value: string): string => `The team met in the large room and agreed on ${value} for the coming period, as everybody had hoped before the meeting.`
  for (const [a, b] of [["12 units", "13 units"], ["May", "June"], ["Anna", "Berta"], ["ticket AB-12", "ticket AB-13"],
    ["a@example.com", "b@example.com"], ["五台", "六台"], ["+5", "-5"], ["seven", "eight"], ["sixty units", "ninety units"], ["the fifth floor", "the sixth floor"], ["(500)", "500"], ["–5", "5"], ["a plan", "no plan"]] as const) {
    // The names declare a next version, the case in which ordinary words may change.
    expect(isEarlierVersion({ title: "Notes v1", content: text(a) }, { title: "Notes v2", content: text(b) }), `${a} / ${b}`).toBe(false)
  }
  expect(isEarlierVersion({ title: "Notes v1", content: text("a plan") }, { title: "Notes v2", content: text("a proposal") })).toBe(true)
})

test("a very long name is compared in short time", () => {
  const title = `a${" ".repeat(50_000)}b`
  const started = performance.now()
  expect(sameDocumentName({ title }, { title })).toBe(true)
  expect(performance.now() - started).toBeLessThan(1_000)
})

test("a text that lost parts is told from a text with other facts in their place", () => {
  const rest = "The garden is watered in the evening.\nThe tools go back to the shed."
  const code = "The door code is 4471."
  expect(replacesNothing(`${code}\n${rest}`, rest)).toBe(true)
  expect(replacesNothing(`${code}\n${rest}`, `${rest}\nThe gate is painted green.`)).toBe(true)
  expect(replacesNothing(`${rest}\n${code}`, `${rest}\nThe door code is [REDACTED].`)).toBe(true)
  expect(replacesNothing(`${rest}\n${code}`, `${rest}\nThe door code is 9038.`)).toBe(false)
  // A form that was copied and is filled in now.
  expect(replacesNothing(`## Customer\n## Rules\n${rest}`, `## Customer\nAcme\n## Rules\n${rest}`)).toBe(false)
  // A long part is found too.
  const salaries = Array.from({ length: 1_000 }, (_, i) => `Person ${String(i)} earns ${String(3_000 + i)} a month.`).join("\n")
  expect(replacesNothing(`${rest}\n${salaries}\n${code}`, `${rest}\n${code}`)).toBe(true)
})

test("a text rewritten beyond a small edit, or too different to compare, is not a version", () => {
  const kept = "The garden is watered in the evening and the tools go back to the shed."
  const rewritten = "The garden is raked in the morning and the tools stay out under the roof."
  expect(isEarlierVersion({ title: "Notes v1", content: kept }, { title: "Notes v2", content: rewritten })).toBe(false)
  const lines = (word: string): string => Array.from({ length: 3_000 }, (_, i) => `${word} ${String(i)}`).join("\n")
  expect(isEarlierVersion({ title: "Notes", content: lines("a") }, { title: "Notes", content: lines("b") })).toBe(false)
})
