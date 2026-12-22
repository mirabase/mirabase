import { z } from "zod"

import { guardTenantLifecycleWrite } from "../../db/tenant-lifecycle-fence.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { contextMetrics } from "../../recall/context-router/metrics.js"
import type { AuthContext } from "../../access/auth/index.js"
import { recheckApiKey } from "../../access/tenant-scope.js"

const TraceCitationsSchema = z.array(z.object({ citation_id: z.string(), alias: z.string().optional(), source: z.string() }).loose())

/** `m1` to `m<n>` of a pack labelled by source: lines of its memory view and memories for the task (`tracedMemoryLines`). */
function isMemoryLine(id: string, lines: number): boolean {
  return id.startsWith("m") && Number(id.slice(1)) <= lines
}

function packNotFound(): EngineError {
  return new EngineError("not_found", 404, "Context pack not found", "pack_id")
}

/**
 * Records which entries of a context pack were actually used. Only citation numbers are accepted, never content, so no
 * entry authorization is needed: a number is an index into the trace, and a trace belongs to its owner.
 *
 * Repeated reports are a union, so retries and partial reports are safe without `Idempotency-Key`. `FOR NO KEY UPDATE`
 * on the trace row serializes reports for one pack so the newly added set is exact. It does not block the foreign key's
 * `KEY SHARE` but does block a purge delete: if the delete runs first, this reads no row and returns 404; if this runs
 * first, the delete waits for the commit and cascades to the row.
 *
 * Only newly added numbers reach the metrics, so retries do not inflate the adoption rate.
 *
 * An item of a pack labelled by source is accepted under its own id and under the `c<n>` it would have had; the id
 * served is what is stored, so one item is counted once. The labels of its memory lines are accepted too. They are no
 * item of the pack, so neither the metrics nor the weights (`feedback-weights.ts`) count them.
 */
export async function recordContextFeedback(
  engine: Engine,
  auth: AuthContext,
  packId: string,
  usedCitationIds: readonly string[],
): Promise<void> {
  const added = await engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    await recheckApiKey(tx, auth)
    // A key with a metadata scope may only report on packs it built: a pack built by another key of the same principal
    // can hold entries outside its scope, and `unknown_citation` indexes would reveal the pack's size. A pack built by
    // another key returns the same 404 as a missing one.
    const scopedKeyId = auth.api_key?.metadata_scope === undefined ? undefined : auth.api_key.key_id
    const trace = await tx.query<{ readonly citations: unknown; readonly memory_lines: unknown }>(
      `SELECT citations, retrieval -> 'memory_lines' AS memory_lines FROM recall_traces
        WHERE id = $1 AND tenant = $2 AND principal_id = $3 AND mode = 'context'${scopedKeyId === undefined ? "" : " AND retrieval ->> 'scoped_key_id' = $4"}
        FOR NO KEY UPDATE`,
      [packId, auth.tenant_id, auth.principal_id, ...(scopedKeyId === undefined ? [] : [scopedKeyId])],
    )
    const row = trace.rows[0]
    if (row === undefined) throw packNotFound()
    const citations = TraceCitationsSchema.parse(row.citations)
    const sources = new Map(citations.map((citation) => [citation.citation_id, citation.source]))
    const aliases = new Map(citations.flatMap((citation) => citation.alias === undefined ? [] : [[citation.alias, citation.citation_id] as const]))
    const memoryLines = typeof row.memory_lines === "number" ? row.memory_lines : 0
    const usedIds = usedCitationIds.map((id) => aliases.get(id) ?? id)
    const unknown = usedIds.findIndex((id) => !sources.has(id) && !isMemoryLine(id, memoryLines))
    if (unknown >= 0) {
      throw new EngineError("unknown_citation", 422, "This citation is not in the pack", `used_citation_ids[${String(unknown)}]`)
    }
    const prior = await tx.query<{ readonly used_citation_ids: readonly string[] }>(
      "SELECT used_citation_ids FROM context_pack_feedback WHERE pack_id = $1 AND tenant = $2", [packId, auth.tenant_id],
    )
    const known = new Set(prior.rows[0]?.used_citation_ids ?? [])
    const fresh = [...new Set(usedIds)].filter((id) => !known.has(id))
    if (fresh.length === 0) return []
    await tx.query(
      `INSERT INTO context_pack_feedback (pack_id, tenant, principal_id, used_citation_ids)
       VALUES ($1, $2, $3, $4::text[])
       ON CONFLICT (pack_id) DO UPDATE
         SET used_citation_ids = context_pack_feedback.used_citation_ids || EXCLUDED.used_citation_ids, updated_at = now()
         WHERE context_pack_feedback.tenant = EXCLUDED.tenant`,
      [packId, auth.tenant_id, auth.principal_id, fresh],
    )
    return fresh.flatMap((id) => sources.get(id) ?? [])
  })
  const used = contextMetrics().itemsUsed
  for (const source of added) used.inc({ source })
}
