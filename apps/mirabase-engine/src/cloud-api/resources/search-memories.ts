import { z } from "zod"

import type { Queryable } from "@mirabase/database"
import { lexicalQuery } from "@mirabase/lexical"

import type { Engine } from "../../engine.js"
import { statementKey } from "../../memory-model/statement-key.js"
import { DIRECTIVE_KIND } from "../../memory/directive-guard.js"
import { currentValuesFirst, excludedAttachments, factsCarriedByChunks } from "../../recall/carried-facts.js"
import type { RoutedMemory } from "../memory-view.js"

/**
 * `output: "memories"` on `POST /v2/retrieval/search`: the same retrieval, answered with memory statements instead
 * of passages, for callers that put results straight into a prompt and pay for every token.
 *
 * Nothing is ranked here. The passages are found, authorised and ordered as for any search; this module only turns
 * them into the statements they stand for: a hit that is itself a written memory (the search finds those with
 * `include: ["memory"]`) gives that memory, and a passage
 * gives the confirmed memories distilled from it (`factsCarriedByChunks`). A passage nothing was distilled from
 * contributes nothing, so this output can be empty where the default one is not.
 */
export const SearchMemorySchema = z.object({
  id: z.string(),
  kind: z.string(),
  text: z.string(),
  entry_id: z.string(),
  path: z.string().optional(),
  url: z.string().optional(),
  occurred_at: z.string().optional(),
  modified_at: z.string().optional(),
  /** On a written team memory: who wrote it (`PassageTimes.author`). */
  author: z.string().optional(),
  valid_from: z.string().optional(),
  valid_to: z.string().optional(),
  replaced_by: z.object({ id: z.string(), text: z.string() }).strict().optional(),
  /** On a distilled memory with a custom type of its Space: as on `GET /v2/memories` (`readConfirmedFactMemories`). */
  custom_type: z.string().optional(),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
}).strict()

export type SearchMemory = Readonly<z.infer<typeof SearchMemorySchema>>

/** A passage that many memories were distilled from gives at most this many, the ones closest to the query first. */
export const MAX_MEMORIES_PER_PASSAGE = 5

export type MemorySourceHit = {
  readonly chunkId: string
  readonly entryId: string
  readonly text: string
  /** Set when the hit is a written memory (an Entry with a memory kind), whose text is the statement. */
  readonly memoryKind: string | undefined
  /** The fact the hit was found through, when it came in by the fact projection. */
  readonly factId: string | undefined
  readonly path?: string | undefined
  readonly url?: string | undefined
  readonly occurredAt?: string | undefined
  readonly modifiedAt?: string | undefined
  readonly author?: string | undefined
}

/**
 * Which of these Entries are written memories, and of what kind. The ids must already be authorised: this reads one
 * column and judges nothing.
 */
export async function readEntryMemoryKinds(db: Queryable, tenantId: string, entryIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  if (entryIds.length === 0) return new Map()
  const rows = await db.query<{ readonly id: string; readonly memory_kind: string }>(
    "SELECT id, memory_kind FROM entries WHERE tenant = $1 AND id = ANY($2::text[]) AND memory_kind IS NOT NULL",
    [tenantId, [...entryIds]],
  )
  return new Map(rows.rows.map((row) => [row.id, row.memory_kind]))
}

function sourceFields(hit: MemorySourceHit): Pick<SearchMemory, "entry_id" | "path" | "url" | "occurred_at" | "modified_at" | "author"> {
  return {
    entry_id: hit.entryId,
    ...(hit.path === undefined ? {} : { path: hit.path }),
    ...(hit.url === undefined ? {} : { url: hit.url }),
    ...(hit.occurredAt === undefined ? {} : { occurred_at: hit.occurredAt }),
    ...(hit.modifiedAt === undefined ? {} : { modified_at: hit.modifiedAt }),
    ...(hit.author === undefined ? {} : { author: hit.author }),
  }
}

/**
 * `hits` are the delivered passages in rank order; `read` returns the memories the caller may read (the judgement of
 * `GET /v2/memories/{id}`) and is called once. The result keeps rank order, lists each memory and each sentence once,
 * puts a current value ahead of the value it replaced, and stops at `limit`.
 */
export async function searchMemoriesOf(input: {
  readonly engine: Engine
  readonly query: string
  readonly limit: number
  readonly checkWindows?: boolean
  readonly hits: readonly MemorySourceHit[]
  readonly read: (factIds: readonly string[]) => Promise<ReadonlyMap<string, RoutedMemory>>
}): Promise<readonly SearchMemory[]> {
  const passages = input.hits.filter((hit) => hit.memoryKind === undefined)
  const carried = passages.length === 0 ? new Map<string, readonly string[]>() : await factsCarriedByChunks(input.engine, passages.map((hit) => hit.chunkId))
  const wanted = [...new Set(passages.flatMap((hit) => [...(hit.factId === undefined ? [] : [hit.factId]), ...(carried.get(hit.chunkId) ?? [])]))]
  const readable = wanted.length === 0 ? new Map<string, RoutedMemory>() : await input.read(wanted)
  const terms = lexicalQuery(input.query, undefined, { dropStopwords: true }).terms.map((term) => term.toLowerCase())
  const overlap = (text: string): number => {
    const lowered = text.toLowerCase()
    return terms.filter((term) => lowered.includes(term)).length
  }
  const listed: { readonly memory: SearchMemory }[] = []
  const seenIds = new Set<string>()
  const seenStatements = new Set<string>()
  const add = (memory: SearchMemory): void => {
    // A forget request is listed under `/v2/forget-requests`, not served as a memory: its statement restates what the
    // user asked to forget.
    if (memory.kind === DIRECTIVE_KIND) return
    // One statement distilled from two Entries is listed once.
    const key = statementKey(memory.text)
    if (seenIds.has(memory.id) || seenStatements.has(key)) return
    seenIds.add(memory.id)
    seenStatements.add(key)
    listed.push({ memory })
  }
  const selected = new Map<string, readonly RoutedMemory[]>()
  for (const hit of passages) {
    const projected = hit.factId === undefined ? undefined : readable.get(hit.factId)
    const others = (carried.get(hit.chunkId) ?? [])
      .flatMap((factId) => factId === hit.factId ? [] : readable.get(factId) ?? [])
      .map((memory) => ({ memory, overlap: overlap(memory.text) }))
      .sort((left, right) => right.overlap - left.overlap)
    // Memories that share words with the query when any do; otherwise all of them: a query in another language, or
    // one matched by meaning, shares none, and an empty answer would be worse than a few short statements.
    const matching = others.some((other) => other.overlap > 0) ? others.filter((other) => other.overlap > 0) : others
    const chosen = [...(projected === undefined ? [] : [projected]), ...matching.map((other) => other.memory)].slice(0, MAX_MEMORIES_PER_PASSAGE)
    selected.set(hit.chunkId, chosen)
  }
  // Drop unsupported pairs before deduplication so the same fact can still be served from its own passage.
  const excluded = input.checkWindows ? await excludedAttachments(input.engine, [...selected].flatMap(([chunkId, memories]) =>
    memories.map((memory) => ({ chunkId, factId: memory.id })))) : undefined
  for (const hit of input.hits) {
    if (hit.memoryKind !== undefined) {
      add({ id: hit.entryId, kind: hit.memoryKind, text: hit.text, ...sourceFields(hit) })
      continue
    }
    for (const memory of selected.get(hit.chunkId) ?? []) {
      if (!excluded?.get(hit.chunkId)?.has(memory.id)) add({ ...memory, ...sourceFields(hit) })
    }
  }
  return currentValuesFirst(listed).slice(0, input.limit).map((item) => item.memory)
}
