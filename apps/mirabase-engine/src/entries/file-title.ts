import type { Queryable, Transaction } from "@mirabase/database"
import { chunkIndexText, ftsDocument } from "@mirabase/lexical"

import { inBatches } from "../db/sql-batch.js"

/**
 * The name of a file in search. A file is indexed under its name: `documents.title` holds it, and every chunk's words
 * and vector are computed from it together with the text (`chunkIndexText`). The name in `captures.provenance.title` is
 * the one the version was written under and stays as history, so everything that indexes a version asks here for the
 * name the file has now.
 *
 * A rename (`renameFileInSearch`) writes the title and the words in its own transaction. The vectors need the embedding
 * model and follow in the projection job (`ingest/renamed-vectors.ts`). Until then `documents.meta.embedded_title`
 * holds the title they were computed with; it is absent when that is `documents.title`.
 */
export const EMBEDDED_TITLE_KEY = "embedded_title"

/** `documents.meta.title_source` when an ingest hook gave the title. Such a title is not the file's name. */
export const HOOK_TITLE_SOURCE = "ingest_hook"

const CHUNKS_PER_STATEMENT = 500

/**
 * Returns the title for a version of this entry. `title` is what the version itself says. It is replaced only when it
 * is the declared title and the entry is a file: a file is always written under its name. A title from a hook or from
 * the document stays.
 */
export async function currentTitle(db: Queryable, input: {
  readonly tenant: string
  readonly entryId: string
  readonly title: string | null
  readonly provenance: Readonly<Record<string, unknown>>
  readonly meta: Readonly<Record<string, unknown>> | undefined
}): Promise<string | null> {
  const declared = input.provenance["title"]
  if (input.title === null || typeof declared !== "string" || declared.trim() !== input.title.trim()) return input.title
  if (input.meta?.["title_source"] === HOOK_TITLE_SOURCE) return input.title
  const node = await db.query<{ readonly name: string }>(
    "SELECT name FROM path_nodes WHERE tenant = $1 AND entry_id = $2", [input.tenant, input.entryId],
  )
  return node.rows[0]?.name ?? input.title
}

/**
 * Carries a rename into search: the titles, the words of the chunks and the words of the text not processed yet. The
 * caller holds the entry row, which parse, index and publish lock before they store anything, so none of them stores
 * the old name afterwards.
 *
 * Only the versions search reads are touched, the current and the latest one. A document has at most `MAX_INDEX_CHUNKS`
 * chunks, and the text itself is not read again from storage, parsed, chunked or embedded.
 */
export async function renameFileInSearch(tx: Transaction, input: {
  readonly tenant: string
  readonly entryId: string
  readonly from: string
  readonly to: string
}): Promise<void> {
  const documents = await tx.query<{ readonly id: string }>(
    `UPDATE documents AS d
        SET title = $3,
            meta = CASE
              WHEN d.meta ->> '${EMBEDDED_TITLE_KEY}' = $3 THEN d.meta - '${EMBEDDED_TITLE_KEY}'
              WHEN d.meta ? '${EMBEDDED_TITLE_KEY}' THEN d.meta
              ELSE COALESCE(d.meta, '{}'::jsonb) || jsonb_build_object('${EMBEDDED_TITLE_KEY}', d.title)
            END
       FROM entries AS e, captures AS c
      WHERE e.tenant = $1 AND e.id = $2
        AND d.version_id IN (e.current_version_id, e.latest_version_id) AND c.version_id = d.version_id
        AND d.title IN ($4, btrim(c.provenance ->> 'title')) AND d.title <> $3
        AND d.meta ->> 'title_source' IS DISTINCT FROM '${HOOK_TITLE_SOURCE}'
      RETURNING d.id`,
    [input.tenant, input.entryId, input.to, input.from],
  )
  if (documents.rows.length > 0) {
    const chunks = await tx.query<{ readonly id: string; readonly text: string }>(
      "SELECT id, text FROM chunks WHERE entry_id = $1 AND document_id = ANY($2::text[]) ORDER BY id",
      [input.entryId, documents.rows.map((row) => row.id)],
    )
    for (const batch of inBatches(chunks.rows, CHUNKS_PER_STATEMENT)) {
      await tx.query(
        `UPDATE chunks SET fts = to_tsvector('simple', renamed.document)
           FROM unnest($1::text[], $2::text[]) AS renamed(id, document)
          WHERE chunks.id = renamed.id`,
        [batch.map((chunk) => chunk.id), batch.map((chunk) => ftsDocument(chunkIndexText(input.to, chunk.text)))],
      )
    }
  }
  const fresh = (await tx.query<{ readonly text: string }>(
    "SELECT text FROM entry_fresh_text WHERE tenant = $1 AND entry_id = $2", [input.tenant, input.entryId],
  )).rows[0]
  if (fresh === undefined) return
  await tx.query(
    "UPDATE entry_fresh_text SET fts = to_tsvector('simple', $3) WHERE tenant = $1 AND entry_id = $2",
    [input.tenant, input.entryId, ftsDocument(chunkIndexText(input.to, fresh.text))],
  )
}

/**
 * For the index stage, under the entry lock: the title the document has now, which a rename may have changed since
 * `embeddedTitle` was read, and the record of the title its new vectors were computed with.
 */
export async function settleEmbeddedTitle(tx: Transaction, documentId: string, embeddedTitle: string | null): Promise<string | null> {
  const row = (await tx.query<{ readonly title: string | null; readonly marked: string | null }>(
    `SELECT title, meta ->> '${EMBEDDED_TITLE_KEY}' AS marked FROM documents WHERE id = $1`, [documentId],
  )).rows[0]
  const title = row === undefined ? embeddedTitle : row.title
  const mark = title === embeddedTitle ? null : embeddedTitle
  if (row !== undefined && row.marked !== mark) {
    await tx.query(
      `UPDATE documents
          SET meta = (COALESCE(meta, '{}'::jsonb) - '${EMBEDDED_TITLE_KEY}')
                || jsonb_strip_nulls(jsonb_build_object('${EMBEDDED_TITLE_KEY}', $2::text))
        WHERE id = $1`,
      [documentId, mark],
    )
  }
  return title
}

/** The titles the vectors of these documents were computed with, for documents whose title has changed since. */
export async function readEmbeddedTitles(db: Queryable, documentIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  if (documentIds.length === 0) return new Map()
  const rows = await db.query<{ readonly id: string; readonly title: string }>(
    `SELECT id, meta ->> '${EMBEDDED_TITLE_KEY}' AS title FROM documents
      WHERE id = ANY($1::text[]) AND meta ? '${EMBEDDED_TITLE_KEY}'`,
    [[...documentIds]],
  )
  return new Map(rows.rows.map((row) => [row.id, row.title]))
}
