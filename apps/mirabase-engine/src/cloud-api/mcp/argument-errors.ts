import type { z } from "zod"

import { acceptedKeysAt, suggestedField } from "../http.js"

/** The tool's input schema and the arguments that failed it. */
export type GivenArguments = { readonly schema: z.ZodType; readonly input: unknown }

/**
 * Names one tool uses for what another tool calls differently: `mira.search` takes `query`, `mira.context` takes `task`,
 * `mira.answer` takes `question`, `mira.memory.list` takes `q`; a file is written with `content`, a memory with `text`.
 * They only word the error, and only when the tool has the other name. The names of a Space parameter are in `http.ts`,
 * which `/v2` shares.
 */
const TOOL_ALTERNATES: Readonly<Record<string, readonly string[]>> = {
  query: ["task", "question", "q"],
  task: ["query", "question"],
  question: ["query", "task"],
  q: ["query", "task", "question"],
  content: ["text"],
  text: ["content"],
}

/** Problems named in one error, and how much of a key the caller made up is repeated. */
const MAX_PROBLEMS = 8
const MAX_KEY_CHARS = 64

function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  return path.reduce<unknown>((value, key) => value !== null && typeof value === "object" ? (value as Record<PropertyKey, unknown>)[key] : undefined, input)
}

/** One unknown key: the key to use instead, or the keys the tool takes when none is close. A key already given is not suggested. */
function unknownKey(key: string, accepted: readonly string[] | undefined, given: unknown): string {
  const free = accepted?.filter((name) => valueAt(given, [name]) === undefined)
  const instead = TOOL_ALTERNATES[key]?.find((name) => free?.includes(name) === true) ?? suggestedField(key, free)
  const named = `Unrecognized key: ${JSON.stringify(key.length <= MAX_KEY_CHARS ? key : `${key.slice(0, MAX_KEY_CHARS)}…`)}`
  if (instead !== undefined) return `${named}; use "${instead}"${instead.endsWith("_ids") ? " (an array)" : ""} instead`
  return accepted === undefined || accepted.length === 0 ? named : `${named}; accepted: ${accepted.join(", ")}`
}

/**
 * What is wrong with a tool's arguments, in words that get the next call right: every missing key, every unknown key with
 * the one to use instead, and every wrong value, not only the first. `field` is where the first problem is; `reason` is
 * the text after it. Without `given` (an error the tool raised itself) only the first issue's own message is used.
 */
export function argumentProblems(error: z.ZodError, given?: GivenArguments): { readonly field: string | undefined; readonly reason: string } {
  const [first] = error.issues
  const field = first === undefined || first.path.length === 0 ? undefined : first.path.join(".")
  if (first === undefined || given === undefined) return { field, reason: first?.message ?? "invalid input" }
  const problems = error.issues.flatMap((issue, index): readonly string[] => {
    const where = issue.path.join(".")
    if (issue.code === "unrecognized_keys") {
      const accepted = acceptedKeysAt(given.schema, issue.path)
      const inside = where === "" || index === 0 ? "" : `${where}: `
      return issue.keys.map((key) => `${inside}${unknownKey(key, accepted, valueAt(given.input, issue.path))}`)
    }
    const missing = issue.code === "invalid_type" && valueAt(given.input, issue.path) === undefined
    const message = missing ? `required (${issue.expected})` : issue.message
    return [where === "" || index === 0 ? message : `${where}: ${message}`]
  })
  return { field, reason: problems.slice(0, MAX_PROBLEMS).join(". ") }
}
