import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"

import { recordChange } from "../change-feed/feed.js"
import type { Db } from "../db/db.js"
import { isTenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import { insertJob } from "../ingest/enqueue.js"
import { errorColumnsSql } from "../processing-contracts/error-code.js"

/**
 * Finds and repairs edits that releases up to 0.11.x dropped. There, an edit whose processing gave up was stored as
 * `discarded` and its entry pointed at the older version again, for good. The version row and its original are still
 * there, so the entry can point at the edit again and process it.
 *
 * An edit is taken only when nothing was stored after it that is still in use. A drop puts the entry back on the version
 * the edit was written over, or on an older one if that one was not usable either. Every write, revert, retitle, merge and
 * accepted proposal stores a new version and points the entry at it. So the way back from the edit, along
 * `parent_version_ids` and over versions that never became usable, must reach the version the entry points at now. A
 * reprocess stores a version without a parent; the version `reprocess_requests` says it was made from stands for it.
 *
 * When the order cannot be told, the entry is left alone: it also holds a write that was not dropped and is neither
 * before the version it points at nor on the way back from the edit (a cancelled write, one that a reprocess of 0.11.x
 * left behind, one without a recorded origin). So are deleted entries, corrected memories, held versions and versions
 * without a stored original. Open proposals, moves and a restore from the trash do not matter, nor does a write that
 * repeated the text the entry had: it stores nothing.
 *
 * Times never decide about a write that was kept: `created_at` is when a transaction began, and a clock can be set back.
 * They only choose the newest of several dropped edits that were not written over each other. One per entry is taken.
 *
 * An operator command (`dropped-edits-cli.ts`), not a step of the upgrade: the text people have read since is about to
 * change back to what was written before, and somebody should look at the list first.
 */
export type DroppedEdit = {
  readonly tenant: string
  readonly entryId: string
  /** The dropped edit. */
  readonly versionId: string
  /** The older version the entry points at now. */
  readonly servedVersionId: string
  readonly writtenAt: string
  readonly reason: string | null
}

/** The request that made the version `version` of entry `e`. A cache hit names a version that existed already. */
const reprocessSql = (version: string): string => `FROM reprocess_requests request
   WHERE request.target_version_id = ${version} AND request.entry_id = e.id AND request.tenant = e.tenant AND request.cache_hit = FALSE`

/** What the version `version` of entry `e` was made from: its parents, or the version it is a reprocess of. */
const originSql = (version: string): string => `(
  SELECT parent.id FROM versions made CROSS JOIN LATERAL unnest(made.parent_version_ids) AS parent(id)
   WHERE made.id = ${version}
  UNION ALL SELECT request.source_version_id ${reprocessSql(version)})`

/**
 * One row per entry at most. `served`: the version the entry points at, and what that is a reprocess of. `trail`: the way
 * back from each dropped edit without a dropped successor, up to the first usable version, where a drop stops. `history`:
 * all versions before the served one. `apart`: other writes that were not dropped. The last two are read only for
 * entries whose trail reaches `served`. UNION ends every walk, also on a damaged chain that leads in a circle.
 */
const DROPPED_SQL = `
  FROM entries e
  CROSS JOIN LATERAL (
    WITH RECURSIVE served(id) AS (
      SELECT e.latest_version_id
      UNION
      SELECT made_from.id FROM served CROSS JOIN LATERAL (SELECT request.source_version_id AS id ${reprocessSql("served.id")}) made_from
    ), trail(edit_id, id) AS (
      SELECT edit.id, edit.id FROM versions edit
       WHERE edit.entry_id = e.id AND edit.status = 'discarded' AND edit.index_state <> 'held'
         AND NOT EXISTS (SELECT 1 ${reprocessSql("edit.id")})
         AND edit.id NOT IN (SELECT parent.id FROM versions successor CROSS JOIN LATERAL unnest(successor.parent_version_ids) AS parent(id)
                              WHERE successor.entry_id = e.id AND successor.status = 'discarded' AND successor.index_state <> 'held')
      UNION
      SELECT trail.edit_id, origin.id
        FROM trail
        JOIN versions step ON step.id = trail.id AND step.status NOT IN ('accepted', 'processing', 'indexed', 'published')
        CROSS JOIN LATERAL ${originSql("step.id")} origin
    ), history(id) AS (
      SELECT e.latest_version_id
      UNION
      SELECT origin.id FROM history CROSS JOIN LATERAL ${originSql("history.id")} origin
    ), apart AS (
      SELECT other.id FROM versions other
       WHERE other.entry_id = e.id AND other.index_state <> 'held' AND other.status <> 'discarded'
         AND NOT EXISTS (SELECT 1 FROM history WHERE history.id = other.id)
         AND NOT EXISTS (SELECT 1 ${reprocessSql("other.id")})
    )
    SELECT newest.id FROM (
      SELECT edit.id FROM trail JOIN served ON served.id = trail.id JOIN versions edit ON edit.id = trail.edit_id
       ORDER BY served.id = e.latest_version_id DESC, edit.created_at DESC, edit.id DESC LIMIT 1) newest
     WHERE NOT EXISTS (SELECT 1 FROM apart WHERE NOT EXISTS (
             SELECT 1 FROM trail passed WHERE passed.edit_id = newest.id AND passed.id = apart.id))
  ) last_edit
  JOIN versions dropped ON dropped.id = last_edit.id
  JOIN captures c ON c.id = dropped.capture_id AND (c.l0_path IS NOT NULL OR c.object_ref IS NOT NULL)
 WHERE e.deleted = FALSE AND (e.memory_kind IS NULL OR e.superseded_by IS NULL)
   AND e.id IN (SELECT entry_id FROM versions WHERE status = 'discarded')`

/** One page, in the order of the entry ids; `after` is the entry the last page ended with. */
export async function findDroppedEdits(
  db: Db,
  input: { readonly tenant?: string; readonly after?: string; readonly limit: number },
): Promise<readonly DroppedEdit[]> {
  const rows = await runAcrossAllTenants("operator", () => db.query<{
    readonly tenant: string; readonly entry_id: string; readonly version_id: string; readonly served_version_id: string
    readonly created_at: Date | string; readonly code: string | null
  }>(
    `SELECT e.tenant, e.id AS entry_id, dropped.id AS version_id, e.latest_version_id AS served_version_id, dropped.created_at,
            split_part(dropped.error, ':', 1) AS code
     ${DROPPED_SQL}
       AND ($1::text IS NULL OR e.tenant = $1) AND ($2::text IS NULL OR e.id > $2)
     ORDER BY e.id LIMIT $3`,
    [input.tenant ?? null, input.after ?? null, input.limit],
  ))
  return rows.rows.map((row) => ({
    tenant: row.tenant, entryId: row.entry_id, versionId: row.version_id, servedVersionId: row.served_version_id,
    writtenAt: new Date(row.created_at).toISOString(),
    // Only a code is shown: a stored reason may quote the content.
    reason: row.code !== null && /^[a-z][a-z0-9_]{2,63}$/u.test(row.code) ? row.code : null,
  }))
}

/**
 * Points the entry at the dropped edit again and queues its processing from the first step. Checks everything again
 * under the entry lock, so a write made since the list was read wins, and a second run finds nothing to do.
 */
export async function repairDroppedEdit(db: Db, edit: Pick<DroppedEdit, "tenant" | "entryId" | "versionId">): Promise<boolean> {
  try {
    return await runInTenantScope(edit.tenant, () => db.transaction(async (tx) => {
      const entry = await tx.query("SELECT 1 FROM entries WHERE id = $1 AND tenant = $2 FOR NO KEY UPDATE", [edit.entryId, edit.tenant])
      if (entry.rows.length === 0) return false
      const still = await tx.query(`SELECT 1 ${DROPPED_SQL} AND dropped.id = $1 AND e.id = $2 AND e.tenant = $3`, [edit.versionId, edit.entryId, edit.tenant])
      if (still.rows.length === 0) return false
      // The reason stays, so search stops returning the older text at once (`db/replaced-text-sql.ts`).
      await tx.query(
        `UPDATE versions SET status = 'accepted', error = COALESCE(error, $2)${errorColumnsSql("COALESCE(error, $2)", "versions")}, updated_at = now()
          WHERE id = $1`,
        [edit.versionId, "processing_interrupted: dropped by an earlier release"],
      )
      await tx.query("UPDATE entries SET latest_version_id = $1, updated_at = now() WHERE id = $2", [edit.versionId, edit.entryId])
      // The main chain runs again from the original; its old jobs are retired, as for a manual reprocess.
      await tx.query("UPDATE jobs SET status = 'dead', updated_at = now() WHERE version_id = $1 AND status IN ('failed', 'not_configured')", [edit.versionId])
      await insertJob(tx, { tenant: edit.tenant, entryId: edit.entryId, versionId: edit.versionId, stage: "parse" })
      recordChange(tx, { entryId: edit.entryId, op: "update", versionId: edit.versionId })
      return true
    }))
  } catch (error) {
    // A tenant that is being deleted takes no writes.
    if (isTenantLifecycleWriteRejected(error)) return false
    throw error
  }
}
