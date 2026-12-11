/**
 * Core migration `path-node-entry-space` (`PATH_NODE_ENTRY_SPACE_VERSION`): a file node of the path tree and its Entry
 * are in the same tenant and the same Space, enforced by the database.
 *
 * Before this, `path_nodes.entry_id` referenced `entries (id)` alone. The invariant "the node's Space is the Entry's
 * Space" held only because the deployment never runs the App line (`/v1`, whose cross-Space moves do not know the path
 * tree: `entries/entry-space-move.ts`, the relocate mode of `spaces/space-lifecycle.ts`) and the developer API line
 * (`/v2`, the only writer of `path_nodes`) on the same data. A new writer that copies or moves Entries (fork and
 * publish moving into `/v2` is the planned one) could leave a node pointing at an Entry of another Space, and every
 * read by path would then serve that Entry under the wrong Space's access rules.
 *
 * - `entries_tenant_space_id_uq`: a unique index on `entries (tenant, collection_id, id)`, the referenced key. It is
 *   trivially unique (`id` is the primary key); it exists because a foreign key needs a unique index on exactly its
 *   columns. Built concurrently, as `entries` is the largest content table.
 * - `path_nodes_entry_space_fkey`: `(tenant, space_id, entry_id)` references `entries (tenant, collection_id, id)`,
 *   `ON DELETE CASCADE DEFERRABLE` like `path_nodes_entry_fkey` beside it (a directory node has no Entry, and a NULL
 *   column skips the check). Updates are `NO ACTION`: moving an Entry to another Space while a node of the old Space
 *   still names it now fails at the end of the statement instead of leaving the node behind. Added `NOT VALID` and then
 *   validated in its own transaction, so no step holds a lock that blocks writes for longer than the catalog change.
 *
 * Not backward compatible, so the upgrade that carries it takes the downtime path. The steps themselves would run on a
 * live database (concurrent index, short `SHARE ROW EXCLUSIVE` for the `NOT VALID` constraint, `SHARE UPDATE EXCLUSIVE`
 * for the validation), but adding a foreign key to existing columns narrows what the previous engine version may write,
 * and the static check (`backward-compatibility.ts`) does not allow it. Where `/v1` and `/v2` share a database, a `/v1`
 * relocate or cross-Space move of an Entry that has a path node now fails (500) where it used to leave the node behind.
 *
 * Before running it on a database that already serves, run `PATH_NODE_ENTRY_SPACE_PRECHECK_SCRIPT` (with `psql`, as
 * any role that can read the two tables). `entries` and `path_nodes` have `FORCE ROW LEVEL SECURITY`, so the table
 * owner (the migration role, `NOSUPERUSER NOBYPASSRLS` in production) sees nothing without the all-tenants setting
 * either: the script sets `mirabase.tenant = '*'` itself, in a read-only transaction it rolls back. The result must be
 * `all_tenants_scope = true` and `mismatched = 0`; `file_nodes` is the number of file nodes it looked at. Outside that
 * scope the query returns `all_tenants_scope = false` and NULL counts, never a 0 that only means "nothing visible".
 * Otherwise the validation step (a foreign key check, which row-level security does not hide rows from) fails with a
 * foreign key violation, the migration stops after the index and the constraint (`NOT VALID`) are in place, and the
 * nodes `PATH_NODE_ENTRY_SPACE_MISMATCHES_SQL` lists have to be repaired (moved to their Entry's Space or removed
 * through `paths/store.ts`) before the migration is run again; it resumes at the validation.
 *
 * Locks: `ADD CONSTRAINT … NOT VALID` takes `SHARE ROW EXCLUSIVE` on `entries` and `path_nodes` and sets no
 * `lock_timeout`, so it waits behind any open transaction on either table and blocks writes while it waits. Even in
 * the downtime window, check `pg_stat_activity` for long transactions (backups, operator sessions) first.
 *
 * The number: versions of a track are consecutive, so a branch that merges first takes the lower number. Here that is
 * `PATH_NODE_ENTRY_SPACE_VERSION`, the pins in `core-baseline.test.ts`, `ledger-adoption.test.ts` and
 * `core-path-node-entry-space.test.ts`, the order in `open-registry.ts` and `testing/rollback-track-migrations.ts`,
 * and the changelog entry. The checksum covers the SQL alone and does not change.
 */
import type { Transaction } from "../db/db-contract.js"
import { JOB_RUN_RETENTION_VERSION } from "./core-job-run-retention.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const PATH_NODE_ENTRY_SPACE_VERSION = JOB_RUN_RETENTION_VERSION + 1

export const ENTRY_SPACE_KEY_INDEX = "entries_tenant_space_id_uq"
export const PATH_NODE_ENTRY_SPACE_CONSTRAINT = "path_nodes_entry_space_fkey"

const INDEX = `
CREATE UNIQUE INDEX ${ENTRY_SPACE_KEY_INDEX} ON entries (tenant, collection_id, id);
`

const CONSTRAINT = `
ALTER TABLE path_nodes ADD CONSTRAINT ${PATH_NODE_ENTRY_SPACE_CONSTRAINT}
  FOREIGN KEY (tenant, space_id, entry_id) REFERENCES entries (tenant, collection_id, id)
  ON DELETE CASCADE DEFERRABLE NOT VALID;
`

const VALIDATE = `
ALTER TABLE path_nodes VALIDATE CONSTRAINT ${PATH_NODE_ENTRY_SPACE_CONSTRAINT};
`

export const PATH_NODE_ENTRY_SPACE_SQL = INDEX + CONSTRAINT + VALIDATE

/**
 * The file nodes the constraint would reject: the Entry is missing, in another tenant or in another Space. Read-only.
 * The counts are only meaningful in an all-tenants scope (row-level security is forced on both tables, owner
 * included), so the query reports whether it ran in one and returns NULL counts when it did not. Run it through
 * `PATH_NODE_ENTRY_SPACE_PRECHECK_SCRIPT`; it must return `all_tenants_scope = true, mismatched = 0`.
 */
export const PATH_NODE_ENTRY_SPACE_PRECHECK_SQL = `
SELECT scope.all_tenants AS all_tenants_scope,
       CASE WHEN scope.all_tenants THEN count(node.id) END::bigint AS file_nodes,
       CASE WHEN scope.all_tenants THEN count(node.id) FILTER (
         WHERE entry.id IS NULL OR entry.tenant <> node.tenant OR entry.collection_id <> node.space_id) END::bigint
         AS mismatched
  FROM (SELECT coalesce(current_setting('mirabase.tenant', true) = '*', false) AS all_tenants) AS scope
  LEFT JOIN path_nodes AS node ON node.entry_id IS NOT NULL
  LEFT JOIN entries AS entry ON entry.id = node.entry_id
 GROUP BY scope.all_tenants
`

/**
 * The precheck as an operator runs it with `psql`: the all-tenants setting is local to a read-only transaction that is
 * rolled back, so it neither writes nor outlives the check.
 */
export const PATH_NODE_ENTRY_SPACE_PRECHECK_SCRIPT = `BEGIN READ ONLY;
SET LOCAL mirabase.tenant = '*';
${PATH_NODE_ENTRY_SPACE_PRECHECK_SQL.trim()};
ROLLBACK;
`

/**
 * The nodes behind a non-zero `mismatched`, for repairing them: the node and the Entry it names, side by side. Same
 * scope rule as the precheck (run it between the `SET LOCAL` and the `ROLLBACK` of the script); outside an
 * all-tenants scope it returns no rows.
 */
export const PATH_NODE_ENTRY_SPACE_MISMATCHES_SQL = `
SELECT node.tenant, node.id AS node_id, node.space_id, node.entry_id,
       entry.tenant AS entry_tenant, entry.collection_id AS entry_space_id
  FROM path_nodes AS node
  LEFT JOIN entries AS entry ON entry.id = node.entry_id
 WHERE current_setting('mirabase.tenant', true) = '*'
   AND node.entry_id IS NOT NULL
   AND (entry.id IS NULL OR entry.tenant <> node.tenant OR entry.collection_id <> node.space_id)
 ORDER BY node.tenant, node.space_id, node.id
`

/**
 * Undoes this migration, for the test drills that take a database back to the moment of the ledger split
 * (`testing/rollback-track-migrations.ts`). Never run against a database that serves.
 */
export const PATH_NODE_ENTRY_SPACE_ROLLBACK_SQL = `
ALTER TABLE IF EXISTS path_nodes DROP CONSTRAINT IF EXISTS ${PATH_NODE_ENTRY_SPACE_CONSTRAINT};
DROP INDEX IF EXISTS ${ENTRY_SPACE_KEY_INDEX};
`

// Frozen by core-path-node-entry-space.test.ts.
export const PATH_NODE_ENTRY_SPACE_CHECKSUM = "81a89271df6a17f932c0df849c0a2d78ffd0fe4f4d6bd288ef8d9c1d8c85c430"

async function verifyPathNodeEntrySpace(tx: Transaction): Promise<void> {
  const row = (await tx.query<{ readonly indexes: number; readonly constraints: number }>(`
    SELECT
      (SELECT count(*)::int FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = $1
          AND i.indisunique AND i.indisvalid AND i.indisready) AS indexes,
      (SELECT count(*)::int FROM pg_constraint con
        WHERE con.connamespace = current_schema()::regnamespace AND con.conname = $2
          AND con.contype = 'f' AND con.convalidated AND con.condeferrable AND NOT con.condeferred
          AND con.confdeltype = 'c'
          AND con.conrelid = (SELECT oid FROM pg_class
                WHERE relnamespace = current_schema()::regnamespace AND relname = 'path_nodes' AND relkind IN ('r', 'p'))
          AND con.confrelid = (SELECT oid FROM pg_class
                WHERE relnamespace = current_schema()::regnamespace AND relname = 'entries' AND relkind IN ('r', 'p'))
          AND ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord)
              = ARRAY['tenant', 'space_id', 'entry_id']
          AND ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.ord)
              = ARRAY['tenant', 'collection_id', 'id']) AS constraints
  `, [ENTRY_SPACE_KEY_INDEX, PATH_NODE_ENTRY_SPACE_CONSTRAINT])).rows[0]
  if (row?.indexes !== 1 || row.constraints !== 1) {
    throw new MigrationVerificationError(PATH_NODE_ENTRY_SPACE_VERSION, "path-node-entry-space")
  }
}

export const PATH_NODE_ENTRY_SPACE_MIGRATION: Migration = {
  version: PATH_NODE_ENTRY_SPACE_VERSION,
  name: "path-node-entry-space",
  sql: PATH_NODE_ENTRY_SPACE_SQL,
  checksum: PATH_NODE_ENTRY_SPACE_CHECKSUM,
  steps: [
    { kind: "index", name: ENTRY_SPACE_KEY_INDEX, sql: INDEX.replace("CREATE UNIQUE INDEX ", "CREATE UNIQUE INDEX CONCURRENTLY ") },
    { kind: "transaction", sql: CONSTRAINT },
    { kind: "transaction", sql: VALIDATE },
  ],
  verify: verifyPathNodeEntrySpace,
}
