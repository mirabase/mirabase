import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, test } from "vitest"

// Every route that takes `as_of` goes through `cloud-api/as-of/`: only this directory parses
// the moment, and the callers of the plan functions are the list below. A new route that reads at a moment adds itself
// here, and to `AS_OF_ROUTE_COVERAGE` (`coverage.ts`) when it reads a layer no route read before.

const SRC = fileURLToPath(new URL("../../", import.meta.url))
const HERE = "cloud-api/as-of/"

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.includes("test-support") ? [path] : []
  })
}

function filesMatching(pattern: RegExp): string[] {
  return sources(SRC).map((path) => relative(SRC, path)).filter((path) => pattern.test(readFileSync(join(SRC, path), "utf8"))).sort()
}

test("only cloud-api/as-of/ parses a moment", () => {
  expect(filesMatching(/\b(?:parseAsOf|asOfQuery)\(/u).filter((path) => !path.startsWith(HERE))).toEqual([])
})

test("the routes that read at a moment, through the plan", () => {
  expect(filesMatching(/\b(?:planAsOfQuery|planAsOfBody|refuseAsOf)\(/u).filter((path) => !path.startsWith(HERE))).toEqual([
    "cloud-api/resources/developer-file-routes.ts",
    "cloud-api/resources/developer-knowledge-entity-routes.ts",
    "cloud-api/resources/developer-knowledge-routes.ts",
    "cloud-api/resources/developer-memory-routes.ts",
    "cloud-api/resources/developer-retrieval-contract.ts",
  ])
})

test("the readers that take a parsed moment import it from cloud-api/as-of/, never the old module", () => {
  // `cloud-api/as-of.ts` was split into this directory; nothing may come back to a second entrance.
  expect(filesMatching(/from "(?:\.\.?\/)+(?:cloud-api\/)?as-of\.js"/u).filter((path) => path.startsWith("cloud-api/"))).toEqual([])
})
