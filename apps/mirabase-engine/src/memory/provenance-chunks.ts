import type { Queryable } from "@mirabase/database"

/**
 * The one rule for "which chunk supports this fact".
 *
 * Chunk ids are not stored with a memory: they are random and are replaced whenever a version is chunked again. A
 * memory's place in its source is a byte range of a document (`memory_provenance.byte_start`/`byte_end`, or, for a
 * quote looked up at query time, the byte where it starts), and the chunk that supports it is the chunk of the same
 * version whose byte range (`chunks.char_start`/`char_end`, UTF-8 bytes despite the name) holds the first byte of that
 * range. A quote that crosses a chunk boundary therefore resolves to the chunk it starts in, as before this module.
 *
 * Every SQL that maps a fact to a chunk builds its condition here: context packing's standing rules
 * (`recall/context-router/sources.ts`), quote location during recall (`recall/source-quote-support.ts`) and the
 * read-only trace (`processing/trace-origin.ts`). `provenance-chunks.test.ts` scans the source for another copy.
 */

/** SQL: the chunk `chunk` holds byte `byte` of its version's document. Unparenthesised. */
export function chunkHoldsByteCondition(chunk: string, byte: string): string {
  return `${chunk}.char_start <= ${byte} AND ${byte} < ${chunk}.char_end`
}

/**
 * SQL join condition: chunk `chunk` supports provenance row `provenance` (an alias of `memory_provenance`) at the
 * version the row names. A row not located (`byte_start` NULL) has no chunk.
 */
export function provenanceChunkJoinSql(chunk: string, provenance: string): string {
  return `${chunk}.entry_id = ${provenance}.entry_id AND ${chunk}.version_id = ${provenance}.version_id
          AND ${provenance}.byte_start IS NOT NULL AND ${chunkHoldsByteCondition(chunk, `${provenance}.byte_start`)}`
}

export type ProvenanceChunk = {
  readonly memoryId: string
  readonly entryId: string
  readonly versionId: string
  readonly chunkId: string
  readonly byteStart: number
  readonly byteEnd: number
}

/**
 * The chunks that support these fact memories through their own `live` provenance rows, at the version each row names.
 * Identifiers and offsets only; the caller decides who may see them. Ordered by memory, entry and position.
 */
export async function resolveProvenanceChunks(
  db: Queryable,
  tenant: string,
  memoryIds: readonly string[],
): Promise<readonly ProvenanceChunk[]> {
  if (memoryIds.length === 0) return []
  const rows = await db.query<{
    readonly memory_id: string; readonly entry_id: string; readonly version_id: string; readonly chunk_id: string
    readonly byte_start: number; readonly byte_end: number
  }>(
    `SELECT p.memory_id, p.entry_id, p.version_id, c.id AS chunk_id, p.byte_start, p.byte_end
       FROM memory_provenance p
       JOIN chunks c ON ${provenanceChunkJoinSql("c", "p")}
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = ANY($2::text[]) AND p.state = 'live'
      ORDER BY p.memory_id, p.entry_id, p.byte_start, c.id`,
    [tenant, [...new Set(memoryIds)]],
  )
  return rows.rows.map((row) => ({
    memoryId: row.memory_id, entryId: row.entry_id, versionId: row.version_id, chunkId: row.chunk_id,
    byteStart: row.byte_start, byteEnd: row.byte_end,
  }))
}
