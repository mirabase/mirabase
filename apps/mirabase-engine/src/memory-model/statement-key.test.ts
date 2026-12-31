import { expect, test } from "vitest"

import { statementKey } from "./statement-key.js"

test("the same statement in other letters, spacing or width has one key; another number or mark does not", () => {
  for (const [left, right] of [["The  plant opens.", " the plant\nopens. "], ["ＡＢＣ １２", "abc 12"], ["10⁶ units", "10⁶  UNITS"], ["CO₂", "CO2"]] as const) expect(statementKey(left), left).toBe(statementKey(right))
  for (const [left, right] of [["10⁶ units", "106 units"], ["10⁻³", "10-3"], ["5 m²", "5 m2"], ["No, refunds are allowed.", "No refunds are allowed."]] as const) expect(statementKey(left), left).not.toBe(statementKey(right))
})
