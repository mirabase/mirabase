import type { Queryable } from "@mirabase/database"

import type { CaptureOriginRow } from "./capture-origin.js"

/**
 * The one answer to "does any row still name these original bytes?".
 *
 * Original bytes have no owner row. Four tables name the same bytes by `object_ref` or `l0_path` and never copy them:
 * `captures` (main), `branch_nodes`, `branch_checkpoint_nodes` and `branch_objects` (a branch references its parent's
 * objects and main's captures; a merged multipart object is referenced by a capture). Before deleting bytes every caller
 * must ask all four, minus the rows it is about to drop itself. Each caller used to write its own query; a new
 * referencing table then had to be added in five places, and one missed place deletes bytes that are still in use
 *.
 *
 * `REFERENCING_TABLES` is the list. A new table that names original bytes is added here and nowhere else;
 * `origin-references.test.ts` fails when another source file writes a query against these tables by byte location.
 *
 * `captures` is not filtered by tenant, as none of the previous queries did: the location is unique across tenants
 * (keys carry the tenant or a fresh id) and a reference from anywhere must keep the bytes.
 *
 * The check and the delete are not in one transaction. Callers delete their own rows first, commit, and rely on keys
 * never being reused (`branches/blobs.ts`), so no new reference can appear for a released location. Excluding rows that
 * still exist (below) is safe only when no other owner can let go of the same bytes at the same time: two owners that
 * exclude only their own rows each see the other's, and both keep the bytes.
 */
export const REFERENCING_TABLES = ["captures", "branch_nodes", "branch_checkpoint_nodes", "branch_objects"] as const

export type OriginReferenceExclusion = {
  /** Rows of this branch do not count: its nodes, the nodes of its checkpoints and its objects. */
  readonly exceptBranchId?: string
  /** Captures of this entry's versions do not count (branch rows always count). */
  readonly exceptEntryId?: string
}

type Clause = { readonly table: string; readonly sql: (column: "object_ref" | "l0_path", param: string) => string }

function clauses(tenant: string, branch: string | undefined, entry: string | undefined): readonly Clause[] {
  const notBranch = (alias: string): string => branch === undefined ? "" : ` AND ${alias}.branch_id <> ${branch}`
  return [
    {
      table: "branch_nodes",
      sql: (column, param) => `EXISTS (SELECT 1 FROM branch_nodes AS n WHERE n.tenant = ${tenant}${notBranch("n")} AND n.${column} = ${param})`,
    },
    {
      table: "branch_checkpoint_nodes",
      sql: (column, param) => branch === undefined
        ? `EXISTS (SELECT 1 FROM branch_checkpoint_nodes AS n WHERE n.tenant = ${tenant} AND n.${column} = ${param})`
        : `EXISTS (SELECT 1 FROM branch_checkpoint_nodes AS n
                     JOIN branch_checkpoints AS cp ON cp.tenant = n.tenant AND cp.id = n.checkpoint_id
                    WHERE n.tenant = ${tenant}${notBranch("cp")} AND n.${column} = ${param})`,
    },
    {
      table: "branch_objects",
      sql: (column, param) => `EXISTS (SELECT 1 FROM branch_objects AS o WHERE o.tenant = ${tenant}${notBranch("o")} AND o.${column} = ${param})`,
    },
    {
      table: "captures",
      sql: (column, param) => entry === undefined
        ? `EXISTS (SELECT 1 FROM captures AS c WHERE c.${column} = ${param})`
        : `EXISTS (SELECT 1 FROM captures AS c JOIN versions AS v ON v.id = c.version_id
                    WHERE c.${column} = ${param} AND v.entry_id <> ${entry})`,
    },
  ]
}

/**
 * The SQL and parameters of the reference check. Exported for the tests; callers use `originStillReferenced`. Only
 * the locations that are set are compared (a null location matches no row, as `= NULL` never does), and only the
 * parameters the statement uses are bound.
 */
export function originReferenceQuery(
  tenantId: string,
  origin: CaptureOriginRow,
  exclusion: OriginReferenceExclusion = {},
): { readonly sql: string; readonly params: readonly unknown[] } | undefined {
  const params: unknown[] = [tenantId]
  const bind = (value: unknown): string => `$${String(params.push(value))}`
  const locations: ["object_ref" | "l0_path", string][] = []
  if (origin.object_ref !== null) locations.push(["object_ref", bind(origin.object_ref)])
  if (origin.l0_path !== null) locations.push(["l0_path", bind(origin.l0_path)])
  if (locations.length === 0) return undefined
  const branch = exclusion.exceptBranchId === undefined ? undefined : bind(exclusion.exceptBranchId)
  const entry = exclusion.exceptEntryId === undefined ? undefined : bind(exclusion.exceptEntryId)
  const tests = clauses("$1", branch, entry).flatMap((clause) => locations.map(([column, param]) => clause.sql(column, param)))
  return { sql: `SELECT (${tests.join("\n    OR ")}) AS referenced`, params }
}

/**
 * Whether any row other than the excluded ones still names these bytes. The caller deletes its own rows first or
 * excludes them; a location with neither column set is referenced by nothing.
 */
export async function originStillReferenced(
  db: Queryable,
  tenantId: string,
  origin: CaptureOriginRow,
  exclusion: OriginReferenceExclusion = {},
): Promise<boolean> {
  const query = originReferenceQuery(tenantId, origin, exclusion)
  if (query === undefined) return false
  const rows = await db.query<{ readonly referenced: boolean }>(query.sql, [...query.params])
  return rows.rows[0]?.referenced === true
}
