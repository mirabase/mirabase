import { z } from "zod"

import type { Engine } from "../engine.js"
import type { CandidateFilter } from "../contracts/candidate-filter.js"
import { commitFencedJob } from "../jobs/fencing.js"
import { retryOnDeadlock } from "../jobs/deadlock-retry.js"
import { log } from "../observability/logger.js"
import type { Transaction } from "@mirabase/database"
import { PgDenseScopeTooLargeError } from "../search-projection/pg-candidate-index.js"
import type { EntryCentroidCandidate } from "../search-projection/qdrant/centroid-candidate-index.js"
import { scheduleProjectionRemoval, scheduleProjectionRestore } from "../search-projection/refresh.js"
import { DOCUMENT_ATTACHMENT_SOURCE_TYPE } from "../recall/recall-scope.js"
import { labelLaneSql, labelScopeDimensions } from "../entries/label-lanes.js"
import { earlierVersionsOf } from "../entries/revision-evidence.js"
import type { JobRow } from "./job-row.js"
import { applyMemoryConflicts, conflictEntryIds, judgeMemoryConflicts } from "./memory-conflicts.js"
import { refreshEntryKnowledge } from "./ontology-worker.js"
import { MIN_SUMMARY_CHARS } from "./side-stage-policy.js"
import { entryRetiredForProcessing } from "./stage-deletion.js"

const VectorSchema = z.array(z.number())

// Limit of the centroid candidate search. Supersession needs very high similarity, so true near-duplicates are always
// among the nearest 50.
const SUPERSEDE_CANDIDATE_LIMIT = 50

// Cosine similarity between version centroids above which an older entry is considered replaced by the new one. Applies
// only when both share a document identity (same `external_id` or `canonical_url`): the identity is the strong evidence
// and the similarity only confirms continuity.
export const SUPERSEDE_SIM = 0.9

// Near-duplicate threshold without an identity link. It only selects the pairs whose names and texts are compared
// (`entries/revision-evidence.ts`) and decides nothing: two reports from one template reach 0.99 and more, above many
// true updates. Hiding is asymmetric: an extra visible copy is harmless, a wrongly hidden entry disappears from
// retrieval. The value is not calibrated against the current embedding model; cosine distributions are not comparable
// across models.
export const SUPERSEDE_SIM_NO_IDENTITY = 0.985

// Two more gates without an identity link: the same source type, and both texts at least this long. Short notes and
// templated entries have naturally close centroids. The length equals the summary threshold (`MIN_SUMMARY_CHARS` in
// side-stage-policy.ts).
export const SUPERSEDE_NO_IDENTITY_MIN_CHARS = MIN_SUMMARY_CHARS

/** Only an entry in the same Space can be superseded, so others would only take candidate slots. */
function supersedeScope(tenant: string, entry: { readonly tier: string; readonly collection_id: string }): CandidateFilter {
  return { tenant, tiers: [entry.tier], libraries: { ids: [entry.collection_id], includeUncollected: false } }
}

/** Whether relations skipped above the vector-search limit would be worked out now: the Space is no longer above it. */
export async function supersedeSearchWithinLimit(engine: Engine, entryId: string): Promise<boolean> {
  const index = engine.entryCentroidCandidateIndex
  if (index === undefined) return false
  const entry = (await engine.db.query<{ tier: string; collection_id: string }>(
    "SELECT tier, collection_id FROM entries WHERE tenant = $1 AND id = $2", [engine.tenant, entryId])).rows[0]
  if (entry === undefined) return false
  // Through the caller's `db`: that may be a transaction, and a second connection taken inside one can wait forever.
  const bound = index.withDb?.(engine.db) ?? index
  return await bound.scopeWithinLimit?.({ modelId: engine.embedder.model, filter: supersedeScope(engine.tenant, entry) }) ?? true
}

// Update detection: an older entry that is an earlier version of the freshly
// published one is treated as superseded — recall stops returning it, but
// nothing is deleted (L0 stays intact). Nearly identical centroids propose the
// pair; a shared identity or the texts themselves have to confirm it.
// An agent's entry supersedes only what that agent may change directly.
export async function runRelate(engine: Engine, job: JobRow): Promise<void> {
  // Extraction is independent of centroid availability, candidate count and duplicate resolution.
  // A memory just saved is first compared with the ones already there (`memory-conflicts.ts`; off by default).
  const conflicts = await judgeMemoryConflicts(engine, job)
  const refresh = async (tx: Transaction) => {
    await applyMemoryConflicts(tx, engine, job, conflicts)
    await refreshEntryKnowledge(tx, engine, job)
  }
  // Compare only within one embedding model: vectors from different models do not share a space. The value comes from
  // `vec_f32` only; the legacy `vec` column was dropped in migration 0039.
  const own = await engine.db.query<{
    vec: string
    content_length: number
    tier: string
    source_type: string
    collection_id: string
    keep_both: boolean
  }>(
    `SELECT array_to_json(de.vec_f32)::text AS vec,
            length(d.content) AS content_length, en.tier, en.source_type, en.collection_id,
            EXISTS (SELECT 1 FROM versions v JOIN captures c ON c.id = v.capture_id
              WHERE v.id = de.version_id AND c.provenance -> 'duplicateResolution' ->> 'action' = 'keep_both') AS keep_both
     FROM doc_embeddings de
     JOIN documents d ON d.version_id = de.version_id
     JOIN entries en ON en.id = de.entry_id
     WHERE de.version_id = $1 AND de.model = $2`,
    [job.version_id, engine.embedder.model],
  )
  const row = own.rows[0]
  if (row === undefined) {
    await retryOnDeadlock(() => commitFencedJob(engine.db, job, refresh))
    return
  }
  // Memory episodes are append-only evidence. Two conversations can be nearly
  // identical because a person revisits the same topic; that does not make the
  // later episode a replacement for the earlier one. Corrections and explicit
  // memory supersession belong to the memory write contract, never centroid
  // similarity. Knowledge documents retain heuristic update detection below.
  if (row.tier === "memory") {
    await retryOnDeadlock(() => commitFencedJob(engine.db, job, refresh))
    return
  }
  // Document attachments (`recall-scope.ts`) are not knowledge and never supersede each other: the same image pasted
  // into two drafts must stay in both.
  if (row.source_type === DOCUMENT_ATTACHMENT_SOURCE_TYPE || row.source_type === "agent_profile" || row.keep_both) {
    await retryOnDeadlock(() => commitFencedJob(engine.db, job, refresh))
    return
  }

  // Candidates come from the entry centroid index, the same port `entryVectorBranch` in `recall-candidates.ts` uses;
  // the database does the authoritative check. Without the port, skip instead of failing: the worst outcome is an extra
  // visible near-duplicate.
  const centroidIndex = engine.entryCentroidCandidateIndex
  if (centroidIndex === undefined) {
    log.warn("stage_relate.supersede_skipped", { reason: "dense_candidate_index_unavailable", entry_id: job.entry_id })
    await retryOnDeadlock(() => commitFencedJob(engine.db, job, refresh))
    return
  }
  let candidates: readonly EntryCentroidCandidate[]
  try {
    candidates = await centroidIndex.searchCentroids({
      modelId: engine.embedder.model,
      vector: VectorSchema.parse(JSON.parse(row.vec)),
      filter: supersedeScope(job.tenant, row),
      limit: SUPERSEDE_CANDIDATE_LIMIT,
    })
  } catch (error) {
    if (!(error instanceof PgDenseScopeTooLargeError)) throw error
    // A retry would meet the same limit, and the knowledge refresh does not depend on the candidates.
    log.warn("stage_relate.supersede_skipped", { reason: "dense_scope_too_large", entry_id: job.entry_id })
    await retryOnDeadlock(() => commitFencedJob(engine.db, job, async (tx) => {
      await refresh(tx)
      // A job marked as having left its own version reads as `skipped` in the version status (`cloud-api/write-status.ts`).
      await tx.query("UPDATE jobs SET moved_from_version_id = version_id WHERE id = $1", [job.id])
    }))
    return
  }
  const candidateEntries = candidates.filter((candidate) => candidate.entryId !== job.entry_id)
  if (candidateEntries.length === 0) {
    await retryOnDeadlock(() => commitFencedJob(engine.db, job, refresh))
    return
  }

  // Guards against false positives: only entries in the same collection can supersede each other, and the newer content
  // must carry at least half the substance of the older one, so a one-line summary cannot hide a document.
  //
  // Two similarity tiers: entries with the same document identity use $4; without an identity link the near-duplicate
  // tier $6 applies, plus the same source type, both texts at least $9 long, and names and texts that show an earlier
  // version ($12, decided below for exactly the version the row carries).
  //
  // The vector index only proposes candidates. The WHERE clause checks every condition authoritatively: tenant, not
  // deleted, not superseded, a writer that may change the older entry, same tier, same `memory_confirmed`, same
  // collection, created earlier, content length limit.
  //
  // Label lanes (`entries/label-lanes.ts`): when the tenant has keys with a metadata scope, supersession stays within
  // one lane. Without such keys the dimension list is empty and the statement is unchanged.
  const laneDimensions = await labelScopeDimensions(engine.db, job.tenant)
  const sameLane = laneDimensions.length === 0 ? "" : `
           AND ${labelLaneSql("en", "$13")} = (SELECT ${labelLaneSql("lane_source", "$13")} FROM entries lane_source WHERE lane_source.id = $3)`
  // Read before the locks are taken: the texts can be long, and a version's text never changes.
  const earlier = new Set((await earlierVersionsOf(engine.db, {
    tenant: job.tenant,
    newer: { entryId: job.entry_id, versionId: job.version_id },
    candidates: row.content_length < SUPERSEDE_NO_IDENTITY_MIN_CHARS ? [] : candidateEntries
      .filter((candidate) => candidate.score >= SUPERSEDE_SIM_NO_IDENTITY)
      .map((candidate) => ({ entryId: candidate.entryId, versionId: candidate.sourceVersionId })),
  })).map((candidate) => candidate.versionId))
  const lockOrder = [...new Set([job.entry_id, ...candidateEntries.map((candidate) => candidate.entryId), ...conflictEntryIds(conflicts)])].sort()
  await retryOnDeadlock(() => commitFencedJob(engine.db, job, async (tx) => {
    // Lock this entry and all candidates in ascending id order (the same lock the UPDATE takes) before the deletion
    // gate. Two near-duplicates in one batch are each other's candidates; taking the locks in different orders would
    // deadlock.
    await tx.query(
      `SELECT id FROM entries WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR NO KEY UPDATE`,
      [job.tenant, lockOrder],
    )
    // A deleted entry supersedes nothing (see `entryRetiredForProcessing`).
    if (await entryRetiredForProcessing(tx, job)) return
    await refresh(tx)
    const superseded = await tx.query<{ readonly id: string }>(
      `WITH qdrant_candidates AS (
         SELECT * FROM unnest($7::text[], $8::float8[], $10::text[], $12::boolean[]) AS t(entry_id, similarity, version_id, earlier_version)
       )
       -- The candidate conditions constrain the updated row itself, not a subquery under another alias: while the candidate is
       -- locked by a transaction that moves its Space, publishes a new version or deletes it, this statement waits and re-checks against the committed values (READ
       -- COMMITTED re-checks only the updated row and the joined rows it carries). If the version changed, the two joins below do not match,
       -- and the row is not updated; a changed Space, a delete or a supersession by another entry also miss. Better to miss a mark than to hide content wrongly.
       UPDATE entries en SET superseded_by = $1, updated_at = now()
         -- The score belongs to the centroid of the version in the index: if the candidate was rewritten and the index has not caught up,
         -- the score does not describe its current text, so it is not used.
         FROM qdrant_candidates qc, documents d
         WHERE qc.entry_id = en.id AND qc.version_id = en.current_version_id
           AND d.version_id = en.current_version_id
           AND en.tenant = $2 AND en.deleted = FALSE AND en.superseded_by IS NULL
           AND en.id <> $3
           AND en.source_type <> '${DOCUMENT_ATTACHMENT_SOURCE_TYPE}' AND en.source_type <> 'agent_profile'
           AND en.memory_kind IS NOT DISTINCT FROM (SELECT memory_kind FROM entries WHERE id = $3)
           AND en.memory_scope IS NOT DISTINCT FROM (SELECT memory_scope FROM entries WHERE id = $3)
           AND NOT EXISTS (SELECT 1 FROM versions v JOIN captures c ON c.id = v.capture_id
             WHERE v.id = en.current_version_id AND c.provenance -> 'duplicateResolution' ->> 'action' = 'keep_both')
           -- Superseding takes an entry out of retrieval, so an agent does it only to what it may change directly: its own
           -- entries, and those of others where it owns the Space or its write_mode is direct (proposalBoundary). Direct mode
           -- is not enough for a memory of someone else: replacing one is a correction (correctMemory), which is recorded and
           -- keeps the pin. People are not limited, and neither are delegated clients, which act for a person: the grant id in
           -- their owner_actor names no principal.
           AND NOT EXISTS (
             SELECT 1 FROM entries s
               JOIN principals agent ON agent.tenant = s.tenant AND agent.id = substr(s.owner_actor, length('agent:') + 1)
               JOIN collections space ON space.tenant = s.tenant AND space.id = s.collection_id
               LEFT JOIN space_acl acl ON acl.tenant = s.tenant AND acl.space_id = space.id AND acl.principal_id = agent.id
              WHERE s.id = $3 AND s.tenant = $2 AND s.owner_actor <> en.owner_actor
                AND space.owner_principal_id IS DISTINCT FROM agent.id
                AND (s.memory_kind IS NOT NULL OR acl.write_mode IS DISTINCT FROM 'direct'))
           -- The superseding entry must itself be live and not superseded: the deletion gate admits the "soft deleted,
           -- cleanup not yet run" window, and a superseded entry must not hide others behind itself.
           -- And **this version** must still be the current version of the superseding entry: when a new version is published after the old relate took its candidates
           -- (and the supersession decided by the previous version was released), a late commit of the old job must not hide content based on the old text;
           -- the relate of the new version decides again on the new text. The deletion gate locks this row, and a publish that switches versions waits at the gate.
           AND EXISTS (SELECT 1 FROM entries s
                        WHERE s.id = $3 AND s.tenant = $2 AND s.deleted = FALSE AND s.superseded_by IS NULL
                          AND s.current_version_id = $11)
           AND en.tier = (SELECT tier FROM entries WHERE id = $3)
           AND en.memory_confirmed = (SELECT memory_confirmed FROM entries WHERE id = $3)
           AND en.collection_id IS NOT DISTINCT FROM (SELECT collection_id FROM entries WHERE id = $3)${sameLane}
           AND en.created_at <= (SELECT created_at FROM entries WHERE id = $3)
           AND length(d.content) <= $5 * 2
           -- Identity veto: when both sides declare an identity and the identities differ, they are two different documents,
           -- however close their centroids. Two contracts from one template (two customers, two external_ids)
           -- or two web pages with different links would otherwise be judged a "new version" and hidden.
           AND NOT (en.external_id IS NOT NULL
             AND (SELECT external_id FROM entries WHERE id = $3) IS NOT NULL
             AND en.external_id <> (SELECT external_id FROM entries WHERE id = $3))
           AND NOT (en.canonical_url IS NOT NULL
             AND (SELECT canonical_url FROM entries WHERE id = $3) IS NOT NULL
             AND en.canonical_url <> (SELECT canonical_url FROM entries WHERE id = $3))
           AND (
             (
               (
                 (en.external_id IS NOT NULL
                   AND en.external_id = (SELECT external_id FROM entries WHERE id = $3))
                 OR (en.canonical_url IS NOT NULL
                   AND en.canonical_url = (SELECT canonical_url FROM entries WHERE id = $3))
               )
               AND qc.similarity >= $4
             )
             OR (
               qc.similarity >= $6 AND qc.earlier_version
               AND en.source_type = (SELECT source_type FROM entries WHERE id = $3)
               AND length(d.content) >= $9
               AND $5 >= $9
             )
           )
       RETURNING en.id`,
      [
        job.entry_id,
        job.tenant,
        job.entry_id,
        SUPERSEDE_SIM,
        row.content_length,
        SUPERSEDE_SIM_NO_IDENTITY,
        candidateEntries.map((candidate) => candidate.entryId),
        candidateEntries.map((candidate) => candidate.score),
        SUPERSEDE_NO_IDENTITY_MIN_CHARS,
        candidateEntries.map((candidate) => candidate.sourceVersionId),
        job.version_id,
        candidateEntries.map((candidate) => earlier.has(candidate.sourceVersionId)),
        ...(laneDimensions.length === 0 ? [] : [laneDimensions]),
      ],
    )
    // A superseded entry leaves the recallable set, so its projection points are removed in the same transaction.
    // Near-duplicates left in the external index would fill the dense candidate slots (see
    // `scheduleProjectionRemoval`).
    await scheduleProjectionRemoval(tx, engine, {
      tenant: job.tenant,
      entryIds: superseded.rows.map((entry) => entry.id),
    })
  }))
}

/**
 * Releases the supersessions an entry decided under its previous version, in the same transaction as the version
 * switch.
 *
 * Supersession is judged against the text of one version. The released entries become recallable again (their
 * projection is restored, see `scheduleProjectionRestore`) and the queued relate decides again for the new text. Only
 * entries directly superseded by this entry are released.
 */
export async function releaseSupersededBy(
  tx: Transaction,
  engine: Engine,
  input: {
    readonly tenant: string
    readonly entryId: string
    /**
     * Set on a version switch. A memory entry (`memory_exclude` is always true) is superseded by a user correction, not
     * by near-duplicate text, and releasing it would bring the old statement back. Undoing a correction leaves it
     * unset.
     */
    readonly keepMemoryCorrections?: boolean
  },
): Promise<void> {
  const correction = input.keepMemoryCorrections === true
    ? `AND NOT EXISTS (SELECT 1 FROM entries replacer
        WHERE replacer.tenant = $1 AND replacer.id = $2 AND replacer.memory_exclude AND replacer.memory_kind IS NOT NULL)`
    : ""
  const released = await tx.query<{ readonly id: string }>(
    `UPDATE entries SET superseded_by = NULL, updated_at = now()
      WHERE tenant = $1 AND superseded_by = $2 ${correction}
      RETURNING id`,
    [input.tenant, input.entryId],
  )
  await scheduleProjectionRestore(tx, engine, {
    tenant: input.tenant,
    entryIds: released.rows.map((row) => row.id),
  })
}
