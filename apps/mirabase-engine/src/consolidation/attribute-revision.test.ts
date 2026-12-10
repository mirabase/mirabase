import { expect, test } from "vitest"

import { attributeRevisionEdges, conflatesAttributes, namedIdentifiers, partitionAttributeKey, type AttributeClaim } from "./attribute-revision.js"

const claim = (id: string, value: string, time: number, arrival = time): AttributeClaim => ({
  id, subject: "user", predicate: "lives_in", value, label: value, category: "", time, observed: time, arrival, lane: "",
})

const edges = (timeline: readonly AttributeClaim[]): readonly string[] =>
  attributeRevisionEdges(timeline).map(({ subject, object }) => `${subject.id}>${object.id}`)

test("an edge exists only when the value changes and points from the new value to the old", () => {
  expect(edges([claim("a", "paris", 1), claim("b", "berlin", 2)])).toEqual(["b>a"])
})

test("a chain links only values that still stand, not every pair", () => {
  expect(edges([claim("a", "paris", 1), claim("b", "berlin", 2), claim("c", "rome", 3)])).toEqual(["b>a", "c>b"])
})

test("A to B to A: returning to an old value is a new claim and forms no cycle", () => {
  expect(edges([claim("a1", "paris", 1), claim("b", "berlin", 2), claim("a2", "paris", 3)])).toEqual(["b>a1", "a2>b"])
})

test("restatements of one value do not supersede each other and are superseded together", () => {
  expect(edges([claim("b1", "berlin", 1), claim("b2", "berlin", 2), claim("r", "rome", 3)])).toEqual(["r>b1", "r>b2"])
})

test("two values at the same instant in one batch are not linked to each other but supersede earlier values and are superseded by later ones", () => {
  const batch = [claim("a", "paris", 2, 2), claim("b", "berlin", 2, 2)]
  expect(edges(batch)).toEqual([])
  expect(edges([claim("z", "oslo", 1), ...batch])).toEqual(["a>z", "b>z"])
  expect(edges([...batch, claim("c", "rome", 3)])).toEqual(["c>a", "c>b"])
})

test("at the same instant the later arrival is newer", () => {
  expect(edges([claim("a", "paris", 1, 1), claim("b", "berlin", 1, 2)])).toEqual(["b>a"])
})

test("two different values at the same instant mean the group mixes attributes", () => {
  // A regular price of 1299 and an early-bird price of 1199 stated in one sentence.
  const prices = [claim("official", "1299", 1, 1), claim("early", "1199", 1, 1), claim("official2", "1199", 3, 3), claim("early2", "1099", 3, 3)]
  expect(conflatesAttributes(prices)).toBe(true)
  expect(conflatesAttributes([claim("a", "paris", 1), claim("b", "berlin", 2)])).toBe(false)
  // Restating a value is not mixing: both claims say berlin at the same instant.
  expect(conflatesAttributes([claim("b1", "berlin", 1, 1), claim("b2", "berlin", 1, 1)])).toBe(false)
})

// Field report: "NEBULA-78 …" from one conversation was shown as replaced by "NEBULA-77 …" from another. The model had
// typed both as the same generic subject and verb, declared single-valued.
test("statements that name different identifiers are not values of one attribute", () => {
  const typed = (id: string, statement: string, value: string, time: number): AttributeClaim => ({
    ...claim(id, value, time), subject: "ticket", predicate: "has_status", identifiers: namedIdentifiers(statement, "ticket", value),
  })
  const first = typed("a", "NEBULA-78 is blocked on the billing migration", "blocked", 1)
  const second = typed("b", "NEBULA-77 is ready for review", "ready for review", 2)
  const later = typed("c", "Ticket NEBULA-78 is now done", "done", 3)
  expect(partitionAttributeKey(first)).not.toBe(partitionAttributeKey(second))
  // The same ticket changing state is still one attribute.
  expect(partitionAttributeKey(first)).toBe(partitionAttributeKey(later))
})

test("an identifier that is the value or the subject does not split the attribute", () => {
  expect(namedIdentifiers("The release code is NEBULA-78", "release", "NEBULA-78")).toBe("")
  expect(namedIdentifiers("NEBULA-78 is assigned to Mei", "NEBULA-78", "Mei")).toBe("")
  expect(namedIdentifiers("Mei closed INC_1042 and PR#12 on 2026-12-01", "Mei", "closed")).toBe("inc_1042\npr#12")
  expect(namedIdentifiers("User lives in Paris since 2026-03-01", "user", "Paris")).toBe("")
  // A period is not a ticket: the price of one quarter and of the next are one attribute at two times.
  expect(namedIdentifiers("The plan price is $12 in Q4-2026 (FY-2026, from Dec-01)", "plan", "$12")).toBe("")
  // A longer code in the value does not hide a shorter one in the statement.
  expect(namedIdentifiers("NEBULA-78 moved the release to NEBULA-780", "release", "NEBULA-780")).toBe("nebula-78")
})
