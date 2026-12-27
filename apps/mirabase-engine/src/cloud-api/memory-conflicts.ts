import { z } from "zod"

import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { readVisibleEntry } from "../entries/entry-store.js"
import {
  CONFLICT_DOUBTS, currentPair, readConflictRows, recordPair, replaceMemoryEntry, REPLACED_ON_REQUEST, restoreReplacedMemory, statedVersionSql, type PairSide,
} from "../memory/conflict-relations.js"
import { authorizeAccountMemory } from "../memory-store/store.js"
import { withSpaceWriteSlot } from "./developer-limits.js"
import { lockOwnedEntry, openEntryWrite, type EntryCommandContext } from "./entry-commands.js"
import {
  assertMayWriteScope, assertMemoryEntry, assertMemoryManager, DeveloperMemorySchema, memoryNotFound, memoryTargetOf, readableEntrySql, type DeveloperMemory,
} from "./memory-governance.js"
import { readDeveloperMemory } from "./memory-view.js"
import { retryWhileRowBusy, spaceWriteTransaction } from "./space-write-transaction.js"

/**
 * What comparing a saved memory with the ones already there found (`ingest/memory-conflicts.ts`), for the people who
 * read them: `conflicts` on the memory, and the decision on one pair.
 *
 * `keep_both` closes an open proposal or takes a replacement back, at any time; the pair is not proposed again while
 * both texts stay as they are. `replace` lets the later memory take the place of the earlier one, as a correction would.
 * Both need the right to manage both memories: the Space's owner, or the agent that wrote them and may write directly.
 */
export const ResolveConflictRequestSchema = z.object({ action: z.enum(["keep_both", "replace"]) }).strict()
export type ConflictAction = z.infer<typeof ResolveConflictRequestSchema>["action"]

const ConflictReceiptSchema = z.object({
  status: z.enum(["kept_both", "replaced"]),
  /** Both memories as they are now, the later one first. */
  memories: z.array(DeveloperMemorySchema),
}).strict()
export type ConflictReceipt = Readonly<z.infer<typeof ConflictReceiptSchema>>

type MemoryConflict = NonNullable<DeveloperMemory["conflicts"]>[number]

type VisibleSide = PairSide & { readonly supersededBy: string | null }

/** Adds `conflicts`. The other memory is named only to a caller who can read it now. */
export async function withConflicts(engine: Engine, auth: AuthContext, memories: readonly DeveloperMemory[]): Promise<readonly DeveloperMemory[]> {
  const ids = memories.filter((memory) => memory.status !== "forgotten" && memoryTargetOf(memory.id).kind !== "fact").map((memory) => memory.id)
  if (ids.length === 0) return memories
  const { db } = scopeEngine(engine, auth)
  const rows = (await readConflictRows(db, auth.tenant_id, ids)).filter((row) => row.relation !== "distinct")
  if (rows.length === 0) return memories
  const params: unknown[] = [auth.tenant_id, [...new Set(rows.flatMap((row) => [row.newerId, row.olderId]))], auth.principal_id]
  const sides = new Map((await db.query<{ readonly id: string; readonly version_id: string | null; readonly superseded_by: string | null }>(
    `SELECT e.id, ${statedVersionSql("e")} AS version_id, e.superseded_by FROM entries e
      WHERE e.tenant = $1 AND e.id = ANY($2::text[]) AND e.deleted = FALSE AND ${readableEntrySql(params, auth, "e")}
     UNION ALL
     SELECT m.id, NULL, m.superseded_by FROM account_memory_items m
      WHERE m.tenant = $1 AND m.id = ANY($2::text[]) AND m.principal_id = $3 AND m.status = 'active'`,
    params,
  )).rows.map((row): readonly [string, VisibleSide] => [row.id, { id: row.id, versionId: row.version_id, supersededBy: row.superseded_by }]))
  const found = new Map<string, MemoryConflict[]>()
  for (const row of rows) {
    const newer = sides.get(row.newerId)
    const older = sides.get(row.olderId)
    if (newer === undefined || older === undefined || !currentPair(row, newer, older)) continue
    const replaced = row.relation === "updates"
    if (replaced ? older.supersededBy !== newer.id : older.supersededBy !== null || newer.supersededBy !== null) continue
    const reason = CONFLICT_DOUBTS.find((doubt) => doubt === row.code)
    for (const [id, other] of [[newer.id, older.id], [older.id, newer.id]] as const) {
      found.set(id, [...(found.get(id) ?? []), {
        memory_id: other, relation: row.relation === "may_repeat" ? "repeats" : "changes", status: replaced ? "replaced" : "open",
        newer_id: newer.id, ...(reason === undefined || replaced ? {} : { reason }),
      }])
    }
  }
  return memories.map((memory) => {
    const conflicts = found.get(memory.id)
    return conflicts === undefined ? memory : { ...memory, conflicts }
  })
}

function invalidAction(): EngineError {
  return new EngineError("validation_error", 422, "an account memory is not replaced by another one; correct or forget one of them", "action")
}

async function resolveAccountPair(engine: Engine, auth: AuthContext, pair: readonly [string, string], action: ConflictAction): Promise<ConflictReceipt> {
  // Also refuses a restricted identity, and answers 404 for a memory that is not the caller's.
  for (const id of pair) await readDeveloperMemory(engine, auth, id)
  if (action === "replace") throw invalidAction()
  const newerId = await scopeEngine(engine, auth).db.transaction(async (tx) => {
    await authorizeAccountMemory(tx, auth, true)
    const live = await tx.query(
      `SELECT id FROM account_memory_items WHERE tenant = $1 AND principal_id = $2 AND id = ANY($3::text[]) AND status = 'active'
        ORDER BY id FOR NO KEY UPDATE`,
      [auth.tenant_id, auth.principal_id, [...pair]],
    )
    const row = (await readConflictRows(tx, auth.tenant_id, pair)).find((one) => pair.includes(one.newerId) && pair.includes(one.olderId))
    if (live.rows.length !== 2 || row === undefined) throw memoryNotFound()
    await recordPair(tx, auth.tenant_id, {
      newer: { id: row.newerId, versionId: null }, older: { id: row.olderId, versionId: null }, relation: "distinct",
    })
    return row.newerId
  })
  const ordered = pair[0] === newerId ? pair : [pair[1], pair[0]]
  const memories: DeveloperMemory[] = []
  for (const id of ordered) memories.push(await readDeveloperMemory(engine, auth, id))
  return { status: "kept_both", memories }
}

async function resolveEntryPair(
  engine: Engine, auth: AuthContext, context: EntryCommandContext, pair: readonly [string, string], action: ConflictAction,
): Promise<ConflictReceipt> {
  const [first, second] = await Promise.all(pair.map((id) => readVisibleEntry(engine.db, auth, id)))
  if (first === undefined || second === undefined || first.spaceId !== second.spaceId) throw memoryNotFound()
  const { spaceId } = first
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    // An agent that may only propose decides on nothing, also not on its private memories.
    await assertMayWriteScope(write, "project")
    const sides = new Map<string, VisibleSide>()
    for (const id of [...pair].sort()) {
      const { entry } = await lockOwnedEntry(write, id)
      assertMemoryEntry(entry)
      await assertMemoryManager(write, entry)
      const stated = await tx.query<{ readonly id: string | null }>(`SELECT ${statedVersionSql("e")} AS id FROM entries e WHERE e.tenant = $1 AND e.id = $2`, [auth.tenant_id, id])
      sides.set(id, { id, versionId: stated.rows[0]?.id ?? null, supersededBy: entry.superseded_by })
    }
    const found = (await readConflictRows(tx, auth.tenant_id, pair)).flatMap((row) => {
      const newer = sides.get(row.newerId)
      const older = sides.get(row.olderId)
      return newer !== undefined && older !== undefined && currentPair(row, newer, older) ? [{ row, newer, older }] : []
    })[0]
    if (found === undefined) throw memoryNotFound()
    const { row, newer, older } = found
    const inTx = engineInTransaction(scoped, tx)
    if (action === "replace") {
      // Asked again after it was done: the same answer.
      if (older.supersededBy !== newer.id) {
        if (older.supersededBy !== null || newer.supersededBy !== null) {
          throw new EngineError("memory_superseded", 409, "One of the two was already replaced", "memory_id")
        }
        await replaceMemoryEntry(tx, inTx, { tenant: auth.tenant_id, newerId: newer.id, olderId: older.id, reason: REPLACED_ON_REQUEST })
        await recordGovernanceEvent(tx, scoped, auth, { action: "memory.correct", resourceKind: "memory", resourceId: older.id, spaceId })
      }
    } else if (row.relation !== "distinct") {
      if (row.relation === "updates") {
        await restoreReplacedMemory(tx, inTx, { tenant: auth.tenant_id, newerId: newer.id, olderId: older.id })
        await recordGovernanceEvent(tx, scoped, auth, { action: "memory.undo", resourceKind: "memory", resourceId: older.id, spaceId })
      }
      await recordPair(tx, auth.tenant_id, { newer, older, relation: "distinct" })
    }
    return {
      status: action === "replace" ? "replaced" as const : "kept_both" as const,
      memories: [await readDeveloperMemory(engine, auth, newer.id, tx), await readDeveloperMemory(engine, auth, older.id, tx)],
    }
  })))
}

export function resolveMemoryConflict(
  engine: Engine, auth: AuthContext, context: EntryCommandContext,
  command: { readonly memoryId: string; readonly otherId: string; readonly action: ConflictAction },
): Promise<ConflictReceipt> {
  const pair = [command.memoryId, command.otherId] as const
  const kinds = pair.map((id) => memoryTargetOf(id).kind)
  if (pair[0] === pair[1] || kinds[0] !== kinds[1] || kinds[0] === "fact") return Promise.reject(memoryNotFound())
  return kinds[0] === "account" ? resolveAccountPair(engine, auth, pair, command.action) : resolveEntryPair(engine, auth, context, pair, command.action)
}
