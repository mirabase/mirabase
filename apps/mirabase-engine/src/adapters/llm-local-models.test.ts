import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { runWithJobSignal } from "../jobs/job-signal.js"
import type { ProviderCall, ProviderCallRecorder } from "../observability/provider-calls.js"
import { createAnswerProviderFromEnv, createFactExtractorFromEnv, resetJsonModeRefusalsForTests } from "./llm.js"
import { llmHttpFailureReason } from "./llm-http-error.js"
import { resetLlmInflightForTests } from "./llm-inflight.js"
import { endpointsFromEnv } from "./llm-protocol.js"

// A model server on the operator's own machine (Ollama, LM Studio, a vLLM or llama.cpp server): the in-flight limit,
// the idle timeout, reasoning left in the reply text, a refused `response_format`, and a server that is not running.

const LOCAL = { LLM_BASE_URL: "http://127.0.0.1:11434/v1", LLM_API_KEY: "local", LLM_MODEL: "qwen3:8b" }
const EMPTY = '{"memoryFacts":[]}'

function sse(...contents: string[]): Response {
  const frames = contents.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
  return new Response(`${frames.join("")}data: [DONE]\n\n`, { status: 200 })
}

function bodyOf(mock: ReturnType<typeof vi.fn>, call: number): Record<string, unknown> {
  const init = mock.mock.calls[call]?.[1] as RequestInit | undefined
  return JSON.parse(String(init?.body)) as Record<string, unknown>
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** A fetch whose responses the test releases one by one; records how many requests were in flight at once. */
function gatedFetch() {
  const state = { inFlight: 0, peak: 0, started: 0 }
  const waiting: (() => void)[] = []
  const mock = vi.fn(async () => {
    state.inFlight += 1
    state.started += 1
    state.peak = Math.max(state.peak, state.inFlight)
    await new Promise<void>((resolve) => waiting.push(resolve))
    state.inFlight -= 1
    return sse(EMPTY)
  })
  const release = async (): Promise<void> => {
    waiting.shift()?.()
    await tick()
    await tick()
  }
  return { mock, state, release, pending: () => waiting.length }
}

beforeEach(() => {
  resetLlmInflightForTests()
  resetJsonModeRefusalsForTests()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// --- {prefix}MAX_INFLIGHT ------------------------------------------------------------------------------------------

test("MAX_INFLIGHT and IDLE_TIMEOUT_SECONDS are read per endpoint group and are absent when unset", () => {
  expect(endpointsFromEnv(LOCAL)[0]).not.toHaveProperty("maxInflight")
  expect(endpointsFromEnv(LOCAL)[0]).not.toHaveProperty("idleTimeoutMs")
  const set = endpointsFromEnv({ ...LOCAL, LLM_MAX_INFLIGHT: "4", LLM_IDLE_TIMEOUT_SECONDS: "600" })[0]
  expect(set?.maxInflight).toBe(4)
  expect(set?.idleTimeoutMs).toBe(600_000)
  // A role without its own group inherits the whole `LLM_*` group, limit included.
  expect(endpointsFromEnv({ ...LOCAL, LLM_MAX_INFLIGHT: "4" }, "distill")[0]?.maxInflight).toBe(4)
  // A dedicated group states its own.
  const distill = endpointsFromEnv({
    ...LOCAL, LLM_MAX_INFLIGHT: "4",
    LLM_DISTILL_BASE_URL: "http://127.0.0.1:1234/v1", LLM_DISTILL_MODEL: "gemma", LLM_DISTILL_MAX_INFLIGHT: "2",
  }, "distill")[0]
  expect(distill?.maxInflight).toBe(2)
})

test.each(["0", "-1", "1.5", "many", "257"])("LLM_MAX_INFLIGHT=%s stops startup", (value) => {
  expect(() => endpointsFromEnv({ ...LOCAL, LLM_MAX_INFLIGHT: value })).toThrow(/LLM_MAX_INFLIGHT=.* is invalid/u)
})

test.each(["0", "9", "1801", "soon"])("LLM_IDLE_TIMEOUT_SECONDS=%s stops startup", (value) => {
  expect(() => endpointsFromEnv({ ...LOCAL, LLM_IDLE_TIMEOUT_SECONDS: value })).toThrow(/LLM_IDLE_TIMEOUT_SECONDS=.* is invalid/u)
})

test("a group override without its own endpoint is an incomplete configuration, like every other group variable", () => {
  expect(() => endpointsFromEnv({ ...LOCAL, LLM_DISTILL_MAX_INFLIGHT: "2" }, "distill")).toThrow(/incomplete/u)
})

test("the extractor reports the capacity of its endpoint, and nothing when it is unset", () => {
  expect(createFactExtractorFromEnv(LOCAL)).not.toHaveProperty("maxInflight")
  expect(createFactExtractorFromEnv({ ...LOCAL, LLM_MAX_INFLIGHT: "3" }).maxInflight).toBe(3)
})

test("without the setting every call is sent at once", async () => {
  const { mock, state, release, pending } = gatedFetch()
  vi.stubGlobal("fetch", mock)
  const extractor = createFactExtractorFromEnv(LOCAL)
  const calls = Array.from({ length: 5 }, () => extractor.extractFacts("prompt"))
  await tick()
  expect(state.started).toBe(5)
  while (pending() > 0) await release()
  await Promise.all(calls)
  expect(state.peak).toBe(5)
})

test("with LLM_MAX_INFLIGHT=1 calls reach the server one at a time, and all of them complete", async () => {
  const { mock, state, release } = gatedFetch()
  vi.stubGlobal("fetch", mock)
  const extractor = createFactExtractorFromEnv({ ...LOCAL, LLM_MAX_INFLIGHT: "1" })
  const calls = Array.from({ length: 4 }, () => extractor.extractFacts("prompt"))
  await tick()
  expect(state.started).toBe(1)
  for (let done = 1; done <= 4; done += 1) {
    await release()
    expect(state.started).toBe(Math.min(4, done + 1))
  }
  const results = await Promise.all(calls)
  expect(results.every((result) => result.kind === "generated")).toBe(true)
  expect(state.peak).toBe(1)
})

test("two groups that name the same server and model share one queue, at the smaller limit", async () => {
  const { mock, state, release, pending } = gatedFetch()
  vi.stubGlobal("fetch", mock)
  const env = {
    ...LOCAL, LLM_MAX_INFLIGHT: "3",
    LLM_DISTILL_BASE_URL: LOCAL.LLM_BASE_URL, LLM_DISTILL_MODEL: LOCAL.LLM_MODEL, LLM_DISTILL_MAX_INFLIGHT: "2",
  }
  const answers = createAnswerProviderFromEnv(env)
  const extractor = createFactExtractorFromEnv(env)
  const calls = [
    ...Array.from({ length: 3 }, () => extractor.extractFacts("prompt")),
    ...Array.from({ length: 3 }, () => answers.generateAnswer("question", [])),
  ]
  await tick()
  while (pending() > 0) await release()
  await Promise.all(calls)
  expect(state.started).toBe(6)
  expect(state.peak).toBe(2)
})

test("an answer someone waits for goes ahead of queued background extraction", async () => {
  const order: string[] = []
  const waiting: (() => void)[] = []
  const mock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    order.push(String(init?.body).includes("QUESTION-MARK") ? "answer" : "extract")
    await new Promise<void>((resolve) => waiting.push(resolve))
    return sse(EMPTY)
  })
  vi.stubGlobal("fetch", mock)
  const env = { ...LOCAL, LLM_MAX_INFLIGHT: "1" }
  const extractor = createFactExtractorFromEnv(env)
  const job = new AbortController()
  const background = Array.from({ length: 3 }, () => runWithJobSignal(job.signal, () => extractor.extractFacts("prompt")))
  await tick()
  const answer = createAnswerProviderFromEnv(env).generateAnswer("QUESTION-MARK", [])
  await tick()
  expect(order).toEqual(["extract"])
  while (order.length < 4 || waiting.length > 0) {
    waiting.shift()?.()
    await tick()
    await tick()
  }
  await Promise.all([...background, answer])
  expect(order).toEqual(["extract", "answer", "extract", "extract"])
})

test("a call whose caller gives up while it waits for a slot is never sent", async () => {
  const { mock, state, release } = gatedFetch()
  vi.stubGlobal("fetch", mock)
  const extractor = createFactExtractorFromEnv({ ...LOCAL, LLM_MAX_INFLIGHT: "1" })
  const first = extractor.extractFacts("prompt")
  const caller = new AbortController()
  const second = extractor.extractFacts("prompt", caller.signal)
  await tick()
  expect(state.started).toBe(1)
  caller.abort(new Error("caller gave up"))
  await expect(second).rejects.toThrow("caller gave up")
  await release()
  await first
  expect(state.started).toBe(1)
})

// --- {prefix}IDLE_TIMEOUT_SECONDS ----------------------------------------------------------------------------------

/** A stream that returns headers, sends its reply after `silenceMs`, and honours abort. */
function slowFetch(silenceMs: number) {
  return vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const timer = setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: EMPTY } }] })}\n\ndata: [DONE]\n\n`))
          controller.close()
        }, silenceMs)
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer)
          controller.error(init.signal?.reason ?? new Error("aborted"))
        }, { once: true })
      },
    })
    return new Response(body, { status: 200 })
  })
}

test("by default a server silent for five minutes is given up after 120 seconds", async () => {
  vi.useFakeTimers()
  const mock = slowFetch(300_000)
  vi.stubGlobal("fetch", mock)
  const extraction = createFactExtractorFromEnv(LOCAL).extractFacts("prompt")
  await vi.advanceTimersByTimeAsync(3 * 120_000 + 5_000)
  expect(await extraction).toMatchObject({ kind: "failed", reason: "upstream sent nothing for 120 seconds" })
  expect(mock).toHaveBeenCalledTimes(3)
})

test("with LLM_IDLE_TIMEOUT_SECONDS=600 the same server is waited for and answers", async () => {
  vi.useFakeTimers()
  const mock = slowFetch(300_000)
  vi.stubGlobal("fetch", mock)
  const extraction = createFactExtractorFromEnv({ ...LOCAL, LLM_IDLE_TIMEOUT_SECONDS: "600" }).extractFacts("prompt")
  await vi.advanceTimersByTimeAsync(300_000 + 1_000)
  expect(await extraction).toMatchObject({ kind: "generated", json: EMPTY })
  expect(mock).toHaveBeenCalledTimes(1)
})

// --- reasoning in the reply text -----------------------------------------------------------------------------------

test("a think block that opens the reply does not reach the extraction, however the stream is cut", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => sse("<th", "ink>\nThe JSON should look like {\"memoryFacts\": [..]}.", "\n</thi", "nk>\n\n", EMPTY)))
  expect(await createFactExtractorFromEnv(LOCAL).extractFacts("prompt")).toMatchObject({ kind: "generated", json: EMPTY })
})

test("a think block does not reach the reader of an answer, and later tags are content", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => sse("<think>plan</think>\n", "The tag <think> is ", "explained in [c1].")))
  const deltas: string[] = []
  const result = await createAnswerProviderFromEnv(LOCAL).generateAnswer("q", [{ index: 1, title: "t", text: "x" }], (delta) => deltas.push(delta))
  expect(deltas.join("")).toBe("The tag <think> is explained in [c1].")
  expect(result).toMatchObject({ kind: "generated", answer: "The tag <think> is explained in [c1]." })
})

// Review 2026-12-10: such a reply used to be dropped whole and reported as an empty completion.
test("a reply that opens with the tag and never closes it is passed on as it is, not dropped", async () => {
  const text = "<think>An answer that opens with the tag and never closes it, see [c1]."
  vi.stubGlobal("fetch", vi.fn(async () => sse("<thi", "nk>An answer that opens with the tag", " and never closes it, see [c1].")))
  const deltas: string[] = []
  const result = await createAnswerProviderFromEnv(LOCAL).generateAnswer("q", [{ index: 1, title: "t", text: "x" }], (delta) => deltas.push(delta))
  expect(deltas.join("")).toBe(text)
  expect(result).toMatchObject({ kind: "generated", answer: text })
})

test("the same for a reply that arrives in one piece, and for an extraction: the reply reaches the parser", async () => {
  const text = `<think>${EMPTY}`
  vi.stubGlobal("fetch", vi.fn(async () => sse(text)))
  expect(await createFactExtractorFromEnv(LOCAL).extractFacts("prompt")).toMatchObject({ kind: "generated", json: text })
})

// --- a refused response_format -------------------------------------------------------------------------------------

const REFUSAL = JSON.stringify({ error: "'response_format.type' must be 'json_schema' or 'text'" })

test("a 400 that names response_format is answered by resending once without it, and later calls leave it out", async () => {
  const mock = vi.fn(async (_url: unknown, init?: RequestInit) =>
    String(init?.body).includes("response_format") ? new Response(REFUSAL, { status: 400 }) : sse(EMPTY))
  vi.stubGlobal("fetch", mock)
  const extractor = createFactExtractorFromEnv({ ...LOCAL, LLM_JSON_RESPONSE_FORMAT: "json_object" })

  expect(await extractor.extractFacts("prompt")).toEqual({ kind: "generated", json: EMPTY, calls: [{ completionChars: EMPTY.length }] })
  expect(mock).toHaveBeenCalledTimes(2)
  expect(bodyOf(mock, 0)).toHaveProperty("response_format")
  const { response_format: _dropped, ...rest } = bodyOf(mock, 0)
  expect(bodyOf(mock, 1)).toEqual(rest)

  expect((await extractor.extractFacts("prompt")).kind).toBe("generated")
  expect(mock).toHaveBeenCalledTimes(3)
  expect(bodyOf(mock, 2)).not.toHaveProperty("response_format")
})

test("a 400 about something else is not resent", async () => {
  vi.useFakeTimers()
  const mock = vi.fn(async () => new Response(JSON.stringify({ error: { code: "invalid_parameter_error", message: "too long" } }), { status: 400 }))
  vi.stubGlobal("fetch", mock)
  const extraction = createFactExtractorFromEnv({ ...LOCAL, LLM_JSON_RESPONSE_FORMAT: "json_object" }).extractFacts("prompt")
  await vi.advanceTimersByTimeAsync(5_000)
  expect(await extraction).toMatchObject({ kind: "failed", reason: "llm status 400 code=invalid_parameter_error" })
  // Three rounds, one request each: no second request inside a round.
  expect(mock).toHaveBeenCalledTimes(3)
  for (let call = 0; call < 3; call += 1) expect(bodyOf(mock, call)).toHaveProperty("response_format")
})

// Review 2026-12-10: the whole body was searched, so a validation error about another field that echoes the request
// (which carries response_format) was taken for a refusal of JSON mode.
const ECHOED_422 = JSON.stringify({
  detail: [{ type: "missing", loc: ["body", "stream_options", "include_usage"], msg: "Field required", input: { model: "qwen3:8b", response_format: { type: "json_object" }, messages: [] } }],
})

test("a 422 about another field that echoes the request is not resent, and JSON mode is not given up", async () => {
  vi.useFakeTimers()
  const mock = vi.fn(async () => new Response(ECHOED_422, { status: 422 }))
  vi.stubGlobal("fetch", mock)
  const extraction = createFactExtractorFromEnv({ ...LOCAL, LLM_JSON_RESPONSE_FORMAT: "json_object" }).extractFacts("prompt")
  await vi.advanceTimersByTimeAsync(5_000)
  expect(await extraction).toMatchObject({ kind: "failed", reason: "llm status 422" })
  // Three rounds, one request each, every one with the field.
  expect(mock).toHaveBeenCalledTimes(3)
  for (let call = 0; call < 3; call += 1) expect(bodyOf(mock, call)).toHaveProperty("response_format")
})

// Review 2026-12-10: the refusal was remembered before the resend's result was known.
test("a resend that is refused the same way is not remembered: the next call sends JSON mode again", async () => {
  vi.useFakeTimers()
  let healthy = false
  const mock = vi.fn(async () => (healthy ? sse(EMPTY) : new Response(REFUSAL, { status: 400 })))
  vi.stubGlobal("fetch", mock)
  const extractor = createFactExtractorFromEnv({ ...LOCAL, LLM_JSON_RESPONSE_FORMAT: "json_object" })
  const extraction = extractor.extractFacts("prompt")
  await vi.advanceTimersByTimeAsync(5_000)
  expect(await extraction).toMatchObject({ kind: "failed", reason: "llm status 400 param=response_format" })
  // Three rounds of two requests: with the field, then without it.
  expect(mock).toHaveBeenCalledTimes(6)
  for (let call = 0; call < 6; call += 2) {
    expect(bodyOf(mock, call)).toHaveProperty("response_format")
    expect(bodyOf(mock, call + 1)).not.toHaveProperty("response_format")
  }
  healthy = true
  expect((await extractor.extractFacts("prompt")).kind).toBe("generated")
  expect(bodyOf(mock, 6)).toHaveProperty("response_format")
})

// Review 2026-12-10: the 400 of the first request stayed in place, so a resend that broke after it was sent was
// recorded as refused, `unbilled`, and its reservation was released in full.
test.each([
  ["a socket reset", Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }), false],
  ["a refused connection", Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED" }), true],
] as const)("a resend that fails with %s is recorded by its own outcome, not by the first request's 400", async (_name, cause, unbilled) => {
  vi.useFakeTimers()
  const mock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (String(init?.body).includes("response_format")) return new Response(REFUSAL, { status: 400 })
    throw new TypeError("fetch failed", { cause })
  })
  vi.stubGlobal("fetch", mock)
  const calls: ProviderCall[] = []
  const recorder: ProviderCallRecorder = { record: (call) => { calls.push(call) } }
  const extraction = createFactExtractorFromEnv({ ...LOCAL, LLM_JSON_RESPONSE_FORMAT: "json_object" }, { recorder }).extractFacts("prompt")
  await vi.advanceTimersByTimeAsync(5_000)
  expect((await extraction).kind).toBe("failed")
  expect(mock).toHaveBeenCalledTimes(6)
  expect(calls).toHaveLength(3)
  for (const call of calls) {
    expect(call.outcome).toBe("error")
    expect(call.unbilled === true).toBe(unbilled)
  }
})

test.each([
  [400, REFUSAL, "llm status 400 param=response_format"],
  [400, "response_format json_object is not supported", "llm status 400 param=response_format"],
  [422, JSON.stringify({ error: { code: "invalid_parameter_error", param: "response_format.type" } }), "llm status 422 code=invalid_parameter_error param=response_format.type"],
  [500, REFUSAL, "llm status 500"],
  [400, JSON.stringify({ error: { message: "bad temperature" } }), "llm status 400"],
  [400, JSON.stringify({ error: { message: "Unsupported value for response_format" } }), "llm status 400 param=response_format"],
  [422, JSON.stringify({ detail: [{ loc: ["body", "response_format", "type"], msg: "Input should be 'json_schema' or 'text'" }] }), "llm status 422 param=response_format"],
  [422, JSON.stringify({ detail: "response_format is not supported" }), "llm status 422 param=response_format"],
  // The server's own words do not name the field; the request it echoes does, and that is not a refusal of it.
  [422, ECHOED_422, "llm status 422"],
  [400, JSON.stringify({ error: { message: "bad temperature", request: { response_format: { type: "json_object" } } } }), "llm status 400"],
  [400, JSON.stringify({ error: { code: "invalid_parameter_error", param: "temperature", message: "see response_format docs" } }), "llm status 400 code=invalid_parameter_error param=temperature"],
] as const)("status %s with body %s reads as %s", async (status, body, reason) => {
  expect(await llmHttpFailureReason(new Response(body, { status }), "local")).toBe(reason)
})

// --- a model server that is not running ----------------------------------------------------------------------------

test("a refused connection says which server could not be reached, not only \"fetch failed\"", async () => {
  vi.useFakeTimers()
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED" }) })
  }))
  const extraction = createFactExtractorFromEnv(LOCAL).extractFacts("prompt")
  await vi.advanceTimersByTimeAsync(5_000)
  const result = await extraction
  expect(result.kind).toBe("failed")
  expect(result).toMatchObject({ reason: expect.stringMatching(/^cannot reach the model server at 127\.0\.0\.1:11434 \(ECONNREFUSED\)/u) })
})

test("a failure with no connection-stage cause keeps its own message", async () => {
  vi.useFakeTimers()
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed") }))
  const extraction = createFactExtractorFromEnv(LOCAL).extractFacts("prompt")
  await vi.advanceTimersByTimeAsync(5_000)
  expect(await extraction).toMatchObject({ kind: "failed", reason: "fetch failed" })
})
