import type { Queryable, Transaction } from "@mirabase/database"

import { recordMemoryEvent } from "../change-feed/feed.js"
import type { Engine } from "../engine.js"
import { scheduleProjectionRemoval, scheduleProjectionRestore } from "../search-projection/refresh.js"

/**
 * What comparing a saved memory with the ones already there leaves behind (`ingest/memory-conflicts.ts`). Everything is
 * a row of `memory_relations`, so ids only: no memory text and no word of the model is stored a second time, and
 * erasing a memory erases its rows (`dropMemoryProvenance`, `lifecycle/purge-relational.ts`).
 *
 * `memory_id` is the later memory and `related_memory_id` the earlier one in every relation:
 *
 * | relation     | meaning                                                                               |
 * |--------------|---------------------------------------------------------------------------------------|
 * | `updates`    | the later one replaced the earlier one (`entries.superseded_by`); both stay stored    |
 * | `may_update` | open proposal: it looks like a change, and a person decides                           |
 * | `may_repeat` | open proposal: both say the same                                                      |
 * | `distinct`   | a person said both hold: the pair is not proposed or replaced again                   |
 *
 * The last three hold for the two texts they were decided on: the reason names the version each text was stated in
 * (`statedVersionSql`), and a row that names another one is as good as absent (`currentPair`). An account memory's text
 * never changes under its id, so it has no version here.
 */
export const PAIR_RELATIONS = ["may_update", "may_repeat", "distinct"] as const
export type PairRelation = (typeof PAIR_RELATIONS)[number]

/** Why a change was not made on its own. The first four are about the sentences, the others about who may change what. */
export const CONFLICT_DOUBTS = [
  "uncertain", "limited_time", "tentative", "says_more", "other_writer", "pinned", "proposals_only",
] as const
export type ConflictDoubt = (typeof CONFLICT_DOUBTS)[number]

/** Reasons of the `updates` relation written here; those of other writers are left alone. */
export const REPLACED_BY_CHECK = "conflict_check"
export const REPLACED_ON_REQUEST = "conflict_accepted"
const REPLACE_REASONS = [REPLACED_BY_CHECK, REPLACED_ON_REQUEST]

/**
 * SQL: the version in which the entry under `alias` first said what it says now. A new title or a reprocessing writes
 * another version of the same text: it is no new statement, keeps its time and its writer, and leaves decisions alone.
 */
export function statedVersionSql(alias: string): string {
  const text = (versionId: string): string => `(SELECT content FROM documents WHERE version_id = ${versionId} ORDER BY created_at DESC LIMIT 1)`
  return `(SELECT same.id FROM versions same
            WHERE same.entry_id = ${alias}.id
              AND (same.id = ${alias}.current_version_id OR ${text("same.id")} = ${text(`${alias}.current_version_id`)})
            ORDER BY same.created_at, same.id LIMIT 1)`
}

/** One side of a pair: the memory's id and the version its text was stated in, null for an account memory. */
export type PairSide = { readonly id: string; readonly versionId: string | null }

const versionsOf = (newer: PairSide, older: PairSide): string => `${newer.versionId ?? "-"}+${older.versionId ?? "-"}`

export type ConflictRow = {
  readonly newerId: string
  readonly olderId: string
  readonly relation: PairRelation | "updates"
  /** `ConflictDoubt` of a `may_update`; for `updates` one of the two reasons above. */
  readonly code: string
  readonly versions: string
}

/** Whether the row was decided on exactly these two texts. A replacement stands until it is taken back. */
export function currentPair(row: ConflictRow, newer: PairSide, older: PairSide): boolean {
  return row.relation === "updates" || row.versions === versionsOf(newer, older)
}

/** The rows of these memories, on either side, that this feature wrote. */
export async function readConflictRows(db: Queryable, tenant: string, memoryIds: readonly string[]): Promise<readonly ConflictRow[]> {
  if (memoryIds.length === 0) return []
  const rows = await db.query<{ readonly memory_id: string; readonly related_memory_id: string; readonly relation: ConflictRow["relation"]; readonly reason: string | null }>(
    `SELECT memory_id, related_memory_id, relation, reason FROM memory_relations
      WHERE tenant = $1 AND (memory_id = ANY($2::text[]) OR related_memory_id = ANY($2::text[]))
        AND (relation = ANY($3::text[]) OR (relation = 'updates' AND reason = ANY($4::text[])))
      ORDER BY created_at DESC, memory_id, related_memory_id, relation`,
    [tenant, [...new Set(memoryIds)], [...PAIR_RELATIONS], REPLACE_REASONS],
  )
  return rows.rows.map((row) => {
    const [code = "", versions = ""] = (row.reason ?? "").split("@", 2)
    return { newerId: row.memory_id, olderId: row.related_memory_id, relation: row.relation, code, versions }
  })
}

/** Writes what holds between the two now; it takes the place of whatever was decided on the pair before. */
export async function recordPair(
  tx: Queryable,
  tenant: string,
  input: { readonly newer: PairSide; readonly older: PairSide; readonly relation: PairRelation; readonly code?: ConflictDoubt },
): Promise<void> {
  await dropPair(tx, tenant, input.newer.id, input.older.id)
  await tx.query(
    `INSERT INTO memory_relations (tenant, memory_id, related_memory_id, relation, reason) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant, memory_id, related_memory_id, relation) DO UPDATE SET reason = EXCLUDED.reason, created_at = now()`,
    [tenant, input.newer.id, input.older.id, input.relation, `${input.code ?? ""}@${versionsOf(input.newer, input.older)}`],
  )
}

/** Forgets every decision on the pair, whichever of the two was the later one. */
async function dropPair(tx: Queryable, tenant: string, one: string, other: string): Promise<void> {
  await tx.query(
    `DELETE FROM memory_relations
      WHERE tenant = $1 AND ((memory_id = $2 AND related_memory_id = $3) OR (memory_id = $3 AND related_memory_id = $2))
        AND (relation = ANY($4::text[]) OR (relation = 'updates' AND reason = ANY($5::text[])))`,
    [tenant, one, other, [...PAIR_RELATIONS], REPLACE_REASONS],
  )
}

/** Deletes the rows of memories that are erased. */
export async function dropConflictRows(tx: Queryable, tenant: string, memoryIds: readonly string[]): Promise<void> {
  if (memoryIds.length === 0) return
  await tx.query(
    `DELETE FROM memory_relations
      WHERE tenant = $1 AND (memory_id = ANY($2::text[]) OR related_memory_id = ANY($2::text[]))
        AND (relation = ANY($3::text[]) OR (relation = 'updates' AND reason = ANY($4::text[])))`,
    [tenant, [...memoryIds], [...PAIR_RELATIONS], REPLACE_REASONS],
  )
}

/**
 * The later memory takes the place of the earlier one, as a correction does (`correctMemoryEntry`): the earlier entry
 * leaves retrieval and stays stored with its text, versions and source. The caller has locked both entries and checked
 * that both are live and current and that the change is allowed. False when the earlier one is already replaced.
 */
export async function replaceMemoryEntry(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly newerId: string; readonly olderId: string; readonly reason: typeof REPLACED_BY_CHECK | typeof REPLACED_ON_REQUEST },
): Promise<boolean> {
  const { tenant, newerId, olderId } = input
  const replaced = await tx.query(
    "UPDATE entries SET superseded_by = $3, updated_at = now() WHERE tenant = $1 AND id = $2 AND superseded_by IS NULL RETURNING id",
    [tenant, olderId, newerId],
  )
  if (replaced.rows.length === 0) return false
  await dropPair(tx, tenant, newerId, olderId)
  await tx.query(
    `INSERT INTO memory_relations (tenant, memory_id, related_memory_id, relation, reason) VALUES ($1, $2, $3, 'updates', $4)
     ON CONFLICT (tenant, memory_id, related_memory_id, relation) DO UPDATE SET reason = EXCLUDED.reason, created_at = now()`,
    [tenant, newerId, olderId, input.reason],
  )
  recordMemoryEvent(tx, { entryId: olderId, memoryId: olderId, op: "memory_updated" })
  await scheduleProjectionRemoval(tx, engine, { tenant, entryIds: [olderId] })
  return true
}

/** Takes `replaceMemoryEntry` back: the earlier memory is in effect again, next to the later one. */
export async function restoreReplacedMemory(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly newerId: string; readonly olderId: string },
): Promise<boolean> {
  const { tenant, newerId, olderId } = input
  const restored = await tx.query(
    "UPDATE entries SET superseded_by = NULL, updated_at = now() WHERE tenant = $1 AND id = $2 AND superseded_by = $3 RETURNING id",
    [tenant, olderId, newerId],
  )
  if (restored.rows.length === 0) return false
  recordMemoryEvent(tx, { entryId: olderId, memoryId: olderId, op: "memory_updated" })
  await scheduleProjectionRestore(tx, engine, { tenant, entryIds: [olderId] })
  return true
}
