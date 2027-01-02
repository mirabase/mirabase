import { createHash } from "node:crypto"

import type { Queryable } from "@mirabase/database"
import { SOURCE_QUOTE_WHITESPACE } from "@mirabase/evidence"

import { FRESH_TEXT_MAX_BYTES } from "../fresh-text/buffer.js"
import type { MemoryFactInput } from "../memory-model/facts.js"
import { recordForgottenAtUserRequest } from "../change-feed/feed.js"

import { deleteUnreferencedObservations, observationIdSql, PROVENANCE_OBSERVATIONS_MARK } from "./observations.js"

/**
 * The one relation from a memory to the source text that supports it (`memory_provenance`, migration 0137).
 *
 * Every writer of a memory writes rows here and every lifecycle event of a source entry is a set operation on the rows
 * of that entry:
 *
 * | event                                   | rows of the entry                                   |
 * |-----------------------------------------|-----------------------------------------------------|
 * | a memory is written                     | upserted `live` from its sources (`syncFactProvenance`) |
 * | a new version is published              | quote found in the new text: `live` at the new version; not found: `stale` (`reanchorEntryProvenance`) |
 * | the next distillation lands             | rows of memories it no longer yields: `retired`; the rest are written `live` again |
 * | the entry goes to the trash             | `trashed` (`trashEntryProvenance`)                  |
 * | the entry is restored                   | re-anchored like a publish, no model call           |
 * | the entry is purged                     | deleted (`dropEntryProvenance`)                     |
 * | a memory is merged into another         | the kept memory gets `merge` rows naming the merged one (`inheritMergedProvenance`) |
 *
 * A memory is supported while it has a `live` or `stale` row. This table decides.
 *
 * Where the quote is (core migration `x6-lineage`, architecture review 2026-12-11 X6): the quote text lives in
 * `observations` (one row per tenant, entry and quote hash), and a row names it (`observation_id`), the document its
 * byte range is in (`document_hash`, the content hash of that document's lineage artifact) and how the range was found
 * (`span_method`: `window` inside the distillation window the quote came from, `first_match` for a unique match in
 * the document, NULL for a missing or ambiguous location). `facts.sources` still carries the quote as well, as a compatibility copy (phase C stops
 * that). Rows written before the migration, or by an older engine during a rolling upgrade, have NULL there and read as
 * before: the latest document of the version, the quote from `facts.sources`; `provenance-reconcile` fills them in.
 *
 * Every function takes the handle of the caller's transaction, bound to the tenant of the rows.
 */

export type ProvenanceState = "live" | "stale" | "trashed" | "retired"

/**
 * Kinds of memory that can have provenance rows. `fact` and `account` are written today. The others are reserved names
 * for memory objects that do not exist yet (an event with its time, the current value and history of an attribute, a
 * standing rule, a profile, a rolling summary): the column accepts them, nothing writes or reads them.
 */
export const MEMORY_KINDS = ["fact", "account", "event", "attribute", "rule", "profile", "summary"] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]

/**
 * Vocabulary of `memory_provenance.reason`: why a row is in its state. The system writes the first group. The last two
 * are withdrawals it does not decide itself: `user_request` (the user asked to forget this: in a conversation, written
 * by `consolidation/directive-retirement.ts` and undone only by `POST /v2/forget-requests/{id}/undo`; or through the
 * API, written by `cloud-api/memory-forgetting.ts` and undone only by `POST /v2/memories/{id}/restore`) and `policy` (a
 * disclosure or retention policy withdrew it; nothing writes it yet). Automatic rules must treat them as final and
 * never restore such a row.
 */
export const PROVENANCE_REASONS = [
  "written", "distilled", "reanchored", "restored", "backfill", "merged",
  "version_switched", "entry_trashed", "tombstoned", "redistilled", "restated", "closed", "retired", "not_distillable",
  "memory_excluded", "space_moved", "superseded_version",
  "user_request", "policy",
] as const
export type ProvenanceReason = (typeof PROVENANCE_REASONS)[number]

/**
 * Typed links between two memories (`memory_relations`): `updates` (the memory replaces the related one), `extends`
 * (adds detail to it), `derives` (was inferred from it), `forgets` (a user directive retired the related memory at the
 * user's request; `consolidation/directive-retirement.ts`). `updates` is written when a dreaming approval lets one fact
 * supersede another, `forgets` when a directive takes effect; `extends` and `derives` are defined for the writers to
 * come. `forgotten` is not a link between two statements: it records a forget made through the API
 * (`DELETE /v2/memories/{id}`, `cloud-api/memory-forgetting.ts`). The `memory_id` names the forget (`forgetHolderId` of
 * the memory the caller named; the table does not link a memory to itself), each memory it hid (the named one, copies
 * of the sentence, the wordings it replaced; for a memory written as an Entry, the entries and facts it superseded) is
 * a `related_memory_id`, and `created_at` is when it was forgotten.
 */
export const MEMORY_RELATIONS = ["updates", "extends", "derives", "forgets", "forgotten"] as const
export type MemoryRelation = (typeof MEMORY_RELATIONS)[number]

export function quoteHash(quote: string): string {
  return createHash("sha256").update(quote, "utf8").digest("hex")
}

/** Hash of a source without a quote. */
export const EMPTY_QUOTE_HASH = quoteHash("")

const SOURCES = (alias: string): string =>
  `CASE WHEN jsonb_typeof(${alias}.sources) = 'array' THEN ${alias}.sources ELSE '[]'::jsonb END`

const QUOTE_HASH = (quote: string): string => `encode(sha256(convert_to(${quote}, 'UTF8')), 'hex')`

/**
 * The (entry, quote) pairs these facts cite. A distilled fact (`distill:<entry>:<id>`) that cites nothing in its own
 * entry still belongs to it, so it gets that entry with the empty quote. Parameters: `$1` tenant, `$2` fact ids.
 */
const CITED_CTE = `
  picked AS MATERIALIZED (
    SELECT f.tenant, f.id, ${SOURCES("f")} AS sources
      FROM facts f
     WHERE f.tenant = $1 AND f.id = ANY($2::text[])
  ), cited AS (
    SELECT p.tenant, p.id, COALESCE(s.item->>'rawEventId', s.item->>'entry_id') AS entry_id, COALESCE(s.item->>'quote', '') AS quote
      FROM picked p
      CROSS JOIN LATERAL jsonb_array_elements(p.sources) AS s (item)
     WHERE jsonb_typeof(s.item) = 'object'
    UNION
    SELECT p.tenant, p.id, split_part(p.id, ':', 2), ''
      FROM picked p
     WHERE left(p.id, 8) = 'distill:'
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(p.sources) AS own (item)
          WHERE jsonb_typeof(own.item) = 'object'
            AND COALESCE(own.item->>'rawEventId', own.item->>'entry_id') = split_part(p.id, ':', 2))
  )`

// Review and restore must preserve both a located quote and a displaced one. Otherwise the upsert can move the
// citation to another copy, or the anchoring pass can relabel its range as a first match.
const SOURCE_WINDOW = "p.origin = 'source' AND p.state <> 'retired' AND p.span_method IS NOT DISTINCT FROM 'window'"

/**
 * Writes the rows of these facts from their `sources`, locating each quote in the text of the source entry's current
 * version, and retires own-source rows the facts no longer cite. Call it after the facts were stored, for facts that
 * are in effect (or pending candidates).
 *
 * An existing row keeps `stale` when its quote is still not in the current text: rewriting a memory (a confirmation, an
 * undo) does not make an edited-away quote current again. Rows of an entry in the trash are `trashed`. Sources naming
 * an entry that does not exist, or one already purged, produce no row.
 */
export async function syncFactProvenance(
  db: Queryable,
  tenant: string,
  factIds: readonly string[],
  anchors: readonly ProvenanceAnchor[] = [],
  options: { readonly keepWindows?: boolean } = {},
): Promise<void> {
  if (factIds.length === 0) return
  // `written_version_id` (migration 0140) is set only when the row is inserted: an existing row keeps the version it
  // was first written from (`readMemoryWriters`), so the update below leaves it alone.
  const ids = [...new Set(factIds)]
  // A queued restore can publish while the file is back in the trash. The upsert must still
  // mark the row trashed, without replacing its window with the first copy in the document.
  const location = (column: "version_id" | "byte_start" | "byte_end" | "span_method") => {
    const next = column === "span_method" ? "NULL" : `EXCLUDED.${column}`
    return options.keepWindows ? `CASE WHEN EXCLUDED.state = 'trashed' AND ${SOURCE_WINDOW} THEN p.${column} ELSE ${next} END` : next
  }
  await db.query(
    `WITH ${CITED_CTE}, anchored AS (
       SELECT DISTINCT ON (c.id, e.id, c.quote)
              c.tenant, c.id, e.id AS entry_id, c.quote, e.current_version_id AS version_id, e.deleted,
              CASE WHEN c.quote <> '' AND d.content IS NOT NULL THEN strpos(d.content, c.quote) ELSE 0 END AS found_at, d.content
         FROM cited c
         JOIN entries e ON e.id = c.entry_id AND e.tenant = c.tenant
         LEFT JOIN LATERAL (
           SELECT content FROM documents WHERE version_id = e.current_version_id ORDER BY created_at DESC LIMIT 1
         ) d ON TRUE
        WHERE NOT (e.deleted AND e.deletion_mode IS NOT DISTINCT FROM 'purge')
        ORDER BY c.id, e.id, c.quote
     )
     INSERT INTO memory_provenance AS p (
       tenant, memory_kind, memory_id, entry_id, quote_hash, version_id, byte_start, byte_end, state, reason,
       written_version_id)
     SELECT a.tenant, 'fact', a.id, a.entry_id, ${QUOTE_HASH("a.quote")}, a.version_id,
            CASE WHEN a.found_at > 0 THEN octet_length(left(a.content, a.found_at - 1)) END,
            CASE WHEN a.found_at > 0 THEN octet_length(left(a.content, a.found_at - 1)) + octet_length(a.quote) END,
            CASE WHEN a.deleted THEN 'trashed' ELSE 'live' END, 'written', a.version_id
       FROM anchored a
     ON CONFLICT (tenant, memory_kind, memory_id, entry_id, quote_hash) DO UPDATE
       SET version_id = ${location("version_id")},
           byte_start = ${location("byte_start")},
           byte_end = ${location("byte_end")},
           span_method = ${location("span_method")},
           origin = 'source',
           via_memory_id = NULL,
           state = CASE WHEN EXCLUDED.state = 'trashed' THEN 'trashed'
                        WHEN p.state = 'stale' AND EXCLUDED.byte_start IS NULL THEN 'stale'
                        ELSE 'live' END,
           reason = CASE WHEN p.state = 'stale' AND EXCLUDED.byte_start IS NULL AND EXCLUDED.state <> 'trashed' THEN p.reason ELSE 'written' END,
           memory_status = CASE WHEN EXCLUDED.state = 'trashed' THEN p.memory_status END,
           state_changed_at = CASE
             WHEN p.state = (CASE WHEN EXCLUDED.state = 'trashed' THEN 'trashed'
                                  WHEN p.state = 'stale' AND EXCLUDED.byte_start IS NULL THEN 'stale'
                                  ELSE 'live' END) THEN p.state_changed_at
             ELSE now() END${options.keepWindows ? `
     WHERE EXCLUDED.state = 'trashed' OR p.state = 'trashed' OR NOT (${SOURCE_WINDOW})` : ""}`,
    [tenant, ids],
  )
  // Refined, not overwritten: a source the rewritten fact no longer cites keeps its row as `retired` (`restated`), so
  // where an earlier wording came from stays on record until the memory itself is erased.
  await db.query(
    `WITH ${CITED_CTE}
     UPDATE memory_provenance p
        SET state = 'retired', reason = 'restated', memory_status = NULL, state_changed_at = now()
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = ANY($2::text[]) AND p.origin = 'source'
        AND p.state <> 'retired'
        AND NOT EXISTS (
          SELECT 1 FROM cited c
           WHERE c.id = p.memory_id AND c.entry_id = p.entry_id AND ${QUOTE_HASH("c.quote")} = p.quote_hash)`,
    [tenant, ids],
  )
  await anchorFactProvenance(db, tenant, ids, anchors, options)
}

/**
 * Where a quote was seen when it was distilled: the distillation window of the entry's current document, in code points
 * of `documents.content` (`[start, end)`). With it a quote that occurs more than once in the document is located in the
 * window it came from instead of at its first occurrence (`span_method = 'window'`).
 */
export type ProvenanceAnchor = {
  readonly factId: string
  readonly entryId: string
  /** The version whose document the window was cut from; the anchor is used only for rows at that version. */
  readonly versionId: string
  readonly quote: string
  readonly start: number
  readonly end: number
}

/** Marks the statement that completes a row's location, so statement-pinning tests can recognise it. */
export const PROVENANCE_ANCHOR_MARK = "/* provenance-anchor */"

/**
 * SQL: the content hash of document `d` (an alias with `id` and `content`): the hash its lineage artifact records, or
 * computed for a document written before lineage (the same hash, `hashBytes` of the content).
 */
function documentHashSql(d: string): string {
  return `COALESCE(
    (SELECT art.content_hash FROM artifacts art
      WHERE art.source_table = 'documents' AND art.source_id = ${d}.id AND art.kind = 'document'
      ORDER BY art.created_at DESC LIMIT 1),
    encode(sha256(convert_to(${d}.content, 'UTF8')), 'hex'))`
}

/**
 * An edit can put two copies in one extraction window. If publish already located this fact's quote in
 * the new document, keep that occurrence inside the new window. Check the old statement before the
 * upsert: the model can reuse an id for a different fact. Matching the bytes proves a UTF-8 boundary.
 */
export async function narrowReanchoredWindows(
  db: Queryable,
  tenant: string,
  entryId: string,
  versionId: string,
  anchors: readonly ProvenanceAnchor[],
  facts: readonly MemoryFactInput[],
): Promise<readonly ProvenanceAnchor[]> {
  const quotes = facts.flatMap(({ id, kind, statement, sources }) => (sources ?? []).flatMap(({ rawEventId, quote }) =>
    rawEventId === entryId && quote ? [{ id, kind, statement, quote }] : []))
  if (quotes.length === 0) return anchors
  const { rows } = await db.query<{ idx: number; start_at: number }>(
    `WITH doc AS MATERIALIZED (
       SELECT convert_to(d.content, 'UTF8') AS body, ${documentHashSql("d")} AS document_hash
         FROM documents d WHERE version_id = $3 ORDER BY created_at DESC LIMIT 1
     )
     SELECT (w.n - 1)::int AS idx, char_length(convert_from(substr(doc.body, 1, p.byte_start), 'UTF8')) AS start_at
       FROM unnest($4::text[], $5::text[], $6::text[], $7::text[]) WITH ORDINALITY w(id, kind, statement, quote, n)
       JOIN facts f ON f.tenant = $1 AND f.id = w.id AND f.kind = w.kind AND f.statement = w.statement
       JOIN memory_provenance p ON p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id
         AND p.entry_id = $2 AND p.version_id = $3 AND p.quote_hash = ${QUOTE_HASH("w.quote")}
       JOIN doc ON doc.document_hash = p.document_hash
      WHERE p.origin = 'source' AND p.state = 'live' AND p.span_method = 'window' AND w.quote <> ''
        AND CASE WHEN p.byte_start >= 0 AND p.byte_end > p.byte_start AND p.byte_end <= octet_length(doc.body)
                 THEN substr(doc.body, p.byte_start + 1, p.byte_end - p.byte_start) = convert_to(w.quote, 'UTF8')
                 ELSE FALSE END`,
    [tenant, entryId, versionId, quotes.map((q) => q.id), quotes.map((q) => q.kind),
      quotes.map((q) => q.statement), quotes.map((q) => q.quote)],
  )
  const narrowed = [...anchors]
  for (const { idx, start_at: start } of rows) {
    const source = quotes[idx]
    if (!source) continue
    const { id: factId, quote } = source
    const end = start + [...quote].length
    const index = narrowed.findIndex((a) => a.factId === factId && a.quote === quote && a.entryId === entryId && a.versionId === versionId)
    const window = narrowed[index]
    if (window) {
      if (start >= window.start && end <= window.end) narrowed[index] = { ...window, start, end }
    } else if (anchors.length === 0) {
      // A shorter document can fit in a single prompt. It has no new windows of its own.
      narrowed.push({ factId, entryId, versionId, quote, start, end })
    }
  }
  return narrowed
}

/**
 * Only a unique hit within the searched text can supply a location. Return the one-based
 * position, 0 for absent or -1 for ambiguous. Start one character past the first hit to catch overlapping matches.
 * OFFSET 0 keeps PostgreSQL from repeating the search for each use of the position in the update.
 */
function quotePositionSql(text: string, quote: string): string {
  return `(SELECT CASE WHEN pos > 0 AND strpos(substr(${text}, pos + 1), ${quote}) > 0 THEN -1 ELSE pos END
             FROM (SELECT strpos(${text}, ${quote}) AS pos OFFSET 0) AS hit)`
}

/**
 * Completes the rows `syncFactProvenance` just wrote (X6 A4), in one statement:
 * - every quote they cite gets its observation (`observations`, `ON CONFLICT DO NOTHING`: the claim kernel may have
 *   written it already), and the row names it;
 * - the row records the document of its byte range and how the range was found; a quote with an anchor is looked up
 *   inside its window first. Without a unique location a repeated quote keeps its evidence but no byte range.
 *
 * Rows already `retired` are left as they are. Rows of an entry being purged have no observation written.
 *
 * `onlyUnanchored` (the reconcile command, `ops/provenance-reconcile-cli.ts`) limits the update to rows that have no
 * observation or no document hash yet: rows written before X6. Rows anchored since keep their label.
 */
export async function anchorFactProvenance(
  db: Queryable,
  tenant: string,
  ids: readonly string[],
  anchors: readonly ProvenanceAnchor[],
  options: { readonly onlyUnanchored?: boolean; readonly keepWindows?: boolean } = {},
): Promise<void> {
  const windows = new Map<string, ProvenanceAnchor>()
  for (const anchor of anchors) {
    if (anchor.quote === "" || !(anchor.end > anchor.start) || anchor.start < 0) continue
    const key = JSON.stringify([anchor.entryId, anchor.versionId, anchor.factId, anchor.quote])
    if (!windows.has(key)) windows.set(key, anchor)
  }
  const listed = [...windows.values()]
  await db.query(
    `${PROVENANCE_ANCHOR_MARK}
     WITH ${CITED_CTE}, quoted AS (
       SELECT DISTINCT c.tenant, c.entry_id, c.quote, ${QUOTE_HASH("c.quote")} AS quote_hash
         FROM cited c
        WHERE c.quote <> ''
     ), observed AS (
       INSERT INTO observations (id, tenant, entry_id, quote, quote_hash, content_role, observed_at, extraction_activity)
       SELECT ${observationIdSql("q.tenant", "q.entry_id", "q.quote_hash")}, q.tenant, q.entry_id, q.quote, q.quote_hash,
              tag.content_role, COALESCE(e.occurred_at, e.created_at), '${PROVENANCE_OBSERVATION_ACTIVITY}'
         FROM quoted q
         JOIN entries e ON e.tenant = q.tenant AND e.id = q.entry_id
         LEFT JOIN event_tags tag ON tag.tenant = e.tenant AND tag.entry_id = e.id
        WHERE NOT (e.deleted AND e.deletion_mode IS NOT DISTINCT FROM 'purge')
       ON CONFLICT (id) DO NOTHING
     ), windows AS (
       SELECT w.fact_id, w.entry_id, w.version_id, ${QUOTE_HASH("w.quote")} AS quote_hash, w.quote, w.start_at, w.end_at
         FROM unnest($3::text[], $4::text[], $5::text[], $6::int[], $7::int[], $8::text[])
           AS w (entry_id, version_id, quote, start_at, end_at, fact_id)
     ), located AS (
       SELECT p.memory_id, p.entry_id, p.quote_hash, d.content, d.document_hash,
              q.quote IS NOT NULL AS quoted,
              e.deletion_mode IS NOT DISTINCT FROM 'purge' AS purged,
              COALESCE(
                CASE WHEN w.quote IS NOT NULL THEN
                  NULLIF(${quotePositionSql("substr(d.content, w.start_at + 1, w.end_at - w.start_at)", "w.quote")}, 0) END,
                CASE WHEN p.byte_start IS NOT NULL AND q.quote IS NOT NULL
                          AND ${quotePositionSql("d.content", "q.quote")} < 0 THEN -1 END
              ) AS in_window,
              w.start_at, w.quote AS window_quote
         FROM memory_provenance p
         JOIN entries e ON e.tenant = p.tenant AND e.id = p.entry_id
         LEFT JOIN LATERAL (
           SELECT doc.content, ${documentHashSql("doc")} AS document_hash
             FROM documents doc WHERE doc.version_id = p.version_id ORDER BY doc.created_at DESC LIMIT 1
         ) d ON TRUE
         LEFT JOIN (SELECT DISTINCT tenant, entry_id, quote_hash, quote FROM quoted) q
           ON q.tenant = p.tenant AND q.entry_id = p.entry_id AND q.quote_hash = p.quote_hash
         LEFT JOIN windows w ON w.entry_id = p.entry_id AND w.version_id = p.version_id
                            AND w.fact_id = p.memory_id AND w.quote_hash = p.quote_hash
        WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = ANY($2::text[]) AND p.origin = 'source'
          AND p.state <> 'retired'${options.keepWindows ? ` AND NOT (${SOURCE_WINDOW})` : ""}${options.onlyUnanchored === true ? `
          AND (p.observation_id IS NULL OR p.document_hash IS NULL)` : ""}
        OFFSET 0
     )
     UPDATE memory_provenance p
        SET observation_id = CASE WHEN l.quoted AND NOT l.purged
                                  THEN ${observationIdSql("p.tenant", "p.entry_id", "p.quote_hash")} ELSE p.observation_id END,
            document_hash = CASE WHEN l.content IS NULL THEN p.document_hash ELSE l.document_hash END,
            byte_start = CASE WHEN l.in_window < 0 THEN NULL WHEN l.in_window > 0
                              THEN octet_length(left(l.content, l.start_at + l.in_window - 1)) ELSE p.byte_start END,
            byte_end = CASE WHEN l.in_window < 0 THEN NULL WHEN l.in_window > 0
                            THEN octet_length(left(l.content, l.start_at + l.in_window - 1)) + octet_length(l.window_quote)
                            ELSE p.byte_end END,
            span_method = CASE WHEN l.in_window < 0 THEN NULL WHEN l.in_window > 0 THEN 'window'
                               WHEN p.byte_start IS NOT NULL THEN 'first_match' END
       FROM located l
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = l.memory_id
        AND p.entry_id = l.entry_id AND p.quote_hash = l.quote_hash`,
    [
      tenant, [...ids],
      listed.map((anchor) => anchor.entryId), listed.map((anchor) => anchor.versionId), listed.map((anchor) => anchor.quote),
      listed.map((anchor) => anchor.start), listed.map((anchor) => anchor.end), listed.map((anchor) => anchor.factId),
    ],
  )
}

/** `observations.extraction_activity` of the observations written for provenance rows. */
export const PROVENANCE_OBSERVATION_ACTIVITY = "memory-provenance@1"

/** Rows for an account memory: the anchor entry carries the quote, the other source documents are pointers. */
export async function writeAccountMemoryProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly memoryId: string; readonly anchorEntryId: string; readonly quote: string; readonly sourceEntryIds: readonly string[] },
): Promise<void> {
  const pointers = [...new Set(input.sourceEntryIds)].filter((entryId) => entryId !== input.anchorEntryId)
  await db.query(
    `INSERT INTO memory_provenance (tenant, memory_kind, memory_id, entry_id, quote_hash, version_id, state, reason, written_version_id)
     SELECT $1, 'account', $2, e.id, cited.quote_hash, e.current_version_id, CASE WHEN e.deleted THEN 'trashed' ELSE 'live' END, 'written',
            e.current_version_id
       FROM unnest($3::text[], $4::text[]) AS cited (entry_id, quote_hash)
       JOIN entries e ON e.id = cited.entry_id AND e.tenant = $1
     ON CONFLICT (tenant, memory_kind, memory_id, entry_id, quote_hash) DO NOTHING`,
    [
      tenant, input.memoryId, [input.anchorEntryId, ...pointers],
      [quoteHash(input.quote), ...pointers.map(() => EMPTY_QUOTE_HASH)],
    ],
  )
}

const SUPPORTING = "('live', 'stale', 'trashed')"

// Compare only complete UTF-8 slices. CRLF and LF can differ between versions, but the offsets we store
// always refer to the exact bytes of each document.
const lineText = (bytes: string): string => `replace(convert_from(${bytes}, 'UTF8'), chr(13) || chr(10), chr(10))`

// At EOF the entire suffix can be just the quote. Even a previously unique
// match can use its introduction when a new copy takes that suffix.
// A shortened comparison must not mistake an intact approval at EOF for a
// removed footer. Match its exact lead-in on a line boundary, including every
// intervening newline. Try the last nonblank line and its paragraph (a label
// like "Date:" may repeat). Require the lead-in itself, without the quote, to be
// unique in each version. Prefix both files with LF to include their first line.
const retainedPassageFrom = (body: string, start: string): string => `(
  SELECT hit + octet_length(preamble) - 2
    FROM (
      SELECT convert_from(substr(${body}, 1, ${start}), 'UTF8') AS lead,
             convert_to(chr(10), 'UTF8') AS lf
      OFFSET 0
    ) parts
    CROSS JOIN LATERAL (SELECT rtrim(lead, chr(10)) AS trimmed OFFSET 0) lines
    CROSS JOIN LATERAL (VALUES (split_part(trimmed, chr(10), -1)),
                               (split_part(trimmed, chr(10) || chr(10), -1))) labels(intro)
    CROSS JOIN LATERAL (
      SELECT lf || convert_to(intro || substr(lead, length(trimmed) + 1), 'UTF8') AS preamble,
             lf || convert_to(intro, 'UTF8') || CASE WHEN lead = trimmed THEN ''::bytea ELSE lf END AS marker
      OFFSET 0
    ) block_text
    CROSS JOIN LATERAL (
      SELECT position(marker IN lf || doc.body) AS hit, position(marker IN lf || ${body}) AS old_hit
      OFFSET 0
    ) positions
   WHERE intro ~ '[^[:space:]]' AND hit > 0 AND old_hit > 0
     AND old_hit + octet_length(preamble) - 2 = ${start}
     AND position(marker IN substr(lf || ${body}, old_hit + 1)) = 0
     AND position(marker IN substr(lf || doc.body, hit + 1)) = 0
     AND substr(lf || doc.body, hit, octet_length(preamble) + l.width) = preamble || l.quote
   LIMIT 1
)`

const retainedPassage = retainedPassageFrom("prev.body", "l.byte_start")

// Look for hits outside the unchanged edges. First compare up to the cited range.
// If neither edge still contains the citation, a second edit in the gap can shorten
// the comparison to the nearest other quote on each side. Reverse complete UTF-8
// text to find the last preceding hit, then measure the retained prefix in bytes.
// A missing hit gives a NULL boundary, so only the other edge can prove displacement.
// Exclude both edges only when they do not overlap. Keep width - 1 bytes on
// each boundary so a quote spanning a deletion still counts as a possible hit.
// If a cut leaves just an earlier section, stop at the new EOF. Only use
// the shorter bound when that entire file occurs once in the old text.
const copiesOutsideRange = `EXISTS (
  SELECT 1 FROM (
    SELECT least(l.byte_start, octet_length(doc.body)) AS prefix_end, substr(prev.body, l.byte_end + 1) AS suffix
     WHERE l.byte_start <= octet_length(doc.body) OR position(doc.body IN substr(prev.body, 2)) = 0
    UNION ALL
    SELECT octet_length(substr(lead_text, NULLIF(strpos(lead_text, reverse(convert_from(l.quote, 'UTF8'))), 0))),
           substr(tail_bytes, NULLIF(position(l.quote IN tail_bytes), 0))
      FROM (
        SELECT reverse(convert_from(substr(prev.body, 1, l.byte_start), 'UTF8')) AS lead_text,
               substr(prev.body, l.byte_end + 1) AS tail_bytes
        OFFSET 0
      ) parts
     WHERE substr(doc.body, 1, l.byte_end) <> substr(prev.body, 1, l.byte_end)
       AND substr(doc.body, octet_length(doc.body) - prev.tail + 1) <> substr(prev.body, l.byte_start + 1)
    OFFSET 0
  ) bounds
  CROSS JOIN LATERAL (SELECT octet_length(doc.body) - octet_length(suffix) AS suffix_start) shifted
  CROSS JOIN LATERAL (SELECT substr(doc.body, suffix_start + 1) = suffix AS same_suffix) matched
  WHERE (l.pos + l.width <= prefix_end
    AND substr(doc.body, 1, prefix_end) = substr(prev.body, 1, prefix_end)
    AND position(l.quote IN substr(doc.body, prefix_end - l.width + 2,
      CASE WHEN suffix_start >= prefix_end AND same_suffix
           THEN suffix_start - prefix_end + 2 * (l.width - 1)
           ELSE octet_length(doc.body) END)) = 0)
    OR (l.pos >= suffix_start AND same_suffix)
)`

// Only use plain, single-spaced heading text for this comparison. Heading levels,
// indentation and Unicode composition alone cannot distinguish two sections.
function plainHeading(content: string): string {
  return `normalize(substring(rtrim(split_part(${content}, chr(10), 1), chr(13))
                         FROM '^ {0,3}#{1,6} ([^#[:space:]]+(?: [^#[:space:]]+)*)$'))`
}

// Only compare versions that resolve to a single short document of this entry.
function singleDocument(version: string, entry: string): string {
  return `(
    SELECT content FROM (
      SELECT o.content, count(*) OVER () AS documents_found
        FROM documents o JOIN versions v ON v.id = o.version_id
       WHERE v.id = ${version} AND v.entry_id = ${entry}
    ) matches
    WHERE documents_found = 1 AND octet_length(content) <= ${FRESH_TEXT_MAX_BYTES}
  )`
}

const unlocated = "p.span_method IS NULL AND p.byte_start IS NULL AND p.byte_end IS NULL AND p.written_version_id <> p.version_id"

// A short section can come back without its label. While both copies match, leave the
// span unknown. A later edit can rule out the remaining copy if it replaces just the
// line under the original heading. Require the other section, including the label,
// to be intact. Return the byte offset in the *previous* document for a stale window.
// Paragraphs are separated by a blank line. Try both orders without interpreting titles.
// Buffered reads already have the bounded bytes of the same single prior document.
function replacedUnlabeledLine(next: string, priorHash = QUOTE_HASH("d.content")): string {
  return `(
    SELECT CASE WHEN cited = 1 THEN octet_length(heading) + 2
                ELSE octet_length(d.content) - octet_length(quote) END
      FROM ${singleDocument("p.written_version_id", "p.entry_id")} original
      CROSS JOIN ${singleDocument("p.version_id", "p.entry_id")} d
      CROSS JOIN LATERAL (
        SELECT string_to_array(original.content, chr(10)) AS lines,
               string_to_array(d.content, repeat(chr(10), 2)) AS prior,
               string_to_array(${next}, repeat(chr(10), 2)) AS edited
        OFFSET 0
      ) sections
      CROSS JOIN (VALUES (1, 3), (3, 1)) AS pair(cited, other)
      CROSS JOIN LATERAL (
        SELECT lines[1] AS heading, lines[4] AS quote, edited[cited + 1] AS replacement
      ) passage
     WHERE ${priorHash} = p.document_hash
       AND cardinality(lines) = 4 AND lines[2] = '' AND lines[3] ~ '^[^#[:space:]:：]+[:：]$'
       AND quote ~ '[^[:space:]]' AND quote !~ '^ {0,3}#' AND ${QUOTE_HASH("quote")} = p.quote_hash
       AND strpos(original.content, quote) = length(original.content) - length(quote) + 1
       AND cardinality(prior) = 4 AND prior[cited] = heading AND prior[cited + 1] = quote
       AND ${plainHeading("heading")} <> ${plainHeading("prior[other]")}
       AND strpos(prior[other], chr(10)) = 0 AND strpos(prior[other], quote) = 0
       AND prior[other + 1] = lines[3] || chr(10) || quote
       AND cardinality(edited) = 4 AND edited[cited] = heading
       AND edited[other] = prior[other] AND edited[other + 1] = prior[other + 1]
       AND replacement ~ '[^[:space:]]' AND replacement !~ '^ {0,3}#'
       AND strpos(replacement, chr(10)) = 0
       AND strpos(replacement, quote) = 0
  )`
}

// A first match can outlive its original version. Before following it past a new duplicate,
// check the written version too. A previously ambiguous quote can become unique merely by
// losing the cited copy. Require one document with one hit and its whole introduction.
// If a title edit came first and a duplicate was added later, compare the written
// document directly to the new one too. Only the first line may have changed.
// Both earlier files must end at the quote. A later edit may append the copy or
// insert it below the title. In either case the whole previous section must survive
// and its unique lead-in must identify the same occurrence as the unchanged edge.
// Require a separate heading so a label like "Date:" cannot stand in for a renamed section.
// If the heading itself changed, look for the two complete editions at opposite edges.
// The original must still include every line (including any label) and there must be
// exactly two hits. The written edition identifies the citation regardless of their order.
const writtenSource = `(
  SELECT ((l.byte_start >= hit - 1
          AND (l.byte_start = hit - 1 OR substr(convert_to(d.content, 'UTF8'), l.byte_start - hit + 1, 1) = convert_to(chr(10), 'UTF8'))
          AND substr(original.body, 1, hit - 1) = substr(convert_to(d.content, 'UTF8'), l.byte_start - hit + 2, hit - 1))
      OR (hit - 1 + l.width = octet_length(original.body) AND l.byte_end = octet_length(d.content)
          AND original.after_title = substr(d.content, strpos(d.content, chr(10)))
          AND ltrim(original.after_title, chr(10)) ~ '^ {0,3}#{1,6}[[:blank:]]+[^[:space:]]'
          AND ${retainedPassageFrom("original.body", "at_quote.hit - 1")} = CASE
            WHEN substr(doc.body, 1, l.byte_end) = convert_to(d.content, 'UTF8') THEN l.byte_start
            WHEN substr(doc.body, 1, position(convert_to(chr(10), 'UTF8') IN doc.body))
                   = convert_to(left(d.content, strpos(d.content, chr(10))), 'UTF8')
             AND substr(doc.body, octet_length(doc.body) - octet_length(original.after_title) + 1)
                   = convert_to(original.after_title, 'UTF8')
            THEN octet_length(doc.body) - l.width END)) AS follows,
         CASE WHEN hit - 1 + l.width = octet_length(original.body) AND l.byte_end = octet_length(d.content)
               AND ${plainHeading("original.content")} <> ${plainHeading("d.content")}
               AND original.after_title !~ (chr(10) || ' {0,3}#{1,6}([[:space:]]|$)')
               AND octet_length(doc.body) > octet_length(original.body) + octet_length(d.content)
               AND original.after_title = substr(d.content, strpos(d.content, chr(10)))
               AND l.pos + hits.next_hit = octet_length(doc.body) - l.width
              THEN CASE
                WHEN starts_with(doc.content, d.content || chr(10))
                 AND right(doc.content, length(original.content) + 1) = chr(10) || original.content
                THEN octet_length(doc.body) - l.width
                WHEN starts_with(doc.content, original.content || chr(10))
                 AND right(doc.content, length(d.content) + 1) = chr(10) || d.content
                THEN hit - 1 END
         END AS restored_at
  FROM (
    SELECT o.content, convert_to(o.content, 'UTF8') AS body, substr(o.content, strpos(o.content, chr(10))) AS after_title,
           count(*) OVER () AS documents_found
      FROM documents o JOIN versions v ON v.id = o.version_id
     WHERE l.first_match AND hits.repeated AND l.version_id <> l.written_version_id
       AND v.id = l.written_version_id AND v.entry_id = $2
  ) original
  CROSS JOIN LATERAL (SELECT NULLIF(position(l.quote IN original.body), 0) AS hit OFFSET 0) at_quote
  WHERE original.documents_found = 1 AND hit > 1
    AND position(l.quote IN substr(original.body, hit + 1)) = 0
    AND convert_from(substr(original.body, 1, hit - 1), 'UTF8') ~ '[^[:space:]]'
  OFFSET 0
)`

// A second edit can break the common suffix (or prefix) around the remaining copy. Look from either
// end for a single replaced line at the cited position followed by the same unique separator line.
// Don't infer displacement from the distance between two matches or from the wording of a heading.
// Both file edges may have moved. The entire side beyond the cited line, including
// the gap up to the nearest other hit, must match on line boundaries. The
// first label can repeat, so check that the whole gap is unique in each file.
// A single-line quote cannot straddle the block boundaries. Reject a match
// if the text on either side of the block contains another copy.
const replacedLine = (repeated: string): string => `EXISTS (
  SELECT 1 FROM (
    SELECT ${lineText("substr(prev.body, 1, l.byte_start)")} AS lead,
           ${lineText("substr(prev.body, l.byte_end + 1)")} AS tail,
           ${lineText("substr(doc.body, 1, l.pos)")} AS before_hit,
           ${lineText("substr(doc.body, l.pos + l.width + 1)")} AS after_hit,
           convert_from(l.quote, 'UTF8') AS needle
  ) parts
  CROSS JOIN LATERAL (VALUES
    (lead, tail, before_hit, after_hit, needle),
    (reverse(tail), reverse(lead), reverse(after_hit), reverse(before_hit), reverse(needle))
  ) dir(prefix, suffix, before_copy, after_copy, q)
  CROSS JOIN LATERAL (
    SELECT split_part(ltrim(suffix, chr(10)), chr(10), 1) AS marker,
           substr(before_copy, length(prefix) + 1) AS edit,
           split_part(suffix, q, 1) AS gap
  ) lines
  CROSS JOIN LATERAL (SELECT before_copy || q || after_copy AS body) current_text
  CROSS JOIN LATERAL (
    SELECT strpos(body || chr(10), suffix || chr(10)) AS block_start OFFSET 0
  ) matched
  WHERE (prefix = '' OR right(prefix, 1) = chr(10)) AND left(suffix, 1) = chr(10)
    AND strpos(q, chr(10)) = 0 AND btrim(marker) <> ''
    AND strpos(substr(suffix, strpos(suffix, marker) + length(marker)), q) > 0
    AND (
      (NOT (${repeated}) AND starts_with(before_copy, prefix) AND strpos(edit, chr(10)) > 1
       AND starts_with(ltrim(substr(edit, strpos(edit, chr(10))), chr(10)), marker || chr(10))
       AND cardinality(array_positions(string_to_array(prefix || q || suffix, chr(10)), marker)) = 1
       AND cardinality(array_positions(string_to_array(body, chr(10)), marker)) = 1)
      OR (block_start > 0 AND starts_with(ltrim(gap, chr(10)), marker || chr(10))
       AND strpos(left(body, block_start - 1), q) = 0
       AND strpos(substr(body, block_start + length(suffix)), q) = 0
       AND strpos(prefix || q || suffix, gap) = length(prefix) + length(q) + 1
       AND strpos(substr(suffix, 2), gap) = 0
       AND strpos(body, gap) = block_start AND strpos(substr(body, block_start + 1), gap) = 0)
    )
)`

// With just one hit, the unchanged edge only needs to reach through that hit.
// Editing the text between the copies can break the match at the cited range.
const singleCopyOutsideRange = `(
  starts_with(${lineText("substr(prev.body, 1, l.byte_start)")},
              ${lineText("substr(doc.body, 1, l.pos + l.width)")})
  OR starts_with(reverse(${lineText("substr(prev.body, l.byte_end + 1)")}),
                 reverse(${lineText("substr(doc.body, l.pos + 1)")}))
)`

// An unchanged edge can be as short as the quote itself. Before ruling out
// the cited occurrence, check for its unique introduction in both versions.
const outsideCitedRange = (repeated: string, retained: string): string => `(CASE
  WHEN (CASE WHEN ${repeated} THEN ${copiesOutsideRange} ELSE ${singleCopyOutsideRange} END)
    OR ${replacedLine(repeated)}
  THEN ${retained} IS NULL ELSE FALSE END)`

// Use the same trim set as normalizeDocumentText. Keep control characters out of
// the SQL text so the list query can also be replayed on a single line.
const trimCharacters = Array.from(SOURCE_QUOTE_WHITESPACE, (ch) => `chr(${ch.codePointAt(0)})`).join(" || ")

// A small text edit can already be read by path while the ledger still describes the
// published version. Only rule out a verified window if every hit in that exact pending
// version is outside it. Leave the ledger untouched for history, review and quick reverts.
// As at publication, search one byte past the first hit to catch overlapping copies.
// Match normalizeDocumentText on line endings, blank lines and outer whitespace.
// Only convert bounded documents. Reuse the same bytes for the hash and the window.
const displacedInBuffer = `EXISTS (
  SELECT 1 FROM entry_fresh_text fresh
    JOIN documents d ON d.version_id = p.version_id AND octet_length(d.content) <= ${FRESH_TEXT_MAX_BYTES}
    CROSS JOIN LATERAL (
      SELECT convert_to(btrim(regexp_replace(
        replace(replace(fresh.text, chr(13) || chr(10), chr(10)), chr(13), chr(10)),
        chr(10) || '{4,}', repeat(chr(10), 3), 'g'), ${trimCharacters}), 'UTF8') AS body
      OFFSET 0
    ) doc
    CROSS JOIN LATERAL (
      SELECT convert_to(left(d.content, ${FRESH_TEXT_MAX_BYTES}), 'UTF8') AS body, octet_length(d.content) - p.byte_start AS tail
      OFFSET 0
    ) prev
    CROSS JOIN LATERAL (
      SELECT substr(prev.body, p.byte_start + 1, greatest(0, p.byte_end - p.byte_start)) AS quote
    ) cited
    CROSS JOIN LATERAL (
      SELECT p.byte_start, p.byte_end, cited.quote, octet_length(cited.quote) AS width,
             position(cited.quote IN doc.body) - 1 AS pos
      OFFSET 0
    ) l
   WHERE fresh.tenant = p.tenant AND fresh.entry_id = p.entry_id
     AND fresh.version_id = current_entry.latest_version_id
     AND CASE WHEN p.span_method IS NULL THEN
           ${replacedUnlabeledLine("convert_from(doc.body, 'UTF8')", "encode(sha256(prev.body), 'hex')")} IS NOT NULL
         WHEN p.byte_start >= 0 AND p.byte_end > p.byte_start AND p.byte_end <= octet_length(d.content)
               AND l.pos >= 0 AND encode(sha256(prev.body), 'hex') = p.document_hash
               AND encode(sha256(cited.quote), 'hex') = p.quote_hash THEN
           ${outsideCitedRange("position(l.quote IN substr(doc.body, l.pos + 2)) > 0", retainedPassage)}
         ELSE FALSE END
)`

/** A cited occurrence was edited out, but a different copy could still match a text search. */
export function displacedQuoteSql(fact: string, entry: string): string {
  return `EXISTS (
    SELECT 1 FROM memory_provenance p
      JOIN entries current_entry ON current_entry.tenant = p.tenant AND current_entry.id = p.entry_id
     WHERE p.tenant = ${fact}.tenant AND p.memory_kind = 'fact' AND p.memory_id = ${fact}.id
       AND p.origin = 'source' AND p.entry_id = ${entry}.id
       AND CASE WHEN p.state = 'stale' AND p.span_method = 'window' THEN p.version_id <> current_entry.current_version_id
                WHEN p.state = 'live' AND current_entry.source_type = 'file'
                 AND (p.span_method = 'window' OR (${unlocated}))
                 AND p.version_id = current_entry.current_version_id
                 AND p.version_id <> current_entry.latest_version_id THEN ${displacedInBuffer}
                ELSE FALSE END
  )`
}

/**
 * A version of the entry became current. With unchanged text rows normally move to the new version.
 * Otherwise each quote is looked up in the new text: found rows are `live` at their new position, the rest are `stale`
 * and wait for the next distillation, which replaces them atomically. Rows in the trash take part: a restore is a
 * publish of the same version.
 *
 * Look up the quote from `facts.sources` (the merged-in fact for an inherited row) or its observation. Both
 * represent the same quote hash. Check a window's old byte range against its exact document before falling back
 * to a unique match. An unchanged prefix or suffix can prove which occurrence survived:
 * - Even with one hit, carry the window when the unchanged part covers it, including across successive edits.
 * - If every hit lies wholly in the unchanged prefix or suffix outside the window, they are different copies.
 *   Keep the stale window even if both copies disappear. Only reuse it when its own occurrence returns.
 */
export async function reanchorEntryProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly entryId: string; readonly versionId: string; readonly unchangedFrom: string | undefined },
): Promise<void> {
  if (input.unchangedFrom !== undefined) {
    // The reverted text matches the last extraction. An intermediate publication can have shifted
    // a window or changed which quotes were unique. Recheck the facts if they have moved since then.
    const moved = await db.query(
      `WITH moved AS (
         SELECT 1 FROM memory_provenance
          WHERE tenant = $1 AND entry_id = $2 AND state IN ${SUPPORTING}
            AND memory_kind = 'fact' AND version_id IS DISTINCT FROM $4 LIMIT 1
       ), carried AS (
         UPDATE memory_provenance
            SET version_id = $3,
                reason = CASE WHEN state = 'live' THEN reason ELSE 'reanchored' END,
                state_changed_at = CASE WHEN state = 'live' THEN state_changed_at ELSE now() END,
                state = 'live'
          WHERE tenant = $1 AND entry_id = $2 AND state IN ${SUPPORTING}
            AND (memory_kind <> 'fact' OR NOT EXISTS (SELECT 1 FROM moved))
       )
       SELECT 1 FROM moved`,
      [tenant, input.entryId, input.versionId, input.unchangedFrom],
    )
    if (moved.rows.length === 0) return
  }
  await db.query(
    `${PROVENANCE_ANCHOR_MARK}
     WITH doc AS MATERIALIZED (
       SELECT d.content, convert_to(d.content, 'UTF8') AS body, ${documentHashSql("d")} AS document_hash
         FROM documents d WHERE version_id = $3 ORDER BY created_at DESC LIMIT 1
     ), quoted AS (
       SELECT p.memory_id, p.quote_hash, min(COALESCE(s.item->>'quote', '')) AS quote
         FROM memory_provenance p
         JOIN facts f ON f.tenant = p.tenant AND f.id = COALESCE(p.via_memory_id, p.memory_id)
         CROSS JOIN LATERAL jsonb_array_elements(${SOURCES("f")}) AS s (item)
        WHERE p.tenant = $1 AND p.entry_id = $2 AND p.memory_kind = 'fact' AND p.state IN ${SUPPORTING}
          AND jsonb_typeof(s.item) = 'object'
          AND COALESCE(s.item->>'rawEventId', s.item->>'entry_id') = p.entry_id
          AND ${QUOTE_HASH("COALESCE(s.item->>'quote', '')")} = p.quote_hash
        GROUP BY p.memory_id, p.quote_hash
     ), sources AS (
       SELECT p.memory_id, p.quote_hash, p.version_id, p.document_hash, p.byte_start, p.byte_end, p.state,
              p.origin = 'source' AND p.span_method = 'window' AS anchored,
              p.written_version_id,
              CASE WHEN p.origin = 'source' AND p.state = 'live' AND ${unlocated}
                     AND ${QUOTE_HASH("COALESCE(q.quote, o.quote)")} = p.quote_hash
                   THEN (SELECT ${replacedUnlabeledLine("doc.content")} FROM doc
                          WHERE octet_length(doc.body) <= ${FRESH_TEXT_MAX_BYTES}) END AS replaced_at,
              p.origin = 'source' AND p.state = 'live' AND p.span_method = 'first_match'
                AND p.written_version_id IS NOT NULL AS first_match,
              convert_to(NULLIF(COALESCE(q.quote, o.quote), ''), 'UTF8') AS quote
         FROM memory_provenance p
         LEFT JOIN quoted q ON q.memory_id = p.memory_id AND q.quote_hash = p.quote_hash
         LEFT JOIN observations o ON o.tenant = p.tenant AND o.id = p.observation_id
        WHERE p.tenant = $1 AND p.entry_id = $2 AND p.memory_kind = 'fact' AND p.state IN ${SUPPORTING}
     ), located AS MATERIALIZED (
       SELECT s.*, octet_length(s.quote) AS width, NULLIF(position(s.quote IN doc.body), 0) - 1 AS pos
         FROM sources s LEFT JOIN doc ON TRUE
     ), checked AS MATERIALIZED (
       SELECT l.memory_id, l.quote_hash, l.pos, l.width, hits.repeated, l.replaced_at,
              CASE WHEN l.replaced_at IS NOT NULL THEN 'displaced'
                   WHEN prev.body IS NULL THEN
                     CASE WHEN l.anchored AND l.state = 'stale' THEN 'displaced' END
                   -- A quick revert can also restore the missing label. An exact copy of the written
                   -- document with one hit identifies it even when neither edge of the stale window matches.
                   WHEN l.anchored AND l.state = 'stale' AND l.written_version_id = $4
                    AND l.pos IS NOT NULL AND NOT hits.repeated
                    AND doc.content = (SELECT content FROM ${singleDocument("l.written_version_id", "$2")} written)
                   THEN 'written'
                   WHEN prev.restored_at IS NOT NULL THEN 'passage'
                   -- Check for the other copy first. At a file edge the suffix or prefix can be just the quote.
                   WHEN edges.other_copy AND (l.pos IS NULL OR ${outsideCitedRange("hits.repeated", "local_hit.pos")})
                     THEN 'displaced'
                   -- The footer can repeat the exact suffix starting at the citation. Prefer
                   -- the whole old document when it occurs only once, even for a verified window.
                   -- Search one byte past its start to include overlapping copies.
                   WHEN wrapped.pad >= 0 AND position(prev.body IN substr(doc.body, wrapped.pad + 2)) = 0 THEN 'wrapped'
                   WHEN l.first_match AND wrapped.pad >= 0 THEN NULL
                   -- Both edges match different copies and the whole file did not survive.
                   WHEN NOT l.anchored AND edges.same_prefix AND edges.same_suffix THEN NULL
                   -- At EOF the old suffix is just the quote. Keep its unique introduction
                   -- even when an edit also removes the other copy and adds a footer.
                   WHEN (hits.repeated OR prev.tail = l.width) AND local_hit.pos IS NOT NULL THEN 'passage'
                   WHEN edges.same_prefix THEN 'prefix'
                   WHEN edges.same_suffix THEN 'suffix'
                   -- A revert can remove a preface and a footer added in separate edits. The entire restored
                   -- document must occur just once in the previous text and contain the verified citation.
                   WHEN restored.pad > 0 AND l.byte_start >= restored.pad
                    AND l.byte_end <= restored.pad + octet_length(doc.body)
                    AND position(doc.body IN substr(prev.body, restored.pad + 2)) = 0 THEN 'contained'
                   WHEN l.state = 'stale' THEN 'displaced' END AS anchor,
              l.byte_start, octet_length(doc.body) - prev.tail AS shifted, l.byte_start - restored.pad AS unwrapped,
              l.byte_start + wrapped.pad AS enclosed, coalesce(prev.restored_at, local_hit.pos) AS retained
         FROM located l LEFT JOIN doc ON TRUE
         -- A second hit can overlap the first. The byte offset is zero-based.
         CROSS JOIN LATERAL (
           SELECT next_hit, next_hit > 0 AS repeated
             FROM (SELECT position(l.quote IN substr(doc.body, l.pos + 2)) AS next_hit OFFSET 0) second_hit
           OFFSET 0
         ) hits
         LEFT JOIN LATERAL (
           SELECT convert_to(d.content, 'UTF8') AS body, octet_length(d.content) - l.byte_start AS tail, history.restored_at
             FROM documents d
             LEFT JOIN LATERAL ${writtenSource} history ON TRUE
            WHERE d.version_id = l.version_id
              -- A short file has no extraction windows. Its first match is conclusive only
              -- if the quote occurred exactly once in the previous version. Look one byte
              -- past its start for overlapping matches. Only pay for this when a copy appears.
              AND (l.anchored OR (l.first_match AND l.pos IS NOT NULL
                   AND hits.repeated
                   AND position(l.quote IN convert_to(d.content, 'UTF8')) = l.byte_start + 1
                   AND position(l.quote IN substr(convert_to(d.content, 'UTF8'), l.byte_start + 2)) = 0
                   AND (l.version_id = l.written_version_id OR history.follows OR history.restored_at IS NOT NULL)))
              AND ${documentHashSql("d")} = l.document_hash
              AND l.byte_end = l.byte_start + l.width
              AND substr(convert_to(d.content, 'UTF8'), l.byte_start + 1, l.width) = l.quote
            LIMIT 1
         ) prev ON TRUE
         CROSS JOIN LATERAL (
           SELECT substr(doc.body, 1, l.byte_end) = substr(prev.body, 1, l.byte_end) AS same_prefix,
                  substr(doc.body, octet_length(doc.body) - prev.tail + 1) = substr(prev.body, l.byte_start + 1) AS same_suffix,
                  position(l.quote IN substr(prev.body, 1, l.byte_start)) > 0
                    OR position(l.quote IN substr(prev.body, l.byte_end + 1)) > 0 AS other_copy
           OFFSET 0
         ) edges
         CROSS JOIN LATERAL (
           SELECT CASE WHEN prev.body IS NOT NULL AND l.state = 'live' AND l.pos IS NOT NULL
                         AND (edges.other_copy OR (hits.repeated AND NOT edges.same_prefix
                              AND (prev.tail = l.width OR (l.anchored AND NOT edges.same_suffix))))
                       THEN ${retainedPassage} END AS pos
           OFFSET 0
         ) local_hit
         LEFT JOIN LATERAL (
           SELECT position(doc.body IN prev.body) - 1 AS pad
            WHERE $4::text IS NOT NULL AND l.pos IS NOT NULL AND octet_length(prev.body) > octet_length(doc.body)
            OFFSET 0
         ) restored ON TRUE
         LEFT JOIN LATERAL (
           SELECT position(prev.body IN doc.body) - 1 AS pad
            WHERE l.pos IS NOT NULL AND octet_length(doc.body) > octet_length(prev.body)
              AND hits.repeated
            OFFSET 0
         ) wrapped ON TRUE
     ), target AS (
       -- A hit can support the quote without identifying a particular passage.
       SELECT memory_id, quote_hash, width, anchor, replaced_at,
              pos IS NOT NULL AND anchor IS DISTINCT FROM 'displaced' AS present,
              CASE anchor WHEN 'displaced' THEN NULL WHEN 'prefix' THEN byte_start WHEN 'suffix' THEN shifted
                          WHEN 'contained' THEN unwrapped WHEN 'wrapped' THEN enclosed
                          WHEN 'passage' THEN retained
                          ELSE CASE WHEN NOT repeated THEN pos END END AS start_at
         FROM checked
     )
     UPDATE memory_provenance p
        SET version_id = CASE WHEN t.anchor = 'displaced' THEN p.version_id ELSE $3 END,
            document_hash = CASE WHEN t.anchor = 'displaced' THEN p.document_hash ELSE (SELECT document_hash FROM doc) END,
            byte_start = CASE WHEN t.anchor = 'displaced' THEN coalesce(t.replaced_at, p.byte_start) ELSE t.start_at END,
            byte_end = CASE WHEN t.anchor = 'displaced' THEN coalesce(t.replaced_at + t.width, p.byte_end) ELSE t.start_at + t.width END,
            span_method = CASE WHEN t.anchor IS NOT NULL THEN 'window' WHEN t.start_at IS NOT NULL THEN 'first_match' END,
            state = CASE WHEN t.present THEN 'live' ELSE 'stale' END,
            reason = CASE WHEN t.present THEN 'reanchored' ELSE 'version_switched' END,
            state_changed_at = CASE WHEN p.state = (CASE WHEN t.present THEN 'live' ELSE 'stale' END)
                                    THEN p.state_changed_at ELSE now() END
       FROM target t
      WHERE p.tenant = $1 AND p.entry_id = $2 AND p.memory_kind = 'fact' AND p.state IN ${SUPPORTING}
        AND p.memory_id = t.memory_id AND p.quote_hash = t.quote_hash`,
    [tenant, input.entryId, input.versionId, input.unchangedFrom ?? null],
  )
  // Account memories carry no quote to verify against an ordinary document: their rows only follow the entry.
  await db.query(
    `UPDATE memory_provenance SET version_id = $3, state = 'live', reason = 'reanchored', state_changed_at = now()
      WHERE tenant = $1 AND entry_id = $2 AND memory_kind = 'account' AND state = 'trashed'`,
    [tenant, input.entryId, input.versionId],
  )
}

/**
 * The entry left the trash before its cleanup ran, so nothing was removed and this restore publishes no version again.
 * Rows can be `trashed` all the same: the jobs of an earlier restore ran while the entry was in the trash and wrote
 * them so, with the memories in effect. Those return here. A row that still remembers a status belongs to a memory
 * that is still suspended: the publish that earlier restore queued has yet to bring it back
 * (`reconcileEntryMemoriesOnPublish`), and needs the status for it.
 */
export async function untrashEntryProvenance(db: Queryable, tenant: string, entryId: string): Promise<void> {
  await db.query(
    `UPDATE memory_provenance SET state = 'live', reason = 'restored', state_changed_at = now()
      WHERE tenant = $1 AND entry_id = $2 AND state = 'trashed' AND memory_status IS NULL`,
    [tenant, entryId],
  )
}

/**
 * The entry went to the trash: its supporting rows become `trashed`. `suspended` maps a memory that the caller
 * tombstoned for the duration to the status it had, so a restore can bring it back unchanged.
 *
 * A suspended memory can already have a `trashed` row here: deleted, restored and deleted again before the jobs of the
 * restore ran, the entry is published while it is in the trash, which brings its memories back and clears the status
 * on rows that stay `trashed`. Such a row takes the status too; without it nothing would bring the memory back.
 */
export async function trashEntryProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly entryId: string; readonly suspended: ReadonlyMap<string, string> },
): Promise<void> {
  await db.query(
    `UPDATE memory_provenance p
        SET state = 'trashed', reason = 'entry_trashed', state_changed_at = now(),
            memory_status = COALESCE(
              (SELECT suspended.status FROM unnest($3::text[], $4::text[]) AS suspended (memory_id, status)
                WHERE suspended.memory_id = p.memory_id AND p.memory_kind = 'fact' LIMIT 1),
              p.memory_status)
      WHERE p.tenant = $1 AND p.entry_id = $2
        AND (p.state IN ('live', 'stale')
          OR (p.state = 'trashed' AND p.memory_kind = 'fact' AND p.memory_id = ANY($3::text[])))`,
    [tenant, input.entryId, [...input.suspended.keys()], [...input.suspended.values()]],
  )
}

/**
 * Withdraws support: the rows become `retired` and stay until retention erases the tombstone. With `entryId` only the
 * rows of that entry; with `memoryIds` only those memories; with both, their intersection.
 */
export async function retireProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly entryId?: string; readonly memoryIds?: readonly string[]; readonly reason: string },
): Promise<void> {
  if (input.entryId === undefined && input.memoryIds === undefined) return
  if (input.memoryIds !== undefined && input.memoryIds.length === 0) return
  await db.query(
    `UPDATE memory_provenance
        SET state = 'retired', reason = $4, memory_status = NULL, state_changed_at = now()
      WHERE tenant = $1 AND memory_kind = 'fact' AND state <> 'retired'
        AND ($2::text IS NULL OR entry_id = $2)
        AND ($3::text[] IS NULL OR memory_id = ANY($3::text[]))`,
    [tenant, input.entryId ?? null, input.memoryIds === undefined ? null : [...input.memoryIds], input.reason],
  )
}

/**
 * A distillation of the entry's current version yielded these memories: their rows on the entry are `live` whether or
 * not the quote could be located (a model may paraphrase its quote).
 */
export async function confirmProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly entryId: string; readonly memoryIds: readonly string[] },
): Promise<void> {
  if (input.memoryIds.length === 0) return
  await db.query(
    `UPDATE memory_provenance SET state = 'live', reason = 'distilled', state_changed_at = now()
      WHERE tenant = $1 AND memory_kind = 'fact' AND entry_id = $2 AND memory_id = ANY($3::text[]) AND state = 'stale'`,
    [tenant, input.entryId, [...input.memoryIds]],
  )
}

/** A memory was physically deleted (forget, purge, retention): its rows and the rows other memories inherited from it. */
export async function dropMemoryProvenance(
  db: Queryable,
  tenant: string,
  memoryIds: readonly string[],
  kind: MemoryKind = "fact",
): Promise<void> {
  if (memoryIds.length === 0) return
  const quoted = await quotedObservationsOf(db, `(memory_kind = $3 AND memory_id = ANY($2::text[]))
        OR ($3 = 'fact' AND via_memory_id = ANY($2::text[]))`, [tenant, [...memoryIds], kind])
  await db.query(
    `DELETE FROM memory_provenance
      WHERE tenant = $1 AND ((memory_kind = $3 AND memory_id = ANY($2::text[]))
        OR ($3 = 'fact' AND via_memory_id = ANY($2::text[])))`,
    [tenant, [...memoryIds], kind],
  )
  await deleteUnreferencedObservations(db, tenant, { by: "provenance", ids: quoted })
  if (kind === "fact") {
    await db.query(
      "DELETE FROM memory_relations WHERE tenant = $1 AND (memory_id = ANY($2::text[]) OR related_memory_id = ANY($2::text[]))",
      [tenant, [...memoryIds]],
    )
  }
}

/**
 * The rows of facts already gone from `facts`, but only rows still `retired` for at least `retainedSeconds`, and
 * relations only of memories left with no row. For the tombstone sweep (`cloud-api/memory-lifecycle-sweep.ts`): a gone
 * fact has no row to lock, so a distillation that wrote the same id back as `live` after the sweep found it must not
 * lose that row when the delete waits for it and re-checks. `dropMemoryProvenance` deletes unconditionally.
 */
export async function dropAgedRetiredProvenance(
  db: Queryable,
  tenant: string,
  memoryIds: readonly string[],
  retainedSeconds: number,
): Promise<void> {
  if (memoryIds.length === 0) return
  const aged = `state = 'retired' AND state_changed_at <= now() - make_interval(secs => $3)`
  const quoted = await quotedObservationsOf(db,
    `((memory_kind = 'fact' AND memory_id = ANY($2::text[])) OR via_memory_id = ANY($2::text[])) AND ${aged}`,
    [tenant, [...memoryIds], retainedSeconds])
  await db.query(
    `DELETE FROM memory_provenance
      WHERE tenant = $1 AND ((memory_kind = 'fact' AND memory_id = ANY($2::text[])) OR via_memory_id = ANY($2::text[]))
        AND ${aged}`,
    [tenant, [...memoryIds], retainedSeconds],
  )
  await deleteUnreferencedObservations(db, tenant, { by: "provenance", ids: quoted })
  await db.query(
    `DELETE FROM memory_relations r
      WHERE r.tenant = $1 AND (r.memory_id = ANY($2::text[]) OR r.related_memory_id = ANY($2::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM memory_provenance p
           WHERE p.tenant = r.tenant AND p.memory_kind = 'fact'
             AND p.memory_id IN (r.memory_id, r.related_memory_id) AND p.memory_id = ANY($2::text[]))`,
    [tenant, [...memoryIds]],
  )
}

/**
 * The observations the rows matching `where` (over `memory_provenance`, `$1` is the tenant) name, read before the rows
 * are deleted so the caller can delete those nothing else references (`deleteUnreferencedObservations`). Rows written
 * before core migration `x6-lineage` name none; their quotes are observations only when a claim derived them, and the
 * claim's deletion takes care of those as it did.
 */
async function quotedObservationsOf(db: Queryable, where: string, params: readonly unknown[]): Promise<readonly string[]> {
  const rows = await db.query<{ readonly observation_id: string }>(
    `${PROVENANCE_OBSERVATIONS_MARK}
     SELECT DISTINCT observation_id FROM memory_provenance
      WHERE tenant = $1 AND (${where}) AND observation_id IS NOT NULL`,
    [...params],
  )
  return rows.rows.map((row) => row.observation_id)
}

/** Records that `memoryId` stands in `relation` to each of `relatedIds`. Idempotent. */
export async function recordMemoryRelations(
  db: Queryable,
  tenant: string,
  input: { readonly memoryId: string; readonly relatedIds: readonly string[]; readonly relation: MemoryRelation; readonly reason?: string },
): Promise<void> {
  const related = [...new Set(input.relatedIds)].filter((id) => id !== input.memoryId)
  if (related.length === 0) return
  await db.query(
    `INSERT INTO memory_relations (tenant, memory_id, related_memory_id, relation, reason)
     SELECT $1, $2, related.id, $4, $5 FROM unnest($3::text[]) AS related (id)
     ON CONFLICT (tenant, memory_id, related_memory_id, relation) DO NOTHING`,
    [tenant, input.memoryId, related, input.relation, input.reason ?? null],
  )
}

/** Removes the relations in which these memories are the related side (an undo of what recorded them). */
export async function dropMemoryRelationsTo(
  db: Queryable,
  tenant: string,
  relatedIds: readonly string[],
  relation: MemoryRelation,
): Promise<void> {
  if (relatedIds.length === 0) return
  await db.query(
    "DELETE FROM memory_relations WHERE tenant = $1 AND related_memory_id = ANY($2::text[]) AND relation = $3",
    [tenant, [...relatedIds], relation],
  )
}

export type MemoryEvidence = {
  readonly memoryId: string
  /** Distinct source entries that support the memory now (`live` or `stale` rows, inherited ones included). */
  readonly sources: number
  /** Supporting rows: one per source entry and quote, so two quotes in one file count twice. */
  readonly mentions: number
  /** Rows no longer supporting it (`retired`): earlier wordings and withdrawn sources still on record. */
  readonly former: number
}

/**
 * How much evidence stands behind each memory. Not stored: it is the count of rows, so it cannot drift from them.
 * Memories without rows are absent from the result.
 */
export async function readMemoryEvidence(db: Queryable, tenant: string, memoryIds: readonly string[]): Promise<readonly MemoryEvidence[]> {
  if (memoryIds.length === 0) return []
  const rows = await db.query<{ readonly memory_id: string; readonly sources: number; readonly mentions: number; readonly former: number }>(
    `SELECT memory_id,
            count(DISTINCT entry_id) FILTER (WHERE state IN ('live', 'stale'))::int AS sources,
            count(*) FILTER (WHERE state IN ('live', 'stale'))::int AS mentions,
            count(*) FILTER (WHERE state = 'retired')::int AS former
       FROM memory_provenance
      WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[])
      GROUP BY memory_id ORDER BY memory_id`,
    [tenant, [...memoryIds]],
  )
  return rows.rows.map((row) => ({ memoryId: row.memory_id, sources: row.sources, mentions: row.mentions, former: row.former }))
}

export type MemoryWriter = {
  readonly memoryId: string
  readonly entryId: string
  /** The version of the source entry whose write produced this support for the memory. */
  readonly versionId: string | null
  /**
   * False for a row written before migration 0140 (or by the previous engine version during a rolling upgrade): the
   * first version is not on record, and `versionId` is the version the quote was last located in, whose writer may be a
   * later editor of the source.
   */
  readonly exact: boolean
  readonly keyId?: string
  readonly client?: string
  readonly clientName?: string
  readonly clientVersion?: string
}

/**
 * Who wrote the sources a memory came from: one row per supporting source entry and quote, oldest first.
 *
 * A memory has no attribution columns of its own. A memory written directly is an entry with a version, and a distilled
 * one is produced by a job from a version of its source; in both cases the write that someone made is that version, and
 * `versions` records its key and client (migration 0140). `memory_provenance.written_version_id` keeps the link to that
 * version while `version_id` follows later versions that still carry the quote. Rows inherited through a merge are
 * included and name the merged memory's sources.
 *
 * Returns identifiers only. The caller decides who may see them (the request log's rule: a tenant admin with
 * `knowledge:manage`); no route exposes this yet.
 */
export async function readMemoryWriters(
  db: Queryable, tenant: string, memoryKind: MemoryKind, memoryIds: readonly string[],
): Promise<readonly MemoryWriter[]> {
  if (memoryIds.length === 0) return []
  const rows = await db.query<{
    readonly memory_id: string; readonly entry_id: string; readonly version_id: string | null; readonly exact: boolean
    readonly key_id: string | null; readonly client: string | null; readonly client_name: string | null; readonly client_version: string | null
  }>(
    `SELECT p.memory_id, p.entry_id, COALESCE(p.written_version_id, p.version_id) AS version_id,
            p.written_version_id IS NOT NULL AS exact, v.key_id, v.client, v.client_name, v.client_version
       FROM memory_provenance p
       LEFT JOIN versions v ON v.id = COALESCE(p.written_version_id, p.version_id) AND v.entry_id = p.entry_id
      WHERE p.tenant = $1 AND p.memory_kind = $2 AND p.memory_id = ANY($3::text[])
      ORDER BY p.memory_id, p.created_at, p.entry_id, p.quote_hash`,
    [tenant, memoryKind, [...new Set(memoryIds)]],
  )
  return rows.rows.map((row) => ({
    memoryId: row.memory_id, entryId: row.entry_id, versionId: row.version_id, exact: row.exact,
    ...(row.key_id === null ? {} : { keyId: row.key_id }),
    ...(row.client === null ? {} : { client: row.client }),
    ...(row.client_name === null ? {} : { clientName: row.client_name }),
    ...(row.client_version === null ? {} : { clientVersion: row.client_version }),
  }))
}

/** The entry was purged: every row that names it goes. Returns the fact memories that had rows on it. */
export async function dropEntryProvenance(db: Queryable, tenant: string, entryId: string): Promise<readonly string[]> {
  const removed = await db.query<{ readonly memory_id: string }>(
    `DELETE FROM memory_provenance WHERE tenant = $1 AND entry_id = $2
     RETURNING CASE WHEN memory_kind = 'fact' THEN memory_id END AS memory_id`,
    [tenant, entryId],
  )
  return [...new Set(removed.rows.flatMap((row) => row.memory_id === null ? [] : [row.memory_id]))]
}

/**
 * A memory was merged into `keepId`: the kept memory inherits the merged memory's supporting rows, so that its support
 * is known independently of its own entry. The merged memory's own rows are retired by the caller.
 */
export async function inheritMergedProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly keepId: string; readonly mergedIds: readonly string[] },
): Promise<void> {
  if (input.mergedIds.length === 0) return
  await db.query(
    `INSERT INTO memory_provenance (
       tenant, memory_kind, memory_id, entry_id, quote_hash, version_id, byte_start, byte_end, state, reason, origin, via_memory_id,
       written_version_id)
     SELECT p.tenant, 'fact', $2, p.entry_id, p.quote_hash, p.version_id, p.byte_start, p.byte_end, p.state, 'merged', 'merge', p.memory_id,
            p.written_version_id
       FROM memory_provenance p
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = ANY($3::text[]) AND p.origin = 'source'
        AND p.state IN ${SUPPORTING}
     ON CONFLICT (tenant, memory_kind, memory_id, entry_id, quote_hash) DO NOTHING`,
    [tenant, input.keepId, [...input.mergedIds]],
  )
}

/** Undoes `inheritMergedProvenance` for these merged memories. */
export async function releaseMergedProvenance(db: Queryable, tenant: string, mergedIds: readonly string[]): Promise<void> {
  if (mergedIds.length === 0) return
  await db.query(
    "DELETE FROM memory_provenance WHERE tenant = $1 AND memory_kind = 'fact' AND origin = 'merge' AND via_memory_id = ANY($2::text[])",
    [tenant, [...mergedIds]],
  )
}

export type EntryMemorySupport = {
  readonly memoryId: string
  /** Rows of this memory on the entry, by state. */
  readonly live: number
  readonly stale: number
  readonly trashed: number
  /** Seconds since the most recent of its rows on the entry became `stale`; null without stale rows. */
  readonly staleSeconds: number | null
  /** The status to restore, when a trash tombstoned the memory. */
  readonly memoryStatus: string | null
  /** The memory has a `live` or `stale` own-source row on another entry. */
  readonly supportedElsewhere: boolean
}

/** The fact memories with supporting rows on this entry, and how each is supported. */
export async function readEntryMemorySupport(db: Queryable, tenant: string, entryId: string): Promise<readonly EntryMemorySupport[]> {
  const rows = await db.query<{
    readonly memory_id: string; readonly live: number; readonly stale: number; readonly trashed: number
    readonly memory_status: string | null; readonly supported_elsewhere: boolean; readonly stale_seconds: number | null
  }>(
    `SELECT p.memory_id,
            count(*) FILTER (WHERE p.state = 'live')::int AS live,
            count(*) FILTER (WHERE p.state = 'stale')::int AS stale,
            count(*) FILTER (WHERE p.state = 'trashed')::int AS trashed,
            max(p.memory_status) AS memory_status,
            extract(epoch FROM now() - max(p.state_changed_at) FILTER (WHERE p.state = 'stale'))::float8 AS stale_seconds,
            EXISTS (
              SELECT 1 FROM memory_provenance other
               WHERE other.tenant = p.tenant AND other.memory_kind = 'fact' AND other.memory_id = p.memory_id
                 AND other.entry_id <> $2 AND other.origin = 'source' AND other.state IN ('live', 'stale')
            ) AS supported_elsewhere
       FROM memory_provenance p
      WHERE p.tenant = $1 AND p.entry_id = $2 AND p.memory_kind = 'fact' AND p.origin = 'source' AND p.state IN ${SUPPORTING}
      GROUP BY p.tenant, p.memory_id
      ORDER BY p.memory_id`,
    [tenant, entryId],
  )
  return rows.rows.map((row) => ({
    memoryId: row.memory_id,
    live: row.live,
    stale: row.stale,
    trashed: row.trashed,
    staleSeconds: row.stale_seconds,
    memoryStatus: row.memory_status,
    supportedElsewhere: row.supported_elsewhere,
  }))
}

/**
 * Undo of a request to forget (`cloud-api/forget-requests.ts`), after the memories were written back in effect
 * (`ingestFacts`, which rewrote their own-source rows): the rows still withdrawn at the user's request take the state
 * the entry they name gives them now, as if the request had never been made.
 *
 * - entry in the trash: `trashed` (`entry_trashed`);
 * - a row inherited from a merge: `live` when it still names the entry's current version, else `stale` until the next
 *   distillation of that entry settles it, as a publish leaves it (`reanchorEntryProvenance`);
 * - an own-source row the memory no longer cites: `retired` (`restated`), what `syncFactProvenance` writes for it.
 *
 * The saved status is cleared on every row: the memories are in effect again, nothing waits to be resumed.
 */
export async function restoreWithdrawnProvenance(db: Queryable, tenant: string, memoryIds: readonly string[]): Promise<void> {
  if (memoryIds.length === 0) return
  await db.query(
    `UPDATE memory_provenance p
        SET state = CASE WHEN e.deleted THEN 'trashed'
                         WHEN p.origin = 'merge' AND p.version_id IS NOT DISTINCT FROM e.current_version_id THEN 'live'
                         WHEN p.origin = 'merge' THEN 'stale'
                         ELSE 'retired' END,
            reason = CASE WHEN e.deleted THEN 'entry_trashed' WHEN p.origin = 'merge' THEN 'restored' ELSE 'restated' END,
            state_changed_at = now()
       FROM entries e
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = ANY($2::text[])
        AND p.state = 'retired' AND p.reason = 'user_request'
        AND e.tenant = p.tenant AND e.id = p.entry_id`,
    [tenant, [...memoryIds]],
  )
  await db.query(
    `UPDATE memory_provenance SET memory_status = NULL
      WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND memory_status IS NOT NULL`,
    [tenant, [...memoryIds]],
  )
}

/**
 * Undo of a request to forget for memories every source of which is in the trash: they stay tombstoned and their rows
 * become `trashed` with the status to restore, exactly what a trash leaves (`trashEntryProvenance`), so restoring the
 * entry brings them back and a purge removes them.
 */
export async function suspendWithdrawnProvenance(
  db: Queryable,
  tenant: string,
  memories: readonly { readonly id: string; readonly status: string }[],
): Promise<void> {
  if (memories.length === 0) return
  await db.query(
    `UPDATE memory_provenance p
        SET state = 'trashed', reason = 'entry_trashed', memory_status = prior.status, state_changed_at = now()
       FROM unnest($2::text[], $3::text[]) AS prior (id, status)
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = prior.id
        AND p.state = 'retired' AND p.reason = 'user_request'`,
    [tenant, memories.map((memory) => memory.id), memories.map((memory) => memory.status)],
  )
}

/** Clears the saved status once the memories were brought back. */
export async function clearSuspendedStatus(db: Queryable, tenant: string, memoryIds: readonly string[]): Promise<void> {
  if (memoryIds.length === 0) return
  await db.query(
    "UPDATE memory_provenance SET memory_status = NULL WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND memory_status IS NOT NULL",
    [tenant, [...memoryIds]],
  )
}

/**
 * SQL for "this fact is withdrawn at the user's request": it has a `retired` row whose reason is `user_request`. The
 * one test every reader and writer uses for it (`consolidation/directive-retirement.ts` writes it,
 * `cloud-api/forget-requests.ts` lists and undoes it, `cloud-api/memory-view.ts` leaves such a fact out when it is not
 * in effect). `fact` is an alias passed as a constant by the caller.
 */
export function withdrawnAtUserRequestSql(fact: string): string {
  return `EXISTS (SELECT 1 FROM memory_provenance withdrawn
                   WHERE withdrawn.tenant = ${fact}.tenant AND withdrawn.memory_kind = 'fact' AND withdrawn.memory_id = ${fact}.id
                     AND withdrawn.state = 'retired' AND withdrawn.reason = 'user_request')`
}

/** `memory_status` of the rows of a candidate withdrawn at the user's request (`withdrawStandingProvenance`). */
export const WITHDRAWN_CANDIDATE_STATUS = "candidate"

/**
 * A request to forget covers facts that are on record without being in effect: closed ones (corrected, rejected, merged
 * away or replaced) and candidates awaiting review. The fact row is left as it is (its `review_state` is what governance
 * reads to undo a correction or to erase it with its replacement); its rows say it is withdrawn:
 *
 * - closed: the rows are already `retired`; only the reason changes. `state_changed_at` stays, it is when the fact was
 *   closed and reads at an earlier moment rely on it once the request is undone.
 * - candidate: the rows become `retired` and remember that the fact was a candidate.
 *
 * Idempotent. `releaseStandingProvenance` is the way back.
 */
export async function withdrawStandingProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly closedIds: readonly string[]; readonly candidateIds: readonly string[] },
): Promise<void> {
  if (input.closedIds.length > 0) {
    await db.query(
      `UPDATE memory_provenance SET reason = 'user_request'
        WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND state = 'retired' AND reason <> 'user_request'`,
      [tenant, [...input.closedIds]],
    )
  }
  if (input.candidateIds.length > 0) {
    await db.query(
      `UPDATE memory_provenance
          SET state = 'retired', reason = 'user_request', memory_status = '${WITHDRAWN_CANDIDATE_STATUS}', state_changed_at = now()
        WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND state <> 'retired'`,
      [tenant, [...input.candidateIds]],
    )
    // Rows of a candidate that were retired before (a source it no longer cites) are marked too: one unmarked row would
    // not hide it, but a fact is withdrawn as a whole.
    await db.query(
      `UPDATE memory_provenance SET reason = 'user_request'
        WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND state = 'retired' AND reason <> 'user_request'`,
      [tenant, [...input.candidateIds]],
    )
  }
}

/**
 * Undo of `withdrawStandingProvenance`: closed facts read as closed again (`closed`), and the rows of candidates are
 * written again from their sources (`syncFactProvenance`), as when the candidate was first stored; rows it leaves
 * withdrawn (a row the candidate no longer cites, a row inherited from a merge) take the state their entry gives them
 * (`restoreWithdrawnProvenance`).
 */
export async function releaseStandingProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly closedIds: readonly string[]; readonly candidateIds: readonly string[] },
): Promise<void> {
  if (input.closedIds.length > 0) {
    await db.query(
      `UPDATE memory_provenance SET reason = 'closed', memory_status = NULL
        WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND state = 'retired' AND reason = 'user_request'`,
      [tenant, [...input.closedIds]],
    )
  }
  if (input.candidateIds.length > 0) {
    await syncFactProvenance(db, tenant, input.candidateIds)
    await restoreWithdrawnProvenance(db, tenant, input.candidateIds)
  }
}

/** Relation recording a forget made through the API (see `MEMORY_RELATIONS`). */
export const FORGOTTEN_RELATION = "forgotten" as const

const FORGET_HOLDER_PREFIX = "forget:"

/** The `memory_id` under which the forget of this memory is recorded. Not the id of any memory. */
export function forgetHolderId(memoryId: string): string {
  return `${FORGET_HOLDER_PREFIX}${memoryId}`
}

/** The same in SQL, for an expression that yields the memory's id. */
export function forgetHolderIdSql(memoryId: string): string {
  return `('${FORGET_HOLDER_PREFIX}' || ${memoryId})`
}

/** Who forgot a memory through the API: the principal, and the key when the call was made with one. */
export type ForgottenBy = { readonly principal_id: string; readonly key_id?: string }

const FORGOTTEN_REASON = "api"

/**
 * The `reason` of a `forgotten` row: `api`, followed after a colon by who forgot as JSON (`ForgottenBy`). Rows written
 * before it was recorded hold `api` alone. No migration: the column is free text, and nothing else reads it for this
 * relation.
 */
export function forgottenReason(by: ForgottenBy): string {
  return `${FORGOTTEN_REASON}:${JSON.stringify({ principal_id: by.principal_id, ...(by.key_id === undefined ? {} : { key_id: by.key_id }) })}`
}

/** Who forgot, read back from the `reason` of the memory's own `forgotten` row; undefined for rows written before. */
export function forgottenByOf(reason: string | null | undefined): ForgottenBy | undefined {
  if (reason == null || !reason.startsWith(`${FORGOTTEN_REASON}:`)) return undefined
  try {
    const parsed = JSON.parse(reason.slice(FORGOTTEN_REASON.length + 1)) as { principal_id?: unknown; key_id?: unknown }
    if (typeof parsed.principal_id !== "string") return undefined
    return { principal_id: parsed.principal_id, ...(typeof parsed.key_id === "string" ? { key_id: parsed.key_id } : {}) }
  } catch {
    return undefined
  }
}

/**
 * Records that `memoryId` was forgotten through the API together with `relatedIds`, and by whom. The memory itself is
 * always among the related ids: that row is what lists it as forgotten. Idempotent; the first time stands.
 */
export async function recordForgotten(
  db: Queryable,
  tenant: string,
  memoryId: string,
  relatedIds: readonly string[],
  by?: ForgottenBy,
): Promise<void> {
  await db.query(
    `INSERT INTO memory_relations (tenant, memory_id, related_memory_id, relation, reason)
     SELECT $1, $2, related.id, '${FORGOTTEN_RELATION}', $4 FROM unnest($3::text[]) AS related (id)
     ON CONFLICT (tenant, memory_id, related_memory_id, relation) DO NOTHING`,
    [tenant, forgetHolderId(memoryId), [...new Set([memoryId, ...relatedIds])], by === undefined ? FORGOTTEN_REASON : forgottenReason(by)],
  )
  // Memory events (`change-feed/feed.ts`): every memory this forget hides is forgotten, named by `memory_ref` only, and
  // its id leaves the events already written.
  await recordForgottenAtUserRequest(db, tenant, [memoryId, ...relatedIds])
}

/** The ids hidden by the forget of `memoryId` (itself included), in id order. Empty when it was not forgotten. */
export async function readForgottenWith(db: Queryable, tenant: string, memoryId: string): Promise<readonly string[]> {
  return (await db.query<{ readonly id: string }>(
    `SELECT related_memory_id AS id FROM memory_relations
      WHERE tenant = $1 AND memory_id = $2 AND relation = '${FORGOTTEN_RELATION}' ORDER BY related_memory_id`,
    [tenant, forgetHolderId(memoryId)],
  )).rows.map((row) => row.id)
}

/**
 * Ends the record of a forget: the memory was restored or erased. `keep` names hidden memories the caller could not
 * read: they stay forgotten under this record (`memory-forgetting.ts`), so a caller who can read them still finds them
 * to restore.
 */
export async function dropForgotten(
  db: Queryable,
  tenant: string,
  memoryId: string,
  options: { readonly keep?: readonly string[] } = {},
): Promise<void> {
  await db.query(
    `DELETE FROM memory_relations WHERE tenant = $1 AND memory_id = $2 AND relation = '${FORGOTTEN_RELATION}'
        AND related_memory_id <> ALL($3::text[])`,
    [tenant, forgetHolderId(memoryId), [...(options.keep ?? [])]],
  )
}

/**
 * SQL for "the forget of another memory hid this one": a `forgotten` link names it under a holder that is not its own.
 * `memory` is an alias with `tenant` and `id` (a fact or an entry), passed as a constant by the caller.
 */
export function forgottenWithAnotherSql(memory: string): string {
  return `EXISTS (SELECT 1 FROM memory_relations api_forgotten
                   WHERE api_forgotten.tenant = ${memory}.tenant AND api_forgotten.related_memory_id = ${memory}.id
                     AND api_forgotten.relation = '${FORGOTTEN_RELATION}' AND api_forgotten.memory_id <> ${forgetHolderIdSql(`${memory}.id`)})`
}

/** SQL join condition for "this memory was forgotten through the API under its own id"; `own` aliases `memory_relations`. */
export function forgottenOwnSql(own: string, memory: string): string {
  return `${own}.tenant = ${memory}.tenant AND ${own}.memory_id = ${forgetHolderIdSql(`${memory}.id`)}
      AND ${own}.related_memory_id = ${memory}.id AND ${own}.relation = '${FORGOTTEN_RELATION}'`
}

/** Whether something forgotten through the API hid this memory (under its own forget or another's). */
export async function isForgottenThroughApi(db: Queryable, tenant: string, memoryId: string): Promise<boolean> {
  const rows = await db.query(
    `SELECT 1 FROM memory_relations WHERE tenant = $1 AND related_memory_id = $2 AND relation = '${FORGOTTEN_RELATION}' LIMIT 1`,
    [tenant, memoryId],
  )
  return rows.rows.length > 0
}
