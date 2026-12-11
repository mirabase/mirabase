/**
 * The one writer of `memory_transitions` (core migration `memory-transitions`): when a distilled fact's review state or
 * statement changed, and what they were before. Reads at a moment (`cloud-api/memory-view.ts`, contract `2026-12`)
 * rebuild a fact from these rows; a fact without rows is read as before.
 *
 * Only on the developer API line (`engine.changeFeed.enabled`), the one line that reads at a moment: the App line sends
 * no statement here. Every statement carries `MEMORY_TRANSITIONS_MARK`, so the statement-parity pins can drop them
 * (`developer-api/memory-transition-statement-test-support.ts`).
 */
import type { Queryable } from "../db/db-contract.js"
import type { Engine } from "../engine.js"

export const MEMORY_TRANSITIONS_MARK = "/* memory-transitions */"

export type FactAfterWrite = { readonly id: string; readonly statement: string; readonly reviewState?: string | null | undefined }

/**
 * Whether this engine records transitions. The developer API line wraps its database in the change feed; the App line
 * does not, and reads nothing at a moment.
 */
export function recordsMemoryTransitions(engine: Pick<Engine, "changeFeed">): boolean {
  return engine.changeFeed.enabled
}

/**
 * Before facts are written: one row per fact that exists and whose statement or review state is about to change. A
 * changed statement is a `rewrite` and keeps the old wording; otherwise a review state entering `superseded…` is a
 * `close`, any other change a `review`. Runs in the writing transaction, so a rolled-back write leaves no row.
 *
 * Distilled facts only: their id names their entry (`distill:<entry>:…`), which purge reads.
 */
export async function recordFactTransitions(db: Queryable, tenant: string, facts: readonly FactAfterWrite[]): Promise<void> {
  // A batch may name a fact twice; the write keeps the last (`ingestFacts`). Each row of the batch would be compared
  // with the row as it was before the transaction, so only the last one is recorded: otherwise an intermediate state
  // that was never written would be on record.
  const distilled = [...new Map(facts.filter((fact) => fact.id.startsWith("distill:")).map((fact) => [fact.id, fact])).values()]
  if (distilled.length === 0) return
  await db.query(
    `${MEMORY_TRANSITIONS_MARK} INSERT INTO memory_transitions
       (tenant, fact_id, entry_id, reason, review_state_before, review_state_after, statement_before, change_seq)
     SELECT f.tenant, f.id, split_part(f.id, ':', 2),
            CASE WHEN f.statement IS DISTINCT FROM n.statement THEN 'rewrite'
                 WHEN n.review_state LIKE 'superseded%' THEN 'close'
                 ELSE 'review' END,
            f.review_state, n.review_state,
            CASE WHEN f.statement IS DISTINCT FROM n.statement THEN f.statement END,
            (SELECT h.seq FROM entries e
               JOIN space_change_heads h ON h.tenant = e.tenant AND h.space_id = e.collection_id
              WHERE e.tenant = f.tenant AND e.id = split_part(f.id, ':', 2))
       FROM unnest($2::text[], $3::text[], $4::text[]) AS n (id, statement, review_state)
       JOIN facts f ON f.tenant = $1 AND f.id = n.id
      WHERE f.statement IS DISTINCT FROM n.statement OR f.review_state IS DISTINCT FROM n.review_state
      ORDER BY f.id`,
    [tenant, distilled.map((fact) => fact.id), distilled.map((fact) => fact.statement), distilled.map((fact) => fact.reviewState ?? null)],
  )
}

/**
 * Before candidates are closed by a direct update of their review state (`closeFacts`): one `close` row (a `review`
 * when the new state is not `superseded…`, as for a rejection) for each of `factIds` still a candidate.
 */
export async function recordCandidateClosures(db: Queryable, tenant: string, factIds: readonly string[], candidateState: string, nextState: string): Promise<void> {
  if (factIds.length === 0) return
  await db.query(
    `${MEMORY_TRANSITIONS_MARK} INSERT INTO memory_transitions
       (tenant, fact_id, entry_id, reason, review_state_before, review_state_after, change_seq)
     SELECT f.tenant, f.id, split_part(f.id, ':', 2),
            CASE WHEN $4::text LIKE 'superseded%' THEN 'close' ELSE 'review' END,
            f.review_state, $4::text,
            (SELECT h.seq FROM entries e
               JOIN space_change_heads h ON h.tenant = e.tenant AND h.space_id = e.collection_id
              WHERE e.tenant = f.tenant AND e.id = split_part(f.id, ':', 2))
       FROM facts f
      WHERE f.tenant = $1 AND f.id = ANY($2::text[]) AND f.id LIKE 'distill:%' AND f.review_state = $3
      ORDER BY f.id`,
    [tenant, [...factIds], candidateState, nextState],
  )
}

/**
 * Purge of an entry: the rows of the facts it distilled go even when such a fact stays because other entries support
 * it, so no earlier wording taken from the purged text survives. A fact deleted outright takes its rows with it (the
 * foreign key cascades).
 */
export async function dropEntryTransitions(db: Queryable, tenant: string, entryId: string): Promise<void> {
  await db.query(`${MEMORY_TRANSITIONS_MARK} DELETE FROM memory_transitions WHERE tenant = $1 AND entry_id = $2`, [tenant, entryId])
}
