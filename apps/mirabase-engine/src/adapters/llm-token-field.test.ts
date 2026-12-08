import { afterEach, expect, test, vi } from "vitest"

import { createFactExtractorFromEnv, createInsightProviderFromEnv } from "./llm.js"
import { buildRequest, endpointsFromEnv, maxTokensFieldOf } from "./llm-protocol.js"

// The output-cap field of the openai protocol. OpenAI's own API refuses `max_tokens` for its reasoning models (o-series,
// gpt-5*) with HTTP 400 `unsupported_parameter` and takes `max_completion_tokens` on every current chat model; Ollama
// and most compatible servers document only `max_tokens`. The stub below answers like OpenAI does, so the default
// OpenAI preset (gpt-5-mini) is pinned to a request that OpenAI accepts.

const OPENAI = { LLM_BASE_URL: "https://api.openai.com/v1", LLM_MODEL: "gpt-5-mini", LLM_API_KEY: "sk-test-fixture" }

// OpenAI's error body for this case (Chat Completions, gpt-5 family).
const UNSUPPORTED_MAX_TOKENS = {
  error: {
    message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
    type: "invalid_request_error",
    param: "max_tokens",
    code: "unsupported_parameter",
  },
}

function bodyOf(init: unknown): Record<string, unknown> {
  return JSON.parse(String((init as RequestInit | undefined)?.body)) as Record<string, unknown>
}

/** Answers like OpenAI: a gpt-5 or o-series model with `max_tokens` is refused, anything else streams a reply. */
function openAiLikeStub() {
  return vi.fn(async (_url: unknown, init: unknown) => {
    const body = bodyOf(init)
    if (/^(?:gpt-5|o\d)/u.test(String(body["model"])) && "max_tokens" in body) {
      return new Response(JSON.stringify(UNSUPPORTED_MAX_TOKENS), { status: 400 })
    }
    const frame = JSON.stringify({ choices: [{ delta: { content: '{"memoryFacts":[]}' }, finish_reason: "stop" }] })
    return new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, { status: 200 })
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test("a gpt-5 model on api.openai.com is sent max_completion_tokens and the call succeeds", async () => {
  const fetchMock = openAiLikeStub()
  vi.stubGlobal("fetch", fetchMock)

  const result = await createFactExtractorFromEnv(OPENAI).extractFacts("prompt")

  expect(result.kind).toBe("generated")
  const body = bodyOf(fetchMock.mock.calls[0]?.[1])
  expect(body["max_completion_tokens"]).toBe(8192)
  expect(body).not.toHaveProperty("max_tokens")
})

test("with the old field forced, OpenAI's refusal names the code and the refused field", async () => {
  vi.stubGlobal("fetch", openAiLikeStub())

  const result = await createInsightProviderFromEnv({ ...OPENAI, LLM_MAX_TOKENS_FIELD: "max_tokens" }).generateInsight("text")

  expect(result).toEqual({ kind: "failed", reason: "llm status 400 code=unsupported_parameter param=max_tokens" })
})

test.each([
  ["api.openai.com, any model", "https://api.openai.com/v1", "gpt-4.1-mini", "max_completion_tokens"],
  ["Azure OpenAI", "https://my-resource.openai.azure.com/openai/v1", "my-deployment", "max_completion_tokens"],
  ["an o-series model behind another host", "https://gateway.example/v1", "o4-mini", "max_completion_tokens"],
  ["a gpt-5 model behind another host", "https://gateway.example/v1", "GPT-5-nano", "max_completion_tokens"],
  ["a gpt-6 model behind another host", "https://gateway.example/v1", "gpt-6-luna", "max_completion_tokens"],
  ["a gpt-4.1 model behind another host", "https://gateway.example/v1", "gpt-4.1-mini", "max_tokens"],
  ["gpt-oss on Groq", "https://api.groq.com/openai/v1", "openai/gpt-oss-120b", "max_tokens"],
  ["gpt-oss under its bare name", "http://host.docker.internal:11434/v1", "gpt-oss:20b", "max_tokens"],
  ["OpenRouter's vendor-prefixed name", "https://openrouter.ai/api/v1", "openai/gpt-5-mini", "max_tokens"],
  ["Ollama", "http://host.docker.internal:11434/v1", "qwen3:8b", "max_tokens"],
  ["DeepSeek", "https://api.deepseek.com/v1", "deepseek-flash", "max_tokens"],
  ["DashScope", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "qwen-plus", "max_tokens"],
  ["a model name that only starts with o", "https://llm.example/v1", "olmo2:13b", "max_tokens"],
])("default field for %s", (_case, baseUrl, model, field) => {
  const [endpoint] = endpointsFromEnv({ LLM_BASE_URL: baseUrl, LLM_MODEL: model })
  if (endpoint === undefined) throw new Error("no endpoint")
  expect(maxTokensFieldOf(endpoint)).toBe(field)
  const body = buildRequest(endpoint, [{ role: "user", content: "hi" }]).body as Record<string, unknown>
  expect(body[field]).toBe(8192)
  expect(Object.keys(body).filter((key) => key === "max_tokens" || key === "max_completion_tokens")).toEqual([field])
})

test("LLM_MAX_TOKENS_FIELD overrides the default, carries LLM_MAX_TOKENS, and reaches the answer and fallback groups", () => {
  const env = {
    LLM_BASE_URL: "https://gateway.example/v1", LLM_MODEL: "my-reasoner", LLM_MAX_TOKENS: "4096",
    LLM_MAX_TOKENS_FIELD: "max_completion_tokens",
    LLM_FALLBACK_BASE_URL: "https://api.openai.com/v1", LLM_FALLBACK_MODEL: "gpt-5-mini", LLM_FALLBACK_MAX_TOKENS_FIELD: "MAX_TOKENS",
  }
  const [primary, fallback] = endpointsFromEnv(env)
  if (primary === undefined || fallback === undefined) throw new Error("expected two endpoints")
  expect(buildRequest(primary, [{ role: "user", content: "hi" }]).body).toMatchObject({ max_completion_tokens: 4096 })
  expect(buildRequest(fallback, [{ role: "user", content: "hi" }]).body).toMatchObject({ max_tokens: 8192 })
})

test("an invalid field name, or the field on another protocol, fails at startup", () => {
  expect(() => endpointsFromEnv({ ...OPENAI, LLM_MAX_TOKENS_FIELD: "max_output_tokens" })).toThrow(/LLM_MAX_TOKENS_FIELD=max_output_tokens is invalid/u)
  expect(() => endpointsFromEnv({ LLM_BASE_URL: "https://api.anthropic.com", LLM_MODEL: "claude-haiku-4-5", LLM_PROTOCOL: "anthropic", LLM_MAX_TOKENS_FIELD: "max_tokens" }))
    .toThrow(/only supported with the openai protocol/u)
  // Setting only the field counts as intent to configure, like every other endpoint variable.
  expect(() => endpointsFromEnv({ LLM_MAX_TOKENS_FIELD: "max_tokens" })).toThrow(/LLM_BASE_URL/u)
})
