import { readFileSync } from "node:fs"

import { describe, expect, test } from "vitest"

import { REMEDIATION_ACTIONS } from "../cloud-api/developer-remediation.js"

// The API document lists the error codes twice on `DevErrorBody.code`: every code an API key can receive
// (`x-mirabase-error-codes`) and the next step of each code that has one (`x-mirabase-remediation-actions`). Nothing
// derives either list from the code, so a new error is easily left out of both.

const SPEC = readFileSync(new URL("../../../../schema/tsp-output/developer/openapi.yaml", import.meta.url), "utf8")

/** Named in an operation's description, but only a console session gets it. */
const NOT_FOR_API_KEYS: readonly string[] = ["api_key_required"]

/** The entries of one extension, in the generator's fixed layout: one line per key, indented two more than the name. */
function entriesOf(extension: string): ReadonlyMap<string, string> {
  const entries = new Map<string, string>()
  const lines = SPEC.split("\n")
  const start = lines.findIndex((line) => line.trim() === `${extension}:`)
  const indent = (lines[start]?.search(/\S/u) ?? 0) + 2
  for (const line of lines.slice(start + 1)) {
    const depth = line.search(/\S/u)
    if (depth < indent) break
    const entry = depth === indent ? /^\s*([a-z0-9_]+):\s*(\S*)$/u.exec(line) : null
    if (entry?.[1] !== undefined) entries.set(entry[1], entry[2] ?? "")
  }
  return entries
}

describe("the error codes in the API document", () => {
  test("the next steps are those of the server, code by code", () => {
    expect(Object.fromEntries(entriesOf("x-mirabase-remediation-actions"))).toEqual(REMEDIATION_ACTIONS)
  })

  test("a code that an operation's description names with its status is in the list of codes", () => {
    const listed = entriesOf("x-mirabase-error-codes")
    expect(listed.size).toBeGreaterThan(130)
    const named = new Set([...SPEC.replaceAll(/\s+/gu, " ").matchAll(/\b[45]\d\d `([a-z0-9]+(?:_[a-z0-9]+)+)`/gu)].map((match) => match[1] ?? ""))
    expect(named.size).toBeGreaterThan(50)
    expect([...named].filter((code) => !listed.has(code) && !NOT_FOR_API_KEYS.includes(code)).sort()).toEqual([])
  })
})
