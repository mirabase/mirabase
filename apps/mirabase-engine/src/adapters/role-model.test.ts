import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import { createDreamJudgeFromEnv } from "./dream-judge.js"
import { roleModel } from "./llm.js"
import { createTopicNamerFromEnv } from "./topic-namer.js"

const SHARED = { LLM_BASE_URL: "https://shared.example/v1", LLM_MODEL: "shared" }
const DISTILL = { LLM_DISTILL_BASE_URL: "https://distill.example/v1", LLM_DISTILL_MODEL: "distiller" }

describe("the model of a role", () => {
  test("is the one its requests go to: the role's own endpoint, else LLM_*", () => {
    expect(roleModel("distill", SHARED)).toEqual({ kind: "endpoint", model: "shared" })
    expect(roleModel("distill", { ...SHARED, ...DISTILL })).toEqual({ kind: "endpoint", model: "distiller" })
    expect(roleModel("answer", { ...SHARED, ...DISTILL })).toEqual({ kind: "endpoint", model: "shared" })
    // A role that is only half configured is a mistake, as at startup.
    expect(() => roleModel("distill", { ...SHARED, LLM_DISTILL_MODEL: "distiller" })).toThrow(/missing LLM_DISTILL_BASE_URL/u)
  })

  test("is no endpoint's when the role is off, unconfigured or served by a plugin", () => {
    expect(roleModel("answer", {})).toEqual({ kind: "none" })
    expect(roleModel("answer", { ...SHARED, MIRABASE_LLM_ANSWER: "none" })).toEqual({ kind: "none" })
    expect(roleModel("answer", { ...SHARED, MIRABASE_LLM_ANSWER: "Acme" })).toEqual({ kind: "plugin", id: "acme" })
  })

  test("is what a dream run and a topic name record", () => {
    expect(createDreamJudgeFromEnv({ ...SHARED, ...DISTILL }, {}).model).toBe("distiller")
    expect(createDreamJudgeFromEnv(SHARED, {}).model).toBe("shared")
    expect(createDreamJudgeFromEnv(DISTILL, {}).model).toBe("distiller")
    expect(createTopicNamerFromEnv({ ...SHARED, ...DISTILL }, {}).model).toBe("distiller")
  })

  test("a topic named while LLM_MODEL was recorded for every endpoint keeps its name", () => {
    expect(createTopicNamerFromEnv({ ...SHARED, ...DISTILL }, {}).formerModel).toBe("shared")
    // Without LLM_MODEL the key held no model: `null`, not "no former model".
    expect(createTopicNamerFromEnv(DISTILL, {})).toMatchObject({ model: "distiller", formerModel: null })
    expect(createTopicNamerFromEnv({ ...DISTILL, LLM_MODEL: " " }, {}).formerModel).toBeNull()
    expect(createTopicNamerFromEnv(SHARED, {}).formerModel).toBeUndefined()
  })
})

/** Files that may name a model variable: each has its reason. */
const MAY_NAME_A_MODEL = new Map([
  ["adapters/topic-namer.ts", "the model recorded before roles were, for names that exist"],
  ["processing/stage-cache.ts", "the key of saved replies; settings/README.md says what has to happen first"],
  ["recognition/openai-cli.ts", "a command-line tool of its own, without the engine's roles"],
])

test("no other code decides which model is used", () => {
  const src = join(import.meta.dirname, "..")
  const readers = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .filter((file) => /(?:env|Env)(?:\.|\[["'`]|, ["'`])LLM_[A-Z_]*MODEL\b/u.test(readFileSync(join(src, file), "utf8")))
  expect(readers.filter((file) => !MAY_NAME_A_MODEL.has(file))).toEqual([])
})
