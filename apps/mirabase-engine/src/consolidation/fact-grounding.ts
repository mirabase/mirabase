import type { DurableExtractionBatch } from "./consolidation-extraction.js"
import type { MemoryFactInput } from "../memory-model/facts.js"
import { quoteIndex } from "./quote-position.js"

/**
 * Facts the source text does not support.
 *
 * A field report on the self-hosted starter with a 0.5B local chat model: a file about a shop opening was distilled
 * into the confirmed memory "The product cache design sets the Redis TTL to 120 seconds.". That sentence was an example
 * in the extraction prompt (since replaced by a pattern); the model copied it. Nothing between the model reply and the
 * stored fact compared the fact with the text it was said to come from: a quote that is not in the text only produced
 * a provenance row without a position, and the fact was in effect.
 *
 * This is the deterministic backstop, for every model. A fact is grounded when the words of its statement are in the
 * source text:
 *
 * - `overlap` is the share of the statement's content words (words and numbers; for Chinese, Japanese and Korean the
 *   characters) that occur in the source, with plural and tense endings ignored. Dates the model may have computed and
 *   function words do not count.
 * - With a quote that stands in the source, the fact is anchored in the text and only has to share something with it
 *   (`QUOTED_OVERLAP`): a model rewords what it quotes, and in a conversation it adds what earlier turns said ("My
 *   salary there is 142k" becomes "User earns 142k a year at Corvid Systems").
 * - Without one, half of them: the quote was the evidence, and it is not there.
 * - A statement in another script than the source (a Chinese document, an English statement; Russian and English;
 *   Korean and Chinese) cannot be compared by words; it stands on its quote alone. So does a statement the caller
 *   asked for in a language of its own (`translated`: `memory_output_language` on a conversation), whatever the
 *   scripts: Spanish and English share an alphabet and few words.
 *
 * Ungrounded facts are dropped, with the relations that touch them. The thresholds are low on purpose: a reworded fact
 * of a real model shares nouns, names and numbers with the text, while a sentence from somewhere else shares almost
 * none. What this does not catch: a foreign sentence attached to a real quote that happens to share a few common words
 * with the text. User directives are judged by their own guard (`memory/directive-guard.ts`).
 */

const QUOTED_OVERLAP = 0.15
const UNQUOTED_OVERLAP = 0.5
/** A quote shorter than this proves nothing ("the", a name alone). A Chinese, Japanese or Korean character counts twice. */
const MIN_QUOTE_CHARS = 6
/** A word this long also counts when it stands inside a longer one of the source (compounds, identifiers). */
const SUBSTRING_CHARS = 5
/** Below this share of a script among the letters of a text, the text is not written in it; above a half, it is. */
const SCRIPT_SHARE = 0.1

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "are", "was", "were", "has", "have", "had", "its", "their", "his",
  "her", "will", "would", "can", "could", "should", "been", "being", "not", "but", "into", "onto", "over", "under", "than",
  "then", "they", "them", "there", "which", "who", "whom", "what", "when", "where", "while", "about", "after", "before",
  "also", "any", "all", "each", "per", "via", "user", "users", "document", "states", "says", "said", "does", "did",
])
/** Function characters of Chinese and Japanese that occur in any text. */
const CJK_STOP = new Set([..."的了是在和与及或也就都而及着把被这那有为以于之其中个们不很会要我你他她它用户はがをにでとものへやかなれるたしてい"])

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const WORD = /[\p{L}\p{N}]+/gu
/** Calendar dates as a model writes them: it may have resolved "yesterday" to one the text never states. */
const DATE = /\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*[日号]?(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?/gu

function normalized(text: string): string {
  return text.normalize("NFKC").toLowerCase()
}

/**
 * A word without its plural or tense ending, then without a final `e` and without a doubled last consonant, so that
 * `like`, `likes`, `liked` and `liking` are one form, and `run` and `running`. It is a key for comparison, not a word.
 */
function stem(word: string): string {
  let base = word
  for (const ending of ["ing", "ed", "es", "s"]) {
    if (word.length - ending.length >= 3 && word.endsWith(ending)) {
      base = word.slice(0, -ending.length)
      break
    }
  }
  if (base.length >= 4 && base.endsWith("e")) return base.slice(0, -1)
  const last = base[base.length - 1] ?? ""
  if (base.length >= 4 && /[^aeiou\d]/u.test(last) && last === base[base.length - 2]) return base.slice(0, -1)
  return base
}

type Tokens = { readonly words: readonly string[]; readonly characters: readonly string[] }

/** Words of other scripts and single characters of Chinese, Japanese and Korean, in order, with repeats. */
function tokens(text: string): Tokens {
  const words: string[] = []
  const characters: string[] = []
  for (const run of normalized(text).match(WORD) ?? []) {
    let word = ""
    for (const character of run) {
      if (CJK.test(character)) {
        if (word !== "") words.push(word)
        word = ""
        characters.push(character)
      } else {
        word += character
      }
    }
    if (word !== "") words.push(word)
  }
  return { words, characters }
}

function contentWord(word: string): boolean {
  if (/^\p{N}+$/u.test(word)) return word.length >= 2
  return word.length >= 3 && !STOPWORDS.has(word)
}

type SourceIndex = {
  readonly partialNumber: (quote: string, lower: string) => boolean
  readonly text: string
  readonly squeezed: string
  readonly stems: ReadonlySet<string>
  readonly characters: ReadonlySet<string>
  readonly cjkShare: number
  readonly script: string | undefined
}

/** Writing systems whose words cannot be found in a text of another one. Han and kana are one: Japanese uses both. */
const SCRIPTS: readonly (readonly [string, RegExp])[] = [
  ["latin", /\p{Script=Latin}/u], ["han", /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u], ["hangul", /\p{Script=Hangul}/u],
  ["cyrillic", /\p{Script=Cyrillic}/u], ["arabic", /\p{Script=Arabic}/u], ["greek", /\p{Script=Greek}/u],
  ["hebrew", /\p{Script=Hebrew}/u], ["devanagari", /\p{Script=Devanagari}/u], ["thai", /\p{Script=Thai}/u],
]
/** A source this long is judged by its beginning: the script of a document does not change with its length. */
const SCRIPT_SAMPLE_CHARS = 20_000

/** The writing system most letters of a text are in, when more than half of them are; undefined for a mixed text. */
function dominantScript(text: string): string | undefined {
  const counts = new Map<string, number>()
  let letters = 0
  for (const character of text.length > SCRIPT_SAMPLE_CHARS ? text.slice(0, SCRIPT_SAMPLE_CHARS) : text) {
    if (!/\p{L}/u.test(character)) continue
    letters += 1
    const script = SCRIPTS.find(([, pattern]) => pattern.test(character))?.[0]
    if (script !== undefined) counts.set(script, (counts.get(script) ?? 0) + 1)
  }
  for (const [script, count] of counts) if (count > letters / 2) return script
  return undefined
}

// Models often change the typography of a quote. These substitutions preserve offsets.
function plainPunctuation(text: string): string {
  return text.replace(/[“”„«»「」『』]/gu, "\"").replace(/[‘’]/gu, "'").replace(/[‐‑‒–—―]/gu, "-")
}

function squeeze(text: string): string {
  return plainPunctuation(normalized(text).replace(/[\s​]+/gu, ""))
}

function cjkShare(parts: Tokens): number {
  // Numbers are written the same way in every script and say nothing about which one a text is in.
  const letters = parts.characters.length + parts.words.reduce((sum, word) => sum + (/^\p{N}+$/u.test(word) ? 0 : word.length), 0)
  return letters === 0 ? 0 : parts.characters.length / letters
}

// Preserve separators between numbers. Removing all whitespace would turn "1 3" into "13".
function spaced(text: string): string {
  return plainPunctuation(text.replace(/[\s\u200b]+/gu, " "))
}

// Keep the same offsets as spaced(), retaining a line break in each whitespace
// run that contains one. Only a partial match with a stop needs this view.
function lineEnds(content: string, fold = false): (end: number) => boolean {
  let lines: string | undefined
  return (end) => {
    lines ??= (fold ? content.toLowerCase() : content).replace(/[\s\u200b]+/gu, (run) => /[\r\n\u2028\u2029]/u.test(run) ? "\n" : " ").trimEnd()
    return end === lines.length || lines[end] === "\n"
  }
}

function sourceIndex(content: string): SourceIndex {
  const parts = tokens(content)
  // Build these views only for copied numeric quotes, once per batch.
  let wrapped: string | undefined
  let folded: string | undefined
  const atEnd = lineEnds(content)
  const foldedEnd = lineEnds(content, true)
  return {
    partialNumber(quote, lower) {
      wrapped ??= spaced(content)
      // A differently cased unit ("Mb") must not override a partial hit with the original unit ("13 MB").
      const match = partialMatch(wrapped, quote, atEnd)
      if (match !== undefined) return match
      folded ??= wrapped.toLowerCase()
      return partialMatch(folded, lower, foldedEnd) ?? false
    },
    text: normalized(content),
    squeezed: squeeze(content),
    stems: new Set(parts.words.map(stem)),
    characters: new Set(parts.characters),
    cjkShare: cjkShare(parts),
    script: dominantScript(content),
  }
}

function quoteWeight(part: string): number {
  let weight = 0
  for (const character of part) weight += CJK.test(character) ? 2 : 1
  return weight
}

const OMISSION = /\.{3,}|…+/u

/** Whether the quote stands in the source; a quote shortened with an ellipsis stands when every part does. */
function quoteStands(source: SourceIndex, quote: string): boolean {
  const parts = quote.split(OMISSION).map(squeeze).filter((part) => part !== "")
  if (parts.length === 0 || parts.reduce((sum, part) => sum + quoteWeight(part), 0) < MIN_QUOTE_CHARS) return false
  return parts.every((part) => source.squeezed.includes(part))
}

export type FactGrounding = {
  readonly grounded: boolean
  /** Share of the statement's content words found in the source, when word overlap was evaluated. */
  readonly overlap: number | undefined
  readonly quoted: boolean
}

// After spacing, a line break before a final full stop is one space.
const FINAL_STOP = / ?[.。]$/u

/** No match is different from finding the quote only inside another number. */
function partialMatch(text: string, quote: string, atEnd: (end: number) => boolean): boolean | undefined {
  const bare = quote.replace(FINAL_STOP, "")
  if (bare !== quote) {
    // Prefer the full quote, with or without a line break before the stop.
    const stop = quote.slice(-1)
    const full = partialForms(text, [bare + stop, bare + " " + stop], true)
    // Even a partial hit with a dot (e.g. "13 March: release 2.5") can coexist
    // with a complete line without one ("3 March: release 2").
    if (full === false) return false
    if (full === true) return partialForms(text, [bare], false, atEnd) !== false
    // A space copied before the stop still gives a boundary. End of input also qualifies.
    const prefix = quote.slice(0, -1)
    if (prefix !== bare && !text.endsWith(bare)) {
      const spaced = partialForms(text, [prefix], false)
      if (spaced !== undefined) return spaced
    }
  }
  // The source can say "release 20" without the copied stop. Check the number again.
  return partialForms(text, [bare], false)
}

function partialForms(text: string, forms: readonly string[], stopped: boolean, atEnd?: (end: number) => boolean): boolean | undefined {
  let partial = false
  for (const form of forms) {
    const endsInLetter = !stopped && /[a-z]$/iu.test(form)
    let hit = text.indexOf(form)
    while (hit >= 0) {
      const whole = quoteIndex(text, form, true, hit)
      if (whole !== hit) partial = true
      if (whole < 0) break
      // A prefix of ASP.NET, 2.5 or launchpad cannot outweigh a partial date elsewhere.
      const end = whole + form.length
      const embeddedDot = /^ ?\.[\p{L}\p{N}]/u.test(text.slice(stopped ? end - 1 : end))
      if (!embeddedDot && (atEnd === undefined || atEnd(end)) && !(endsInLetter && /[a-z]/iu.test(text.charAt(end)))) return false
      hit = text.indexOf(form, whole + 1)
    }
  }
  return partial || undefined
}

/**
 * Word overlap cannot justify copying "March 3" from "March 30", even if the extractor cites that fragment
 * repeatedly. Leave a different statement or any independent quote to the ordinary grounding checks.
 */
function copiesPartialNumber(source: SourceIndex, fact: MemoryFactInput): boolean {
  const sources = fact.sources
  if (!sources?.length) return false
  let statement: string | undefined
  const copies = new Set<string>()
  let hasStop = false
  for (const { quote: raw } of sources) {
    if (!raw) continue
    // An ellipsis at either edge leaves one excerpt. Keep spaces between numbers.
    const [quote, more] = raw.split(OMISSION).map((part) => spaced(part).trim()).filter(Boolean)
    if (!quote) continue
    if (more) return false
    const bare = quote.replace(FINAL_STOP, "")
    if (!/^[0-9]|[0-9]$/u.test(bare)) return false
    statement ??= spaced(fact.statement).trim().toLowerCase().replace(FINAL_STOP, "")
    if (statement !== bare.toLowerCase()) return false
    if (quote !== bare) hasStop = true
    copies.add(quote)
  }
  for (const quote of copies) {
    // A shorter copy of the same sentence cannot undo the boundary supplied by its full stop.
    if (hasStop && !FINAL_STOP.test(quote)) continue
    if (!source.partialNumber(quote, quote.toLowerCase())) return false
  }
  return copies.size > 0
}

function judge(source: SourceIndex, fact: MemoryFactInput, translated = false): FactGrounding {
  if (copiesPartialNumber(source, fact)) return { grounded: false, overlap: undefined, quoted: false }
  const quoted = (fact.sources ?? []).some((cited) => cited.quote !== undefined && quoteStands(source, cited.quote))
  const parts = tokens(fact.statement.replace(DATE, " "))
  const words = parts.words.filter(contentWord)
  const characters = parts.characters.filter((character) => !CJK_STOP.has(character))
  // Another script than the source's: the words cannot match, so the quote decides alone.
  const statementShare = cjkShare(parts)
  const statementScript = dominantScript(fact.statement)
  const crossScript = (statementShare < SCRIPT_SHARE && source.cjkShare > 0.5)
    || (statementShare > 0.5 && source.cjkShare < SCRIPT_SHARE)
    || (statementScript !== undefined && source.script !== undefined && statementScript !== source.script)
  if (crossScript) return { grounded: quoted, overlap: undefined, quoted }
  const total = words.length + characters.length
  if (total === 0) return { grounded: quoted, overlap: undefined, quoted }
  const found = words.filter((word) => source.stems.has(stem(word)) || (word.length >= SUBSTRING_CHARS && !/^\p{N}+$/u.test(word) && source.text.includes(word))).length
    + characters.filter((character) => source.characters.has(character)).length
  const overlap = found / total
  // Written in a language the caller chose: the words need not be the source's, so a quote that stands is enough.
  if (translated && quoted) return { grounded: true, overlap, quoted }
  return { grounded: overlap >= (quoted ? QUOTED_OVERLAP : UNQUOTED_OVERLAP), overlap, quoted }
}

/** Whether the source text supports the fact (see the file comment). An empty source supports nothing. */
export function factGrounding(content: string, fact: MemoryFactInput, translated = false): FactGrounding {
  return judge(sourceIndex(content), fact, translated)
}

/**
 * Drops the facts of a distilled batch that the source text does not support, with the relations that touch them.
 * Facts of `exemptKinds` are kept as they are. `translated`: the statements were asked for in a language of the
 * caller's choice, so a fact with a quote that stands is kept whatever its words. Returns the batch unchanged when
 * every fact is grounded, and when the source has no text to compare with (nothing can be judged then).
 */
export function withoutUngroundedFacts(
  batch: DurableExtractionBatch,
  content: string,
  exemptKinds: readonly string[] = [],
  translated = false,
): { readonly batch: DurableExtractionBatch; readonly dropped: number; readonly unquoted: number } {
  if (content.trim() === "" || batch.facts.length === 0) return { batch, dropped: 0, unquoted: 0 }
  const source = sourceIndex(content)
  const judged = batch.facts.filter((fact) => !exemptKinds.includes(fact.kind)).map((fact) => ({ id: fact.id, ...judge(source, fact, translated) }))
  const dropped = new Set(judged.filter((fact) => !fact.grounded).map((fact) => fact.id))
  if (dropped.size === 0) return { batch, dropped: 0, unquoted: 0 }
  return {
    batch: {
      facts: batch.facts.filter((fact) => !dropped.has(fact.id)),
      relations: batch.relations.filter((relation) => !dropped.has(relation.subjectFactId) && !dropped.has(relation.objectFactId)),
    },
    dropped: dropped.size,
    unquoted: judged.filter((fact) => !fact.grounded && !fact.quoted).length,
  }
}
