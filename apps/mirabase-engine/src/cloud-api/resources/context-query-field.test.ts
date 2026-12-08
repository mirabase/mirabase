import { expect, test } from "vitest"

import { contextQueryFieldMistake, DeveloperContextRequestSchema } from "./developer-retrieval-contract.js"

test("a context body with query is told that context takes task, and query stays unknown to the schema", () => {
  expect(contextQueryFieldMistake({ query: "who owns the launch" })).toBe(
    "context takes `task` (search takes `query`): send the request text as \"task\"",
  )
  expect(contextQueryFieldMistake({ task: "who owns the launch", query: "x" })).toMatch(/^context takes `task`/u)
  expect(contextQueryFieldMistake({ task: "who owns the launch" })).toBeUndefined()
  expect(contextQueryFieldMistake([{ query: "x" }])).toBeUndefined()
  expect(contextQueryFieldMistake(null)).toBeUndefined()
  // No alias: the schema itself still refuses the field.
  expect(DeveloperContextRequestSchema.safeParse({ query: "who owns the launch" }).success).toBe(false)
})
