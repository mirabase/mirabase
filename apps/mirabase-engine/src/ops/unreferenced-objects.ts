import { runAcrossAllTenants, type Db } from "@mirabase/database"

import type { StoredObject } from "../object-store/listing.js"
import { tenantPrefix } from "../object-store/s3-support.js"

/**
 * Finds objects in the object store that nothing in the database names any more: originals that a purge should have
 * deleted and did not. Read-only on both sides. Deleting is a separate decision, made from this list.
 *
 * An object is reported only when all of these hold:
 * - its key is under the prefix of a tenant this database knows. The prefix comes from the key secret and the tenant id,
 *   so objects of a deployment with another secret are only counted; when that is all of them, `nothingChecked` says so
 *   and the command fails. A copy or a restored backup of the database has the
 *   same secret and tenants: run against it, this command also reports what the live engine stored since;
 * - it is older than the cutoff, so a write whose row is not committed yet is never reported;
 * - no reference column names it. Reference columns are the text columns named `…object_ref`, found in the catalog, so
 *   one added later is covered without a change here, if its row-level security lets the operator read it. A key kept
 *   in any other way (JSON, an array, another column name) must be added to `contentReferencesSql`; the test compares it
 *   with the tables the lifecycle registry marks;
 * - it is not queued for deletion as released branch bytes, a deleted tenant's object or an expired upload. An export
 *   that was interrupted can still be reported although the engine removes it itself.
 */

export type UnreferencedObject = {
  readonly tenant: string
  readonly key: string
  readonly size: number
  readonly last_modified: string
  /** Whether the upload record says that the file was permanently deleted. False: no record is left that says so. */
  readonly purged_upload: boolean
}

type Tally = { objects: number; bytes: number }

export type UnreferencedObjectsReport = {
  readonly listed: Tally
  readonly referenced: Tally
  /** Not named by content, but in a queue of the engine that deletes it. */
  readonly queued_for_deletion: Tally
  /** Not named by anything, but newer than the cutoff. */
  readonly recent: Tally
  /** Under the prefix of a tenant this database does not know. */
  readonly unknown_tenant: Tally
  readonly unreferenced: Tally
  readonly objects: readonly UnreferencedObject[]
}

export type UnreferencedObjectsOptions = {
  readonly keySecret: string
  /** Objects written at or after this moment are not reported. */
  readonly before: Date
}

/** Names an object because the engine still has to delete it, or as a record of an upload; not because it is in use. */
const NOT_CONTENT = ["branch_released_blobs", "host_content_blob_cleanup_outbox", "upload_ledger"]

const QUEUED_SQL = `
  SELECT object_ref AS key FROM branch_released_blobs WHERE object_ref = ANY($1)
  UNION ALL SELECT object_ref FROM host_content_blob_cleanup_outbox WHERE processed_at IS NULL AND object_ref = ANY($1)
  UNION ALL SELECT meta_object_ref FROM host_content_blob_cleanup_outbox WHERE processed_at IS NULL AND meta_object_ref = ANY($1)
  UNION ALL SELECT locator FROM tenant_deletion_cleanup_outbox WHERE kind = 'object' AND locator = ANY($1)
  UNION ALL SELECT object_ref FROM upload_ledger
    WHERE object_ref = ANY($1) AND cleanup_terminal_at IS NULL
      AND (status IN ('pending', 'aborted') OR unused_origin)`

const PURGED_UPLOADS_SQL = `
  SELECT ledger.object_ref AS key FROM upload_ledger AS ledger
    JOIN entries AS entry ON entry.tenant = ledger.tenant AND entry.id = ledger.entry_id
   WHERE ledger.object_ref = ANY($1) AND ledger.status = 'completed' AND entry.deleted AND entry.deletion_mode = 'purge'`

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`

/** The columns that name an object in use. */
export async function referenceColumns(db: Pick<Db, "query">): Promise<readonly { readonly table_name: string; readonly column_name: string }[]> {
  // `pg_catalog`, not `information_schema`: that one leaves out tables the role may not read, and their objects would be
  // reported. This way the run fails with "permission denied".
  const columns = await db.query<{ readonly table_name: string; readonly column_name: string }>(
    `SELECT c.relname AS table_name, a.attname AS column_name
       FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid
      WHERE c.relnamespace = quote_ident(current_schema())::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND a.attnum > 0 AND NOT a.attisdropped AND a.attname LIKE '%object\\_ref' AND c.relname <> ALL($1::text[])
      ORDER BY 1, 2`,
    [NOT_CONTENT],
  )
  return columns.rows
}

async function contentReferencesSql(db: Db): Promise<string> {
  const columns = await referenceColumns(db)
  if (!columns.some((row) => row.table_name === "captures")) throw new Error("this is not a Mirabase database")
  return [
    ...columns.map(({ table_name, column_name }) =>
      `SELECT ${quoted(column_name)}::text AS key FROM ${quoted(table_name)} WHERE ${quoted(column_name)} = ANY($1)`),
    // Web page snapshots and table grids are registered as artifacts only.
    "SELECT source_id FROM artifacts WHERE source_table = 'snapshots' AND source_id = ANY($1)",
  ].join("\n  UNION ALL ")
}

/** Why the totals say nothing about this deployment: not one listed object is under a tenant of the database. */
export function nothingChecked({ listed, unknown_tenant }: Pick<UnreferencedObjectsReport, "listed" | "unknown_tenant">): string | undefined {
  if (listed.objects === 0 || unknown_tenant.objects < listed.objects) return undefined
  return `nothing was checked: none of the ${String(listed.objects)} listed objects belongs to a tenant of this database. ` +
    "MIRABASE_OBJECT_STORE_KEY_SECRET is not the secret they were stored with, or the database belongs to another deployment"
}

const tally = (): Tally => ({ objects: 0, bytes: 0 })

export async function findUnreferencedObjects(
  db: Db,
  pages: AsyncIterable<readonly StoredObject[]>,
  options: UnreferencedObjectsOptions,
): Promise<UnreferencedObjectsReport> {
  const report = {
    listed: tally(), referenced: tally(), queued_for_deletion: tally(), recent: tally(), unknown_tenant: tally(), unreferenced: tally(),
  }
  const count = (kind: keyof typeof report, object: StoredObject): void => {
    report[kind].objects += 1
    report[kind].bytes += object.size
  }
  const objects: UnreferencedObject[] = []

  const { tenants, namesSql } = await runAcrossAllTenants("operator", async () => {
    const rows = await db.query<{ readonly tenant: string }>(
      "SELECT tenant FROM entries UNION SELECT tenant FROM principals UNION SELECT tenant FROM tenant_lifecycle_state")
    return {
      tenants: new Map(rows.rows.map(({ tenant }) => [tenantPrefix(options.keySecret, tenant), tenant])),
      namesSql: [["content", await contentReferencesSql(db)], ["queued", QUEUED_SQL], ["purged", PURGED_UPLOADS_SQL]]
        .map(([kind, sql]) => `SELECT '${String(kind)}' AS kind, key FROM (${String(sql)}) AS ${String(kind)}`).join(" UNION ALL "),
    }
  })

  for await (const page of pages) {
    // The page is read before the database is asked, so a reference committed in between is seen.
    const keys = page.map((object) => object.key)
    // One statement, so an object that moves from a queue into use in between is seen in one of the two.
    const names = await runAcrossAllTenants("operator", () =>
      db.query<{ readonly kind: "content" | "queued" | "purged"; readonly key: string }>(namesSql, [keys]))
    const named = { content: new Set<string>(), queued: new Set<string>(), purged: new Set<string>() }
    for (const { kind, key } of names.rows) named[kind].add(key)
    for (const object of page) {
      count("listed", object)
      const tenant = tenants.get(object.key.split("/", 2).join("/") + "/")
      if (tenant === undefined) count("unknown_tenant", object)
      else if (named.content.has(object.key)) count("referenced", object)
      else if (named.queued.has(object.key)) count("queued_for_deletion", object)
      else if (object.lastModified >= options.before) count("recent", object)
      else {
        count("unreferenced", object)
        objects.push({
          tenant, key: object.key, size: object.size, last_modified: object.lastModified.toISOString(), purged_upload: named.purged.has(object.key),
        })
      }
    }
  }
  // Not one object in use means a wrong database, a wrong bucket or rows hidden by row-level security: the list would
  // name everything that is in use.
  if (report.referenced.objects === 0 && report.unreferenced.objects > 0) {
    throw new Error("the database names none of the listed objects; check that the database and the object store belong together")
  }
  return { ...report, objects }
}
