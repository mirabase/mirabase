import type { Transaction } from "@mirabase/database"

import type { AuthContext } from "../access/auth/index.js"
import { entryVisibility } from "../entries/entry-store.js"
import { isPendingVersionStatus } from "../fresh-text/buffer.js"
import { hashParts } from "../processing/lineage-hash.js"
import { knowledgeStateOf } from "./resources/developer-entry.js"

/**
 * Conversation batches are deduplicated at ingest: a batch identical to
 * one already stored in the Space returns the stored Entry instead of a second one. Before, each call made an Entry,
 * the same batch sent five times at once (a client retrying with fresh `Idempotency-Key`s) made five, and the only step
 * that folded them together (`stage-relate.ts`, after processing) raced; each copy then carried the same distilled
 * memories.
 *
 * Identical means everything that decides what is stored, not just the words: `session_id`, the rendered messages,
 * the earliest message time (`occurred_at`, to the millisecond; the rendered text keeps only minutes), the title, the
 * Entry's labels as written (caller metadata, the `session_id` label and a scoped key's stamp), `memory_exclude`,
 * `memory_instructions`, `memory_output_language`, each attachment's bytes, name, type and place, and who wrote it:
 * the writer (principal, key, MCP or REST) and what that decides, the review of its memories (`confirmed` or
 * `candidate`), whether a forget request in it applies or is only reported, and the review of its attachments. Two
 * batches that would be stored, distilled or governed differently are never merged; that is also what keeps label lanes
 * (`entries/label-lanes.ts`) apart, and what keeps a later writer from taking on an earlier writer's authority.
 * `Idempotency-Key` is not part of it and still replays first.
 *
 * The digest records how the batch was first written, so the stored Entry must also still be that batch now: its
 * current version carries the digest (a rename or revert writes a version that copies it, and the title check catches
 * the rename), its title, labels and `memory_exclude` are still the ones sent (`PATCH /v2/entries/{id}` changes them in
 * place), and it is not superseded (`stage-relate.ts`), which would hide it from retrieval.
 *
 * The digest is written on the batch's capture (`provenance.ingestFingerprint`, with `ingestAttachments`, the receipts of
 * its attachment Entries) in the write transaction. Batches stored before this change carry none and are not matched.
 *
 * Race: the lookup runs after `openEntryWrite`, which holds the Space row `FOR UPDATE` until commit, so of several
 * identical batches in flight exactly one creates the Entry and the others see it committed (READ COMMITTED). The same
 * reasoning as `POST /v2/memories` (`memory-commands.ts`, `existingEntryMemory`).
 *
 * Only an Entry the caller can read now is returned (`entryVisibility`: Space access, read roots, a key's Space bound and
 * metadata scope, agent-private memory), live, not in the trash and not superseded, with every attachment still live
 * and readable.
 * Otherwise the batch is stored as a new Entry, as before: a dedupe never hands out an id the caller could not read.
 */

const FINGERPRINT_VERSION = "ingest-conversation/1"

export type ConversationFingerprintInput = {
  readonly sessionId: string
  /** The batch's `occurred_at` (earliest message time), as stored. */
  readonly occurredAt?: string
  /** SHA-256 of the rendered batch, after redaction: the capture's `sha256`. */
  readonly contentSha256: string
  readonly title: string
  /** The labels the Entry is stamped with. */
  readonly labels: readonly string[]
  readonly memoryExclude: boolean
  readonly memoryInstructions?: string
  readonly memoryOutputLanguage?: string
  readonly attachments: readonly {
    readonly kind: string
    readonly sha256: string
    readonly filename: string
    readonly mediaType: string
    readonly messageIndex: number
    readonly partIndex: number
  }[]
}

export function conversationFingerprint(input: ConversationFingerprintInput): string {
  return hashParts([FINGERPRINT_VERSION, JSON.stringify({
    session_id: input.sessionId,
    occurred_at: input.occurredAt ?? null,
    content_sha256: input.contentSha256,
    title: input.title,
    labels: [...new Set(input.labels)].sort(),
    memory_exclude: input.memoryExclude,
    memory_instructions: input.memoryInstructions ?? null,
    memory_output_language: input.memoryOutputLanguage ?? null,
    attachments: input.attachments.map((attachment) => [
      attachment.kind, attachment.sha256, attachment.filename, attachment.mediaType, attachment.messageIndex, attachment.partIndex,
    ]),
  })])
}

/** What the writer decides about a batch; known only inside the write transaction. */
export type ConversationAuthority = {
  readonly review: string
  readonly directives: string
  readonly writer: { readonly principal_id?: string; readonly key_id?: string; readonly via: string }
  /** The review of the batch's attachments (document memory), when it has any. */
  readonly attachmentReview?: string
}

/** The batch's digest with who wrote it: the value recorded on the capture and looked up. */
export function conversationFingerprintFor(base: string, authority: ConversationAuthority): string {
  return hashParts([base, JSON.stringify({
    review: authority.review,
    directives: authority.directives,
    writer: [authority.writer.principal_id ?? null, authority.writer.key_id ?? null, authority.writer.via],
    attachment_review: authority.attachmentReview ?? null,
  })])
}

export type StoredAttachmentReceipt = {
  readonly entry_id: string
  readonly version_id: string
  readonly job_id: string
  readonly kind: "image" | "file"
  readonly message_index: number
  readonly part_index: number
  readonly filename: string
  readonly media_type: string
  readonly size_bytes: number
}

/** Records the batch's digest, and the receipts of its attachments, on the capture of the version just written. */
export async function recordConversationFingerprint(tx: Transaction, input: {
  readonly versionId: string
  readonly fingerprint: string
  readonly attachments: readonly StoredAttachmentReceipt[]
}): Promise<void> {
  const stamp = {
    ingestFingerprint: input.fingerprint,
    ...(input.attachments.length === 0 ? {} : { ingestAttachments: input.attachments }),
  }
  await tx.query(
    `UPDATE captures SET provenance = COALESCE(provenance, '{}'::jsonb) || $2::jsonb WHERE version_id = $1`,
    [input.versionId, JSON.stringify(stamp)],
  )
}

export type StoredConversation = {
  readonly entryId: string
  readonly versionId: string
  readonly jobId: string
  readonly knowledgeState: "readable" | "searchable" | "indexed" | "failed"
  readonly memoryExclude: boolean
  readonly conversationReview: "candidate" | "confirmed" | undefined
  readonly attachments: readonly StoredAttachmentReceipt[]
}

type CandidateRow = {
  readonly id: string
  readonly version_id: string
  readonly memory_exclude: boolean
  readonly status: string | null
  readonly review: string | null
  readonly fresh: boolean
  readonly attachments: unknown
  readonly job_id: string | null
}

/** How many identical Entries (older duplicates, some unreadable) are looked at before giving up. */
const CANDIDATE_LIMIT = 8

/**
 * The stored batch this one duplicates, or undefined. Call it with the Space write lock held (after `openEntryWrite`).
 * `inputHash` and `externalId` only narrow the scan to the indexed `(tenant, input_hash)`; the fingerprint on the
 * current version decides, with the Entry's current title, labels and `memory_exclude`.
 */
export async function findStoredConversation(tx: Transaction, auth: AuthContext, input: {
  readonly spaceId: string
  readonly inputHash: string
  readonly externalId: string
  readonly fingerprint: string
  readonly title: string
  readonly labels: readonly string[]
  readonly memoryExclude: boolean
}): Promise<StoredConversation | undefined> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const space = params.push(input.spaceId)
  const hash = params.push(input.inputHash)
  const external = params.push(input.externalId)
  const fingerprint = params.push(input.fingerprint)
  const title = params.push(input.title)
  const labels = params.push([...new Set(input.labels)])
  const exclude = params.push(input.memoryExclude)
  const candidates = await tx.query<CandidateRow>(
    `SELECT e.id, e.latest_version_id AS version_id, e.memory_exclude, v.status,
            cap.provenance ->> 'conversationReview' AS review,
            EXISTS (SELECT 1 FROM entry_fresh_text AS fresh
                     WHERE fresh.entry_id = e.id AND fresh.version_id = e.latest_version_id) AS fresh,
            cap.provenance -> 'ingestAttachments' AS attachments,
            (SELECT j.id FROM jobs AS j
              WHERE j.tenant = e.tenant AND j.entry_id = e.id AND j.stage = 'parse'
              ORDER BY (j.version_id = e.latest_version_id) DESC, j.created_at DESC, j.id DESC LIMIT 1) AS job_id
       ${scope.from}
      WHERE ${[
        ...scope.where,
        "e.deleted = FALSE",
        "e.superseded_by IS NULL",
        `cap.provenance ->> 'ingestFingerprint' = $${String(fingerprint)}`,
        `COALESCE(cap.provenance ->> 'title', '') = $${String(title)}`,
        `e.labels @> $${String(labels)}::text[] AND e.labels <@ $${String(labels)}::text[]`,
        `e.memory_exclude = $${String(exclude)}`,
        `e.collection_id = $${String(space)}`,
        `e.input_hash = $${String(hash)}`,
        `e.external_id = $${String(external)}`,
        "e.source_type = 'agent-conversation'",
      ].join(" AND ")}
      ORDER BY e.created_at, e.id
      LIMIT ${String(CANDIDATE_LIMIT)}`,
    params,
  )
  for (const row of candidates.rows) {
    // Every live Entry has the parse job its first version queued; one without is not handed out.
    if (row.job_id === null) continue
    const attachments = storedAttachments(row.attachments)
    if (attachments === undefined) continue
    if (attachments.length > 0 && !await attachmentsReadable(tx, auth, attachments.map((attachment) => attachment.entry_id))) continue
    const review = row.review === "candidate" || row.review === "confirmed" ? row.review : undefined
    return {
      entryId: row.id,
      versionId: row.version_id,
      jobId: row.job_id,
      knowledgeState: row.fresh && isPendingVersionStatus(row.status) ? "searchable" : knowledgeStateOf(row.status ?? ""),
      memoryExclude: row.memory_exclude,
      conversationReview: review,
      attachments,
    }
  }
  return undefined
}

/** The stored receipts, or undefined when they are not in the shape this module writes. */
function storedAttachments(value: unknown): StoredAttachmentReceipt[] | undefined {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const receipts: StoredAttachmentReceipt[] = []
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) return undefined
    const record = item as Record<string, unknown>
    const text = (key: string): string | undefined => typeof record[key] === "string" ? record[key] : undefined
    const count = (key: string): number | undefined => Number.isInteger(record[key]) && (record[key] as number) >= 0 ? record[key] as number : undefined
    const entryId = text("entry_id"), versionId = text("version_id"), jobId = text("job_id"), filename = text("filename"), mediaType = text("media_type")
    const messageIndex = count("message_index"), partIndex = count("part_index"), size = count("size_bytes")
    const kind = record["kind"]
    if (entryId === undefined || versionId === undefined || jobId === undefined || filename === undefined || mediaType === undefined
      || messageIndex === undefined || partIndex === undefined || size === undefined || (kind !== "image" && kind !== "file")) return undefined
    receipts.push({
      entry_id: entryId, version_id: versionId, job_id: jobId, kind, message_index: messageIndex, part_index: partIndex,
      filename, media_type: mediaType, size_bytes: size,
    })
  }
  return receipts
}

/** Every attachment Entry is live and readable by the caller: otherwise the stored batch is not intact. */
async function attachmentsReadable(tx: Transaction, auth: AuthContext, entryIds: readonly string[]): Promise<boolean> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const ids = params.push([...new Set(entryIds)])
  const found = await tx.query<{ readonly count: string }>(
    `SELECT count(*)::text AS count ${scope.from}
      WHERE ${[...scope.where, "e.deleted = FALSE", `e.id = ANY($${String(ids)}::text[])`].join(" AND ")}`,
    params,
  )
  return Number(found.rows[0]?.count ?? 0) === new Set(entryIds).size
}
