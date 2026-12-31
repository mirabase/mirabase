import type { Transaction } from "@mirabase/database"

import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { engineInTransaction } from "../access/tenant-scope.js"
import { DISTILLED_FACT_ID_PREFIX, entryIdOfDistilledFact } from "../consolidation/entry-distillation.js"
import { factsFoldedInto } from "../consolidation/fact-links.js"
import { lockSuppressionScopeExclusive, suppressionScopes } from "../consolidation/fact-suppressions.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { EntryRow } from "../entries/entry-state.js"
import { dropForgotten, readForgottenWith } from "../memory/provenance.js"
import { forgetMemoryReplays } from "../requests/idempotency.js"
import {
  dropFromLedger, eraseFacts, eraseFactsCorrectedBy, lockEntriesNowait, lockFactCopies, memoryEntryChain, purgeMemoryEntry,
  refuseForgetRequestWithRetiredMemories, suppress, type Eraser, type FactRow,
} from "./memory-governance.js"
import { retryWhileRowBusy, spaceWriteTransaction } from "./space-write-transaction.js"

/**
 * Erases what a forget still hides when the forgotten memory itself can no longer be erased by its id: its entry was
 * purged by another route (`POST /v2/entries/{id}/purge`, the Space was deleted, a newer wording was erased), or nobody
 * is left to erase it as. A purge removes one entry with the facts that rest on it; it does not reach what the forget hid
 * beside them:
 *
 * - the facts a correction had closed in favour of a purged memory, and the copies of a purged fact, whose sources are
 *   other entries;
 * - the older wordings of a purged memory, in the trash with their text;
 * - a fact the purge kept because another entry quotes it too.
 *
 * Nothing read them and nothing could restore or erase them, so their text would have stayed for good.
 *
 * Only what the forget recorded is erased, with the wordings folded into it, by the same steps as `eraseMemory`:
 * suppressed under the entries they rest on, then deleted with everything derived from them. A recorded memory that is
 * in effect again is refused: erasing it would remove something the user can see, and closing the record would say its
 * text is gone. So is a recorded candidate whose id an edit has since given to another statement.
 *
 * `closed`: nothing is left and the record is dropped. `purging`: an entry is still being purged, so its text may still be
 * stored; the record stays until the purge has completed. A purge that failed therefore stays overdue.
 *
 * Runs as the engine, for the retention only. No caller's permissions are checked, so it must never serve a request.
 */
export async function eraseForgottenRemains(
  scoped: Engine,
  input: {
    readonly memoryId: string
    /** Locks the record of the forget and throws when it is no longer the one that is due. */
    readonly lockDue: (tx: Transaction) => Promise<void>
    readonly eraser: Eraser
    /** The principal for the audit row. Absent when none exists any more: there is then nobody to name. */
    readonly auth?: AuthContext
  },
): Promise<"closed" | "purging"> {
  const { memoryId, eraser } = input
  const tenant = scoped.tenant
  return retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    await guardTenantLifecycleWrite(tx, tenant)
    const inTx = engineInTransaction(scoped, tx)
    // Lock order as for an erase: Space, entries, suppression scope. What to lock is read first and again afterwards.
    const found = await readRemains(tx, tenant, memoryId)
    const entries = await lockSources(tx, tenant, found)
    await input.lockDue(tx)
    const scopes = [...new Set([...entries.values()].map((entry) => suppressionScopes(entry).shared))].sort()
    for (const scope of scopes) await lockSuppressionScopeExclusive(inTx, scope)
    const remains = await readRemains(tx, tenant, memoryId)
    if (remains.entryIds.some((id) => !found.entryIds.includes(id))) {
      throw new EngineError("conflict", 409, "Another write changed what this forget hides", "entry_id")
    }

    await refuseInEffect(tx, tenant, remains, entries)
    await eraseHiddenFacts(tx, inTx, eraser, remains, entries)
    await eraseFactsCorrectedBy(tx, inTx, eraser, remains.chain)
    for (const id of remains.chain) {
      const entry = entries.get(id)
      if (entry?.deleted === true && entry.deletion_mode !== "purge") await purgeMemoryEntry(tx, inTx, eraser, entry)
    }
    await forgetMemoryReplays(tx, tenant, [...remains.members, ...remains.facts.map((fact) => fact.id), ...remains.chain])
    // A recorded entry keeps its row as a tombstone after the purge, so its `forgotten` row is still here to wait with.
    if (await purgeUnfinished(tx, tenant, remains.members)) return "purging"
    await dropForgotten(tx, tenant, memoryId)
    const spaceId = [...entries.values()].find((entry) => entry.collection_id !== null)?.collection_id
    // Named after what was erased: the forgotten memory itself may have been restored since, without this.
    const erased = remains.members.includes(memoryId) ? memoryId : remains.members[0]
    if (input.auth !== undefined && erased !== undefined) {
      await recordGovernanceEvent(tx, scoped, input.auth, {
        action: "memory.erase", resourceKind: "memory", resourceId: erased, ...(spaceId == null ? {} : { spaceId }),
      })
    }
    return "closed"
  }))
}

type HiddenFact = FactRow & { readonly status: string }

type Remains = {
  /** What the forget recorded and nothing has removed from its record since. */
  readonly members: readonly string[]
  /** Those of them that are facts, and the withdrawn wordings folded into them. */
  readonly facts: readonly HiddenFact[]
  /** Those of them that are entries, and the older wordings they superseded. */
  readonly chain: readonly string[]
  /** Every entry above and every entry the facts rest on. */
  readonly entryIds: readonly string[]
}

async function readRemains(tx: Transaction, tenant: string, memoryId: string): Promise<Remains> {
  const members = await readForgottenWith(tx, tenant, memoryId)
  const folded = (await factsFoldedInto(tx, tenant, members)).map((fact) => fact.id)
  const facts = (await tx.query<HiddenFact>(
    `SELECT id, kind, statement, review_state, valid_from, sources, status FROM facts
      WHERE tenant = $1 AND (id = ANY($2::text[]) OR (id = ANY($3::text[]) AND status = 'deleted')) ORDER BY id`,
    [tenant, members, folded],
  )).rows
  const chain = new Set<string>()
  for (const id of members) {
    if (id.startsWith(DISTILLED_FACT_ID_PREFIX)) continue
    for (const older of await memoryEntryChain(tx, tenant, id)) chain.add(older)
  }
  return { members, facts, chain: [...chain], entryIds: [...new Set([...chain, ...facts.flatMap(restsOn)])] }
}

/** The entries a fact rests on: the one it was distilled from and every one it quotes. */
function restsOn(fact: Pick<FactRow, "id" | "sources">): readonly string[] {
  const owner = entryIdOfDistilledFact(fact.id)
  return [...new Set([...(owner === undefined ? [] : [owner]), ...(fact.sources ?? []).flatMap((source) => source.rawEventId ?? [])])]
}

/** Locks the Spaces of these entries and then the entries. A deleted Space keeps its row, and is locked like any other. */
async function lockSources(tx: Transaction, tenant: string, remains: Remains): Promise<ReadonlyMap<string, EntryRow>> {
  await tx.query(
    `SELECT id FROM collections
      WHERE tenant = $1 AND id IN (SELECT collection_id FROM entries WHERE tenant = $1 AND id = ANY($2::text[]))
      ORDER BY id FOR UPDATE`,
    [tenant, remains.entryIds],
  )
  return lockEntriesNowait(tx, tenant, remains.entryIds)
}

async function refuseInEffect(tx: Transaction, tenant: string, remains: Remains, entries: ReadonlyMap<string, EntryRow>): Promise<void> {
  if (remains.facts.some((fact) => fact.status !== "deleted") || remains.members.some((id) => entries.get(id)?.deleted === false)) {
    throw new EngineError("conflict", 409, "a memory this forget hid is in effect again", "memory_id")
  }
  if (await writtenAgain(tx, tenant, remains.facts.map((fact) => fact.id))) {
    throw new EngineError("conflict", 409, "a memory this forget hid was written again with another statement", "memory_id")
  }
  for (const fact of remains.facts) if (fact.kind === "directive") await refuseForgetRequestWithRetiredMemories(tx, tenant, fact.id)
}

/**
 * Whether distillation wrote one of these facts again since the forget. The model reuses ids, and the id of a forgotten
 * candidate is not held back (`withdrawnFactIds` in `entry-distillation.ts`): an edit can store a new candidate under it.
 * That row is `deleted` like a hidden one, but only the forget's own provenance rows are `retired`; the new one is not.
 */
async function writtenAgain(tx: Transaction, tenant: string, factIds: readonly string[]): Promise<boolean> {
  const rows = await tx.query(
    `SELECT 1 FROM memory_provenance
      WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND state <> 'retired' LIMIT 1`,
    [tenant, factIds],
  )
  return rows.rows.length > 0
}

async function eraseHiddenFacts(
  tx: Transaction,
  inTx: Engine,
  eraser: Eraser,
  remains: Remains,
  entries: ReadonlyMap<string, EntryRow>,
): Promise<void> {
  const erasing = new Set(remains.facts.map((fact) => fact.id))
  for (const fact of remains.facts) {
    for (const id of restsOn(fact)) {
      const source = entries.get(id)
      // A purged entry is never distilled again, and its purge took its suppressions with it.
      if (source === undefined || source.deletion_mode === "purge") continue
      // As in `eraseFact`: while a copy the forget did not hide is in effect, only this entry is kept from saying it.
      const entryOnly = (await lockFactCopies(tx, source, fact)).some((copy) => !erasing.has(copy.id))
      const sources = (fact.sources ?? []).filter((quoted) => quoted.rawEventId === id)
      await suppress(inTx, eraser, source, { statement: fact.statement, sources }, "forget", { entryOnly })
    }
  }
  await dropFromLedger(tx, eraser.tenant_id, remains.facts.flatMap((fact) => {
    const owner = entryIdOfDistilledFact(fact.id)
    return owner === undefined ? [] : [{ entry_id: owner, id: fact.id }]
  }))
  // Recorded ids whose fact row is gone are included: what is keyed by them (provenance, task states, marks) goes too.
  await eraseFacts(tx, eraser.tenant_id, [...new Set([...erasing, ...remains.members.filter((id) => id.startsWith(DISTILLED_FACT_ID_PREFIX))])])
}

/** Whether one of these entries still has text: any that is not the tombstone of a completed purge. */
async function purgeUnfinished(tx: Transaction, tenant: string, ids: readonly string[]): Promise<boolean> {
  const rows = await tx.query(
    `SELECT 1 FROM entries e
      WHERE e.tenant = $1 AND e.id = ANY($2::text[])
        AND NOT (e.deletion_mode IS NOT DISTINCT FROM 'purge' AND e.deletion_status IS NOT DISTINCT FROM 'cleanup_completed')
        AND NOT EXISTS (SELECT 1 FROM lifecycle_purges p WHERE p.entry_id = e.id AND p.phase = 'completed')
      LIMIT 1`,
    [tenant, ids],
  )
  return rows.rows.length > 0
}
