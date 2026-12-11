import type { Queryable } from "@mirabase/database"

/**
 * Observations (`observations`) hold the quote text of a source, keyed by tenant, entry and quote hash
 * (`stableObservationId`). Two things reference one: the evidence of a claim (`claim_evidence`) and, from core migration
 * `x6-lineage` on, the provenance rows that cite the same quote (`memory_provenance.observation_id`, or the same entry and
 * quote hash for rows written before it). Every delete of observations goes through `deleteUnreferencedObservations`,
 * so a quote another memory still cites is not lost. A purge of the entry
 * (`lifecycle/purge-relational.ts`) deletes all of the entry's observations with its provenance rows and is the one
 * exception.
 */

/** Marks the statements that keep observations in step with provenance, so statement-pinning tests can recognise them. */
export const PROVENANCE_OBSERVATIONS_MARK = "/* provenance-observations */"

/** SQL for the id of an observation, the same as `stableObservationId(tenant, entryId, quoteHash)`. */
export function observationIdSql(tenant: string, entryId: string, quoteHash: string): string {
  const part = (value: string) => `octet_length(${value})::text || ':' || ${value} || ';'`
  return `('obs_' || left(encode(sha256(convert_to(${part(tenant)} || ${part(entryId)} || ${part(quoteHash)}, 'UTF8')), 'hex'), 32))`
}

/**
 * SQL appended to a delete of observations `o` that already requires no claim evidence: and no provenance row cites it
 * (by id, or by entry and quote hash for rows written before core migration `x6-lineage`). Statement-pinning tests strip
 * exactly this suffix (`developer-api/x6-statement-test-support.ts`).
 */
export function notCitedByProvenanceSql(o: string): string {
  return `
      AND NOT EXISTS (SELECT 1 FROM memory_provenance cited
                       WHERE cited.tenant = ${o}.tenant AND cited.entry_id = ${o}.entry_id
                         AND (cited.observation_id = ${o}.id OR cited.quote_hash = ${o}.quote_hash))`
}

/**
 * Deletes, among the observations named, those nothing references any more. Call it after the claims and provenance
 * rows that went were deleted. Three callers, each with its statement:
 *
 * - `byEntryOrId` (`memory-store/deletion.ts`, forgetting account memories): observations of these entries or ids;
 * - `byId` (`cloud-api/memory-governance.ts`, erasing facts): observations with these ids;
 * - `provenance` (`dropMemoryProvenance`): the observations the dropped rows named, marked
 *   (`PROVENANCE_OBSERVATIONS_MARK`).
 *
 * The first two keep the text they had before the provenance condition, which is appended at the end.
 */
export async function deleteUnreferencedObservations(
  db: Queryable,
  tenant: string,
  input:
    | { readonly by: "byEntryOrId"; readonly entryIds: readonly string[]; readonly ids: readonly string[] }
    | { readonly by: "byId" | "provenance"; readonly ids: readonly string[] },
): Promise<void> {
  if (input.by === "byEntryOrId") {
    await db.query(
      `DELETE FROM observations o WHERE o.tenant=$1
    AND (o.entry_id=ANY($2::text[]) OR o.id=ANY($3::text[]))
    AND NOT EXISTS (SELECT 1 FROM claim_evidence evidence WHERE evidence.observation_id=o.id)${notCitedByProvenanceSql("o")}`,
      [tenant, input.entryIds, input.ids],
    )
    return
  }
  if (input.by === "byId") {
    await db.query(
      `DELETE FROM observations o WHERE o.tenant = $1 AND o.id = ANY($2::text[])
       AND NOT EXISTS (SELECT 1 FROM claim_evidence evidence WHERE evidence.observation_id = o.id)${notCitedByProvenanceSql("o")}`,
      [tenant, input.ids],
    )
    return
  }
  if (input.ids.length === 0) return
  await db.query(
    `${PROVENANCE_OBSERVATIONS_MARK}
     DELETE FROM observations o WHERE o.tenant = $1 AND o.id = ANY($2::text[])
       AND NOT EXISTS (SELECT 1 FROM claim_evidence evidence WHERE evidence.observation_id = o.id)${notCitedByProvenanceSql("o")}`,
    [tenant, input.ids],
  )
}
