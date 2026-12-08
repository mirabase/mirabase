import { afterEach, expect, test, vi } from "vitest"

import { captureLogs } from "../observability/logger.js"
import { createFactExtractorFromEnv, createInsightProviderFromEnv } from "./llm.js"
import { extractSseDelta, extractSseReasoningChars } from "./llm-protocol.js"
import { extractSseUsage } from "./provider-usage.js"

// A model that reasons before it answers can spend the whole output cap on reasoning and return no text. The engine
// cannot fix that, but its reason and its log lines must say so: the finish reason (`length` means the cap ran out)
// and how much reasoning the stream carried. A third-party run saw dozens of bare `empty completion` lines that could
// not be told apart from an empty reply.

const ENV = { LLM_BASE_URL: "https://api.deepseek.com/v1", LLM_MODEL: "deepseek-flash", LLM_API_KEY: "k" }

/** A stream of reasoning frames, no text, ending with the given finish reason. */
function reasoningOnly(finishReason: string, field: "reasoning_content" | "reasoning" = "reasoning_content"): Response {
  const frames = [
    { choices: [{ delta: { [field]: "让我想想这段文字里有哪些事实。" } }] },
    { choices: [{ delta: { [field]: "第一条……" } }] },
    { choices: [{ delta: { content: "" }, finish_reason: finishReason }] },
  ]
  return new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200 })
}

const REASONING_CHARS = "让我想想这段文字里有哪些事实。".length + "第一条……".length

afterEach(() => {
  vi.unstubAllGlobals()
})

test("an empty reply after reasoning names the finish reason and the reasoning in its reason and in llm.json_chat_failed", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => reasoningOnly("length")))
  const captured = captureLogs()
  try {
    const result = await createFactExtractorFromEnv(ENV).extractFacts("prompt")

    expect(result).toMatchObject({ kind: "failed", finishReason: "length", reason: `empty completion (finish_reason=length, reasoning_chars=${REASONING_CHARS})` })
    const lines = captured.lines().filter((entry) => entry["event"] === "llm.json_chat_failed")
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatchObject({ model: "deepseek-flash", finish_reason: "length", completion_chars: 0, reasoning_chars: REASONING_CHARS })
    // Counted, never logged: the reasoning text itself is user-derived.
    expect(captured.text()).not.toContain("让我想想")
  } finally {
    captured.restore()
  }
}, 10_000)

test("llm.insight_endpoint_failed carries the same fields for summaries", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => reasoningOnly("stop", "reasoning")))
  const captured = captureLogs()
  try {
    const result = await createInsightProviderFromEnv(ENV).generateInsight("text")

    expect(result).toEqual({ kind: "failed", reason: `empty completion (finish_reason=stop, reasoning_chars=${REASONING_CHARS})` })
    const [line] = captured.lines().filter((entry) => entry["event"] === "llm.insight_endpoint_failed")
    expect(line).toMatchObject({ finish_reason: "stop", completion_chars: 0, reasoning_chars: REASONING_CHARS })
  } finally {
    captured.restore()
  }
})

test("a reply that is empty from the start says so: no finish reason, no reasoning", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("data: [DONE]\n\n", { status: 200 })))
  const result = await createInsightProviderFromEnv(ENV).generateInsight("text")
  expect(result).toEqual({ kind: "failed", reason: "empty completion (finish_reason=none, reasoning_chars=0)" })
})

test("reasoning is counted for each protocol and never enters the answer", () => {
  expect(extractSseReasoningChars("openai", { choices: [{ delta: { reasoning_content: "abc" } }] })).toBe(3)
  expect(extractSseReasoningChars("openai", { choices: [{ delta: { reasoning: "abcd" } }] })).toBe(4)
  // A server that sends the same text under both names is counted once.
  expect(extractSseReasoningChars("openai", { choices: [{ delta: { reasoning_content: "ab", reasoning: "ab" } }] })).toBe(2)
  expect(extractSseReasoningChars("openai", { choices: [{ delta: { content: "text" } }] })).toBe(0)
  expect(extractSseReasoningChars("anthropic", { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } })).toBe(3)
  expect(extractSseReasoningChars("anthropic", { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } })).toBe(0)
  const gemini = { candidates: [{ content: { parts: [{ text: "thinking", thought: true }, { text: "answer" }] } }] }
  expect(extractSseReasoningChars("gemini", gemini)).toBe("thinking".length)
  expect(extractSseDelta("gemini", gemini)).toBe("answer")
})

test("usage frames report reasoning tokens where the provider does", () => {
  expect(extractSseUsage("openai", { choices: [], usage: { prompt_tokens: 10, completion_tokens: 300, completion_tokens_details: { reasoning_tokens: 256 } } }))
    .toMatchObject({ outputTokens: 300, reasoningTokens: 256 })
  expect(extractSseUsage("gemini", { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 10, thoughtsTokenCount: 90 } }))
    .toMatchObject({ outputTokens: 100, reasoningTokens: 90 })
})
