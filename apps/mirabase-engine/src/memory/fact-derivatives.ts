import type { Transaction } from "@mirabase/database"

/**
 * Rows derived from facts that no foreign key reaches: dreaming marks, served counters, links between facts, dormancy
 * vetoes that name a fact, and task states. Every path that physically deletes facts calls this in the same
 * transaction (purge, forget through `/v2`, forgetting an account memory), so none of them waits for the daily dangling
 * sweep (`dreaming/runs-store.ts`, `sweepDanglingDreamState`). Declared in `lifecycle/registry/core-tables.ts` as the
 * step `fact.eraseDerivatives`.
 *
 * Dreaming actions keep their ids for the run report but lose the content digests of the facts (a fingerprint of the
 * statement); the digest columns only accept 64 hex digits, so they become zeros.
 */
export const ERASED_FACT_DIGEST = "0".repeat(64)

/** Same shape as `DORMANT_VETO_FACT_PATTERN` in `dreaming/marks.ts` (a test keeps the two equal). */
export const DORMANT_VETO_SUBJECT_FACT = "^(.*)@[^@]*@[0-9a-f]{64}$"

export async function eraseFactDerivatives(tx: Transaction, tenant: string, factIds: readonly string[]): Promise<void> {
  if (factIds.length === 0) return
  const ids = [...new Set(factIds)].sort()
  await tx.query("DELETE FROM task_states WHERE tenant = $1 AND fact_id = ANY($2::text[])", [tenant, ids])
  // Links whose kept fact (`target_fact_id`) is erased stay: they are how the lifecycle sweep finds the facts a merge
  // closed and brings them back (`reviveMembersOfLostKeepers`), which deletes them; only a closed fact's own links go.
  await tx.query("DELETE FROM memory_fact_links WHERE tenant = $1 AND fact_id = ANY($2::text[])", [tenant, ids])
  await tx.query("DELETE FROM memory_fact_marks WHERE tenant = $1 AND fact_id = ANY($2::text[])", [tenant, ids])
  await tx.query("DELETE FROM memory_served WHERE tenant = $1 AND fact_id = ANY($2::text[])", [tenant, ids])
  await tx.query(
    `DELETE FROM memory_dream_vetoes
      WHERE tenant = $1 AND action IN ('dormant', 'dormant:unused')
        AND substring(subject FROM '${DORMANT_VETO_SUBJECT_FACT}') = ANY($2::text[])`,
    [tenant, ids],
  )
  await tx.query(
    `UPDATE memory_dream_actions
        SET fact_digest = CASE WHEN fact_id = ANY($2::text[]) AND fact_digest IS NOT NULL THEN $3 ELSE fact_digest END,
            target_digest = CASE WHEN target_fact_id = ANY($2::text[]) AND target_digest IS NOT NULL THEN $3 ELSE target_digest END
      WHERE tenant = $1
        AND ((fact_id = ANY($2::text[]) AND fact_digest IS DISTINCT FROM $3 AND fact_digest IS NOT NULL)
          OR (target_fact_id = ANY($2::text[]) AND target_digest IS DISTINCT FROM $3 AND target_digest IS NOT NULL))`,
    [tenant, ids, ERASED_FACT_DIGEST],
  )
}
