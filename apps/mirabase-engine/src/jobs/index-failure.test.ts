import { afterEach, expect, test, vi } from "vitest"

import { createDashscopeEmbedder } from "../adapters/embedding.js"
import { PermanentProcessingError } from "../processing-contracts.js"
import { interruptedFailureCode, interruptedReason } from "./index-failure.js"

afterEach(() => { vi.unstubAllGlobals() })

async function embedFailure(answer: () => Promise<Response>): Promise<Error> {
  vi.stubGlobal("fetch", vi.fn(answer))
  return createDashscopeEmbedder("key").embed(["only chunk"], "document").then(
    () => { throw new Error("the embedder was expected to fail") },
    (error: unknown) => error instanceof Error ? error : new Error(String(error)),
  )
}

const answered = (status: number, code?: string) => () => Promise.resolve(new Response(
  JSON.stringify({ error: { message: "no", ...(code === undefined ? {} : { code }) } }),
  { status, headers: { "content-type": "application/json" } },
))

test("the embedding service failing or refusing the deployment is embedding_unavailable, as the real adapter reports it", async () => {
  for (const status of [401, 402, 403, 404, 429, 500, 503]) {
    expect(interruptedFailureCode("index", await embedFailure(answered(status))), String(status)).toBe("embedding_unavailable")
  }
  expect(interruptedFailureCode("index", await embedFailure(() => Promise.reject(new TypeError("fetch failed"))))).toBe("embedding_unavailable")
  expect(interruptedFailureCode("index", await embedFailure(() => Promise.reject(new DOMException("timed out", "TimeoutError"))))).toBe("embedding_unavailable")
})

test("an answer that may be about the text itself has no code", async () => {
  for (const [status, code] of [[400, undefined], [413, undefined], [422, undefined], [400, "data_inspection_failed"], [403, "data_inspection_failed"]] as const) {
    expect(interruptedFailureCode("index", await embedFailure(answered(status, code))), `${String(status)} ${String(code)}`).toBeUndefined()
  }
  expect(interruptedFailureCode("index", new PermanentProcessingError("no_chunks: x"))).toBeUndefined()
  expect(interruptedFailureCode("index", new Error("boom"))).toBeUndefined()
})

test("before the text was read the same failures are processing_interrupted; a side stage has no code", async () => {
  const down = await embedFailure(answered(503))
  expect(interruptedFailureCode("parse", down)).toBe("processing_interrupted")
  expect(interruptedFailureCode("summarize", down)).toBeUndefined()
  expect(interruptedReason("parse", "lease expired")).toBe("processing_interrupted: lease expired")
  expect(interruptedReason("index", "lease expired")).toBe("indexing_interrupted: lease expired")
  expect(interruptedReason("publish", "lease expired")).toBe("indexing_interrupted: lease expired")
  expect(interruptedReason("summarize", "lease expired")).toBe("lease expired")
})

test("a database that did not carry out the statement is an interruption; a value it refuses is not", () => {
  const timeout = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014", severity: "ERROR" })
  expect(interruptedFailureCode("parse", timeout)).toBe("processing_interrupted")
  expect(interruptedFailureCode("index", new Error("write failed", { cause: timeout }))).toBe("indexing_interrupted")
  expect(interruptedFailureCode("index", Object.assign(new Error("invalid byte sequence"), { code: "22021", severity: "ERROR" }))).toBeUndefined()
})
