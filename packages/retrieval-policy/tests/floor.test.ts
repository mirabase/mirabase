import { describe, expect, test } from "vitest"
import { DEFAULT_RERANK_MIN_SCORE, resolveRerankMinScore } from "../src/domain/funnel.js"

describe("resolveRerankMinScore", () => {
  test("off and none disable the floor; other values behave as before", () => {
    expect(DEFAULT_RERANK_MIN_SCORE).toBe(0.1)
    // Callers that set no variable must read 0.1.
    expect(resolveRerankMinScore({})).toBe(0.1)
    expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: "" })).toBe(0.1)
    expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: "0.05" })).toBe(0.05)
    // 0 is a valid threshold and must not be swallowed into 0.1 by something like `parsed || DEFAULT`.
    expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: "0" })).toBe(0)
    // Whole-string parsing keeps these spellings valid.
    expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: ".5" })).toBe(0.5)
    expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: "0.50" })).toBe(0.5)
    expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: "1.0" })).toBe(1)
    // An invalid value falls back to the default, never to no floor.
    // Values with a valid numeric prefix followed by garbage must fall back too, not prefix-parse:
    // "0,5" used to become 0 and silently turn the floor off.
    for (const raw of ["abc", "-1", "2", "NaN", "0,5", "0.9abc", "1junk"]) {
      expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: raw }), raw).toBe(0.1)
    }
    for (const raw of ["off", "OFF", " off ", "none", "None"]) {
      expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: raw }), raw).toBeUndefined()
    }
  })
})
