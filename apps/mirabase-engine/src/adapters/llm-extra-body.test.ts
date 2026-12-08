import { expect, test } from "vitest"

import { buildRequest, endpointsFromEnv, MAX_CONFIGURABLE_OUTPUT_TOKENS, sideStageLlmEnv } from "./llm-protocol.js"

// Provider switches the engine has no setting of its own for (`{prefix}EXTRA_BODY`, `MIRABASE_SIDE_LLM_EXTRA_BODY`),
// `minimal` reasoning effort, and the raised output-cap bound. All three exist for models that reason by default: their
// reasoning counts toward the output cap, and a side stage whose cap is spent on reasoning gets an empty reply.

const BASE = { LLM_BASE_URL: "https://api.deepseek.com/v1", LLM_MODEL: "deepseek-flash", LLM_API_KEY: "k" }

function body(env: Readonly<Record<string, string | undefined>>, role?: "distill"): Record<string, unknown> {
  const [endpoint] = endpointsFromEnv(env, role)
  if (endpoint === undefined) throw new Error("no endpoint")
  return buildRequest(endpoint, [{ role: "user", content: "hi" }]).body as Record<string, unknown>
}

test("unset, the request body has exactly the default keys", () => {
  expect(Object.keys(body(BASE)).sort()).toEqual(["max_tokens", "messages", "model", "stream"])
})

test("LLM_EXTRA_BODY is merged last into the request body", () => {
  const sent = body({ ...BASE, LLM_EXTRA_BODY: '{"thinking":{"type":"disabled"},"reasoning_effort":"low"}', LLM_REASONING_EFFORT: "high" })
  expect(sent).toMatchObject({ thinking: { type: "disabled" }, reasoning_effort: "low", model: "deepseek-flash", stream: true })
})

test.each([
  ["not JSON", "{thinking: off}", /LLM_EXTRA_BODY is not valid JSON/u],
  ["an array", "[1]", /LLM_EXTRA_BODY must be a JSON object/u],
  ["a string", '"x"', /LLM_EXTRA_BODY must be a JSON object/u],
  ["the model", '{"model":"other"}', /may not set model/u],
  ["the messages and streaming", '{"messages":[],"stream":false}', /may not set messages, stream/u],
  ["the output cap", '{"max_completion_tokens":100}', /may not set max_completion_tokens/u],
])("an extra body with %s fails at startup", (_case, value, message) => {
  expect(() => endpointsFromEnv({ ...BASE, LLM_EXTRA_BODY: value })).toThrow(message)
})

test("the error for invalid JSON does not echo the value", () => {
  expect(() => endpointsFromEnv({ ...BASE, LLM_EXTRA_BODY: "{secret-looking-value" })).toThrow(/^(?!.*secret-looking-value)/su)
})

test("an extra body on another protocol fails at startup, and alone counts as intent to configure", () => {
  expect(() => endpointsFromEnv({ LLM_BASE_URL: "https://api.anthropic.com", LLM_MODEL: "claude-haiku-4-5", LLM_PROTOCOL: "anthropic", LLM_EXTRA_BODY: "{}" }))
    .toThrow(/only supported with the openai protocol/u)
  expect(() => endpointsFromEnv({ LLM_EXTRA_BODY: '{"thinking":{"type":"disabled"}}' })).toThrow(/LLM_BASE_URL/u)
})

test("MIRABASE_SIDE_LLM_EXTRA_BODY reaches the side stages, merged over the endpoint's own, and leaves answers alone", () => {
  const env = {
    ...BASE,
    LLM_EXTRA_BODY: '{"provider":{"order":["a"]}}',
    MIRABASE_SIDE_LLM_EXTRA_BODY: '{"thinking":{"type":"disabled"}}',
    LLM_DISTILL_BASE_URL: "https://api.deepseek.com/v1", LLM_DISTILL_MODEL: "deepseek-flash",
    LLM_ANSWER_BASE_URL: "https://api.deepseek.com/v1", LLM_ANSWER_MODEL: "deepseek-v4-pro",
  }
  const side = sideStageLlmEnv(env)
  expect(body(side)).toMatchObject({ provider: { order: ["a"] }, thinking: { type: "disabled" } })
  expect(body(side, "distill")).toMatchObject({ thinking: { type: "disabled" } })
  const [answer] = endpointsFromEnv(side, "answer")
  expect(answer === undefined ? {} : buildRequest(answer, [{ role: "user", content: "hi" }]).body).not.toHaveProperty("thinking")
  // Without the side variable, the answer-shaped configuration keeps only the endpoint's own extra body.
  expect(body(env)).not.toHaveProperty("thinking")
})

test("the side merge is key by key at the top level: a key in both takes the side value whole", () => {
  const side = sideStageLlmEnv({
    ...BASE,
    LLM_EXTRA_BODY: '{"thinking":{"type":"enabled","budget":5},"provider":{"order":["a"]}}',
    MIRABASE_SIDE_LLM_EXTRA_BODY: '{"thinking":{"type":"disabled"}}',
  })
  expect(body(side)).toMatchObject({ thinking: { type: "disabled" }, provider: { order: ["a"] } })
  expect(body(side)["thinking"]).toEqual({ type: "disabled" })
})

test("two extra bodies that each fit but not together name the side variable, not only the endpoint's", () => {
  // Each value is under the 4,096-character cap; merged they are not.
  const half = (key: string) => JSON.stringify({ [key]: "x".repeat(3000) })
  const env = { ...BASE, LLM_EXTRA_BODY: half("provider"), MIRABASE_SIDE_LLM_EXTRA_BODY: half("thinking") }
  expect(() => endpointsFromEnv(env)).not.toThrow()
  expect(() => sideStageLlmEnv(env)).toThrow(/^MIRABASE_SIDE_LLM_EXTRA_BODY merged over LLM_EXTRA_BODY is longer than 4096 characters$/u)
})

test("an invalid MIRABASE_SIDE_LLM_EXTRA_BODY fails even when no endpoint would take it", () => {
  expect(() => sideStageLlmEnv({ ...BASE, MIRABASE_SIDE_LLM_EXTRA_BODY: '{"stream":false}' })).toThrow(/MIRABASE_SIDE_LLM_EXTRA_BODY may not set stream/u)
  const gemini = { LLM_BASE_URL: "https://generativelanguage.googleapis.com", LLM_MODEL: "gemini-2.5-flash-lite", LLM_PROTOCOL: "gemini" }
  // A gemini endpoint is left as it is, so the configuration still starts.
  expect(endpointsFromEnv(sideStageLlmEnv({ ...gemini, MIRABASE_SIDE_LLM_EXTRA_BODY: '{"thinking":{"type":"disabled"}}' }))).toHaveLength(1)
})

test("reasoning effort accepts minimal, as OpenAI's gpt-5 models do", () => {
  expect(body({ ...BASE, LLM_REASONING_EFFORT: "Minimal" })).toMatchObject({ reasoning_effort: "minimal" })
  expect(() => endpointsFromEnv({ ...BASE, LLM_REASONING_EFFORT: "max" })).toThrow(/expected none, minimal, low, medium or high/u)
})

test("the output cap may be raised up to the configurable bound, for side stages too; the default stays 8192", () => {
  expect(MAX_CONFIGURABLE_OUTPUT_TOKENS).toBe(32_768)
  expect(body(BASE)["max_tokens"]).toBe(8192)
  expect(body({ ...BASE, LLM_MAX_TOKENS: "32768" })["max_tokens"]).toBe(32_768)
  expect(body(sideStageLlmEnv({ ...BASE, MIRABASE_SIDE_LLM_MAX_TOKENS: "16384" }))["max_tokens"]).toBe(16_384)
  expect(() => endpointsFromEnv({ ...BASE, LLM_MAX_TOKENS: "32769" })).toThrow(/from 256 to 32768/u)
  expect(body({ ...BASE, LLM_THINKING_BUDGET: "20000" })["thinking_budget"]).toBe(20_000)
})
