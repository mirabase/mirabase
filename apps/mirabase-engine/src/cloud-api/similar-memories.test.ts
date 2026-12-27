import { describe, expect, test } from "vitest"

import { statementSimilarity } from "./similar-memories.js"

describe("which team memories are close to a new one", () => {
  test.each([
    ["Releases ship on Tuesday.", "Releases ship on Fridays."],
    ["We release every Tuesday", "The release is on Friday every week"],
    ["发布窗口定在周二", "发布改到周五"],
    ["官网文案用「你」，不用「您」", "官网文案一律用「您」"],
  ])("%s / %s", (left, right) => {
    expect(statementSimilarity(left, right)).toBeGreaterThan(0)
    expect(statementSimilarity(right, left)).toBe(statementSimilarity(left, right))
  })

  test.each([
    ["Releases ship on Tuesday.", "The logo is dark green."],
    ["We should use the staging cluster", "We should use British English"],
    ["发布窗口定在周二", "主色是深绿色"],
    ["我们的主色是深绿", "我们的会议在周三"],
    ["Releases ship on Tuesday.", "发布窗口定在周二"],
  ])("not close: %s / %s", (left, right) => {
    expect(statementSimilarity(left, right)).toBe(0)
  })

  test("text without words is close to nothing", () => {
    expect(statementSimilarity("!!!", "Releases ship on Tuesday.")).toBe(0)
  })
})
