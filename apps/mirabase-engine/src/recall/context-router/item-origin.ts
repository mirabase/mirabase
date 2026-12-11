import { counter, type Counter } from "../../observability/metrics.js"

/**
 * Identity kept at the exit.
 *
 * Packing knows which chunks a context item was cut from and which distilled facts those chunks carry, but the item it
 * returns used to keep only the text. Code downstream then had to recover the identity by checking whether the item
 * text contains the first sentence of a passage (`servedFactsOf`, `explainRoutedItems` in `route-context.ts`,
 * `factPassagesOf` and `showsPlacedChunk` in `assemble.ts`), which a repeated first sentence, an excerpt or a narrowed
 * table can fool.
 *
 * `ITEM_ORIGIN` carries it on the item instead. Like `WHOLE_TEXT` (`graded-detail.ts`) it is a symbol key: object spread
 * copies it, `JSON.stringify` and zod leave it out, so it never reaches a response body and the token count does not
 * change. Code that rebuilds an item field by field (`routedItemOf`) carries it by hand; an item whose text a forget
 * request masked drops it (`withoutWholeTextWhereMasked`), so a masked item is matched on what it shows, as before.
 *
 * `MIRABASE_CONTEXT_ITEM_ORIGIN` (`off` / `shadow` / `on`, default `shadow`) decides who wins:
 *
 * - `shadow`: the first-sentence rule decides as before; the origin is computed beside it and every disagreement counts
 *   in `mirabase_context_item_origin_mismatch_total` (label `consumer`). Responses are unchanged.
 * - `on`: an item with an origin is matched by it; an item without one (whole tables, fresh-buffer items) by the
 *   first-sentence rule.
 * - `off`: the first-sentence rule alone, no comparison.
 *
 * Phase C of the design (owner's approval) turns it on once the count stays at zero on the evaluation and held-out sets,
 * and then drops `keepHead`.
 */
export const ITEM_ORIGIN: unique symbol = Symbol("itemOrigin")

export type ItemOrigin = {
  /** The version the item's text was packed from. */
  readonly versionId: string
  /** The chunks of the passage the item was cut from (a merged passage has several), best-ranked first. */
  readonly chunkIds: readonly string[]
  /** Distilled facts whose projection was the hit of one of those chunks. */
  readonly factIds: readonly string[]
  /** Where the item's text is in the version's document, in code points (`[start, end)`), when packing knew it. */
  readonly textOffset?: { readonly start: number; readonly end: number }
}

export type WithItemOrigin = { readonly [ITEM_ORIGIN]?: ItemOrigin }

export function originOf(item: WithItemOrigin): ItemOrigin | undefined {
  return item[ITEM_ORIGIN]
}

export const CONTEXT_ITEM_ORIGIN_ENV = "MIRABASE_CONTEXT_ITEM_ORIGIN"

export type ItemOriginMode = "off" | "shadow" | "on"

const MODES: readonly ItemOriginMode[] = ["off", "shadow", "on"]

export function contextItemOriginMode(env: Readonly<Record<string, string | undefined>>): ItemOriginMode {
  const value = env[CONTEXT_ITEM_ORIGIN_ENV]?.trim()
  if (value === undefined || value === "") return "shadow"
  const mode = MODES.find((candidate) => candidate === value)
  if (mode === undefined) throw new Error(`${CONTEXT_ITEM_ORIGIN_ENV} must be one of: ${MODES.join(", ")}`)
  return mode
}

/** The four places that match items back to chunks. A closed set: it is the metric's only label. */
export type OriginConsumer = "served_facts" | "explain" | "fact_memory" | "placed"

let mismatches: Counter | undefined

/** Registered on first use, like the other context metrics (`metrics.ts`). */
function mismatchCounter(): Counter {
  mismatches ??= counter(
    "mirabase_context_item_origin_mismatch_total",
    "Context items the item origin and the first-sentence match disagree on, by consumer.",
    ["consumer"],
  )
  return mismatches
}

/**
 * Picks the answer for one item and records a disagreement. `bySentence` is the rule used so far; `byOrigin` is undefined
 * when the item has no origin, and is not called in `off` mode. Answers are compared with `same`.
 */
export function chooseByOrigin<T>(
  mode: ItemOriginMode,
  consumer: OriginConsumer,
  bySentence: () => T,
  byOrigin: (() => T) | undefined,
  same: (left: T, right: T) => boolean,
): T {
  const sentence = bySentence()
  if (mode === "off" || byOrigin === undefined) return sentence
  const origin = byOrigin()
  if (!same(sentence, origin)) mismatchCounter().inc({ consumer })
  return mode === "on" ? origin : sentence
}

/** Equality of two id lists as sets. */
export function sameIds(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left)
  const b = new Set(right)
  return a.size === b.size && [...a].every((id) => b.has(id))
}
