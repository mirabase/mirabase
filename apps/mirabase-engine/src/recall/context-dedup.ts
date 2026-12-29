import type { ContextPassage } from "./context-passages.js"

const normalized = (text: string): string => text.normalize("NFKC").replace(/[\p{Z}\s]+/gu, "")
// Digits, symbols and negation can reverse a conclusion even when they are a small part of a long passage; similarity
// must not drown them out.
const sensitive = (text: string): string => (text.normalize("NFKC").match(/[+\-−±<>=≤≥≠%‰]+|\d+(?:[.,]\d+)*|\b(?:not|never|no)\b|不|未|无|非|否/giu) ?? []).join("|")
/** A passage left out as almost the same as `of`, a better one that is packed. */
export type NearCopy = { readonly passage: ContextPassage; readonly of: ContextPassage }
/** A normalized text and its set of five-character grams; the set is built on first use. */
type Shape = { readonly text: string; grams?: Set<string> }
const shapeOf = (text: string): Shape => ({ text: normalized(text) })
const gramsOf = (shape: Shape): Set<string> =>
  shape.grams ??= new Set(Array.from({ length: shape.text.length - 4 }, (_, i) => shape.text.slice(i, i + 5)))
type Likeness = "equal" | "near" | "distinct"
function likeness(left: string, right: string, marksOf: (text: string) => string, shapes: (text: string) => Shape): Likeness {
  if (marksOf(left) !== marksOf(right)) return "distinct"
  const a = shapes(left), b = shapes(right)
  if (a.text === b.text) return "equal"
  // Long passages with very high overlap are near copies: reposts, or one form filled in twice. One name or one word can
  // still make them disagree, so a near copy is not a repeat. Short texts are always distinct.
  if (Math.min(a.text.length, b.text.length) < 80) return "distinct"
  const x = gramsOf(a), y = gramsOf(b)
  let intersection = 0
  for (const gram of x) if (y.has(gram)) intersection += 1
  return intersection / Math.max(x.size, y.size) >= 0.96 ? "near" : "distinct"
}
const ids = (passage: ContextPassage): readonly string[] => passage.chunkIds ?? [passage.hit.chunk_id]
type Conflicts = readonly (readonly [string, string])[]
const inConflict = (conflicts: Conflicts, a: ContextPassage, b: ContextPassage): boolean => conflicts.some(([x, y]) =>
  (ids(a).includes(x) && ids(b).includes(y)) || (ids(a).includes(y) && ids(b).includes(x)))

/**
 * Merges the adjacent and overlapping chunks of one version, in source order. Table rows and the two sides of a conflict
 * stay apart. The merged passage takes the best chunk's score.
 */
export function joinPassages(passages: readonly ContextPassage[], conflicts: Conflicts = []): ContextPassage[] {
  const merged: ContextPassage[] = []
  for (const passage of [...passages].sort((a, b) => a.hit.entry_id.localeCompare(b.hit.entry_id) || a.hit.version_id.localeCompare(b.hit.version_id) || (a.start ?? 0) - (b.start ?? 0))) {
    const previous = merged.at(-1)
    const content = passage.hit.context?.content
    const table = passage.hit.evidence?.locators.some((locator) => (locator.type === "table_cell" || locator.type === "table-cell")) === true
    if (!table && previous !== undefined && !previous.hit.evidence?.locators.some((locator) => (locator.type === "table_cell" || locator.type === "table-cell")) &&
        previous.hit.entry_id === passage.hit.entry_id && previous.hit.version_id === passage.hit.version_id &&
        previous.start !== undefined && previous.end !== undefined && passage.start !== undefined && passage.end !== undefined &&
        content !== undefined && !inConflict(conflicts, previous, passage) &&
        (passage.start <= previous.end || content.slice(previous.end, passage.start).trim() === "")) {
      const end = Math.max(previous.end, passage.end)
      const keepsPrevious = previous.hit.score >= passage.hit.score
      merged[merged.length - 1] = { hit: keepsPrevious ? previous.hit : passage.hit,
        start: previous.start, end, text: content.slice(previous.start, end), chunkIds: [...ids(previous), ...ids(passage)],
        // The merged passage takes the best chunk's score; remember where that chunk's own passage starts.
        anchorStart: keepsPrevious ? previous.anchorStart ?? previous.start : passage.start }
    } else merged.push(passage)
  }
  return merged
}

/**
 * Runs after authorization and reranking. Both sides of a conflict are kept. Explicit historical versions are selected
 * by the permission SQL, not swapped here.
 *
 * Merging first sorts by entry id, so passages with equal scores would end up in id order, and ids are random.
 * `tieBreak` gives equal scores the caller's order: the developer API routes pass it (candidates from recent changes
 * tie, and their order is recency); `/v1` does not, and its ordering is unchanged.
 *
 * `passages` are the ones to pack. `nearCopies` are left out of them because they are almost the same as a better one;
 * their text differs, so the caller can still give them when there is room. Best first, each text once. A side of a
 * conflict is never among them: it would come without its conflict flag.
 */
export function deduplicateContext(
  passages: readonly ContextPassage[],
  conflicts: Conflicts = [],
  tieBreak?: (a: ContextPassage, b: ContextPassage) => number,
): { readonly passages: ContextPassage[]; readonly nearCopies: NearCopy[] } {
  // Adjacent and overlapping chunks are merged in source order first, then rerank scores are restored; rerank order
  // must not drop bridging chunks.
  const merged = joinPassages(passages, conflicts)
  const kept: ContextPassage[] = []
  const nearCopies: NearCopy[] = []
  // Sensitive marks are computed once per passage: the comparison below is pairwise, and recomputing both sides each
  // time is slow with many candidates.
  const marks = new Map<string, string>()
  const marksOf = (text: string): string => {
    let value = marks.get(text)
    if (value === undefined) {
      value = sensitive(text)
      marks.set(text, value)
    }
    return value
  }
  // Normalized texts and their gram sets are cached for the same reason: rebuilding both sets for every comparison
  // dominates this step.
  const shapes = new Map<string, Shape>()
  const shapesOf = (text: string): Shape => {
    let value = shapes.get(text)
    if (value === undefined) {
      value = shapeOf(text)
      shapes.set(text, value)
    }
    return value
  }
  for (const passage of merged.sort((a, b) => b.hit.score - a.hit.score || (tieBreak?.(a, b) ?? 0))) {
    const sameText = (other: ContextPassage): boolean =>
      marksOf(other.text) === marksOf(passage.text) && shapesOf(other.text).text === shapesOf(passage.text).text
    let near: ContextPassage | undefined
    const duplicate = kept.some((other) => {
      if (inConflict(conflicts, other, passage)) return false
      if (other.hit.entry_id === passage.hit.entry_id && other.hit.version_id !== passage.hit.version_id) return false
      const source = passage.hit.context?.canonicalUrl
      if (source != null && source !== "" && other.hit.entry_id !== passage.hit.entry_id && source === other.hit.context?.canonicalUrl) return true
      // One near copy is enough to know; after it only an equal text matters.
      if (near !== undefined) return sameText(other)
      const like = likeness(other.text, passage.text, marksOf, shapesOf)
      if (like === "near") near = other
      return like === "equal"
    })
    if (duplicate) continue
    if (near === undefined) kept.push(passage)
    else if (!conflicts.some((pair) => pair.some((id) => ids(passage).includes(id))) && !nearCopies.some((copy) => sameText(copy.passage))) nearCopies.push({ passage, of: near })
  }
  return { passages: kept, nearCopies }
}
