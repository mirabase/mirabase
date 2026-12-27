import { expect, test } from "vitest"

import { createEmbedderFromEnv } from "../adapters/embedding.js"
import { createRerankerFromEnv } from "../adapters/rerank.js"
import { resolveRuntimePgConfig } from "../db/db-config.js"
import { resolveQdrantConfig } from "../search-projection/qdrant/config.js"

// A URL setting may hold a password or a key anywhere in it, so the message about an invalid one names the setting only.

type Env = Record<string, string | undefined>

const VALUE = "made-up-value-7Q"
const INVALID = [`http://user:a/${VALUE}@host:99999/x`, `redis://:${VALUE}@host:99999`, `http://host:99999/?key=${VALUE}`, VALUE]

const SETTINGS: readonly { readonly name: string; readonly start: (value: string) => unknown }[] = [
  { name: "MIRABASE_RERANK_URL", start: (value) => createRerankerFromEnv({ MIRABASE_RERANK: "tei", MIRABASE_RERANK_URL: value }) },
  {
    name: "MIRABASE_RERANK_FALLBACK_URL",
    start: (value) => createRerankerFromEnv({
      MIRABASE_RERANK: "tei", MIRABASE_RERANK_URL: "http://127.0.0.1:8080/rerank", MIRABASE_RERANK_FALLBACK: "tei", MIRABASE_RERANK_FALLBACK_URL: value,
    }),
  },
  {
    name: "DASHSCOPE_COMPAT_BASE_URL",
    start: (value) => createEmbedderFromEnv({ MIRABASE_EMBEDDING: "dashscope", DASHSCOPE_API_KEY: "test-key", DASHSCOPE_COMPAT_BASE_URL: value }),
  },
  { name: "MIRABASE_QDRANT_URL", start: (value) => resolveQdrantConfig({ MIRABASE_QDRANT_URL: value } satisfies Env) },
  { name: "MIRABASE_DATABASE_URL", start: (value) => resolveRuntimePgConfig({ MIRABASE_DATABASE_URL: value }) },
]

function failure(start: () => unknown): Error {
  try {
    start()
  } catch (error) {
    if (error instanceof Error) return error
  }
  throw new Error("the setting was accepted")
}

/** The message and everything Node would print with the error. */
function shown(error: Error): string {
  const cause = error.cause as { readonly message?: string; readonly input?: string } | undefined
  return [error.message, cause?.message, cause?.input].join("\n")
}

test.each(SETTINGS)("$name: an invalid URL is named, its value is not shown", ({ name, start }) => {
  for (const value of INVALID) {
    const error = failure(() => start(value))
    expect(error.message).toMatch(new RegExp(`^${name} is not a valid (?:URL|connection string)`, "u"))
    expect(shown(error)).not.toContain(VALUE)
  }
})

test("MIRABASE_QDRANT_URL: a valid URL that is refused is not shown either", () => {
  const plain = failure(() => resolveQdrantConfig({ MIRABASE_QDRANT_URL: `http://vector.example.com/?key=${VALUE}` }))
  expect(plain.message).toMatch(/^MIRABASE_QDRANT_URL is a non-loopback address over http: .*Use https$/u)
  expect(shown(plain)).not.toContain(VALUE)
  const protocol = failure(() => resolveQdrantConfig({ MIRABASE_QDRANT_URL: `grpc://vector.example.com/?key=${VALUE}` }))
  expect(protocol.message).toBe("MIRABASE_QDRANT_URL: the protocol must be http or https")
  expect(shown(protocol)).not.toContain(VALUE)
})
