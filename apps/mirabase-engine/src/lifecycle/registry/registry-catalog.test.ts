import type { Db } from "@mirabase/database"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { openUnscopedTestDb } from "../../testing/pg-test-db.js"
import { actionSteps, lifecycleRegistry, type LifecycleRegistry } from "./registry.js"
import { LIFECYCLE_EVENTS, type LifecycleAction } from "./types.js"

// The lifecycle registry checked against the database catalog of the build under test (x1, `README.md`): a new table
// without a declaration, a declared table the schema does not have, or a declaration that names a foreign key the schema
// does not have, fails here. It reads nothing but the registry and the catalog, so the open export ships it and guards
// the open build's own tables. The checks against the source are in `registry.test.ts` (internal).

let db: Db
let registry: LifecycleRegistry
type Column = { readonly table_name: string; readonly column_name: string }
type Constraint = { readonly conname: string; readonly table_name: string; readonly confdeltype: string }
let columns: readonly Column[]
let constraints: readonly Constraint[]
let tables: readonly string[]

beforeAll(async () => {
  db = await openUnscopedTestDb()
  registry = lifecycleRegistry()
  tables = (await db.query<{ readonly name: string }>(
    `SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1`,
  )).rows.map((row) => row.name)
  columns = (await db.query<Column>(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()`,
  )).rows
  constraints = (await db.query<Constraint>(
    `SELECT c.conname, r.relname AS table_name, c.confdeltype::text AS confdeltype
       FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE c.contype = 'f' AND n.nspname = current_schema()`,
  )).rows
}, 120_000)
afterAll(async () => { await db.close() })

const hasColumn = (table: string, column: string): boolean =>
  columns.some((row) => row.table_name === table && row.column_name === column)

describe("the registry matches the database", () => {
  test("every table of the schema is declared once, and every declared table exists", () => {
    expect(tables.length).toBeGreaterThan(100)
    expect(tables.filter((name) => !(name in registry.tables)), "tables missing from the registry").toEqual([])
    expect(Object.keys(registry.tables).filter((name) => !tables.includes(name)), "declared tables the schema does not have").toEqual([])
  })

  test("the owner and the workspace rule agree with the tenant column", () => {
    for (const [name, decl] of Object.entries(registry.tables)) {
      const scoped = hasColumn(name, "tenant")
      expect(decl.owner.kind === "tenant", `${name}: owner ${decl.owner.kind}, tenant column ${scoped}`).toBe(scoped)
      expect(decl.workspace.kind === "unscoped", `${name}: workspace ${decl.workspace.kind}`).toBe(!scoped)
      if (decl.workspace.kind === "derived") expect(registry.tables[decl.workspace.of]?.workspace.kind, `${name} is derived of ${decl.workspace.of}`).toBe("content")
    }
  })

  test("every `cascade` and `setNull` names a foreign key of the table with that delete rule", () => {
    for (const [name, decl] of Object.entries(registry.tables)) {
      for (const event of LIFECYCLE_EVENTS) {
        const action = decl.events[event]
        if (action.kind !== "cascade" && action.kind !== "setNull") continue
        const constraint = constraints.find((row) => row.conname === action.via && row.table_name === name)
        expect(constraint, `${name}.${event}: ${action.via} is not a foreign key of ${name}`).toBeDefined()
        expect(constraint?.confdeltype, `${name}.${event}: ${action.via}`).toBe(action.kind === "cascade" ? "c" : "n")
      }
    }
  })
})

describe("declarations a reviewer cannot get wrong silently", () => {
  const isNa = (action: LifecycleAction): boolean => action.kind === "notApplicable"

  test("a table keyed by an entry, a version or a chunk declares what a purge does to it", () => {
    const undeclared = Object.entries(registry.tables)
      .filter(([name]) => ["entry_id", "version_id", "chunk_id"].some((column) => hasColumn(name, column)))
      .filter(([, decl]) => isNa(decl.events.purge)).map(([name]) => name)
    expect(undeclared).toEqual([])
  })

  test("a table keyed by a fact declares what forgetting it does", () => {
    const undeclared = Object.entries(registry.tables)
      .filter(([name, decl]) => hasColumn(name, "fact_id") && isNa(decl.events.forget)).map(([name]) => name)
    expect(undeclared).toEqual([])
  })

  test("a tenant table is removed by tenant deletion; only the lifecycle state row stays, marked deleted", () => {
    for (const [name, decl] of Object.entries(registry.tables)) {
      if (decl.owner.kind !== "tenant") continue
      const action = decl.events.tenantDelete
      if (name === "tenant_lifecycle_state") { expect(action.kind).toBe("suspend"); continue }
      expect(["delete", "cascade"], `${name}: tenantDelete is ${action.kind}`).toContain(action.kind)
    }
  })

  test("every step a tenant deletion names is one of the tenant steps", () => {
    for (const [name, decl] of Object.entries(registry.tables)) {
      for (const step of actionSteps(decl.events.tenantDelete)) expect(step, name).toMatch(/^tenant\./)
    }
  })
})
