import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, test } from "vitest"

import { isTestSource, stripComments } from "../testing/all-tenants-inventory.js"

/**
 * Architecture review 2026-12-11, X3: `recall()` (`recall/recall.ts`) and `retrieveContext` (`recall/context.ts`) are
 * frozen entry points of the App line. New code retrieves through `routeContext` / `runCloudRetrieval`.
 *
 * The production modules that import them are pinned here. A new importer fails this test; removing one only needs
 * its line deleted. Files absent from the tree (the open-source export drops the App line) are skipped.
 */
const FROZEN: Readonly<Record<string, { readonly module: string; readonly importers: readonly string[] }>> = {
  recall: {
    module: "recall/recall.ts",
    importers: [
      "aml/search.ts",
      "app/routes/chat-routes.ts",
      "app/routes/search-routes.ts",
      "recall/retrieval-routes.ts",
    ],
  },
  retrieveContext: {
    module: "recall/context.ts",
    importers: [
      "cloud-api/resources/context-routes.ts",
    ],
  },
}

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..")

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sources(path)
    return name.endsWith(".ts") && !name.endsWith(".d.ts") ? [path] : []
  })
}

/** Value imports and re-exports of `name` from `module` (type-only imports do not call anything). */
function importsOf(source: string, from: string, name: string, module: string): boolean {
  const code = stripComments(source)
  const pattern = /\b(import|export)\s+(type\s+)?(\{[^}]*\}|\*\s+as\s+\w+|\*)\s*from\s*["']([^"']+)["']/gu
  for (const match of code.matchAll(pattern)) {
    const [, , typeOnly, clause = "", specifier = ""] = match
    if (typeOnly !== undefined || !specifier.startsWith(".")) continue
    const target = relative(SRC, resolve(dirname(from), specifier)).replace(/\.js$/u, ".ts")
    if (target !== module) continue
    if (clause.startsWith("*")) return true
    const names = clause.slice(1, -1).split(",").map((part) => part.trim()).filter((part) => !part.startsWith("type "))
    if (names.some((part) => part.split(/\s+as\s+/u)[0] === name)) return true
  }
  return false
}

for (const [name, { module, importers }] of Object.entries(FROZEN)) {
  test(`${name} (${module}) has no new production callers`, () => {
    const found = sources(SRC)
      .filter((path) => !isTestSource(relative(SRC, path)))
      .filter((path) => importsOf(readFileSync(path, "utf8"), path, name, module))
      .map((path) => relative(SRC, path))
      .sort()
    const pinned = importers.filter((path) => sources(SRC).some((file) => relative(SRC, file) === path))
    expect(found).toEqual(pinned)
  })

  // A build without these modules has nothing to mark.
  test.skipIf(!existsSync(join(SRC, module)))(`${name} is marked frozen and deprecated in ${module}`, () => {
    const text = readFileSync(join(SRC, module), "utf8")
    const at = text.indexOf(`export async function ${name}(`)
    expect(at).toBeGreaterThan(0)
    const doc = text.slice(Math.max(0, at - 1200), at)
    expect(doc).toContain("@deprecated")
    expect(doc).toContain("recall/frozen-entry-points.test.ts")
  })
}
