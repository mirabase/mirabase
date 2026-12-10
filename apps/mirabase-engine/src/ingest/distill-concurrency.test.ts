import { expect, test } from "vitest"

import { distillConcurrency } from "./stage-distill.js"

// How many memory-distillation jobs run at once. `maxInflight` is the distillation endpoint's `LLM_MAX_INFLIGHT`.

test("without a stated server capacity the limit is what it was: 2, or a twentieth of the background budget", () => {
  expect(distillConcurrency({})).toBe(2)
  expect(distillConcurrency({}, undefined)).toBe(2)
  expect(distillConcurrency({ MIRABASE_LLM_BACKGROUND_RPM: "200" })).toBe(10)
  expect(distillConcurrency({ MIRABASE_DISTILL_CONCURRENCY: "7" })).toBe(7)
})

test("a stated server capacity is the limit, below and above the default", () => {
  expect(distillConcurrency({}, 1)).toBe(1)
  expect(distillConcurrency({}, 4)).toBe(4)
  expect(distillConcurrency({ MIRABASE_LLM_BACKGROUND_RPM: "200" }, 4)).toBe(4)
})

test("MIRABASE_DISTILL_CONCURRENCY still wins, and an invalid value falls back to the server capacity", () => {
  expect(distillConcurrency({ MIRABASE_DISTILL_CONCURRENCY: "6" }, 1)).toBe(6)
  expect(distillConcurrency({ MIRABASE_DISTILL_CONCURRENCY: "0" }, 3)).toBe(3)
  expect(distillConcurrency({ MIRABASE_DISTILL_CONCURRENCY: "lots" }, 3)).toBe(3)
})
