import type { Transaction } from "@mirabase/database"

import { eraseFactDerivatives } from "../memory/fact-derivatives.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/model.js"
import { scopeEngine } from "../access/tenant-scope.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { deleteEntryInTransaction } from "../entries/entries.js"
import { purgeEntryClosure } from "../lifecycle/purge.js"
import { deleteUnreferencedObservations } from "../memory/observations.js"
import { dropMemoryProvenance } from "../memory/provenance.js"
import type { AccountMemoryForgetReceipt } from "./contract.js"
import { authorizeAccountMemory, memoryRow, type AccountMemoryRow } from "./store.js"

/**
 * Physical-purge hook. Recoverable source trash only hides memory through live
 * source authority; it must not destroy the evidence needed after restoration. The recursive
 * closure follows the same entry evidence IDs used by facts/observations, including
 * episode summaries derived from other private memory anchors. No text survives in
 * metadata; the existing Entry lifecycle owns objects, jobs and index cleanup.
 */
export async function retireAccountMemoryForEntry(
  tx: Transaction,
  engine: Engine,
  sourceEntryId: string,
): Promise<readonly string[]> {
  return retireClosure(tx, engine, { sourceEntryIds: [sourceEntryId], memoryIds: [] })
}

/** Retires the given memories, those anchored in or derived from the source entries, and everything derived from them. */
async function retireClosure(
  tx: Transaction,
  engine: Engine,
  roots: { readonly sourceEntryIds: readonly string[]; readonly memoryIds: readonly string[] },
): Promise<readonly string[]> {
  const params = [engine.tenant, [...roots.sourceEntryIds], [...roots.memoryIds]]
  const closureSql = `WITH RECURSIVE affected(id,entry_id) AS (
      SELECT m.id,m.entry_id FROM account_memory_items m
       WHERE m.tenant=$1 AND m.status<>'forgotten' AND (
         m.id=ANY($3::text[]) OR m.entry_id=ANY($2::text[]) OR m.provenance->>'entry_id'=ANY($2::text[])
         OR COALESCE(m.provenance->'entry_ids','[]'::jsonb) ?| $2::text[]
       )
      UNION
      SELECT m.id,m.entry_id FROM account_memory_items m JOIN affected prior ON prior.entry_id IS NOT NULL
       WHERE m.tenant=$1 AND m.status<>'forgotten' AND (
         m.provenance->>'entry_id'=prior.entry_id OR COALESCE(m.provenance->'entry_ids','[]'::jsonb) ? prior.entry_id
       )
    ) SELECT m.* FROM account_memory_items m JOIN affected ON affected.id=m.id ORDER BY m.id`
  const snapshot = (await tx.query<AccountMemoryRow>(closureSql, params)).rows
  if (snapshot.length === 0) return []
  try {
    const anchors = snapshot.flatMap((row) => (row.entry_id === null ? [] : [row.entry_id]))
    // Generic source governance already owns the original Space lock. Never wait
    // for a private dependent Space in that reverse order: an episode writer may
    // own it while waiting for the original. A retryable conflict breaks the cycle.
    if (anchors.length > 0)
      await tx.query(
        `SELECT id FROM collections WHERE tenant=$1 AND id IN (
      SELECT collection_id FROM entries WHERE tenant=$1 AND id=ANY($2::text[])
    ) ORDER BY id FOR UPDATE NOWAIT`,
        [engine.tenant, anchors],
      )
    // Workers may hold Entry before their UPDATE trigger requests Space. Do not
    // wait on those rows while owning Space, and do not erase metadata first.
    if (anchors.length > 0)
      await tx.query("SELECT id FROM entries WHERE tenant=$1 AND id=ANY($2::text[]) ORDER BY id FOR UPDATE NOWAIT", [
        engine.tenant,
        anchors,
      ])
    const rows = (await tx.query<AccountMemoryRow>(`${closureSql} FOR UPDATE OF m NOWAIT`, params)).rows
    return await retireRows(tx, engine.tenant, rows)
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") {
      // Nothing was changed: the caller's transaction rolls back, and the same request succeeds once the other write is
      // done. The flag is set here because `conflict` also covers cases that a retry never solves, so the table by code
      // (`cloud-api/developer-remediation.ts`) cannot decide it.
      throw new EngineError(
        "conflict",
        409,
        "Memory evidence is busy; retry after the current write completes",
        "memory_id",
        true,
      )
    }
    throw error
  }
}

/** Invoke only after relational, object and index cleanup has all succeeded. */
export async function completeAccountMemoryEntryPurge(tx: Transaction, tenant: string, entryId: string): Promise<void> {
  await tx.query(
    `UPDATE account_memory_items SET purge_entry_ids=purge_entry_ids-$2,updated_at=now()
    WHERE tenant=$1 AND status='forgotten' AND purge_entry_ids ? $2`,
    [tenant, entryId],
  )
}

/**
 * Forgets every account memory of a principal, in the caller's transaction, the way `forgetAccountMemory` does for one
 * The items become `forgotten` tombstones without text, their
 * facts, claims, candidates, observations and provenance rows are deleted, and the anchor entries are queued in
 * `purge_entry_ids`. The anchor entries themselves are purged by whoever deletes their Space (the removal deletes the
 * hidden account-memory Space; `sweepDeletedSpaces` purges its entries, which clears `purge_entry_ids`). Locks the
 * items `FOR UPDATE` in id order. Returns the ids of the items forgotten.
 */
export async function forgetAllAccountMemoryOf(tx: Transaction, tenant: string, principalId: string): Promise<readonly string[]> {
  const rows = (await tx.query<AccountMemoryRow>(
    `SELECT * FROM account_memory_items WHERE tenant=$1 AND principal_id=$2 AND status<>'forgotten' ORDER BY id FOR UPDATE`,
    [tenant, principalId],
  )).rows
  await retireRows(tx, tenant, rows)
  return rows.map((row) => row.id)
}

async function retireRows(
  tx: Transaction,
  tenant: string,
  rows: readonly AccountMemoryRow[],
): Promise<readonly string[]> {
  if (rows.length === 0) return []
  const ids = rows.map((row) => row.id)
  const entryIds = rows.flatMap((row) => (row.entry_id === null ? [] : [row.entry_id]))
  const factIds = rows.flatMap((row) => (row.fact_id === null ? [] : [row.fact_id]))
  const candidateIds = rows.flatMap((row) => (row.candidate_id === null ? [] : [row.candidate_id]))
  const observationIds = (
    await tx.query<{ readonly observation_id: string }>(
      `SELECT DISTINCT evidence.observation_id FROM claim_evidence evidence
      JOIN claims c ON c.id=evidence.claim_id AND c.tenant=evidence.tenant
      WHERE c.tenant=$1 AND c.source_fact_id=ANY($2::text[])`,
      [tenant, factIds],
    )
  ).rows.map((row) => row.observation_id)
  // Clear FKs before deleting their targets; candidate lifecycle CHECKs deliberately
  // require a real candidate while the metadata is still pending/rejected.
  await tx.query(
    `UPDATE account_memory_items SET status='forgotten',entry_id=NULL,fact_id=NULL,claim_id=NULL,candidate_id=NULL,
      provenance=NULL,value='{}'::jsonb,confidence=0,sensitive=FALSE,undo_expires_at=NULL,input_hash=forgotten_key,
      purge_entry_ids=$3::jsonb,updated_at=now() WHERE tenant=$1 AND id=ANY($2::text[])`,
    [tenant, ids, JSON.stringify(entryIds)],
  )
  await tx.query("DELETE FROM memory_candidates WHERE tenant=$1 AND id=ANY($2::text[])", [tenant, candidateIds])
  // Claim, claim_evidence and claim_links cascade from facts. Observations retain
  // immutable quotes independently and therefore need their own explicit removal.
  await eraseFactDerivatives(tx, tenant, factIds)
  await tx.query("DELETE FROM facts WHERE tenant=$1 AND id=ANY($2::text[])", [tenant, factIds])
  await dropMemoryProvenance(tx, tenant, ids, "account")
  await deleteUnreferencedObservations(tx, tenant, { by: "byEntryOrId", entryIds, ids: observationIds })
  return [...new Set(entryIds)].sort()
}

/**
 * Forgets a memory together with the older ones it replaced, directly or through another replacement. A replaced
 * memory is no longer in effect, but its text stays readable as history; what the user asked to forget must not remain
 * there. The rows share one list of entries to purge, so repeating the request after a failed purge covers them all.
 * An already forgotten link is followed but not retired again (`retireClosure` skips it).
 * The caller holds the principal's account memory lock, so no replacement is written meanwhile.
 */
async function retireWithPredecessors(tx: Transaction, engine: Engine, row: AccountMemoryRow): Promise<readonly string[]> {
  const chain = (
    await tx.query<{ readonly id: string; readonly entry_id: string | null }>(
      `WITH RECURSIVE chain(id,entry_id) AS (
        SELECT m.id,m.entry_id FROM account_memory_items m WHERE m.tenant=$1 AND m.principal_id=$2 AND m.id=$3
        UNION
        SELECT older.id,older.entry_id FROM account_memory_items older JOIN chain ON older.superseded_by=chain.id
         WHERE older.tenant=$1 AND older.principal_id=$2
      ) SELECT id,entry_id FROM chain ORDER BY id`,
      [row.tenant, row.principal_id, row.id],
    )
  ).rows
  return retireClosure(tx, engine, {
    sourceEntryIds: chain.flatMap((memory) => (memory.entry_id === null ? [] : [memory.entry_id])),
    memoryIds: chain.map((memory) => memory.id),
  })
}

async function removeMemory(
  engine: Engine,
  auth: AuthContext,
  id: string,
  undo: boolean,
): Promise<AccountMemoryForgetReceipt> {
  const scoped = scopeEngine(engine, auth)
  const entries = await scoped.db.transaction(async (tx) => {
    await authorizeAccountMemory(tx, auth, true)
    const row = await memoryRow(tx, auth, id)
    if (row.status === "forgotten") return row.purge_entry_ids
    if (undo) {
      if (row.undo_expires_at === null || new Date(row.undo_expires_at).getTime() < Date.now())
        throw new EngineError("conflict", 409, "The 30 minute undo window has expired", "memory_id")
      if (row.superseded_by !== null)
        throw new EngineError("conflict", 409, "A later revision prevents undo", "memory_id")
      if (row.supersedes_id !== null) {
        const predecessor = await memoryRow(tx, auth, row.supersedes_id)
        if (predecessor.status !== "active" || predecessor.superseded_by !== row.id || predecessor.claim_id === null)
          throw new EngineError("conflict", 409, "Previous memory can no longer be restored", "memory_id")
        await tx.query(
          "DELETE FROM claim_links WHERE tenant=$1 AND subject_claim_id=$2 AND object_claim_id=$3 AND kind='supersedes'",
          [auth.tenant_id, row.claim_id, predecessor.claim_id],
        )
        await tx.query("UPDATE claims SET valid_to=$3,recorded_to=NULL WHERE tenant=$1 AND id=$2", [
          auth.tenant_id,
          predecessor.claim_id,
          row.predecessor_valid_to,
        ])
        await tx.query("UPDATE facts SET status='active' WHERE tenant=$1 AND id=$2", [
          auth.tenant_id,
          predecessor.fact_id,
        ])
        await tx.query("UPDATE account_memory_items SET superseded_by=NULL,valid_to=$2,updated_at=now() WHERE id=$1", [
          predecessor.id,
          row.predecessor_valid_to,
        ])
      }
    }
    const anchors = !undo
      ? await retireWithPredecessors(tx, scoped, row)
      : row.entry_id === null
        ? await retireRows(tx, auth.tenant_id, [row])
        : await retireAccountMemoryForEntry(tx, scoped, row.entry_id)
    for (const entryId of anchors) await deleteEntryInTransaction(tx, scoped, { entryId, mode: "purge" })
    await recordGovernanceEvent(tx, scoped, auth, {
      action: undo ? "memory.undo" : "memory.forget", resourceKind: "memory", resourceId: id,
    })
    return anchors
  })
  // The owner-facing forget receipt is returned only after the existing physical
  // closure has removed source bytes and external projections. A provider failure
  // remains an error; the committed tombstone already prevents further serving.
  for (const entryId of entries) await purgeEntryClosure(scoped, auth.tenant_id, entryId)
  if (entries.length > 0)
    await scoped.db.transaction(async (tx) => {
      await authorizeAccountMemory(tx, auth, true)
      await tx.query(
        `UPDATE account_memory_items SET purge_entry_ids='[]'::jsonb,updated_at=now()
      WHERE tenant=$1 AND principal_id=$2 AND status='forgotten' AND purge_entry_ids <@ $3::jsonb`,
        [auth.tenant_id, auth.principal_id, JSON.stringify(entries)],
      )
    })
  return { memory_id: id, status: "forgotten" }
}

export function forgetAccountMemory(
  engine: Engine,
  auth: AuthContext,
  id: string,
): Promise<AccountMemoryForgetReceipt> {
  return removeMemory(engine, auth, id, false)
}

export function undoAccountMemory(engine: Engine, auth: AuthContext, id: string): Promise<AccountMemoryForgetReceipt> {
  return removeMemory(engine, auth, id, true)
}
