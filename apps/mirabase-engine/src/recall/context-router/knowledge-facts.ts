/**
 * Knowledge items in the context pack (`MIRABASE_CONTEXT_KNOWLEDGE`).
 *
 * With the knowledge layer on (`MIRABASE_KNOWLEDGE_MAP`), a fact extracted from a document is a knowledge item: one
 * statement, the quote it rests on, the file and version, and how many independent sources state it
 * (`docs/knowledge-layer.md`). When a retrieved passage carries such a fact (`carried-facts.ts`) and the fact covers
 * what the passage contributes to the task, the pack gives the fact instead of the passage: the item's text becomes the
 * sentences of its quotes (from the first to the last, when several of the fact's quotes lie in the passage), read
 * verbatim from the same version (so the citation, the offsets and every later check
 * work as for any passage), and the attached memory carries the statement and its source counts. A passage no fact covers
 * stays a passage. Server-computed table aggregates and table rows are never replaced.
 *
 * This module is pure apart from the switch: which facts are document facts the caller can read, and their counts, are
 * read by the caller (`KnowledgeFactReader`) through the knowledge layer's own visibility.
 */
import { SOURCE_QUOTE_WHITESPACE } from "@mirabase/evidence"

import type { ChunkHit } from "../chunk-hit.js"
import { contextPassages } from "../context-passages.js"
import { contextSourceIndex } from "../context-source-index.js"
import { focusTerms } from "../passage-focus.js"
import type { RoutedFactMemory } from "./assemble.js"

export const CONTEXT_KNOWLEDGE_ENV = "MIRABASE_CONTEXT_KNOWLEDGE"

type Env = Readonly<Record<string, string | undefined>>

/**
 * Whether the context pack uses knowledge items. Takes effect only where the knowledge layer is on (the developer API
 * and `MIRABASE_KNOWLEDGE_MAP=on`); elsewhere packing is unchanged whatever the value. Only `on` and `off` are accepted
 * and anything else fails at startup (`engine.ts`). Unset means `on` (`CONTEXT_KNOWLEDGE_DEFAULT`): in a real-model
 * evaluation of the distillation chain it answered every question the
 * passages answered, with about 17% fewer pack tokens; `off` is the rollback.
 */
export const CONTEXT_KNOWLEDGE_DEFAULT = "on"

export function contextKnowledgeEnabled(env: Env): boolean {
  const value = env[CONTEXT_KNOWLEDGE_ENV]?.trim().toLowerCase() ?? ""
  if (value !== "" && value !== "on" && value !== "off") throw new Error(`${CONTEXT_KNOWLEDGE_ENV}=${value} is invalid; expected on or off`)
  const on = (value === "" ? CONTEXT_KNOWLEDGE_DEFAULT : value) === "on"
  return on && env["MIRABASE_DEVELOPER_API"]?.trim() === "on" && env["MIRABASE_KNOWLEDGE_MAP"]?.trim() === "on"
}

/** A document fact the caller can read, as the knowledge layer counts it (`GET /v2/knowledge/items/{id}`). */
export type KnowledgeFact = {
  /** The fact's quotes from the entry it was distilled from, verbatim. */
  readonly quotes: readonly string[]
  /** Files the caller can read that state the same statement, and how many independent sources they are. */
  readonly files: number
  readonly independent: number
}

/**
 * Reads the document facts among `facts` (fact id with the entry it was distilled from). A fact that is not a document
 * fact of the project cell, or that the caller cannot read, is absent. Visibility is the knowledge layer's.
 */
export type KnowledgeFactReader = (facts: readonly { readonly factId: string; readonly entryId: string }[]) => Promise<ReadonlyMap<string, KnowledgeFact>>

/** What the pack shows of a knowledge item beside its quote: the fact and its source counts. */
export type KnowledgeMark = { readonly factId: string; readonly files: number; readonly independent: number }

/**
 * Render just enough of the source beyond the chunk to check a quote that starts here and finishes in the
 * overlap of the next chunk. As in chunkSpans, a run of whitespace with a paragraph break becomes one blank
 * line, and a lone carriage return becomes a newline. Scan each gap once for all quotes on this hit.
 */
function joinedTail(hit: ChunkHit, quotes: readonly string[]): string {
  const to = hit.locator?.charEnd
  if (hit.context == null || to == null) return ""
  const limit = quotes.reduce((max, quote) => quote.includes("\n") ? Math.max(max, quote.length - 1) : max, 0)
  if (limit === 0) return ""
  const { content } = hit.context
  const index = contextSourceIndex(hit.context)
  if (to <= 0 || to >= index.bytes.length) return ""
  const spaces = /\s+/uy
  let tail = ""
  let at = index.utf16AtByte(to)
  while (at < content.length && tail.length < limit) {
    spaces.lastIndex = at
    const gap = spaces.exec(content)?.[0]
    if (gap === undefined) {
      tail += content[at++]!
      continue
    }
    // Spaces between two newlines do not separate paragraphs. The chunker's separator also matches CRLF.
    tail += /[\r\n]{2}/u.test(gap) ? "\n\n" : gap.slice(0, limit - tail.length).replaceAll("\r", "\n")
    at += gap.length
  }
  return tail
}

/** A unique complete source range, "keep" when narrowing is ambiguous, or undefined if no copy starts here. */
function quoteRange(hit: ChunkHit, quote: string, tail: string): { readonly start: number; readonly end: number } | "keep" | undefined {
  const content = hit.context?.content
  const from = hit.locator?.charStart
  const to = hit.locator?.charEnd
  if (content === undefined || from == null || to == null || to <= from) return undefined
  const trimmed = trimQuote(quote)
  if (trimmed === "") return undefined
  const needle = Buffer.from(trimmed)
  // A citation belongs to the chunk where it starts, even if its last bytes are in the next chunk.
  const bytes = contextSourceIndex(hit.context!).bytes.subarray(0, to + needle.length - 1)
  const at = bytes.indexOf(needle, from)
  // The chunker joins paragraphs with a blank line. A quote may match only that rendering, or match
  // twice there and just once in the source. Neither gives us a unique byte range to narrow to.
  if (trimmed.includes("\n")) {
    // Each side is shorter than the quote, so a match must start in this chunk and end after it.
    if (tail !== "" && (hit.text.slice(1 - trimmed.length) + tail.slice(0, trimmed.length - 1)).includes(trimmed)) return "keep"
    const inText = hit.text.indexOf(trimmed)
    if (inText >= 0 && (at < 0 || hit.text.indexOf(trimmed, inText + 1) >= 0)) return "keep"
  }
  if (at < 0) return undefined
  if (at + needle.length > to || bytes.indexOf(needle, at + 1) >= 0) return "keep"
  return { start: at, end: at + needle.length }
}

const QUOTE_WHITESPACE = new Set([...SOURCE_QUOTE_WHITESPACE])

/** The quote without leading and trailing whitespace, as the projection branch trims it (`btrim`). A scan, no regex. */
function trimQuote(quote: string): string {
  let start = 0
  let end = quote.length
  while (start < end && QUOTE_WHITESPACE.has(quote[start] ?? "")) start += 1
  while (end > start && QUOTE_WHITESPACE.has(quote[end - 1] ?? "")) end -= 1
  return quote.slice(start, end)
}

function matched(terms: readonly string[], text: string): ReadonlySet<string> {
  const lowered = text.normalize("NFKC").toLowerCase()
  return new Set(terms.filter((term) => lowered.includes(term)))
}

/** Lines of a passage that carry its content: headings are context the item's path and title already give. */
function bodyOf(text: string): string {
  return text.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n")
}

/** A question term that names a thing by its number (`hy-2025-011`, `v2.1`): Latin letters, digits and joiners, with a digit. */
const IDENTIFIER_TERM = /^(?=.*\d)[a-z0-9_.-]+$/u
/** A labelled field: a short key, a colon, one value (`- 合同编号：HY-2025-011`, `Contract No.: HY-2025-011`). */
const FIELD_LINE = /^[^:]{1,40}:\s*(\S+)$/u
/** The same field as a row of a two-column table (`| 合同编号 | HY-2025-011 |`). */
const FIELD_ROW = /^\|[^|]{1,40}\|\s*([^\s|]+)\s*\|$/u

/** The value of a line that is one labelled field, without Markdown marks and the punctuation that ends a sentence. */
function fieldValue(line: string): string | undefined {
  const plain = line.normalize("NFKC").replace(/[*`]/gu, "").trim()
  return (FIELD_LINE.exec(plain) ?? FIELD_ROW.exec(plain))?.[1]?.replace(/[.,;。、]+$/u, "").toLowerCase()
}

/**
 * Whether the quote states only which document it is from: every question term in it is an identifier or is already in
 * the item's label. A field whose value is an identifier the question itself gives is not counted at all:
 * "合同编号：HY-2025-011" for "HY-2025-011合同金额是多少" repeats the number the question gave and says nothing about the
 * amount, which the passage states as 合同总价.
 */
function namesOnly(terms: readonly string[], quote: string, label: ReadonlySet<string>): boolean {
  const identifiers = new Set(terms.filter((term) => IDENTIFIER_TERM.test(term)))
  if (matched(terms, quote).size === 0) return false
  const said = quote.split(/\n+/u).filter((line) => {
    const value = fieldValue(line)
    return value === undefined || !identifiers.has(value)
  }).join("\n")
  return [...matched(terms, said)].every((term) => label.has(term) || identifiers.has(term))
}

const CURRENCY = "(?:EUR|USD|RMB|CNY|GBP|JPY|HKD|CHF|KRW|SGD|TWD|AUD|CAD|INR)"
const CURRENCY_WORD = "(?:元|欧元|美元|人民币|英镑|日元|港元|港币|新台币|韩元|瑞士法郎|新加坡元|澳元|加元|卢比)"
/** A sum with a currency, a figure in 万/亿, or a figure right after a word for a sum (`合同总价：860,000`). */
const AMOUNT = new RegExp([
  `[¥￥$€£₩₹]\\s*\\d`,
  `\\b${CURRENCY}\\s*\\d`,
  `${CURRENCY_WORD}\\s*\\d`,
  `\\d[\\d,.]{0,30}\\s{0,3}(?:[万亿]|${CURRENCY_WORD}|(?:\\b(?:thousand|million|billion)\\s+)?\\b(?:${CURRENCY}|dollars?|euros?|pounds?|francs?|yen|yuan)\\b)`,
  `[零壹贰叁肆伍陆柒捌玖拾佰仟〇一二三四五六七八九十百千万亿]{1,20}${CURRENCY_WORD}`,
  "(?:金额|总价|总额|价款|价格|单价|费用|\\b(?:amount|price|cost|fee|total)\\b)[^\\d\\n]{0,8}\\d",
].join("|"), "iu")

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
/** Where a numeric date may begin and end: not inside a word, a number with letters or a longer figure. A range or a time may follow. */
const NUMBER_START = "(?<![\\w./]|[a-z][\\w.-]{0,20}-)"
const DATE_END = "(?=t\\d|(?!\\w|-[a-z]|[./]\\d))"
const DATE = new RegExp([
  "\\d{4}\\s*年",
  // Not inside a longer number: `HY-2025-11` is a contract and `2025.11.3-rc` a release, neither is a date.
  `${NUMBER_START}\\d{4}[-/.]\\d{1,2}(?:[-/.]\\d{1,2})?${DATE_END}`,
  // With the year last, whichever of day and month comes first: `03/14/2026`, `14.03.2026`.
  `${NUMBER_START}\\d{1,2}([-/.])\\d{1,2}\\1\\d{4}${DATE_END}`,
  "\\d{1,2}\\s*月\\s*\\d{1,2}\\s*[日号]",
  `\\b${MONTH}\\.?\\s+(?:\\d{1,2}(?:st|nd|rd|th)?|\\d{4})\\b`,
  `\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b`,
].join("|"), "iu")

/** Calendar dates in Chinese, taken out before looking for a duration: `2025年3月1日` holds no 年, 月 or 日 of length. */
const CJK_DATE = /\d{4}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*[日号])?)?|\d{1,2}\s*月\s*\d{1,2}\s*[日号]/gu
const DURATION = /(?:\d+|[一二三四五六七八九十两半]+)\s*(?:个?月|个?工作日|个?自然日|个?小时|年|天|日|周|分钟)|\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|thirty|sixty|ninety)(?:\s*\([a-z0-9-]{1,20}\))?[\s-]*(?:years?|months?|weeks?|(?:(?:business|working|calendar)[\s-]+)?days?|hours?|minutes?)\b/iu

const statesAmount = (text: string): boolean => AMOUNT.test(text)
const statesDate = (text: string): boolean => DATE.test(text)
const statesDuration = (text: string): boolean => DURATION.test(text.replace(CJK_DATE, " "))

/** What kind of value a question asks for, and whether a text has one. A term may be given as a length or by its end. */
const ASKED_VALUES: readonly { readonly asks: RegExp; readonly states: (text: string) => boolean }[] = [
  {
    asks: /金额|总价|总额|价款|价格|单价|合同额|报价|预算|租金|定金|押金|违约金|费用|多少钱|多少元|人民币|\b(?:amounts?|prices?|costs?|fees?|budget|deposit|rent|salary|(?:contract|order|total) value|how much)\b/iu,
    states: statesAmount,
  },
  {
    // "When" asks for a date at the start of a clause or after a verb of asking, not in "what to do when it fails".
    asks: /什么时候|何时|哪天|哪一天|哪年|几号|几月|日期|\b(?:what date|which (?:day|date|year)|dates?|deadline)\b|(?:^|[,;:.?!]\s*|\b(?:and|or|know|me|say|says|since|until|till|by|from)\s+)when\b/iu,
    states: statesDate,
  },
  {
    asks: /多长时间|多久|多长|几年|几个月|几天|多少天|多少个?(?:工作日|月)|质保期|保修期|\b(?:how long|how many (?:(?:business|working|calendar) )?(?:days|weeks|months|years|hours|minutes)|duration|(?:warranty|notice|trial|probation|grace) period)\b/iu,
    states: statesDuration,
  },
  {
    asks: /期限|有效期|合同期|租期|账期|\b(?:validity|(?:contract|lease|loan|payment|initial|renewal) (?:term|period))\b/iu,
    states: (text) => statesDuration(text) || statesDate(text),
  },
]

/**
 * Whether the question asks for an amount, a date or a term that the passage states and the quote does not. The passage
 * may use another word for it (合同总价 for 金额), so the question's terms alone cannot tell. Only the kind of value is
 * compared: a quote with another amount than the one asked for (the deposit for the total) still counts as having one.
 */
function dropsAskedValue(task: string, body: string, quote: string): boolean {
  const asked = task.normalize("NFKC"), passage = body.normalize("NFKC"), said = quote.normalize("NFKC")
  return ASKED_VALUES.some(({ asks, states }) => asks.test(asked) && states(passage) && !states(said))
}

/** A question for a reason. Not "what is the reason code": only the noun with what it explains. */
const ASKS_WHY = /\b(?:why|how come|reasons? (?:for|why|that|behind))\b|为什么|为何|为啥|原因/iu

/**
 * Whether the question asks for a reason and the quote leaves out a sentence that says more than the label. A reason
 * mostly stands beside the sentence that names the thing, in other words: "A small machine by the door, two kinds of
 * coffee." matches "Why is there no coffee machine?" best, and the answer is the next paragraph ("Dropped on 9 April:
 * the machine needs the north wall"). No pattern tells a reason from another sentence, so the passage stays.
 */
function mayDropReason(task: string, sentences: readonly string[], inQuote: string, label: string): boolean {
  return ASKS_WHY.test(task.normalize("NFKC")) && sentences.some((sentence) => !inQuote.includes(sentence) && !restatesLabel(sentence, label))
}

/**
 * Whether the quote is one or more rows of a table with several columns and states a question term the label does not. Such
 * a row is a record of its own: a date or an amount elsewhere in the passage belongs to another record or to the document
 * (its effective date), not to the row. A two-column table is a list of fields of one thing, so its rows do not count.
 */
function isOwnRecord(quote: string, quoted: ReadonlySet<string>, label: ReadonlySet<string>): boolean {
  const lines = quote.split("\n").map((line) => line.trim()).filter((line) => line !== "" && line !== "…")
  return lines.length > 0 && lines.every((line) => line.startsWith("|") && line.endsWith("|") && line.split("|").length >= 5)
    && [...quoted].some((term) => !label.has(term))
}

/** Sentences and lines of a text (a list item or table row is one), whitespace collapsed. */
function sentencesOf(text: string): readonly string[] {
  return text.split(/\n+/u).flatMap((line) => line.split(/(?<=[.!?。！？；;])\s*/u))
    .map((part) => part.replace(/\s+/gu, " ").trim()).filter((part) => part !== "")
}

/** Whether a line only restates the item's label (title or path): its words, or its characters for CJK, are all there. */
function restatesLabel(sentence: string, label: string): boolean {
  const plain = (text: string): string => text.normalize("NFKC").toLowerCase()
  const line = plain(sentence).replace(/[\p{P}\p{S}\s]+/gu, "")
  if (line === "") return true
  const lab = plain(label)
  if (lab.replace(/[\p{P}\p{S}\s]+/gu, "").includes(line)) return true
  const words = plain(sentence).match(/[\p{L}\p{N}]+/gu) ?? []
  const labelWords = new Set(lab.match(/[\p{L}\p{N}]+/gu) ?? [])
  return words.length > 0 && words.every((word) => labelWords.has(word))
}

/**
 * Whether the fact covers what the passage contributes to the task. All tests are on the verbatim text:
 * - every task term the passage's body states is in the quote's sentences or the item's title or path;
 * - every sentence of the body that matches the task best (by task terms) is inside the quote: when two sentences
 *   tie ("备用集群是 atlas-dr-2" and "备用集群也无法恢复时……" for "备用集群是哪个"), a quote holding one of them is no
 * evidence that it holds the answer;
 * - no sentence of the body outside the quote states a task term the quote does not, unless the sentence only restates
 *   the label (the label never stands in for a sentence that says something about what it names; 2026-12-04, the docs
 *   quickstart's two-line file lost its launch date this way);
 * - the quote says more than which document it is from (`namesOnly`);
 * - when the task asks for an amount, a date or a term and the body states one, the quote does too (`dropsAskedValue`),
 *   unless the quote is a row of a table with several columns that names what is asked about (`isOwnRecord`);
 * - when the task asks why, the quote leaves out nothing but lines that restate the label (`mayDropReason`);
 * - the quote matches the task by at least one term, or the fact was itself found by the task (its projection was the
 *   hit).
 * Otherwise replacing the passage could drop the part of it that answers the task.
 *
 * Only the quote counts, never the statement: the statement is the model's wording and may bring in words of the
 * sentences around the quote ("switch traffic to the fallback provider" for a quote that names only the flag), which
 * would let it stand in for a passage whose answering sentence it does not quote (same run).
 */
export function factCoversPassage(input: {
  readonly task: string
  readonly passage: string
  readonly quoted: string
  readonly label: string
  readonly projected: boolean
}): boolean {
  const terms = focusTerms(input.task)
  if (terms.length === 0) return input.projected
  const body = bodyOf(input.passage)
  const needed = matched(terms, body)
  const quoted = matched(terms, input.quoted)
  const label = matched(terms, input.label)
  const covered = new Set([...quoted, ...label])
  if (![...needed].every((term) => covered.has(term))) return false
  if (namesOnly(terms, input.quoted, label)) return false
  if (!isOwnRecord(input.quoted, quoted, label) && dropsAskedValue(input.task, body, input.quoted)) return false
  const sentences = sentencesOf(body)
  const scores = sentences.map((sentence) => matched(terms, sentence).size)
  const best = Math.max(0, ...scores)
  const inQuote = input.quoted.replace(/\s+/gu, " ")
  if (mayDropReason(input.task, sentences, inQuote, input.label)) return false
  // A sentence left out of the quote that states a task term the quote does not state answers part of the task ("The
  // launch is on March 14." beside a quote "Tina owns the checklist." for "When is the launch, and who owns the
  // checklist?"). The label does not excuse it: that the path names the launch says nothing about its date. Only a line
  // that does no more than restate the label (a bare title line) is context.
  if (sentences.some((sentence) => !inQuote.includes(sentence) && !restatesLabel(sentence, input.label)
      && [...matched(terms, sentence)].some((term) => !quoted.has(term)))) return false
  if (best > 0 && sentences.some((sentence, index) => scores[index] === best && !inQuote.includes(sentence))) return false
  return quoted.size > 0 || input.projected
}

const SENTENCE_END = /[.!?。！？…][\p{Pe}\p{Pf}"'*_`]*$/u
/** A line that is a block of its own: a heading, a table row, a fence or a rule. */
const OWN_BLOCK = /^\s*(?:#{1,6}\s|\||```|~~~|(?:[-*_=]\s*){3,}$)/u
/** A line that begins a list item or a quotation. */
const ITEM_START = /^\s*(?:[-*+]\s|\d+[.)]\s|>)/u
/** A line that is a labelled field (`Owner: Tina`). */
const FIELD_START = /^\s*[^:：]{1,40}(?::\s|：)/u

/** Whether the line break between two lines only wraps a sentence, as in a text wrapped at a column. */
function wrapsSentence(line: string, next: string): boolean {
  if (line.trim() === "" || next.trim() === "" || SENTENCE_END.test(line.trimEnd())) return false
  // Two spaces or a backslash at the end are a line break the writer wants (Markdown).
  if (/(?: {2}|\\)\r?$/u.test(line)) return false
  return !OWN_BLOCK.test(line) && !OWN_BLOCK.test(next) && !ITEM_START.test(next) && !(FIELD_START.test(line) && FIELD_START.test(next))
}

/**
 * The narrowed hit, extended over line breaks that only wrap a sentence, but never past the passage it replaces. The
 * sentence index ends a sentence at every line break, so a quote that ends in one line of a wrapped text would
 * otherwise show half a sentence ("… could not be saved in one" without "transaction.").
 */
function overWrappedLines(narrowed: ChunkHit, whole: ChunkHit): ChunkHit {
  const content = narrowed.context?.content
  const passage = contextPassages([narrowed])[0]
  const limit = contextPassages([whole])[0]
  if (content === undefined || narrowed.locator == null || passage?.start === undefined || passage.end === undefined) return narrowed
  const from = limit?.start ?? passage.start, to = limit?.end ?? passage.end
  // Lines of a code block are not sentences.
  if ((content.slice(0, passage.start).match(/^[ \t]*(?:```|~~~)/gmu)?.length ?? 0) % 2 === 1) return narrowed
  const sentences = contextSourceIndex(narrowed.context!).sentences.filter((part) => part.end > part.start && part.start >= from && part.end <= to)
  const continues = (left: { readonly end: number } | undefined, right: { readonly start: number } | undefined): boolean => {
    if (left === undefined || right === undefined || content.slice(left.end, right.start).split("\n").length !== 2) return false
    const lineEnd = content.indexOf("\n", right.start)
    return wrapsSentence(content.slice(content.lastIndexOf("\n", left.end - 1) + 1, content.indexOf("\n", left.end)),
      content.slice(content.lastIndexOf("\n", right.start) + 1, lineEnd < 0 ? content.length : lineEnd))
  }
  let first = sentences.findIndex((part) => part.start === passage.start)
  let last = sentences.findIndex((part) => part.end === passage.end)
  if (first < 0 || last < 0) return narrowed
  while (continues(sentences[first - 1], sentences[first])) first -= 1
  while (continues(sentences[last], sentences[last + 1])) last += 1
  const start = sentences[first]!.start, end = sentences[last]!.end
  if (start === passage.start && end === passage.end) return narrowed
  return { ...narrowed, text: content.slice(start, end),
    locator: { ...narrowed.locator, charStart: Buffer.byteLength(content.slice(0, start)), charEnd: Buffer.byteLength(content.slice(0, end)) } }
}

/**
 * Replaces each eligible hit by its knowledge item: the hit narrowed to the quote of the fact it carries (text and
 * locator), so packing reads the quote's whole sentences from the version text. Returns the hits in the same order and,
 * per replaced chunk, the mark to put on its item. `eligible` says which hits may be replaced (task hits that are
 * passages of a current version, not table rows).
 */
export function knowledgeHits(input: {
  readonly task: string
  readonly hits: readonly ChunkHit[]
  readonly factMemories: ReadonlyMap<string, RoutedFactMemory>
  readonly facts: ReadonlyMap<string, KnowledgeFact>
  readonly eligible: (hit: ChunkHit) => boolean
  readonly label: (hit: ChunkHit) => string
}): { readonly hits: readonly ChunkHit[]; readonly marks: ReadonlyMap<string, KnowledgeMark> } {
  const marks = new Map<string, KnowledgeMark>()
  const hits = input.hits.map((hit) => {
    if (!input.eligible(hit)) return hit
    const memory = input.factMemories.get(hit.chunk_id)
    const fact = memory === undefined ? undefined : input.facts.get(memory.id)
    if (memory === undefined || fact === undefined) return hit
    const passage = contextPassages([hit])[0]?.text ?? hit.text
    // A fact may rest on several quotes ("虎爪山王马天豹" and, two sentences on, "他那孽子马雄……"). Narrowed to the
    // first one alone, the item would drop the sentence that holds the rest of the statement, and the coverage test
    // below cannot see what a different wording hides (the question says 儿子, the text 孽子). So the item spans from
    // the first to the last of the fact's quotes that lie in this chunk. A quote elsewhere in the entry is not shown.
    // Two extraction windows can meet in one chunk. We know which chunk carries the fact, but have only
    // the quote text here. Keep the passage if narrowing could select an earlier copy or drop a supporting quote.
    const located = []
    const tail = joinedTail(hit, fact.quotes)
    for (const quote of fact.quotes) {
      const range = quoteRange(hit, quote, tail)
      if (range === "keep") return hit
      if (range !== undefined) located.push(range)
    }
    if (located.length === 0 || hit.locator == null) return hit
    const start = Math.min(...located.map((range) => range.start))
    const end = Math.max(...located.map((range) => range.end))
    const content = hit.context?.content
    if (content === undefined) return hit
    const narrowed = overWrappedLines({ ...hit, text: Buffer.from(content).subarray(start, end).toString("utf8"), locator: { ...hit.locator, charStart: start, charEnd: end } }, hit)
    const quoted = contextPassages([narrowed])[0]?.text ?? narrowed.text
    const projected = hit.projection?.kind === "fact" && hit.projection.fact_id === memory.id
    if (!factCoversPassage({ task: input.task, passage, quoted, label: input.label(hit), projected })) return hit
    marks.set(hit.chunk_id, { factId: memory.id, files: fact.files, independent: fact.independent })
    return narrowed
  })
  return { hits, marks }
}
