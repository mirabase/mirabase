import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, test } from "vitest"

import { REFERENCING_TABLES, originReferenceQuery } from "./origin-references.js"

// "Is any row still naming these original bytes?" has one answer, `originStillReferenced`. Five
// hand-written copies of it used to exist; a referencing table added to some of them and not to the others deletes bytes
// that are still in use. These tests pin the shape of the shared query and fail when another source file
// asks the same question in its own SQL.

const SRC = fileURLToPath(new URL("..", import.meta.url))
const BRANCH_TABLES = REFERENCING_TABLES.filter((table) => table !== "captures")

describe("the shared reference query", () => {
  test("asks every referencing table about every location it is given", () => {
    const query = originReferenceQuery("t1", { object_ref: "obj", l0_path: "files/a" })
    for (const table of REFERENCING_TABLES) {
      expect(query?.sql).toMatch(new RegExp(`FROM ${table} AS \\w+[^)]*\\.object_ref = \\$2`))
      expect(query?.sql).toMatch(new RegExp(`FROM ${table} AS \\w+[^)]*\\.l0_path = \\$3`))
    }
    expect(query?.params).toEqual(["t1", "obj", "files/a"])
  })

  test("binds only the parameters it uses: a null location is not compared", () => {
    const objectOnly = originReferenceQuery("t1", { object_ref: "obj", l0_path: null }, { exceptEntryId: "ent_1" })
    expect(objectOnly?.sql).not.toContain("l0_path")
    expect(objectOnly?.params).toEqual(["t1", "obj", "ent_1"])
    expect(objectOnly?.sql).toContain("v.entry_id <> $3")
    const l0Only = originReferenceQuery("t1", { object_ref: null, l0_path: "files/a" })
    expect(l0Only?.sql).not.toContain("object_ref")
    expect(l0Only?.params).toEqual(["t1", "files/a"])
    expect(originReferenceQuery("t1", { object_ref: null, l0_path: null })).toBeUndefined()
  })

  test("a branch exclusion reaches nodes, checkpoint nodes (through their checkpoint) and objects, never captures", () => {
    const query = originReferenceQuery("t1", { object_ref: "obj", l0_path: null }, { exceptBranchId: "brn_1" })
    expect(query?.params).toEqual(["t1", "obj", "brn_1"])
    expect(query?.sql).toContain("n.branch_id <> $3")
    expect(query?.sql).toContain("cp.branch_id <> $3")
    expect(query?.sql).toContain("o.branch_id <> $3")
    expect(query?.sql).toMatch(/FROM captures AS c WHERE c\.object_ref = \$2\)/)
  })

  test("an entry exclusion leaves branch rows counting", () => {
    const query = originReferenceQuery("t1", { object_ref: "obj", l0_path: "files/a" }, { exceptEntryId: "ent_1" })
    for (const table of BRANCH_TABLES) expect(query?.sql).toMatch(new RegExp(`FROM ${table} AS \\w+ WHERE \\w+\\.tenant = \\$1 AND`))
    expect(query?.sql).not.toContain("branch_id <>")
  })
})

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts") ? [path] : []
  })
}

/** String and template literals, roughly: enough to look at SQL, which is never built from nested backticks here. */
function literals(source: string): string[] {
  return [...source.matchAll(/`[^`]*`|"(?:[^"\\\n]|\\.)*"/g)].map((match) => match[0])
}

/** A query that compares a byte location of a branch table with a parameter, for more than one branch. */
function asksBranchTablesByLocation(sql: string): boolean {
  if (!BRANCH_TABLES.some((table) => new RegExp(`\\b${table}\\b`).test(sql))) return false
  if (!/\b(object_ref|l0_path)\s*=\s*\$\d/.test(sql)) return false
  // A query about one branch's own rows (`locationHeld`, `heldBlob`) is not a reference check.
  return !/\bbranch_id\s*=\s*\$\d/.test(sql)
}

/** A query that asks whether a capture still names a location. */
function asksCapturesByLocation(sql: string): boolean {
  return /\b(EXISTS|count)\s*\(\s*SELECT\b[^]*?\bFROM\s+captures\b[^]*?\b(object_ref|l0_path)\s*=\s*\$\d/i.test(sql)
}

/**
 * Files outside `entries/origin-references.ts` that ask a narrower question on purpose. Each one says why; a new entry
 * here needs the same.
 */
const NARROWER_QUESTIONS: Readonly<Record<string, string>> = {
  // Records whether the upload's own object ended up unused by the version it created; nothing is deleted on it and a
  // branch upload never reaches this statement (`target_branch_id` uploads complete through the branch path).
  "cloud-api/resources/upload-ledger.ts": "completion bookkeeping, not a deletion check",
  // Tenant deletion: every row of the tenant is going, so only other tenants' captures and snapshots can keep a global
  // `files/` locator. Branch rows are per tenant and go with it.
  "tenancy/tenant-deletion.ts": "whole-tenant teardown, branch rows are the tenant's own",
}

describe("no other reference check by hand", () => {
  const files = sourceFiles(SRC)
    .map((path) => relative(SRC, path).split("\\").join("/"))
    .filter((path) => path !== "entries/origin-references.ts" && !path.startsWith("migrations/") && !path.startsWith("testing/"))

  test("the scan sees the engine sources", () => {
    expect(files.length).toBeGreaterThan(500)
    expect(files).toContain("branches/blobs.ts")
  })

  test("no source file asks the referencing tables about a byte location in its own SQL", () => {
    const offenders: string[] = []
    for (const file of files) {
      const source = readFileSync(join(SRC, file), "utf8")
      for (const sql of literals(source)) {
        if (asksBranchTablesByLocation(sql)) offenders.push(`${file}: branch tables by location`)
        else if (asksCapturesByLocation(sql) && NARROWER_QUESTIONS[file] === undefined) offenders.push(`${file}: captures by location`)
      }
    }
    // Use `originStillReferenced` (entries/origin-references.ts). If the question is really a different one, add the
    // file to NARROWER_QUESTIONS with the reason.
    expect(offenders).toEqual([])
  })

  test("each allowed narrower question still exists, so the list cannot rot", () => {
    for (const file of Object.keys(NARROWER_QUESTIONS)) {
      const source = readFileSync(join(SRC, file), "utf8")
      expect(literals(source).some(asksCapturesByLocation), file).toBe(true)
    }
  })

  test("the detectors catch each of the five copies this replaced", () => {
    const copies = [
      "SELECT (EXISTS (SELECT 1 FROM branch_nodes AS n WHERE n.tenant = $1 AND n.object_ref = $2)) AS referenced",
      "EXISTS (SELECT 1 FROM branch_checkpoint_nodes AS n JOIN branch_checkpoints AS c ON c.id = n.checkpoint_id WHERE n.tenant = $1 AND c.branch_id <> $4 AND (n.object_ref = $2 OR n.l0_path = $3))",
      "EXISTS (SELECT 1 FROM branch_objects AS o WHERE o.tenant = $1 AND (o.object_ref = $2 OR o.l0_path = $3))",
      "SELECT ((SELECT count(*) FROM captures WHERE l0_path = $1) + (SELECT count(*) FROM branch_nodes WHERE tenant = $2 AND l0_path = $1))::int",
      "SELECT (EXISTS (SELECT 1 FROM captures c JOIN versions v ON v.id = c.version_id WHERE c.object_ref = $1 AND v.entry_id <> $2)) AS shared",
    ]
    for (const sql of copies) expect(asksBranchTablesByLocation(sql) || asksCapturesByLocation(sql), sql).toBe(true)
    // A branch's own rows are a different question.
    expect(asksBranchTablesByLocation("SELECT 1 FROM branch_nodes WHERE tenant = $1 AND branch_id = $2 AND (object_ref = $3 OR l0_path = $4)")).toBe(false)
  })
})
