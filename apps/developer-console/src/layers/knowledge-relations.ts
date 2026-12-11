/**
 * The knowledge layer's concept/relation view, as pure functions. Built only from what the API records:
 * - a fact and the sources that state it (`GET /v2/knowledge/items/{id}?view=evidence`: each quote's Entry and path);
 * - relations between facts (`GET /v2/memories/{id}/related`, `memory_linking`): `updates` (a newer value of the same
 *   attribute, or an approved supersede), `supports` (both rest on the same quote), `merged_from` (an approved merge).
 *   `extends`, `derives` and `contradicts` are in the vocabulary; the service writes none of them yet.
 * Entities (people, places, products) have their own view since 2026-12-04 (`KnowledgeEntities.tsx`), so
 * they are not nodes here. The view says so.
 */
import type { FactItem, MemoryRelation, RelatedMemory } from "../knowledge-api.ts"

export type FactRecord = {
  readonly fact: FactItem
  readonly sources: readonly { readonly entry_id: string; readonly path?: string; readonly quote?: string }[]
  readonly related: readonly RelatedMemory[]
}

export type RelationNode =
  | { readonly kind: "source"; readonly id: string; readonly label: string; readonly y: number }
  | { readonly kind: "fact"; readonly id: string; readonly label: string; readonly y: number; readonly loaded: boolean }

export type RelationEdge =
  | { readonly kind: "states"; readonly from: string; readonly to: string; readonly quote?: string }
  | { readonly kind: "relation"; readonly relation: MemoryRelation; readonly from: string; readonly to: string; readonly origin: "rule" | "dream" }

export type RelationGraph = { readonly sources: readonly RelationNode[]; readonly facts: readonly RelationNode[]; readonly edges: readonly RelationEdge[] }

const sourceKey = (entryId: string): string => `src:${entryId}`
const factKey = (memoryId: string): string => `mem:${memoryId}`

/**
 * Facts on the right, the sources that state them on the left, in the order the facts are given; a related memory that
 * is not one of the loaded facts becomes a fact node of its own (`loaded: false`). Relation pairs are listed once:
 * `supports` has no direction, `updates` points from the newer value to the older.
 */
export function relationGraph(records: readonly FactRecord[]): RelationGraph {
  const facts: { id: string; label: string; loaded: boolean }[] = []
  const factIndex = new Map<string, number>()
  const addFact = (memoryId: string, label: string, loaded: boolean) => {
    const key = factKey(memoryId)
    if (factIndex.has(key)) return key
    factIndex.set(key, facts.length)
    facts.push({ id: key, label, loaded })
    return key
  }
  for (const record of records) addFact(record.fact.memory_id, record.fact.text, true)
  const sources: { id: string; label: string; firstFact: number }[] = []
  const sourceIndex = new Map<string, number>()
  const edges: RelationEdge[] = []
  const pairs = new Set<string>()
  for (const record of records) {
    const fact = factKey(record.fact.memory_id)
    for (const source of record.sources) {
      const key = sourceKey(source.entry_id)
      if (!sourceIndex.has(key)) {
        sourceIndex.set(key, sources.length)
        sources.push({ id: key, label: source.path ?? source.entry_id, firstFact: factIndex.get(fact) ?? 0 })
      }
      if (!pairs.has(`${key}>${fact}`)) {
        pairs.add(`${key}>${fact}`)
        edges.push({ kind: "states", from: key, to: fact, ...(source.quote === undefined ? {} : { quote: source.quote }) })
      }
    }
    for (const link of record.related) {
      if (link.depth !== 1) continue
      const other = addFact(link.memory.id, link.memory.text, false)
      const [from, to] = link.relation === "supports"
        ? [fact, other].sort()
        : link.direction === "out" ? [fact, other] : [other, fact]
      const pair = `${link.relation}:${from ?? ""}>${to ?? ""}`
      if (from === undefined || to === undefined || from === to || pairs.has(pair)) continue
      pairs.add(pair)
      edges.push({ kind: "relation", relation: link.relation, from, to, origin: link.origin })
    }
  }
  const spread = (count: number, at: number): number => (count <= 1 ? 0.5 : at / (count - 1))
  const orderedSources = [...sources].sort((a, b) => a.firstFact - b.firstFact)
  return {
    sources: orderedSources.map((source, at) => ({ kind: "source", id: source.id, label: source.label, y: spread(orderedSources.length, at) })),
    facts: facts.map((fact, at) => ({ kind: "fact", id: fact.id, label: fact.label, y: spread(facts.length, at), loaded: fact.loaded })),
    edges,
  }
}

/** Counts by relation, for the legend: only relations that occur are listed. */
export function relationCounts(graph: RelationGraph): ReadonlyMap<MemoryRelation, number> {
  const counts = new Map<MemoryRelation, number>()
  for (const edge of graph.edges) if (edge.kind === "relation") counts.set(edge.relation, (counts.get(edge.relation) ?? 0) + 1)
  return counts
}

/** A fact's row in the graph, in viewBox units, when the pointer is a mouse. */
export const RELATION_ROW = 34
/** The hit band is the row less 4 units (2 above and below), so neighbouring rows never share a point. */
const ROW_GAP = 4
/** Apple's minimum target, in CSS pixels. */
const TOUCH_TARGET = 44

/**
 * The row height for the graph, in viewBox units. Under a finger each fact's band must be 44 px on screen at the scale
 * the graph is drawn at (it scales with its column: 0.75 to 1.4 of the viewBox), so the rows grow as the graph shrinks.
 */
export function relationRow(coarse: boolean, scale: number): number {
  if (!coarse || !(scale > 0)) return RELATION_ROW
  return Math.max(RELATION_ROW, Math.ceil(TOUCH_TARGET / scale) + ROW_GAP)
}
