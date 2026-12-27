import type { Queryable, Transaction } from "@mirabase/database"
import { z } from "zod"

import { AGENT_ROLE } from "../access/auth/index.js"
import { entrySpaceAccessPredicate, spaceOwnerExpression } from "../access/space-access.js"
import { isFactExtractorConfigured } from "../adapters/llm.js"
import { memoryConflictsEnabled } from "../developer-api/memory-conflicts-config.js"
import {
  concludeConflicts, conflictPrompt, MAX_COMPARED_CHARS, MAX_COMPARED_MEMORIES, type ComparedMemory, type PairConclusion,
} from "../dreaming/saved-memory-conflicts.js"
import { withEngineTenant, type Engine } from "../engine.js"
import { labelLaneSql, labelScopeDimensions } from "../entries/label-lanes.js"
import { ACCOUNT_MEMORY_SOURCE_TYPE } from "../entries/source-types.js"
import { isPostPublishRequestError } from "../jobs/failure-policy.js"
import { currentJobSignal } from "../jobs/job-signal.js"
import {
  currentPair, readConflictRows, recordPair, replaceMemoryEntry, REPLACED_BY_CHECK, statedVersionSql, type ConflictDoubt, type PairSide,
} from "../memory/conflict-relations.js"
import { storedConflictMode, type ConflictMode } from "../memory-model/extraction-settings.js"
import { log } from "../observability/logger.js"
import { isModelQuotaExceeded } from "../processing-contracts/quota-exceeded.js"
import { MEMORY_CONFLICT_SYSTEM_PROMPT } from "../prompts/memory-conflict.js"
import { PgDenseScopeTooLargeError } from "../search-projection/pg-candidate-index.js"
import { tenantDistillPaused } from "./distill-pause.js"
import type { JobRow } from "./job-row.js"
import { sideStageRetry } from "./side-stage-policy.js"
import { pauseForModelQuota, pauseWhenOutOfModelTokens } from "./stage-distill.js"

/**
 * Notices that a memory just saved changes, or repeats, one that was already there (`MIRABASE_MEMORY_CONFLICTS`, off by
 * default). Part of the relate job, so the save has long answered: the nearest memories by the vectors that exist, one
 * short model call for all of them (`dreaming/saved-memory-conflicts.ts`), then the result in the job's own commit.
 *
 * - Compared are written memories of the same Space and cell (`memory_scope`), and an account's memories among
 *   themselves; only what the writer may read, and within one label lane. Memories distilled from files and
 *   conversations are compared by Dreaming, not here.
 * - A Space says what happens: nothing (default), `propose`, or `replace`. `replace` acts only on a plain change between
 *   two memories of the same writer who may still change both directly, and only when every memory in the prompt is that
 *   writer's; anything else is noted for a person. Account memories are only ever noted.
 * - Nothing is decided on old facts: both texts, the permissions and the mode are read again under the entry locks.
 * - A model that is slow, wrong or missing never fails the job, nor does a vector index that is down. The check is tried
 *   again on the schedule of the side stages and then given up; while the tenant's model use is paused nothing is asked.
 */

const MODEL_DEADLINE_MS = 30_000

/** Failed runs of the job after which the comparison is given up. The job has one attempt more, for its other work. */
const CHECK_ATTEMPTS = 2

/** A text stated longer ago than this is published again (a new title, a restore), not saved: it is not compared. */
const JUST_SAVED = "7 days"

/** The newest memories of the cell that take part in the vector search. */
const MAX_SEARCHED = 2_000

const VectorSchema = z.array(z.number())

type Side = ComparedMemory & {
  readonly entryId: string
  readonly version: PairSide
  readonly writer: string | null
  readonly ownerActor: string
  readonly pinned: boolean
  /** The writer may change it directly now: the Space's owner, or an agent in direct mode for its own memory. */
  readonly managed: boolean
  readonly spaceId: string
  readonly mode: ConflictMode | undefined
}

type Written = { readonly kind: "space" | "account"; readonly side: Side; readonly principal: string }

export type JudgedConflicts = {
  readonly written: Written
  readonly pairs: readonly { readonly candidate: Side; readonly conclusion: PairConclusion }[]
  /** The prompt held a memory of someone else, also when its own pair came to nothing. */
  readonly otherWriters: boolean
}

type SideRow = {
  readonly id: string
  readonly entry_id: string
  readonly version_id: string | null
  readonly text: string
  readonly kind: string | null
  readonly stated_at: string
  readonly writer: string | null
  readonly owner_actor: string
  readonly pinned: boolean
  readonly managed: boolean
  readonly space_id: string
  readonly settings: unknown
}

function sideOf(row: SideRow): Side {
  return {
    id: row.id, text: row.text.trim(), kind: row.kind, statedAt: row.stated_at, entryId: row.entry_id,
    version: { id: row.id, versionId: row.version_id }, writer: row.writer, ownerActor: row.owner_actor,
    pinned: row.pinned, managed: row.managed, spaceId: row.space_id, mode: storedConflictMode(row.settings),
  }
}

const utcText = (instant: string): string => `to_char(${instant} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`

/** A written memory that is in effect: `e` its entry, `v` the current version, `d` the text. */
const LIVE_SPACE_MEMORY = `e.memory_kind IS NOT NULL AND e.tier = 'knowledge' AND e.deleted = FALSE AND e.superseded_by IS NULL
        AND v.status = 'published' AND length(d.content) <= ${String(MAX_COMPARED_CHARS)}`

const SPACE_MEMORY_FROM = `FROM entries e
       JOIN versions v ON v.id = e.current_version_id AND v.entry_id = e.id
       JOIN LATERAL (SELECT content FROM documents WHERE version_id = v.id ORDER BY created_at DESC LIMIT 1) d ON TRUE`

/**
 * The written memories among these entries that are in effect. The kind is the one the writer gave, if recorded. A
 * memory was stated when its text was written, or earlier when `occurred_at` says so; a date to come does not make it
 * later than what is saved after it.
 */
async function loadSpaceSides(db: Queryable, tenant: string, entryIds: readonly string[]): Promise<readonly Side[]> {
  const rows = await db.query<SideRow>(
    `SELECT e.id, e.id AS entry_id, stated.id AS version_id, d.content AS text,
            COALESCE((SELECT kind_cap.provenance ->> 'memoryFactKind' FROM versions kind_v
                        JOIN captures kind_cap ON kind_cap.version_id = kind_v.id AND kind_cap.provenance ? 'memoryFactKind'
                       WHERE kind_v.entry_id = e.id ORDER BY kind_v.created_at, kind_v.id LIMIT 1), e.memory_kind) AS kind,
            ${utcText("LEAST(e.occurred_at, stated.created_at)")} AS stated_at,
            stated.principal_id AS writer, e.owner_actor, e.memory_pinned AS pinned, e.collection_id AS space_id,
            space.extraction_settings AS settings,
            COALESCE(${spaceOwnerExpression("space")} = stated.principal_id, FALSE)
              OR (e.owner_actor = 'agent:' || stated.principal_id AND EXISTS (
                    SELECT 1 FROM space_acl acl WHERE acl.tenant = e.tenant AND acl.space_id = e.collection_id
                       AND acl.principal_id = stated.principal_id AND acl.write_mode = 'direct')) AS managed
       ${SPACE_MEMORY_FROM}
       JOIN versions stated ON stated.id = ${statedVersionSql("e")}
       JOIN collections space ON space.id = e.collection_id AND space.tenant = e.tenant
      WHERE e.tenant = $1 AND e.id = ANY($2::text[]) AND ${LIVE_SPACE_MEMORY}`,
    [tenant, [...entryIds]],
  )
  return rows.rows.map(sideOf)
}

/** The account's memories in effect, by the entry each was saved with. Sensitive ones are not compared. */
const ACCOUNT_MEMORY_FROM = `FROM account_memory_items m
       JOIN entries e ON e.id = m.entry_id AND e.tenant = m.tenant AND e.deleted = FALSE
       JOIN facts f ON f.id = m.fact_id AND f.tenant = m.tenant
      WHERE m.tenant = $1 AND m.status = 'active' AND m.superseded_by IS NULL AND m.sensitive = FALSE
        AND (m.valid_to IS NULL OR m.valid_to > now()) AND length(f.statement) <= ${String(MAX_COMPARED_CHARS)}`

async function loadAccountSides(db: Queryable, tenant: string, entryIds: readonly string[]): Promise<readonly Side[]> {
  const rows = await db.query<SideRow>(
    `SELECT m.id, m.entry_id, NULL::text AS version_id, f.statement AS text, m.kind, ${utcText("m.valid_from")} AS stated_at,
            m.principal_id AS writer, e.owner_actor, FALSE AS pinned, FALSE AS managed, e.collection_id AS space_id, NULL::jsonb AS settings
       ${ACCOUNT_MEMORY_FROM} AND m.entry_id = ANY($2::text[])`,
    [tenant, [...entryIds]],
  )
  return rows.rows.map(sideOf)
}

const loadSides = (db: Queryable, tenant: string, kind: Written["kind"], entryIds: readonly string[]): Promise<readonly Side[]> =>
  kind === "space" ? loadSpaceSides(db, tenant, entryIds) : loadAccountSides(db, tenant, entryIds)

/** The memory this job published, when it was just saved, its writer is known and its Space asks for the comparison. */
async function loadWritten(db: Queryable, job: JobRow): Promise<Written | undefined> {
  const entry = (await db.query<{ readonly source_type: string }>(
    `SELECT e.source_type FROM entries e JOIN versions v ON v.id = ${statedVersionSql("e")}
      WHERE e.tenant = $1 AND e.id = $2 AND e.current_version_id = $3 AND e.deleted = FALSE
        AND (e.memory_kind IS NOT NULL OR e.source_type = '${ACCOUNT_MEMORY_SOURCE_TYPE}')
        AND v.created_at > now() - interval '${JUST_SAVED}'`,
    [job.tenant, job.entry_id, job.version_id],
  )).rows[0]
  if (entry === undefined) return undefined
  const kind = entry.source_type === ACCOUNT_MEMORY_SOURCE_TYPE ? "account" : "space"
  const side = (await loadSides(db, job.tenant, kind, [job.entry_id]))[0]
  if (side === undefined || side.writer === null || side.text === "") return undefined
  if (kind === "space" && side.mode === undefined) return undefined
  return { kind, side, principal: side.writer }
}

type Eligible = { readonly entry_id: string; readonly id: string; readonly space_id: string }

/** What the memory may be compared with: the same cell and lane, and readable to its writer now. */
async function eligibleSides(db: Queryable, tenant: string, written: Written): Promise<readonly Eligible[]> {
  const { side, principal } = written
  if (written.kind === "account") {
    return (await db.query<Eligible>(
      `SELECT m.entry_id, m.id, e.collection_id AS space_id
         ${ACCOUNT_MEMORY_FROM} AND m.principal_id = $2 AND m.id <> $3
        ORDER BY m.created_at DESC, m.id LIMIT ${String(MAX_SEARCHED)}`,
      [tenant, principal, side.id],
    )).rows
  }
  const agent = (await db.query<{ readonly agent: boolean }>(
    "SELECT $3 = ANY(roles) AS agent FROM principals WHERE tenant = $1 AND id = $2", [tenant, principal, AGENT_ROLE],
  )).rows[0]?.agent === true
  const lanes = await labelScopeDimensions(db as Parameters<typeof labelScopeDimensions>[0], tenant)
  const readable = entrySpaceAccessPredicate("e", "$4", { base: "acl", readRoots: { ownAgentMemory: agent } })
  return (await db.query<Eligible>(
    `SELECT e.id AS entry_id, e.id, e.collection_id AS space_id
       ${SPACE_MEMORY_FROM}
       JOIN entries own ON own.id = $2 AND own.tenant = e.tenant AND own.collection_id = e.collection_id
        AND own.memory_scope IS NOT DISTINCT FROM e.memory_scope
      WHERE e.tenant = $1 AND e.collection_id = $3 AND e.id <> $2 AND ${LIVE_SPACE_MEMORY} AND ${readable}
        ${lanes.length === 0 ? "" : `AND ${labelLaneSql("e", "$5")} = ${labelLaneSql("own", "$5")}`}
      ORDER BY e.created_at DESC, e.id LIMIT ${String(MAX_SEARCHED)}`,
    [tenant, side.entryId, side.spaceId, principal, ...(lanes.length === 0 ? [] : [lanes])],
  )).rows
}

/** The nearest of them, without pairs that already have an open proposal or a person's word on these two texts. */
async function nearestSides(engine: Engine, job: JobRow, written: Written): Promise<readonly Side[]> {
  const index = engine.entryCentroidCandidateIndex
  if (index === undefined) return []
  const eligible = await eligibleSides(engine.db, job.tenant, written)
  if (eligible.length === 0) return []
  const self = written.side.version
  const rows = await readConflictRows(engine.db, job.tenant, [self.id])
  const paired = new Set(rows.flatMap((row) => [row.newerId, row.olderId]))
  const decided = new Set((await loadSides(engine.db, job.tenant, written.kind, eligible.filter((other) => paired.has(other.id)).map((other) => other.entry_id)))
    .filter(({ version }) => rows.some((row) => (row.newerId === self.id ? row.olderId === version.id && currentPair(row, self, version)
      : row.newerId === version.id && currentPair(row, version, self))))
    .map((side) => side.entryId))
  const open = eligible.filter((other) => !decided.has(other.entry_id))
  const vector = (await engine.db.query<{ readonly vec: string }>(
    "SELECT array_to_json(vec_f32)::text AS vec FROM doc_embeddings WHERE version_id = $1 AND model = $2 AND vec_f32 IS NOT NULL",
    [job.version_id, engine.embedder.model],
  )).rows[0]?.vec
  if (vector === undefined || open.length === 0) return []
  const allowed = new Set(open.map((other) => other.entry_id))
  const found = (await index.searchCentroids({
    modelId: engine.embedder.model, vector: VectorSchema.parse(JSON.parse(vector)), limit: MAX_COMPARED_MEMORIES,
    filter: {
      tenant: job.tenant, tiers: [written.kind === "space" ? "knowledge" : "memory"], entryIds: [...allowed],
      libraries: { ids: [...new Set(open.map((other) => other.space_id))], includeUncollected: false },
    },
  })).map((candidate) => candidate.entryId).filter((id) => allowed.has(id))
  const sides = new Map((await loadSides(engine.db, job.tenant, written.kind, found)).map((side) => [side.entryId, side]))
  return [...new Set(found)].flatMap((id) => sides.get(id) ?? [])
}

type Answer = { readonly kind: "reply"; readonly text: string } | { readonly kind: "failed"; readonly reason: string } | { readonly kind: "paused" }

async function ask(scoped: Engine, job: JobRow, prompt: string): Promise<Answer> {
  const jobSignal = currentJobSignal()
  const deadline = AbortSignal.timeout(MODEL_DEADLINE_MS)
  try {
    const reply = await scoped.distiller.extractFacts(
      prompt, jobSignal === undefined ? deadline : AbortSignal.any([jobSignal, deadline]), MEMORY_CONFLICT_SYSTEM_PROMPT,
    )
    if (reply.kind === "generated") return { kind: "reply", text: reply.json }
    return reply.kind === "failed" ? { kind: "failed", reason: reply.reason } : { kind: "paused" }
  } catch (error) {
    // Cancelled, or the lease is gone: the worker's business, not a model failure.
    if (jobSignal?.aborted === true) throw error
    if (isModelQuotaExceeded(error)) {
      await pauseForModelQuota(scoped, job.tenant, error)
      return { kind: "paused" }
    }
    return { kind: "failed", reason: deadline.aborted ? "deadline exceeded" : "call failed" }
  }
}

/**
 * Tries again on the schedule of the side stages; after the last run for the check, leaves the pair uncompared. So does
 * at once a provider that refuses the text itself: asking again changes nothing, and the job would end as failed.
 */
function giveUp(job: JobRow, reason: "search_failed" | "model_failed", detail: string): undefined {
  const retry = sideStageRetry(`memory conflict check: ${reason}: ${detail}`, job.attempts)
  if (job.attempts < CHECK_ATTEMPTS && !isPostPublishRequestError("relate", retry)) throw retry
  log.warn("memory_conflicts.skipped", { reason, entry_id: job.entry_id })
  return undefined
}

/**
 * Everything before the commit: what to compare, the model call and the conclusions. undefined when there is nothing to
 * write. Throws only a retry (`sideStageRetry`) or what would fail the relate job anyway.
 */
export async function judgeMemoryConflicts(engine: Engine, job: JobRow): Promise<JudgedConflicts | undefined> {
  if (!memoryConflictsEnabled(engine.env) || !isFactExtractorConfigured(engine.distiller) || engine.distiller.standIn === true) return undefined
  const scoped = withEngineTenant(engine, job.tenant)
  const written = await loadWritten(scoped.db, job)
  if (written === undefined) return undefined
  let candidates: readonly Side[]
  try {
    candidates = await nearestSides(scoped, job, written)
  } catch (error) {
    if (error instanceof PgDenseScopeTooLargeError) {
      log.warn("memory_conflicts.skipped", { reason: "dense_scope_too_large", entry_id: job.entry_id })
      return undefined
    }
    if (currentJobSignal()?.aborted === true) throw error
    return giveUp(job, "search_failed", error instanceof Error ? error.name : "unknown error")
  }
  if (candidates.length === 0) return undefined
  const answer: Answer = await tenantDistillPaused(scoped.db, job.tenant) || await pauseWhenOutOfModelTokens(engine, scoped, job.tenant)
    ? { kind: "paused" }
    : await ask(scoped, job, conflictPrompt(written.side, candidates))
  if (answer.kind === "paused") {
    log.info("memory_conflicts.skipped", { reason: "model_paused", entry_id: job.entry_id })
    return undefined
  }
  const conclusions = answer.kind === "reply" ? concludeConflicts(answer.text, written.side, candidates) : undefined
  if (conclusions === undefined) {
    return giveUp(job, "model_failed", answer.kind === "failed" ? answer.reason : "unusable reply")
  }
  const pairs = candidates.flatMap((candidate, index) => {
    const conclusion = conclusions[index]
    return conclusion === undefined || conclusion.kind === "none" ? [] : [{ candidate, conclusion }]
  })
  const otherWriters = candidates.some((candidate) => !sameWriter(written.side, candidate))
  return pairs.length === 0 ? undefined : { written, pairs, otherWriters }
}

/** The entries the commit locks, for a caller that takes its own entry locks in one order. */
export function conflictEntryIds(judged: JudgedConflicts | undefined): readonly string[] {
  if (judged === undefined || judged.written.kind === "account") return []
  return [judged.written.side.entryId, ...judged.pairs.map((pair) => pair.candidate.entryId)]
}

function unchanged(before: Side, now: Side | undefined): now is Side {
  return now !== undefined && now.version.id === before.version.id && now.version.versionId === before.version.versionId
    && now.text === before.text && now.statedAt === before.statedAt && now.kind === before.kind
}

function sameWriter(one: Side, other: Side): boolean {
  return one.writer !== null && one.writer === other.writer && one.ownerActor === other.ownerActor
}

/** What speaks against replacing without a person; undefined when nothing does. */
function doubtAboutRights(newer: Side, older: Side): ConflictDoubt | undefined {
  if (!sameWriter(newer, older)) return "other_writer"
  if (older.pinned) return "pinned"
  return newer.mode === "replace" && older.mode === "replace" && newer.managed && older.managed ? undefined : "proposals_only"
}

/** Writes the conclusions in the job's commit. Run inside `retryOnDeadlock`, before anything else locks an entry. */
export async function applyMemoryConflicts(tx: Transaction, engine: Engine, job: JobRow, judged: JudgedConflicts | undefined): Promise<void> {
  if (judged === undefined) return
  const { written } = judged
  const entryIds = [written.side.entryId, ...judged.pairs.map((pair) => pair.candidate.entryId)].sort()
  // An account memory is forgotten by its item, a written one by its entry; either waits for this commit or is seen here.
  await tx.query(
    written.kind === "space"
      ? "SELECT id FROM entries WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR NO KEY UPDATE"
      : "SELECT id FROM account_memory_items WHERE tenant = $1 AND entry_id = ANY($2::text[]) ORDER BY id FOR NO KEY UPDATE",
    [job.tenant, entryIds],
  )
  const now = new Map((await loadSides(tx, job.tenant, written.kind, entryIds)).map((side) => [side.entryId, side]))
  const own = now.get(written.side.entryId)
  if (!unchanged(written.side, own) || (written.kind === "space" && own.mode === undefined)) return
  const allowed = new Set((await eligibleSides(tx, job.tenant, { ...written, side: own })).map((other) => other.entry_id))
  const decided = await readConflictRows(tx, job.tenant, [own.id])
  const counts = { replaced: 0, proposed: 0 }
  // The memory first takes the place of earlier ones, then a later one may take its place.
  const ordered = [...judged.pairs].sort((one, other) =>
    Number(one.candidate.statedAt > own.statedAt) - Number(other.candidate.statedAt > own.statedAt))
  let superseded = false
  for (const { candidate, conclusion } of ordered) {
    const other = now.get(candidate.entryId)
    if (superseded || conclusion.kind === "none" || !unchanged(candidate, other) || !allowed.has(other.entryId)) continue
    const [newer, older] = other.statedAt > own.statedAt ? [other, own] : [own, other]
    // The other memory's own job, or a person, got here first.
    if (decided.some((row) => (row.newerId === other.id || row.olderId === other.id)
      && currentPair(row, row.newerId === own.id ? own.version : other.version, row.newerId === own.id ? other.version : own.version))) continue
    // One reply answers for all pairs, so each text in the prompt has a part in every answer: with someone else's among
    // them, a person decides.
    const doubt = conclusion.kind === "changes"
      ? conclusion.doubt ?? doubtAboutRights(newer, older) ?? (judged.otherWriters ? "uncertain" : undefined)
      : undefined
    if (conclusion.kind === "changes" && doubt === undefined) {
      if (await replaceMemoryEntry(tx, engine, { tenant: job.tenant, newerId: newer.id, olderId: older.id, reason: REPLACED_BY_CHECK })) counts.replaced += 1
      superseded = older === own
      continue
    }
    await recordPair(tx, job.tenant, {
      newer: newer.version, older: older.version, relation: conclusion.kind === "changes" ? "may_update" : "may_repeat",
      ...(doubt === undefined ? {} : { code: doubt }),
    })
    counts.proposed += 1
  }
  log.info("memory_conflicts.finished", { entry_id: job.entry_id, ...counts })
}
