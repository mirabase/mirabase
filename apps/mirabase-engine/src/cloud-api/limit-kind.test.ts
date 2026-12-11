import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { EngineError, rateLimitedError } from "../engine-error.js"
import { CONCURRENCY_LIMIT_MESSAGE_PREFIX, quotaKindOf, rateLimitKind, rateLimitKindOf } from "./developer-remediation.js"

test("the kind of a 429 is derived from the message prefix", () => {
  expect(rateLimitKind("too many concurrent retrieval requests")).toBe("concurrency")
  expect(rateLimitKind("too many concurrent writes to this Space")).toBe("concurrency")
  expect(rateLimitKind("request rate limit exceeded")).toBe("request_rate")
  expect(rateLimitKind("too many task records: a key writes at most 200 per hour")).toBe("task_records")
  expect(rateLimitKind(undefined)).toBe("request_rate")
})

function sources(dir: string): readonly string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : []
  })
}

// Every 429 `rate_limited` and `quota_exceeded` the engine throws names its limit or quota in a field:
// `rateLimitedError(kind, …)`, or the constructor's detail argument. The envelope reads the field; the message is only
// read for an `errorBody` written by a middleware, which is not an `EngineError` (checked by the next test).
const ENGINE_SRC = new URL("..", import.meta.url).pathname

/** The argument list of each `new EngineError("<code>"` or `super("<code>"` call, by balanced parentheses. */
function constructions(text: string, code: string): readonly string[] {
  const out: string[] = []
  for (const match of text.matchAll(new RegExp(`(?:new EngineError|super)\\(\\s*"${code}"`, "gu"))) {
    let depth = 0
    let end = match.index
    for (; end < text.length; end += 1) {
      const char = text[end]
      if (char === "(") depth += 1
      else if (char === ")" && --depth === 0) break
    }
    out.push(text.slice(match.index, end + 1))
  }
  return out
}

/**
 * Hosted billing files left as they were, so billing work in flight on another branch rebases without conflicts. Their
 * messages read as `request_rate`, the same value the field would carry. Remove an entry when its file is touched.
 */
const MESSAGE_ONLY = new Set(["hosted/billing/purchases.ts", "hosted/billing/billing-alert-delivery.ts"])

test("every rate_limited and quota_exceeded EngineError carries its kind in a field", () => {
  const offenders: string[] = []
  let seen = 0
  for (const path of sources(ENGINE_SRC)) {
    const relative = path.slice(ENGINE_SRC.length)
    const text = readFileSync(path, "utf8")
    for (const [code, field] of [["rate_limited", "limitKind"], ["quota_exceeded", "quotaKind"]] as const) {
      for (const call of constructions(text, code)) {
        seen += 1
        if (call.includes(field)) continue
        if (code === "rate_limited" && MESSAGE_ONLY.has(relative)) {
          const message = /429,\s*(?:"([^"]*)"|`([^`]*)`)/u.exec(call)
          expect(rateLimitKind(message?.[1] ?? message?.[2]), relative).toBe("request_rate")
          continue
        }
        offenders.push(`${relative}: ${call.slice(0, 80)}`)
      }
    }
  }
  expect(seen).toBeGreaterThanOrEqual(4)
  expect(offenders).toEqual([])
})

test("a field wins over the message, and the fallback still reads the message", () => {
  expect(rateLimitKindOf(rateLimitedError("concurrency", "anything"), "anything")).toBe("concurrency")
  expect(rateLimitKindOf(new EngineError("rate_limited", 429, "too many concurrent writes"), "too many concurrent writes")).toBe("concurrency")
  expect(rateLimitKindOf(undefined, "request rate limit exceeded")).toBe("request_rate")
  const quota = new EngineError("quota_exceeded", 429, "x", undefined, false, undefined, undefined, { quotaKind: "storage_bytes" })
  expect(quotaKindOf(quota, "x")).toBe("storage_bytes")
  expect(quotaKindOf(undefined, "tenant writes quota is exhausted")).toBe("writes")
})

// The envelope of an `errorBody("rate_limited", …)` (no `EngineError` behind it) is still read from the message: those
// messages must be recognizable.
const REQUEST_RATE_MESSAGES = new Set(["request rate limit exceeded"])

test("every rate_limited errorBody in cloud-api has a recognizable kind", () => {
  const sites = sources(new URL(".", import.meta.url).pathname).flatMap((path) => {
    const text = readFileSync(path, "utf8")
    return [...text.matchAll(/errorBody\(\s*"rate_limited",\s*429,\s*"([^"]*)"/gu)].map((match) => ({ path, literal: match[1] ?? "" }))
  })
  expect(sites.length).toBeGreaterThanOrEqual(1)
  for (const site of sites) {
    expect(site.literal.startsWith(CONCURRENCY_LIMIT_MESSAGE_PREFIX) || REQUEST_RATE_MESSAGES.has(site.literal), `${site.path}: ${site.literal}`).toBe(true)
  }
})
