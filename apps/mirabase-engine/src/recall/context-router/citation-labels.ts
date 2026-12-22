import { sourceCitationIds, type CitationLetter } from "../../contracts/citation-ids.js"
import { labelsQuotedIn } from "../answer-citations.js"
import type { RoutedItem, SELECTION_REASONS } from "./assemble.js"
import type { ContextSource } from "./plan.js"

/**
 * Names the items of a finished pack by their source (`contracts/citation-ids.ts`). Packing, metering and the
 * `afterRetrieve` hooks work on `c1`, `c2`, ...; this runs once, last, and changes only the ids and the references to
 * them. Selection, order and token counts stay as they were: a label of either form is the same number of tokens
 * (`citation-labels.test.ts`).
 */

/** The letter of an item that has no reason of its own to be something else. A new source must be added here. */
const LETTER_OF_SOURCE: Readonly<Record<ContextSource, CitationLetter>> = {
  memory: "m",
  agent_profile: "m",
  skills: "f",
  files: "f",
  changes: "f",
  knowledge: "f",
}

/**
 * Reasons that say the item is not a passage of its source: a fact with its quote, an entity card. `undefined` means
 * the source decides. A new reason must be added here.
 */
const LETTER_OF_REASON: Readonly<Record<(typeof SELECTION_REASONS)[number], CitationLetter | undefined>> = {
  knowledge: "k",
  knowledge_entity: "k",
  task: undefined,
  clause: undefined,
  need: undefined,
  coverage: undefined,
  named_file: undefined,
  suggested_file: undefined,
  recent_change: undefined,
  standing: undefined,
  fresh_buffer: undefined,
  skill_index: undefined,
  agent_profile: undefined,
  whole_table: undefined,
  computed_table: undefined,
  position: undefined,
}

/**
 * A passage with a `memory` attached stays `f`: the label names the thing quoted. An item kind without a letter
 * throws: a label that names the wrong source is worse than a failing test.
 */
export function citationLetterOf(item: Pick<RoutedItem, "source" | "selected_by">): CitationLetter {
  const reason = item.selected_by?.split(":", 1)[0]
  if (reason !== undefined && !Object.hasOwn(LETTER_OF_REASON, reason)) throw new Error(`no citation letter for items selected by ${reason}`)
  const letter = (reason === undefined ? undefined : LETTER_OF_REASON[reason as keyof typeof LETTER_OF_REASON]) ?? LETTER_OF_SOURCE[item.source]
  if (letter === undefined) throw new Error(`no citation letter for items of source ${item.source}`)
  return letter
}

/**
 * What a renderer needs besides the pack to label its memory lines. All of them share one counter with the memory
 * items: the view first, so its labels are the same whatever the task, then the memories for the task, then the items.
 */
export type SourceLabels = {
  /**
   * Lines of the memory view the caller has, in this pack or, when `have_memory_etag` matched, from an earlier one:
   * its prompt still shows them as `m1`, `m2`, ..., so nothing else in this pack may use those labels.
   */
  readonly viewLines: number
}

export type SourceLabelled<T> = {
  readonly items: readonly T[]
  readonly labels: SourceLabels
  /** Lines of memory with a label but no item (`m1` to `m<memoryLines>`): the view and the memories for the task. */
  readonly memoryLines: number
  /** The id each item had as `c<n>`, by its new id. */
  readonly sequenceIds: ReadonlyMap<string, string>
  /** Labels the items or the text around them say in brackets themselves; no item has one of them. */
  readonly quoted: ReadonlySet<string>
}

/**
 * `around`: the other text a reader sees with the items (the task, the memory lines, the conversation). Memory lines keep
 * their labels whatever the text says: a caller may hold them from an earlier pack.
 */
export function labelledBySource<T extends RoutedItem>(
  items: readonly T[], viewLines: number, taskLines: number, around: readonly string[] = [],
): SourceLabelled<T> {
  const memoryLines = viewLines + taskLines
  // Every string of an item is scanned: text, title, path, and the memory it carries.
  const quoted = labelsQuotedIn([JSON.stringify(items), ...around])
  const next = sourceCitationIds({ m: memoryLines }, quoted)
  const renamed = new Map(items.map((item) => [item.citation_id, next(citationLetterOf(item))]))
  const nameOf = (id: string): string => renamed.get(id) ?? id
  return {
    items: items.map((item) => ({
      ...item,
      citation_id: nameOf(item.citation_id),
      ...(item.newer_source === undefined ? {} : { newer_source: nameOf(item.newer_source) }),
      ...(item.flags === undefined ? {} : { flags: item.flags.map((flag) => flag.type === "conflict" ? { ...flag, citation_id: nameOf(flag.citation_id) } : flag) }),
    })),
    labels: { viewLines },
    memoryLines,
    sequenceIds: new Map([...renamed].map(([sequence, named]) => [named, sequence])),
    quoted,
  }
}
