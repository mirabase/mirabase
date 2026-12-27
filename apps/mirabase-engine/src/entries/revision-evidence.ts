import type { Queryable } from "@mirabase/database"

import { myers } from "../branches/unified-diff.js"
import { readEntryPaths } from "../paths/resolve.js"

/**
 * Whether an older document is an earlier version of a newer one, judged by names and texts.
 *
 * Similar vectors only say that two texts are alike. Two files made from one template (the September and the October
 * report, the contracts of two customers) are more alike than many real revisions, and an entry taken for an earlier
 * version disappears from retrieval. So similarity only proposes a pair, and the pair needs evidence here: the names
 * mean the same document, and nothing the older text says is lost, or only wording changed. A difference in a number,
 * a date, a name or an identifier is a different document. When unsure the answer is no: a second visible copy costs
 * little (retrieval groups equal passages), a wrongly hidden file cannot be found.
 *
 * Entries with the same declared identity (`external_id`, `canonical_url`) do not need this check.
 */
export type ComparedDocument = { readonly path?: string; readonly title: string; readonly content: string }

/** More changed lines or words than this are not a small edit; it also bounds the work of the diff. */
const MAX_CHANGED = 400
/** Share of the older text's words that an edit may touch. */
const MAX_EDITED_SHARE = 0.1

const VERSION_MARK = /(?:^|[\s_.-]+)(?:v|version ?|rev(?:ision)? ?)(\d+(?:\.\d+)*)$/u
const STAGE_MARK = /(?:^|[\s_.-]+)(draft|final)$|[\s_.-]*(初稿|草稿|定稿|终稿|修订版)$/u
const COPY_MARK = /[\s_.-]*\(\d{1,2}\)$|[\s_.-]+copy(?: \d{1,2})?$|[\s_.-]*副本(?: ?\d{1,2})?$/u
const DRAFTS = new Set(["draft", "初稿", "草稿"])
/** The marks are not looked for in a longer name: a parser can take a title from a file, and the search is quadratic. */
const MAX_NAME = 1_000

type DocumentName = { readonly folder: string; readonly base: string; readonly version: readonly number[]; readonly stage: number }

/** Splits a name into what identifies the document and the marks for a copy or a version. */
function documentName(document: Omit<ComparedDocument, "content">): DocumentName {
  const full = (document.path ?? document.title).normalize("NFKC").toLowerCase().trim()
  const slash = document.path === undefined ? -1 : full.lastIndexOf("/")
  let base = full.slice(slash + 1)
  if (document.path !== undefined) base = base.replace(/\.[a-z][a-z0-9]{0,4}$/u, "")
  let version: readonly number[] = []
  let stage = 1
  while (base.length <= MAX_NAME) {
    const numbered = VERSION_MARK.exec(base)
    const staged = STAGE_MARK.exec(base)
    const mark = numbered ?? staged ?? COPY_MARK.exec(base)
    // A name that is nothing but a mark stays as it is.
    if (mark === null || mark.index === 0) break
    if (numbered !== null) version = (numbered[1] ?? "").split(".").map(Number)
    else if (staged !== null) stage = DRAFTS.has(staged[1] ?? staged[2] ?? "") ? 0 : 2
    base = base.slice(0, mark.index)
  }
  return { folder: full.slice(0, slash + 1), base, version, stage }
}

/** Negative when `a` is the earlier version, 0 when the names do not order them. */
function compareVersions(a: DocumentName, b: DocumentName): number {
  for (let i = 0; i < Math.max(a.version.length, b.version.length); i += 1) {
    const difference = (a.version[i] ?? 0) - (b.version[i] ?? 0)
    if (difference !== 0) return difference
  }
  return a.stage - b.stage
}

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}"
const WORD = `(?:(?![${CJK}])[\\p{L}\\p{M}\\p{N}])+`
/** A number with its sign or brackets, a CJK character, a word (an address or an identifier stays whole), or a symbol. */
const TOKEN = new RegExp(`\\(\\d[\\d.,]*\\)|[-–−]\\d[\\d.,]*|[${CJK}]|${WORD}(?:[._@/:+'’,-]+${WORD})*|[^\\s]`, "gu")
const PUNCTUATION = /^[.,;:!?()[\]"'“”‘’…*_`#–—，。、；：！？「」『』《》·]$/u
/**
 * Words that carry no fact of their own. Words that can reverse or limit a statement, or say who does it or when, are
 * left out on purpose.
 */
const FUNCTION_WORDS = new Set((
  "a an the this that these those is are was were be been has have had which it its there here also then so just very " +
  "please of in on at as " +
  "的 了 是 也 就 该 此 其 这 那 地 得 着 很 请"
).split(" "))
/** Lower-case words that are facts: numbers, periods, negations. */
const FACT_WORDS = new Set((
  "no not never none nor without cannot zero one two three four five six seven eight nine ten eleven twelve thirteen " +
  "fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred " +
  "thousand million billion dozen half quarter once twice double triple first second third fourth fifth sixth seventh " +
  "eighth ninth tenth last next " +
  "january february march april may june july august september october november december monday tuesday wednesday " +
  "thursday friday saturday sunday spring summer autumn fall winter daily weekly monthly quarterly yearly annual"
).split(" "))

const functionWord = (token: string): boolean =>
  FUNCTION_WORDS.has(token) || (/^\p{Lu}\p{Ll}+$/u.test(token) && FUNCTION_WORDS.has(token.toLowerCase()))
const plainWord = (token: string): boolean => /^\p{Ll}+$/u.test(token) && !FACT_WORDS.has(token)

/**
 * A line without markup and spacing. `fixed` marks headings, `label: value` lines and table rows, where every word
 * counts. `level` is set on a line that names what follows it: a heading, or a label with nothing behind it.
 */
type Line = { readonly text: string; readonly fixed: boolean; readonly level?: number }

function linesOf(content: string): Line[] {
  return content.normalize("NFC").split(/\r\n?|\n/u).flatMap((raw) => {
    const text = raw.replace(/^[\s>]*(?:#{1,6}\s+|[-*+]\s+)?/u, "").replace(/\*\*|`/gu, "").replace(/\s+/gu, " ").trim()
    if (text === "") return []
    const heading = /^\s*(#{1,6})\s/u.exec(raw)?.[1]
    const level = heading?.length ?? (/^[^:：]{1,40}[:：]$/u.test(text) ? 7 : undefined)
    const fixed = heading !== undefined || /^[^:：]{1,40}[:：](?!\/\/)/u.test(text) || /\|.*\||\t/u.test(raw)
    return [{ text, fixed, ...(level === undefined ? {} : { level }) }]
  })
}

const tokensOf = (lines: readonly Line[]): string[] => lines.flatMap((line) => line.text.match(TOKEN) ?? [])

/** Lines that differ in one place; `at` is that place in the older text. */
type Change = { readonly at: number; readonly removed: readonly Line[]; readonly added: readonly Line[] }

function changesBetween(before: readonly Line[], after: readonly Line[]): Change[] | undefined {
  const ops = myers(before.map((line) => line.text), after.map((line) => line.text), MAX_CHANGED)
  if (ops === undefined) return undefined
  const changes: Change[] = []
  let i = 0
  let j = 0
  for (let at = 0; at < ops.length;) {
    const [oldStart, newStart] = [i, j]
    for (; at < ops.length && ops[at]?.kind !== "same"; at += 1) {
      if (ops[at]?.kind === "del") i += 1
      else j += 1
    }
    if (i > oldStart || j > newStart) changes.push({ at: oldStart, removed: before.slice(oldStart, i), added: after.slice(newStart, j) })
    for (; at < ops.length && ops[at]?.kind === "same"; at += 1) {
      i += 1
      j += 1
    }
  }
  return changes
}

/** The number of words an edit within lines touched, or undefined when one of them is a fact and not wording. */
function wordingOnly({ removed, added }: Change, plain: (token: string) => boolean): number | undefined {
  const changed = myers(tokensOf(removed), tokensOf(added), MAX_CHANGED)?.filter((op) => op.kind !== "same" && !PUNCTUATION.test(op.line))
  if (changed === undefined || !changed.every((op) => plain(op.line))) return undefined
  return changed.length > 0 && [...removed, ...added].some((line) => line.fixed) ? undefined : changed.length
}

/** Whether lines put in at `at` fill a part that the older text names and leaves empty, as in a form. */
function fillsEmptyPart(before: readonly Line[], at: number): boolean {
  const name = before[at - 1]?.level
  const next = before[at]
  return name !== undefined && (next === undefined || (next.level !== undefined && next.level <= name))
}

export function sameDocumentName(older: Omit<ComparedDocument, "content">, newer: Omit<ComparedDocument, "content">): boolean {
  if ((older.path === undefined) !== (newer.path === undefined)) return false
  const a = documentName(older)
  const b = documentName(newer)
  return a.folder === b.folder && a.base === b.base && compareVersions(a, b) <= 0
}

export function isEarlierVersion(older: ComparedDocument, newer: ComparedDocument): boolean {
  if (!sameDocumentName(older, newer)) return false
  const before = linesOf(older.content)
  const changes = changesBetween(before, linesOf(newer.content))
  if (changes === undefined) return false
  // Only a name that says "next version" lets ordinary words change. Copies and equal titles are common among twins,
  // and one letter can make another word (nitrite, nitrate), so not even a corrected spelling counts there.
  const declared = compareVersions(documentName(older), documentName(newer)) < 0
  const plain = (token: string): boolean => functionWord(token) || (declared && plainWord(token))
  let edited = 0
  for (const change of changes) {
    // Whole lines put in take nothing away from the older text, but a form that is filled in is not a new version of it.
    if (change.removed.length === 0) {
      if (fillsEmptyPart(before, change.at)) return false
      continue
    }
    const words = wordingOnly(change, plain)
    if (words === undefined) return false
    edited += words
  }
  return edited <= tokensOf(before).length * MAX_EDITED_SHARE
}

/** What people put in the place of a text they take out. */
const REMOVAL_MARK = /\b(?:redacted|removed|deleted|x{3,})\b|█+|已删除|已隐去|已脱敏/giu

/** Whether `newer` is `older` with words taken out and nothing but marks of the removal put in. Linear, so of any size. */
function onlyLostWords(older: readonly Line[], newer: readonly Line[]): boolean {
  const words = (lines: readonly Line[]): string[] => tokensOf(lines).filter((token) => !PUNCTUATION.test(token))
  const left = words(older)
  let at = 0
  return words(newer.map((line) => ({ ...line, text: line.text.replace(REMOVAL_MARK, " ") }))).every((word) => {
    while (at < left.length && left[at] !== word) at += 1
    at += 1
    return at <= left.length
  })
}

/** Whether the newer text puts nothing in the place of what it lost. Whole lines may be put in elsewhere, except in a form. */
export function replacesNothing(older: string, newer: string): boolean {
  const before = linesOf(older)
  const after = linesOf(newer)
  return onlyLostWords(before, after) || changesBetween(before, after)?.every((change) =>
    change.removed.length === 0 ? !fillsEmptyPart(before, change.at) : onlyLostWords(change.removed, change.added)) === true
}

export type EntryVersionRef = { readonly entryId: string; readonly versionId: string }

/** How many of the first and of the latest stored versions of the newer entry are read for the check of its history. */
const MAX_HISTORY = 10

/**
 * The `candidates` that are earlier versions of `newer` by `isEarlierVersion`. Texts are read one at a time and only for
 * candidates whose name fits, so a long candidate list does not hold every text in memory.
 *
 * A candidate also counts when it was an earlier version of a former text of `newer`, and `newer` puts nothing in the
 * place of what it lost since. Otherwise a line that a user takes out of a file would come back in search through the
 * older copy of that file. The first versions matter as much as the latest: a copy equals its original when it is made,
 * however often it is edited later. A file that was copied and then filled with other facts is a document of its own.
 */
export async function earlierVersionsOf(
  db: Queryable,
  input: { readonly tenant: string; readonly newer: EntryVersionRef; readonly candidates: readonly EntryVersionRef[] },
): Promise<EntryVersionRef[]> {
  if (input.candidates.length === 0) return []
  const all = [input.newer, ...input.candidates]
  const titles = await db.query<{ readonly version_id: string; readonly title: string | null }>(
    `SELECT d.version_id, d.title FROM documents d JOIN versions v ON v.id = d.version_id JOIN entries e ON e.id = v.entry_id
      WHERE e.tenant = $1 AND d.version_id = ANY($2::text[])`,
    [input.tenant, all.map((ref) => ref.versionId)],
  )
  const titleOf = new Map(titles.rows.map((row) => [row.version_id, row.title ?? ""]))
  const paths = await readEntryPaths(db, input.tenant, all.map((ref) => ref.entryId))
  const nameOf = (ref: EntryVersionRef): Omit<ComparedDocument, "content"> => {
    const path = paths.get(ref.entryId)?.path
    return { title: titleOf.get(ref.versionId) ?? "", ...(path === undefined ? {} : { path }) }
  }
  const contentOf = async (ref: EntryVersionRef): Promise<string | undefined> => (await db.query<{ readonly content: string }>(
    `SELECT d.content FROM documents d JOIN versions v ON v.id = d.version_id JOIN entries e ON e.id = v.entry_id
      WHERE e.tenant = $1 AND d.version_id = $2`,
    [input.tenant, ref.versionId],
  )).rows[0]?.content
  const newerName = nameOf(input.newer)
  const named = input.candidates.filter((candidate) => sameDocumentName(nameOf(candidate), newerName))
  const newerContent = named.length === 0 ? undefined : await contentOf(input.newer)
  if (newerContent === undefined) return []
  const wasEarlierVersion = async (older: ComparedDocument): Promise<boolean> => {
    const former = await db.query<{ readonly id: string }>(
      `WITH former AS (
         SELECT v.id, v.created_at FROM versions v JOIN entries e ON e.id = v.entry_id
          WHERE e.tenant = $1 AND v.entry_id = $2 AND v.id <> $3
       )
       (SELECT id FROM former ORDER BY created_at DESC, id DESC LIMIT $4)
       UNION
       (SELECT id FROM former ORDER BY created_at, id LIMIT $4)`,
      [input.tenant, input.newer.entryId, input.newer.versionId, MAX_HISTORY],
    )
    for (const { id } of former.rows) {
      const content = await contentOf({ entryId: input.newer.entryId, versionId: id })
      if (content !== undefined && isEarlierVersion(older, { ...newerName, content })) return true
    }
    return false
  }
  const earlier: EntryVersionRef[] = []
  for (const candidate of named) {
    const content = await contentOf(candidate)
    if (content === undefined) continue
    const older = { ...nameOf(candidate), content }
    if (isEarlierVersion(older, { ...newerName, content: newerContent })
      || (replacesNothing(content, newerContent) && await wasEarlierVersion(older))) earlier.push(candidate)
  }
  return earlier
}
