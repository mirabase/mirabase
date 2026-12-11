import { bindDbToScope } from "@mirabase/database"
import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import { JOB_RUN_RETENTION_VERSION } from "./core-job-run-retention.js"
import {
  ENTRY_SPACE_KEY_INDEX,
  PATH_NODE_ENTRY_SPACE_CHECKSUM,
  PATH_NODE_ENTRY_SPACE_CONSTRAINT,
  PATH_NODE_ENTRY_SPACE_MIGRATION,
  PATH_NODE_ENTRY_SPACE_MISMATCHES_SQL,
  PATH_NODE_ENTRY_SPACE_PRECHECK_SCRIPT,
  PATH_NODE_ENTRY_SPACE_PRECHECK_SQL,
  PATH_NODE_ENTRY_SPACE_SQL,
  PATH_NODE_ENTRY_SPACE_VERSION,
} from "./core-path-node-entry-space.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/8 is frozen, registered after job-run-retention, runs as three resumable steps and is not declared compatible", () => {
  expect(migrationChecksum(PATH_NODE_ENTRY_SPACE_SQL)).toBe(PATH_NODE_ENTRY_SPACE_CHECKSUM)
  expect(PATH_NODE_ENTRY_SPACE_VERSION).toBe(JOB_RUN_RETENTION_VERSION + 1)
  expect(CORE_MIGRATIONS[PATH_NODE_ENTRY_SPACE_VERSION - 1]).toBe(PATH_NODE_ENTRY_SPACE_MIGRATION)
  expect(PATH_NODE_ENTRY_SPACE_MIGRATION.backwardCompatible).toBeUndefined()
  // Adding a foreign key to existing columns narrows what the previous version may write: the check refuses it.
  expect(backwardCompatibilityViolations({ ...PATH_NODE_ENTRY_SPACE_MIGRATION, backwardCompatible: true })).not.toEqual([])
  // The steps are the SQL statement by statement; only the index is built concurrently.
  const steps = PATH_NODE_ENTRY_SPACE_MIGRATION.steps ?? []
  expect(steps.map((step) => step.kind)).toEqual(["index", "transaction", "transaction"])
  expect(steps.map((step) => step.sql).join("").replace("CREATE UNIQUE INDEX CONCURRENTLY ", "CREATE UNIQUE INDEX "))
    .toBe(PATH_NODE_ENTRY_SPACE_SQL)
  expect(steps[1]?.sql).toContain("NOT VALID")
  // The operator's script sets the all-tenants scope itself, read-only and rolled back: forced row-level security hides
  // every row from the table owner too, so "run it as the owner" would read an empty table.
  expect(PATH_NODE_ENTRY_SPACE_PRECHECK_SCRIPT).toMatch(/^BEGIN READ ONLY;\nSET LOCAL mirabase\.tenant = '\*';\n/u)
  expect(PATH_NODE_ENTRY_SPACE_PRECHECK_SCRIPT).toContain(PATH_NODE_ENTRY_SPACE_PRECHECK_SQL.trim())
  expect(PATH_NODE_ENTRY_SPACE_PRECHECK_SCRIPT.trimEnd().endsWith("ROLLBACK;")).toBe(true)
})

type Precheck = { readonly all_tenants_scope: boolean; readonly file_nodes: number | null; readonly mismatched: number | null }

const NODE = `INSERT INTO path_nodes (tenant, id, space_id, parent_id, name, name_key, kind, entry_id, ancestor_ids)
  VALUES ($1, $2, $3, NULL, $4, $4, $5, $6, '{}'::text[])`

test("a file node must name an Entry of its own tenant and Space; moving such an Entry away is refused", async () => {
  const raw = await openDb()
  const admin = bindDbToScope(raw, { kind: "all", reason: "test-fixture" })
  try {
    const constraint = await admin.query<{ readonly validated: boolean; readonly deferrable: boolean; readonly definition: string }>(
      `SELECT convalidated AS validated, condeferrable AS deferrable, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint WHERE connamespace = current_schema()::regnamespace AND conname = $1`,
      [PATH_NODE_ENTRY_SPACE_CONSTRAINT],
    )
    expect(constraint.rows).toEqual([{
      validated: true,
      deferrable: true,
      definition: "FOREIGN KEY (tenant, space_id, entry_id) REFERENCES entries(tenant, collection_id, id) ON DELETE CASCADE DEFERRABLE",
    }])
    expect((await admin.query("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1",
      [ENTRY_SPACE_KEY_INDEX])).rows).toHaveLength(1)

    await admin.query(`INSERT INTO collections (id, tenant, name) VALUES
      ('x3-space-a', 'x3-tenant-a', 'a'), ('x3-space-a2', 'x3-tenant-a', 'a2'), ('x3-space-b', 'x3-tenant-b', 'b')`)
    await admin.query(`INSERT INTO entries (id, tenant, collection_id, input_hash, write_intent) VALUES
      ('x3-entry-a', 'x3-tenant-a', 'x3-space-a', 'h1', 'append'),
      ('x3-entry-c', 'x3-tenant-a', 'x3-space-a', 'h3', 'append'),
      ('x3-entry-b', 'x3-tenant-b', 'x3-space-b', 'h2', 'append')`)
    const a = bindDbToScope(raw, { kind: "tenant", tenant: "x3-tenant-a" })

    // The node in the Entry's Space is accepted; the precheck finds nothing to repair.
    await a.query(NODE, ["x3-tenant-a", "x3-n1", "x3-space-a", "one.md", "file", "x3-entry-a"])
    expect((await admin.query<Precheck>(PATH_NODE_ENTRY_SPACE_PRECHECK_SQL)).rows)
      .toEqual([{ all_tenants_scope: true, file_nodes: 1, mismatched: 0 }])
    // Outside the all-tenants scope it says so and gives no count, rather than a 0 that only means "nothing visible".
    expect((await a.query<Precheck>(PATH_NODE_ENTRY_SPACE_PRECHECK_SQL)).rows)
      .toEqual([{ all_tenants_scope: false, file_nodes: null, mismatched: null }])
    expect((await bindDbToScope(raw, { kind: "tenant", tenant: "x3-tenant-none" })
      .query<Precheck>(PATH_NODE_ENTRY_SPACE_PRECHECK_SQL)).rows)
      .toEqual([{ all_tenants_scope: false, file_nodes: null, mismatched: null }])

    // Same tenant, another Space: refused.
    await expect(a.query(NODE, ["x3-tenant-a", "x3-n2", "x3-space-a2", "two.md", "file", "x3-entry-c"]))
      .rejects.toMatchObject({ code: "23503", constraint: PATH_NODE_ENTRY_SPACE_CONSTRAINT })
    // Another tenant's Entry, written from the all-tenants scope that row-level security would let through: refused.
    await expect(admin.query(NODE, ["x3-tenant-a", "x3-n3", "x3-space-a", "three.md", "file", "x3-entry-b"]))
      .rejects.toMatchObject({ code: "23503", constraint: PATH_NODE_ENTRY_SPACE_CONSTRAINT })

    // Moving the Entry to another Space while its node stays behind fails, instead of leaving the node pointing at it.
    await expect(a.query("UPDATE entries SET collection_id = 'x3-space-a2' WHERE id = 'x3-entry-a'"))
      .rejects.toMatchObject({ code: "23503", constraint: PATH_NODE_ENTRY_SPACE_CONSTRAINT })

    // Deleting the Entry still removes its node.
    await a.query("DELETE FROM entries WHERE id = 'x3-entry-a'")
    expect((await a.query("SELECT id FROM path_nodes WHERE id = 'x3-n1'")).rows).toEqual([])

    // The precheck counts a node that the constraint would reject (made with the constraint dropped in this transaction).
    await admin.transaction(async (tx) => {
      await tx.exec(`ALTER TABLE path_nodes DROP CONSTRAINT ${PATH_NODE_ENTRY_SPACE_CONSTRAINT}`)
      await tx.query(NODE, ["x3-tenant-a", "x3-n4", "x3-space-a", "four.md", "file", "x3-entry-b"])
      expect((await tx.query<Precheck>(PATH_NODE_ENTRY_SPACE_PRECHECK_SQL)).rows)
        .toEqual([{ all_tenants_scope: true, file_nodes: 1, mismatched: 1 }])
      expect((await tx.query(PATH_NODE_ENTRY_SPACE_MISMATCHES_SQL)).rows).toEqual([{
        tenant: "x3-tenant-a", node_id: "x3-n4", space_id: "x3-space-a", entry_id: "x3-entry-b",
        entry_tenant: "x3-tenant-b", entry_space_id: "x3-space-b",
      }])
      throw new Error("roll back")
    }).catch((error: unknown) => {
      if (!(error instanceof Error) || error.message !== "roll back") throw error
    })
    // The list follows the same scope rule: nothing outside the all-tenants scope.
    expect((await a.query(PATH_NODE_ENTRY_SPACE_MISMATCHES_SQL)).rows).toEqual([])

    // verify checks the definition, not only the name: a same-named key on other columns or without the cascade fails.
    await admin.transaction(async (tx) => PATH_NODE_ENTRY_SPACE_MIGRATION.verify?.(tx))
    for (const definition of [
      "FOREIGN KEY (tenant, space_id, entry_id) REFERENCES entries (tenant, collection_id, id) DEFERRABLE",
      "FOREIGN KEY (space_id, tenant, entry_id) REFERENCES entries (collection_id, tenant, id) ON DELETE CASCADE DEFERRABLE",
    ]) {
      await admin.transaction(async (tx) => {
        await tx.exec(`ALTER TABLE path_nodes DROP CONSTRAINT ${PATH_NODE_ENTRY_SPACE_CONSTRAINT}`)
        await tx.exec(`ALTER TABLE path_nodes ADD CONSTRAINT ${PATH_NODE_ENTRY_SPACE_CONSTRAINT} ${definition}`)
        await expect(PATH_NODE_ENTRY_SPACE_MIGRATION.verify?.(tx)).rejects.toThrow()
        throw new Error("roll back")
      }).catch((error: unknown) => {
        if (!(error instanceof Error) || error.message !== "roll back") throw error
      })
    }
    expect((await admin.query(`SELECT count(*)::int AS n FROM pg_constraint
      WHERE connamespace = current_schema()::regnamespace AND conname = $1`,
      [PATH_NODE_ENTRY_SPACE_CONSTRAINT])).rows).toEqual([{ n: 1 }])
  } finally {
    await raw.close()
  }
}, 120_000)
