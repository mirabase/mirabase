/**
 * Citation ids: the label of one item in a search result, a context pack or an answer.
 *
 * Two forms exist. In `source` form the letter names where the item comes from and each letter counts from 1:
 *
 * - `f`: a passage of something stored (a file, note, saved page, conversation, table, recent change or skill);
 * - `k`: knowledge extracted from what is stored (a fact, an entity card);
 * - `m`: a memory (an item, a line of the memory view, a memory for the task, an agent profile);
 * - `x`: material that is not stored (a web result, the page being viewed, a connector result). Reserved: no `/v2`
 *   response has one, because an id is for what the caller can open.
 *
 * A number is left out when the text around the item already says that label in brackets, such as the unit `[m2]`.
 *
 * In `sequence` form, the one before 0.12.0, every item is `c1`, `c2`, ... in the order of the response. A request
 * asks for a form with `Prefer: citations=source` or `Prefer: citations=sequence` (`cloud-api/citation-preference.ts`).
 *
 * This module knows letters only. Which letter an item gets is decided where its kind is known:
 * `recall/context-router/citation-labels.ts` for packs and answers, the search route for hits.
 */
export type CitationForm = "sequence" | "source"

/** The form of a request that does not ask for one. Becomes `source` in 0.13.0. */
export const DEFAULT_CITATION_FORM: CitationForm = "sequence"

export type CitationLetter = "f" | "k" | "m" | "x"

/** Every id of either form: responses are validated with it and feedback accepts it. */
export const CITATION_ID_PATTERN = "^[cfkmx][1-9][0-9]*$"
export const CITATION_ID = new RegExp(CITATION_ID_PATTERN, "u")

/** The label shown as the example wherever a model or a reader is told what a label looks like. */
export function exampleCitation(form: CitationForm): string {
  return form === "source" ? "f1" : "c1"
}

/** `text` written with the `[c1]` example, with the example of `form`. */
export function withCitationExample(text: string, form: CitationForm): string {
  return form === "source" ? text.replaceAll("[c1]", `[${exampleCitation(form)}]`) : text
}

/**
 * Numbers items within each letter, in the order they are asked for. `taken` is how many numbers a letter has used
 * already; an id in `avoid` is never given.
 */
export function sourceCitationIds(
  taken: Partial<Record<CitationLetter, number>> = {}, avoid: ReadonlySet<string> = new Set(),
): (letter: CitationLetter) => string {
  const last = new Map<CitationLetter, number>(Object.entries(taken) as [CitationLetter, number][])
  return (letter) => {
    let next = (last.get(letter) ?? 0) + 1
    while (avoid.has(`${letter}${String(next)}`)) next += 1
    last.set(letter, next)
    return `${letter}${String(next)}`
  }
}

/** The form of a stored response, read from its ids; undefined when it has none. */
export function citationFormOf(ids: readonly string[]): CitationForm | undefined {
  const first = ids[0]
  return first === undefined ? undefined : first.startsWith("c") ? "sequence" : "source"
}
