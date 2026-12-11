import { readFileSync, readdirSync } from "node:fs"
import { join, relative, sep } from "node:path"

/**
 * Finds every opening in row-level security in the engine's source: each call of `runAcrossAllTenants` and each
 * all-tenants scope written as a literal (`{ kind: "all", reason: … }` in any field order, handed to `bindDbToScope`). The inventory tests
 * compare what it finds with a
 * pinned list, so that a new opening is a reviewed change to that list and never a line that slips in.
 *
 * Reading is lexical, not a type check: comments are dropped first (so prose that names the function does not count),
 * strings are kept. A call whose reason is not a string literal is reported as `DYNAMIC_REASON`, and the tests refuse
 * it: the reason must be readable where the call is. Renaming the import or taking the function as a value is reported
 * too (`RENAMED_IMPORT`, `ALIASED`). It is still a lexical scan: a determined author can hide a call from it (a scope
 * built field by field, a wrapper whose callers are not scanned), so it catches the ordinary ways in, and review
 * catches the rest.
 */

/** Per file (path relative to `src`, with `/`), the number of openings per reason. */
export type AllTenantsInventory = Readonly<Record<string, Readonly<Record<string, number>>>>

/** Reported for a call whose reason is not a string literal. */
export const DYNAMIC_REASON = "<dynamic>"
/** Reported for an import that renames `runAcrossAllTenants`, which would hide later calls from this scan. */
export const RENAMED_IMPORT = "<renamed import>"
/**
 * Reported for `runAcrossAllTenants` used as a value instead of called (`const f = runAcrossAllTenants`,
 * `{ runAcrossAllTenants: f } = ns`, passed as an argument): the calls through the alias would not be seen.
 */
export const ALIASED = "<alias>"

/** Test code: test files, `testing/`, fixtures and test support modules. Its openings use `test-fixture`. */
export function isTestSource(path: string): boolean {
  return /\.(?:test|spec)\.ts$/u.test(path) || path.startsWith("testing/") || /test-fixture|test-support/u.test(path)
}

/** Drops `//` and `/* *\/` comments, keeping strings and template literals (with their `${…}` code) intact. */
export function stripComments(source: string): string {
  let out = ""
  let at = 0
  // Each entry is the brace depth at which a `${` of a template literal was opened.
  const templates: number[] = []
  let depth = 0
  const readQuoted = (quote: string): void => {
    let end = at + 1
    while (end < source.length && source.charAt(end) !== quote) end += source.charAt(end) === "\\" ? 2 : 1
    out += source.slice(at, end + 1)
    at = end + 1
  }
  const readTemplate = (): void => {
    // `at` is just after a backtick or a closing `}` of a substitution.
    let end = at
    while (end < source.length) {
      const char = source.charAt(end)
      if (char === "\\") { end += 2; continue }
      if (char === "`") { out += source.slice(at, end + 1); at = end + 1; return }
      if (char === "$" && source.charAt(end + 1) === "{") {
        out += source.slice(at, end + 2)
        at = end + 2
        templates.push(depth)
        depth += 1
        return
      }
      end += 1
    }
    out += source.slice(at)
    at = source.length
  }
  while (at < source.length) {
    const char = source.charAt(at)
    const pair = source.slice(at, at + 2)
    if (pair === "//") {
      while (at < source.length && source.charAt(at) !== "\n") at += 1
    } else if (pair === "/*") {
      const end = source.indexOf("*/", at + 2)
      at = end === -1 ? source.length : end + 2
      out += " "
    } else if (char === "\"" || char === "'") {
      readQuoted(char)
    } else if (char === "`") {
      out += char
      at += 1
      readTemplate()
    } else if (char === "{") {
      depth += 1
      out += char
      at += 1
    } else if (char === "}") {
      depth -= 1
      out += char
      at += 1
      if (templates.length > 0 && templates.at(-1) === depth) {
        templates.pop()
        readTemplate()
      }
    } else {
      out += char
      at += 1
    }
  }
  return out
}

// Quotes in these patterns are written \x22 and \x27: a quote in a regular expression literal would read as the start
// of a string to `stripComments`, which knows strings and not regular expressions, when this file is scanned itself.
const CALL = /\brunAcrossAllTenants\s*\(\s*(?:\x22([^\x22\\]*)\x22|\x27([^\x27\\]*)\x27|([^\s,)]+))/gu
// `kind: "all"` (also `as const`), wherever it stands in its object; the reason is looked up in the same object.
const SCOPE_KIND = /\bkind\s*:\s*[\x22\x27]all[\x22\x27](?:\s+as\s+const\b)?/gu
// In an object's text: `reason: "…"`, or the shorthand `reason` (whose value is not readable here).
const SCOPE_REASON = /(?:^|[{,\s])reason\s*(?::\s*(?:\x22([^\x22\\]*)\x22|\x27([^\x27\\]*)\x27|([^\s,}]+))|(?=[\s,}]|$))/u
const RENAME = /\{[^}]*\brunAcrossAllTenants\s+as\s+\w+[^}]*\}\s*from/u
// Import and re-export lists name the function without calling it; they are dropped before looking for aliases.
const MODULE_LIST = /\b(?:import|export)\s+(?:type\s+)?\{[^}]*\}\s*from\s*[\x22\x27][^\x22\x27]*[\x22\x27]/gu
const ALIAS = /(?:[=(,]\s*runAcrossAllTenants\b(?!\s*[(.])|\brunAcrossAllTenants\s*:\s*[A-Za-z_$])/gu

/** The text between the braces of the object literal around `at`, or undefined when `at` is not inside one. */
function enclosingObject(code: string, at: number): string | undefined {
  let depth = 0
  let open = -1
  for (let index = at; index >= 0; index -= 1) {
    const char = code.charAt(index)
    if (char === "}") depth += 1
    else if (char === "{") {
      if (depth === 0) { open = index; break }
      depth -= 1
    }
  }
  if (open === -1) return undefined
  depth = 0
  for (let index = open + 1; index < code.length; index += 1) {
    const char = code.charAt(index)
    if (char === "{") depth += 1
    else if (char === "}") {
      if (depth === 0) return code.slice(open + 1, index)
      depth -= 1
    }
  }
  return undefined
}

/** The openings in one file's source, by reason. */
export function openingsIn(source: string): Readonly<Record<string, number>> {
  const code = stripComments(source)
  const counts: Record<string, number> = {}
  const add = (reason: string): void => { counts[reason] = (counts[reason] ?? 0) + 1 }
  for (const match of code.matchAll(CALL)) add(match[1] ?? match[2] ?? DYNAMIC_REASON)
  for (const match of code.matchAll(SCOPE_KIND)) {
    const reason = SCOPE_REASON.exec(enclosingObject(code, match.index) ?? "")
    add(reason?.[1] ?? reason?.[2] ?? DYNAMIC_REASON)
  }
  if (RENAME.test(code)) add(RENAMED_IMPORT)
  const aliases = [...code.replace(MODULE_LIST, " ").matchAll(ALIAS)].length
  if (aliases > 0) counts[ALIASED] = aliases
  return counts
}

function walk(root: string, directory: string, found: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") walk(root, path, found)
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      found.push(relative(root, path).split(sep).join("/"))
    }
  }
}

/** Scans `src`; `include` picks the files (paths relative to `src`, with `/`). Files without an opening are left out. */
export function scanAllTenantsOpenings(srcRoot: string, include: (path: string) => boolean): AllTenantsInventory {
  const files: string[] = []
  walk(srcRoot, srcRoot, files)
  const inventory: Record<string, Readonly<Record<string, number>>> = {}
  for (const path of files.sort()) {
    if (!include(path)) continue
    const counts = openingsIn(readFileSync(join(srcRoot, path), "utf8"))
    if (Object.keys(counts).length > 0) inventory[path] = counts
  }
  return inventory
}
