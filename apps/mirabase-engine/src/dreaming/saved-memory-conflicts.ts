import { z } from "zod"

import type { ConflictDoubt } from "../memory/conflict-relations.js"
import { layerOf } from "../memory-model/layers.js"
import { judgeConclusion, type D4Member, type D4Output } from "./d4-validate.js"

/**
 * How a memory that was just saved relates to the ones already there: the request, the strict reading of the reply and
 * the conclusion for each pair. Pure; the database part is `ingest/memory-conflicts.ts` and the evaluation
 * (`fixtures/memory-conflicts-v1`) runs the same functions on recorded replies.
 *
 * The model only names a relation and quotes the words it rests on. The conclusion is that of Dreaming
 * (`judgeConclusion`: quotes must be in the statements, numbers, negations and conditions are compared in code, a
 * replacement needs the same kind and a later time). Then come the checks below, which only ever turn a replacement
 * into a proposal: saving a memory has no reviewer, so a sentence is taken out of use only when nothing speaks against
 * it.
 */

/** How many of the nearest memories one save is compared with. */
export const MAX_COMPARED_MEMORIES = 5

/** A longer memory is a note, not a statement: it is neither sent nor replaced. */
export const MAX_COMPARED_CHARS = 1_000

const REPLY_MAX_BYTES = 16_384

export type ComparedMemory = {
  readonly id: string
  readonly text: string
  readonly kind: string | null
  /** UTC text with a fixed number of digits, so that comparing the texts compares the times. */
  readonly statedAt: string
}

export type PairConclusion =
  | { readonly kind: "none" }
  | { readonly kind: "repeats" }
  /** `doubt` absent: the later statement takes the place of the earlier one. */
  | { readonly kind: "changes"; readonly doubt?: ConflictDoubt }

const label = (index: number): string => `c${String(index + 1)}`

/**
 * The user prompt. The candidates carry labels instead of their ids, and the statements are JSON strings, so no text
 * can close its own field.
 */
export function conflictPrompt(written: ComparedMemory, candidates: readonly ComparedMemory[]): string {
  return JSON.stringify({
    new: { text: written.text },
    saved: candidates.map((candidate, index) => ({ id: label(index), text: candidate.text })),
  })
}

const ReplySchema = z.object({
  results: z.array(z.object({
    id: z.string(),
    relation: z.enum(["repeats", "changes", "unrelated"]),
    certain: z.boolean(),
    new_quote: z.string().max(MAX_COMPARED_CHARS),
    saved_quote: z.string().max(MAX_COMPARED_CHARS),
  }).strict()).max(MAX_COMPARED_MEMORIES),
}).strict()

type PairReply = z.infer<typeof ReplySchema>["results"][number]

/**
 * The reply by candidate, in their order; undefined when it is not usable as a whole: no JSON object, another shape, an
 * unknown, repeated or missing id. A code fence or words around the object are tolerated.
 */
function readReply(text: string, count: number): readonly PairReply[] | undefined {
  if (Buffer.byteLength(text, "utf8") > REPLY_MAX_BYTES) return undefined
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
  const parsed = ReplySchema.safeParse(raw)
  if (!parsed.success || parsed.data.results.length !== count) return undefined
  const byId = new Map(parsed.data.results.map((item) => [item.id, item]))
  const ordered = Array.from({ length: count }, (_, index) => byId.get(label(index)))
  return ordered.every((item) => item !== undefined) ? ordered : undefined
}

/** Ends of sentences: a full stop counts only before white space or the end, so `v2.1` stays whole. */
const SENTENCE_END = /[。！？!?；;\n]+|\.(?=\s|$)/u

function sentencesOf(text: string): readonly string[] {
  return text.split(SENTENCE_END).map((part) => part.trim()).filter((part) => part !== "")
}

/** Holds for a while, from some day on, or as an exception. */
const LIMITED_TIME = new RegExp([
  "今天|今晚|今早|明天|后天|昨天|[本这下上]周|[本这下上]个?月|本季度|这个?季度|下个?季度|这几天|这两天|最近几天|临时|暂时|暂且|暂缓|期间|截至|截止|直到|为止|之前先|先用着|例外|仅此一次|这一次|这次",
  "\\b(?:today|tonight|tomorrow|yesterday|temporar(?:y|ily)|interim|until|till|for now|for the time being|for the moment|during|as an exception|just this once|one-off)\\b",
  "\\b(?:this|next|last|coming) (?:week|weekend|month|quarter|sprint|morning|afternoon|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b",
  "\\bwhile\\b.{1,40}\\b(?:is|are) (?:away|out|on|under|down)\\b",
].join("|"), "iu")

/** Not decided, or not said by the writer. `may` only in lower case and not before a day: May 3 is a date. */
const TENTATIVE = new RegExp([
  "可能|也许|或许|大概|说不定|打算|考虑|计划[在把将改换用]|提议|建议改|据说|听说|待定|未定|还没决定|尚未决定|想不想|要不要",
  "(?:如果|假如|要是|等).{1,20}(?:通过|批准|同意|签)",
  "\\b(?:maybe|might|perhaps|probably|possibly|considering|thinking (?:of|about)|plan(?:s|ning)? to|propos(?:es?|ed|al)|would like to|would rather|reportedly|apparently|tentative(?:ly)?|tbd|undecided|not sure)\\b",
  "\\b(?:if|once|when)\\b.{1,60}\\b(?:approv|agree|accept|sign)",
].join("|"), "iu")
const TENTATIVE_MAY = /\bmay\b(?!\s+\d)/u

/** Tells how it was, without a word about how it is now. */
const PAST = /以前|曾经|过去|原来|原先|当年|那时|\b(?:used to|formerly|previously|in the past|back then|originally)\b/iu
const PRESENT = /现在|如今|目前|改为|改成|改用|改到|换成|换到|不再|已经|\b(?:now|currently|instead|no longer|anymore|switched|moved|changed|replaced|since)\b/iu

function doubtOf(newer: string, older: string): ConflictDoubt | undefined {
  if (LIMITED_TIME.test(newer) || LIMITED_TIME.test(older)) return "limited_time"
  if (TENTATIVE.test(newer) || TENTATIVE_MAY.test(newer) || (PAST.test(newer) && !PRESENT.test(newer))) return "tentative"
  // Replacing a memory takes all of it out of use, also what the later statement does not speak about.
  if (sentencesOf(older).length > 1) return "says_more"
  return undefined
}

function memberOf(memory: ComparedMemory): D4Member {
  return {
    id: memory.id, entryId: memory.id, versionId: memory.id, factDigest: "", reviewState: null,
    kind: memory.kind, layer: layerOf({ kind: memory.kind, validFrom: null }),
    // The whole statement or one of its sentences: a quote has to cover most of either.
    statement: memory.text, sourceQuotes: [memory.text, ...sentencesOf(memory.text)], sourceTime: memory.statedAt, createdAt: memory.statedAt,
    confirmed: false, predicate: null, polarity: null, entityIds: [], served: 0,
  }
}

/** The quote as `sentencesOf` cuts sentences: models copy the full stop or leave it out. */
function withoutEnd(quote: string): string {
  return quote.trim().replace(/[。！？!?；;.\s]+$/u, "")
}

function concludePair(reply: PairReply, written: ComparedMemory, candidate: ComparedMemory): PairConclusion {
  if (reply.relation === "unrelated") return { kind: "none" }
  const later = candidate.statedAt > written.statedAt ? candidate : written
  const earlier = later === written ? candidate : written
  const output: D4Output = {
    relation: reply.relation === "repeats" ? "same" : "supersede",
    ...(reply.relation === "changes" ? { newer: later.id } : {}),
    evidence: [{ memory_id: written.id, quote: withoutEnd(reply.new_quote) }, { memory_id: candidate.id, quote: withoutEnd(reply.saved_quote) }],
    times: [],
  }
  const texts = new Map([[written.id, written.text], [candidate.id, candidate.text]])
  const conclusion = judgeConclusion(output, [memberOf(written), memberOf(candidate)],
    (id, quote) => texts.get(id)?.includes(quote) === true)
  if (conclusion.outcome === "discard") return { kind: "none" }
  switch (conclusion.kind) {
    case "merge": return { kind: "repeats" }
    // Other conditions (production and test), another kind, or no later time: a person decides.
    case "conflict": return { kind: "changes", doubt: "uncertain" }
    case "supersede": {
      const doubt = reply.certain ? doubtOf(later.text, earlier.text) : "uncertain"
      return { kind: "changes", ...(doubt === undefined ? {} : { doubt }) }
    }
  }
}

/** The conclusion for each candidate, in their order; undefined when the reply is not usable and may be asked again. */
export function concludeConflicts(
  reply: string,
  written: ComparedMemory,
  candidates: readonly ComparedMemory[],
): readonly PairConclusion[] | undefined {
  const pairs = readReply(reply, candidates.length)
  if (pairs === undefined) return undefined
  return candidates.map((candidate, index) => {
    const pair = pairs[index]
    return pair === undefined ? { kind: "none" } : concludePair(pair, written, candidate)
  })
}
