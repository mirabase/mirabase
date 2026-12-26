import { countContextTokens } from "../../adapters/context-tokenizer.js"
import { snapEnd } from "@mirabase/text-boundaries"
import { focusTerms } from "../passage-focus.js"

/**
 * The part of a just-written text that goes into a context pack when the whole text does not fit.
 *
 * A version that is not indexed yet has no chunks, so there is no passage to pack: this cuts one out of the buffered
 * text, whole sentences around the one that matches the task best. Lexical, a pure function, no model.
 */

const sentences = new Intl.Segmenter("und", { granularity: "sentence" })

/** Longest piece, in characters: a table without sentence ends, or one endless line, is cut into pieces of this size. */
const PIECE_CHARS = 240
/** Of the room, the part spent on the text before the best sentence: one token in this many. */
const BEFORE_SHARE = 4
/** Longest first line that counts as a title without a heading mark. */
const TITLE_LINE_CHARS = 80
const OMITTED = "…"

type Piece = { readonly start: number; readonly end: number }

function piecesOf(text: string): readonly Piece[] {
  const pieces: Piece[] = []
  for (const { index, segment } of sentences.segment(text)) {
    const end = index + segment.length
    let start = index
    while (end - start > PIECE_CHARS) {
      const at = snapEnd(text, start + PIECE_CHARS, PIECE_CHARS / 2)
      // A cut never falls inside a surrogate pair.
      const cut = /[\uDC00-\uDFFF]/u.test(text.charAt(at)) ? at - 1 : at
      pieces.push({ start, end: cut })
      start = cut
    }
    pieces.push({ start, end })
  }
  return pieces
}

/** The first line, when it is a heading or a short line that is not a sentence. */
function titleLineOf(text: string): string {
  const line = text.trimStart().split("\n", 1)[0]?.trim() ?? ""
  return line.startsWith("#") || (line.length <= TITLE_LINE_CHARS && !/[.!?。！？；;]$/u.test(line)) ? line.slice(0, PIECE_CHARS) : ""
}

/**
 * The piece that matches the task best, the first one on a tie. Words of the file's name and of its title line do not
 * tell one place in the file from another and are left out, unless the task has no others (the title line would win for
 * every question that names the document); a word counts less the more pieces it is in.
 */
function bestPiece(text: string, pieces: readonly Piece[], task: string, title: string): number {
  const terms = focusTerms(task)
  const named = `${title}\n${titleLineOf(text)}`.normalize("NFKC").toLowerCase()
  const telling = terms.filter((term) => !named.includes(term))
  const lowered = pieces.map(({ start, end }) => text.slice(start, end).normalize("NFKC").toLowerCase())
  const scores = pieces.map(() => 0)
  for (const term of telling.length === 0 ? terms : telling) {
    const holders = lowered.flatMap((piece, index) => piece.includes(term) ? [index] : [])
    for (const index of holders) scores[index] = (scores[index] ?? 0) + 1 / holders.length
  }
  return scores.reduce((best, score, index) => score > (scores[best] ?? 0) ? index : best, 0)
}

/**
 * The passage around the best match, within `maxTokens` and accepted by `fits` (which measures the item as it will be
 * delivered), with `…` where text is left out. `undefined` when not even the best piece fits.
 */
export function passageAround(
  text: string, options: { readonly task: string; readonly title: string; readonly maxTokens: number; readonly fits: (passage: string) => boolean },
): string | undefined {
  const pieces = piecesOf(text)
  if (pieces.length === 0) return undefined
  const best = bestPiece(text, pieces, options.task, options.title)
  // Only the pieces next to the passage are counted, not the whole text.
  const size = (index: number): number => {
    const piece = pieces[index]
    return piece === undefined ? Infinity : countContextTokens(text.slice(piece.start, piece.end))
  }
  let first = best, last = best
  let before = 0, after = size(best)
  if (after > options.maxTokens) return undefined
  for (;;) {
    const room = options.maxTokens - before - after
    const above = size(first - 1), below = size(last + 1)
    if (above <= room && (below > room || (before + above) * BEFORE_SHARE <= before + above + after)) { first -= 1; before += above }
    else if (below <= room) { last += 1; after += below }
    else break
  }
  const rendered = (from: number, to: number): string => {
    const start = pieces[from]?.start ?? 0, end = pieces[to]?.end ?? text.length
    return `${from > 0 ? OMITTED : ""}${text.slice(start, end).trim()}${to < pieces.length - 1 ? OMITTED : ""}`
  }
  // Escapes and the marks can cost more than the pieces did on their own: give back from the longer end. The passages
  // tried are nested, so the longest one that fits is found by halving: each test counts a whole passage, and one test
  // per piece took seconds on a long text of short quoted lines.
  const passages: (readonly [number, number])[] = [[first, last]]
  while (first < last) {
    if (last - best >= best - first) last -= 1
    else first += 1
    passages.push([first, last])
  }
  let low = 0, high = passages.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    const [from, to] = passages[middle] ?? [best, best]
    if (options.fits(rendered(from, to))) high = middle
    else low = middle + 1
  }
  const found = passages[low]
  return found === undefined ? undefined : rendered(...found)
}
