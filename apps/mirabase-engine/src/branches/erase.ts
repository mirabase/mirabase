import type { Transaction } from "../db/db-contract.js"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import type { CaptureOriginRow } from "../entries/capture-origin.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { releaseSpaceStorage } from "../lifecycle/storage-usage.js"
import { reclaimReleasedBlob } from "./blobs.js"
import { branchBlobs, heldBytes, recordReleasedBlobs, resetBranchFeed } from "./store.js"

type TouchedBranch = { readonly id: string; readonly space_id: string }

/** The rows of branches and of their checkpoints, with the branch they belong to. */
const NODES = `
  FROM branch_nodes AS node
  JOIN branches AS branch ON branch.tenant = node.tenant AND branch.id = node.branch_id
 WHERE node.tenant = $1`

const CHECKPOINT_NODES = `
  FROM branch_checkpoint_nodes AS node
  JOIN branch_checkpoints AS checkpoint ON checkpoint.tenant = node.tenant AND checkpoint.id = node.checkpoint_id
  JOIN branches AS branch ON branch.tenant = checkpoint.tenant AND branch.id = checkpoint.branch_id
 WHERE node.tenant = $1`

/** Rows at the entry's path, and rows whose content a move brought from it. What is erased is among them. */
const NAMES_ENTRY = "(node.base_entry_id = $3 OR node.origin_entry_ids @> ARRAY[$3::text])"

/**
 * A file belongs to every entry its content may be from (`upsertNode`), a whiteout to the one whose path it hides, a
 * symlink to the one at its path. A folder has no content and belongs to none. So:
 * - another main file that a branch moved to this entry's path is not this entry's and stays, there or wherever it went
 *   next. Once edited there it may be an edit of either, and goes.
 * - this entry's file goes from the path of another main file, and the branch shows that one again. A whiteout of that
 *   path stays: the branch deleted or moved the other file.
 */
const BELONGS = `(${NAMES_ENTRY} AND CASE
          WHEN node.op = 'delete' THEN COALESCE(node.base_entry_id = $3, $3 = ANY(node.origin_entry_ids))
          WHEN node.kind = 'file' THEN $3 = ANY(COALESCE(node.origin_entry_ids, ARRAY[node.base_entry_id]))
          ELSE node.kind = 'symlink' AND node.base_entry_id = $3 END)`

/**
 * Rows that belong to the entry, and its bytes elsewhere on branches:
 * - rows with the bytes of one of its versions (`$4`; shared on merge, or the same content written to the branch),
 *   narrowed to the Space: identical bytes in another Space are not part of this purge. A moved file that has these
 *   bytes on main as well stays, as it does on main.
 * - files that began on the branch, with the bytes the entry's file has there after an edit (`$5`, `$6`): copies of it.
 *
 * Bytes are asked for on their own first, so that every branch of the condition can use an index.
 */
const ERASED = `
   AND (${NAMES_ENTRY} OR node.sha256 = ANY($4::text[]) OR node.sha256 = ANY($6::text[]))
   AND (${BELONGS}
        OR (branch.space_id = $2 AND node.sha256 = ANY($4::text[])
            AND NOT EXISTS (SELECT 1 FROM versions AS own
                             WHERE own.entry_id = ANY(node.origin_entry_ids) AND own.original_sha256 = node.sha256))
        OR (node.base_entry_id IS NULL AND node.origin_entry_ids IS NULL
            AND (branch.id, node.sha256) IN (SELECT * FROM unnest($5::text[], $6::text[]))))`

const ERASED_NODES = NODES + ERASED
const ERASED_CHECKPOINT_NODES = CHECKPOINT_NODES + ERASED

/**
 * Opaque objects have no path or base, so only identical bytes can be matched. The server cannot see inside bundles and
 * tar archives; those are removed when the branch is reclaimed.
 */
const MATCHED_OBJECTS = `
  FROM branch_objects AS object
  JOIN branches AS branch ON branch.tenant = object.tenant AND branch.id = object.branch_id
 WHERE object.tenant = $1 AND branch.space_id = $2 AND object.sha256 = ANY($4::text[])
   AND $3::text IS NOT NULL AND cardinality($5::text[]) = cardinality($6::text[])`

/** The bytes the entry's file has on each branch. An empty file has none to follow. */
const EDITED = `
  SELECT branch.id, node.sha256 ${NODES} AND ${BELONGS} AND node.size_bytes > 0
  UNION
  SELECT branch.id, node.sha256 ${CHECKPOINT_NODES} AND ${BELONGS} AND node.size_bytes > 0`

/** The two tables that hold branch files, with the column that says whose rows they are. */
const TABLES = [
  { table: "branch_nodes", owner: "branch_id", nodes: NODES, erased: ERASED_NODES },
  { table: "branch_checkpoint_nodes", owner: "checkpoint_id", nodes: CHECKPOINT_NODES, erased: ERASED_CHECKPOINT_NODES },
] as const

type Lost = { readonly owner: string; readonly entry_id: string }

/**
 * An erased file may have been another main file that the branch had moved and edited. A merge must not take that one
 * from main with nothing on the branch to replace it:
 * - its whiteout goes, so the branch shows main's file again, unless a file on the branch has the bytes it has on
 *   main now. Its name on a row is not enough: that says "may be an edit of it". Neither is an old version, nor being
 *   empty: the merge would lose what the file says now.
 * - what the branch has put at its path loses the version it was based on, so the merge asks instead of replacing it.
 */
async function keepLostFiles(tx: Transaction, tenant: string, { table, owner }: (typeof TABLES)[number], lost: readonly Lost[]): Promise<void> {
  if (lost.length === 0) return
  const params = [tenant, lost.map((row) => row.owner), lost.map((row) => row.entry_id)]
  const still = `NOT EXISTS (SELECT 1 FROM ${table} AS kept
                  JOIN versions AS version ON version.original_sha256 = kept.sha256 AND kept.size_bytes > 0
                   AND version.id = (SELECT latest_version_id FROM entries WHERE entries.id = lost.entry_id)
                 WHERE kept.tenant = $1 AND kept.${owner} = lost.owner AND kept.op = 'put' AND kept.kind = 'file')`
  await tx.query(
    `DELETE FROM ${table} AS hidden USING unnest($2::text[], $3::text[]) AS lost (owner, entry_id)
      WHERE hidden.tenant = $1 AND hidden.${owner} = lost.owner AND hidden.op = 'delete' AND hidden.base_entry_id = lost.entry_id AND ${still}`,
    params,
  )
  await tx.query(
    `UPDATE ${table} AS taken SET base_version_id = NULL FROM unnest($2::text[], $3::text[]) AS lost (owner, entry_id)
      WHERE taken.tenant = $1 AND taken.${owner} = lost.owner AND taken.op = 'put' AND taken.base_entry_id = lost.entry_id AND ${still}`,
    params,
  )
}

/**
 * Purging an entry also covers branches: afterwards none of its content, and no path its file had there, may remain in a
 * branch or checkpoint. Runs before the relational closure, while `versions.original_sha256` still exists. The bytes are
 * recorded under `releaseIdPrefix` in the transaction that deletes the rows; the purge deletes them after its relational
 * closure (`releasePurgedOriginals`).
 */
export async function eraseEntryFromBranches(engine: Engine, tenant: string, entryId: string, releaseIdPrefix: string): Promise<void> {
  const entry = (await engine.db.query<{ readonly space_id: string | null; readonly branches: boolean }>(
    `SELECT collection_id AS space_id,
            EXISTS (SELECT 1 FROM branches WHERE tenant = $1 AND space_id = entries.collection_id)
              OR EXISTS (SELECT 1 ${NODES} AND ${NAMES_ENTRY})
              OR EXISTS (SELECT 1 ${CHECKPOINT_NODES} AND ${NAMES_ENTRY}) AS branches
       FROM entries WHERE tenant = $1 AND id = $2`.replaceAll("$3", "$2"),
    [tenant, entryId],
  )).rows[0]
  // Nothing to lock the Space for. A branch opened from now on does not see the entry: it is in the trash.
  if (entry?.space_id == null || !entry.branches) return
  const spaceId = entry.space_id
  await withEngineTenant(engine, tenant).db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, tenant)
    // Same lock order as `/v2` writes: the Space first, then the branch rows. What to erase is read after the Space is
    // locked, so an edit, a move or a new child branch is either in it or comes after the erase.
    // A branch of a Space the entry was in before is locked with it.
    await tx.query(
      `SELECT 1 FROM collections WHERE tenant = $1 AND id IN (
         SELECT $2 UNION SELECT branch.space_id ${NODES} AND ${NAMES_ENTRY} UNION SELECT branch.space_id ${CHECKPOINT_NODES} AND ${NAMES_ENTRY}
       ) ORDER BY id FOR UPDATE`, [tenant, spaceId, entryId])
    const versions = (await tx.query<{ readonly sha256: string }>(
      "SELECT DISTINCT original_sha256 AS sha256 FROM versions WHERE entry_id = $1 AND original_sha256 IS NOT NULL", [entryId],
    )).rows
    const edited = (await tx.query<{ readonly id: string; readonly sha256: string }>(EDITED.replaceAll("$3", "$2"), [tenant, entryId])).rows
    const params = [tenant, spaceId, entryId, versions.map((row) => row.sha256), edited.map((row) => row.id), edited.map((row) => row.sha256)]
    const touched = await tx.query<TouchedBranch>(
      `SELECT DISTINCT branch.id, branch.space_id ${ERASED_NODES}
       UNION
       SELECT DISTINCT branch.id, branch.space_id ${ERASED_CHECKPOINT_NODES}
       UNION
       SELECT DISTINCT branch.id, branch.space_id ${MATCHED_OBJECTS}
       UNION
       SELECT DISTINCT branch.id, branch.space_id ${NODES} AND ${NAMES_ENTRY}
       UNION
       SELECT DISTINCT branch.id, branch.space_id ${CHECKPOINT_NODES} AND ${NAMES_ENTRY}`,
      params,
    )
    const ids = touched.rows.map((row) => row.id).sort()
    await tx.query("SELECT 1 FROM branches WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE", [tenant, ids])
    const held = (await tx.query<CaptureOriginRow>(
      `SELECT node.l0_path, node.object_ref ${ERASED_NODES} AND (node.l0_path IS NOT NULL OR node.object_ref IS NOT NULL)
       UNION
       SELECT node.l0_path, node.object_ref ${ERASED_CHECKPOINT_NODES} AND (node.l0_path IS NOT NULL OR node.object_ref IS NOT NULL)
       UNION
       SELECT object.l0_path, object.object_ref ${MATCHED_OBJECTS}`,
      params,
    )).rows
    const before = new Map<string, number>()
    for (const id of ids) before.set(id, await heldBytes(tx, tenant, id))
    await recordReleasedBlobs(tx, tenant, held, releaseIdPrefix)
    for (const source of TABLES) {
      const { table, owner, erased } = source
      const lost = await tx.query<Lost>(
        `WITH gone AS (
           DELETE FROM ${table} AS target USING (SELECT node.${owner}, node.path_key ${erased}) AS matched
            WHERE target.tenant = $1 AND target.${owner} = matched.${owner} AND target.path_key = matched.path_key
        RETURNING target.${owner} AS owner, target.op, target.kind, COALESCE(target.origin_entry_ids, ARRAY[target.base_entry_id]) AS entry_ids)
         SELECT DISTINCT gone.owner, entry_id FROM gone, unnest(gone.entry_ids) AS entry_id
          WHERE gone.op = 'put' AND gone.kind = 'file' AND entry_id <> $3`,
        params,
      )
      await keepLostFiles(tx, tenant, source, lost.rows)
    }
    await tx.query(
      `DELETE FROM branch_objects AS target USING (SELECT object.branch_id, object.sha256 ${MATCHED_OBJECTS}) AS matched
        WHERE target.tenant = $1 AND target.branch_id = matched.branch_id AND target.sha256 = matched.sha256`,
      params,
    )
    // What stays forgets the entry. Another file at its path is a new file to the merge: nothing is there on main now.
    for (const { table, owner, nodes } of TABLES) {
      await tx.query(
        `UPDATE ${table} AS target
            SET base_entry_id = NULLIF(target.base_entry_id, $2),
                base_version_id = CASE WHEN target.base_entry_id IS DISTINCT FROM $2 THEN target.base_version_id END,
                origin_entry_ids = NULLIF(array_remove(target.origin_entry_ids, $2), '{}')
           FROM (SELECT node.${owner}, node.path_key ${nodes} AND ${NAMES_ENTRY.replaceAll("$3", "$2")}) AS matched
          WHERE target.tenant = $1 AND target.${owner} = matched.${owner} AND target.path_key = matched.path_key`,
        [tenant, entryId],
      )
    }
    for (const branch of touched.rows) {
      await resetBranchFeed(tx, tenant, branch.id)
      const released = (before.get(branch.id) ?? 0) - await heldBytes(tx, tenant, branch.id)
      await releaseSpaceStorage(tx, { tenantId: tenant, spaceId: branch.space_id, amount: released }, "branch_erase")
    }
  })
}

/**
 * Reclaims a branch in a terminal state: bytes, checkpoints, nodes and quota. A terminal branch cannot be written or
 * used as `from`, so no new reference can appear after the check. The bytes are recorded in the transaction that deletes
 * the rows and deleted after it: two branches that share them and are reclaimed at the same time would otherwise each
 * see the other's rows and both keep them. After a crash in between the sweep deletes them from the record.
 */
export async function reclaimBranch(engine: Engine, tenant: string, branch: TouchedBranch): Promise<void> {
  const scoped = withEngineTenant(engine, tenant)
  const released = await scoped.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, tenant)
    await tx.query("SELECT 1 FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [tenant, branch.space_id])
    await releaseSpaceStorage(tx, { tenantId: tenant, spaceId: branch.space_id, amount: await heldBytes(tx, tenant, branch.id) }, "branch")
    // The path is user text and must not remain in the ledger after the branch is gone.
    await tx.query("UPDATE upload_ledger SET target_path = NULL, updated_at = now() WHERE tenant = $1 AND target_branch_id = $2", [tenant, branch.id])
    const recorded = await recordReleasedBlobs(tx, tenant, await branchBlobs(tx, tenant, branch.id))
    await tx.query("DELETE FROM branches WHERE tenant = $1 AND id = $2", [tenant, branch.id])
    return recorded
  })
  for (const blob of released) await reclaimReleasedBlob(engine, tenant, blob)
}
