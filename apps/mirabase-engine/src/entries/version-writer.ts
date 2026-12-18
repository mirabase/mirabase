import type { Queryable } from "@mirabase/database"
import { z } from "zod"

import type { AuthContext } from "../access/auth/index.js"
import { EngineError } from "../engine-error.js"

/**
 * Who wrote a version, and on what base (migration `version-writer`). Set once, when the version is written
 * (`writePreparedVersion`), from the request's attribution slot (`observability/provider-calls.ts`):
 *
 * - `principal_id`: the principal of the credential. An MCP OAuth connection or a delegation acts as its owner, so this
 *   is the owner; the connection tells the writers apart.
 * - `connection_id`: what the write came through: the MCP OAuth grant, else the delegation grant, else the key. A
 *   person in a session has none. A tree job keeps the connection of the request that started it.
 * - `writer_name`: the display name frozen at write time: the name of the key (an OAuth connection is a key with its
 *   own name). Renaming the key later does not change history. Nothing the caller sends becomes the name: a delegation
 *   or a person in a session has no key and so no name (the MCP client's name, from the caller's own `Mcp-Session-Id`,
 *   stays in `client_name` for admins). An accepted proposal keeps the proposer's writer (`cloud-api/proposals.ts`).
 * - `base_version_id`: the version the writer said it read: `If-Match` when it names a version, else
 *   `base_version_id`, which must be a version of the file. It is recorded, not enforced (`If-Match` is the
 *   precondition that refuses).
 *
 * All four are NULL on versions written before the migration, and on versions with no request behind them; such a
 * version reads as "writer not recorded" (`written_by: null`). Nothing is backfilled or inferred.
 */
export const VERSION_MESSAGE_MAX_CHARS = 120

/** The connection a request writes through; see above. Undefined for a session without a key. */
export function writerConnectionId(auth: AuthContext): string | undefined {
  return auth.api_key?.oauth?.grant_id ?? auth.delegation?.grant_id ?? auth.api_key?.key_id
}

/** Control characters and line and paragraph separators: a message is one line of text. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u

/**
 * Characters that show nothing by themselves, or only change the one before them: default-ignorable and format
 * characters (joiners, direction marks, variation selectors, tag characters, fillers, the soft hyphen, bidirectional
 * overrides and isolates), the keycap mark and the skin-tone modifiers. Each is refused unless it stands where text
 * needs it (`placedAsText`, the subdivision flags, at most two direction marks): anywhere else a run of them shows as
 * nothing, or as one emoji, while carrying words a reader cannot see.
 */
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u20E3\u{1F3FB}-\u{1F3FF}]/u

/** LRM, RLM and ALM set the direction of neutral characters; a message needs at most two of them in all. */
const DIRECTION_MARK = /[\u061C\u200E\u200F]/u
const MAX_DIRECTION_MARKS = 2

/**
 * The three subdivision flags emoji has (England, Scotland, Wales): the black flag, the tag letters of gbeng, gbsct or
 * gbwls, the cancel tag. The only tag characters a message keeps, and only as these whole sequences: any other tag run
 * would show as a plain black flag.
 */
const SUBDIVISION_FLAGS: readonly string[] = [
  "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}",
  "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}",
  "\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}",
]
const FLAG_LENGTH = 7

const PICTOGRAPH = /^\p{Extended_Pictographic}$/u
const EMOJI = /^\p{Emoji}$/u
const MODIFIER_BASE = /^\p{Emoji_Modifier_Base}$/u
const SKIN_TONE = /^[\u{1F3FB}-\u{1F3FF}]$/u
const KEYCAP_BASE = /^[0-9#*]$/u
const LETTER = /^\p{L}$/u
const MARK = /^\p{M}$/u

const is = (pattern: RegExp, char: string | undefined): boolean => char !== undefined && pattern.test(char)

/** A letter right before `index`, with the combining marks on it (a virama, a vowel sign, an accent). */
function letterBefore(chars: readonly string[], index: number): boolean {
  let at = index - 1
  while (is(MARK, chars[at])) at -= 1
  return is(LETTER, chars[at])
}

/** An emoji right before `index`, with its presentation selector or skin tone. */
function pictographBefore(chars: readonly string[], index: number): boolean {
  const before = chars[index - 1]
  return is(PICTOGRAPH, before) || ((before === "\uFE0F" || is(SKIN_TONE, before)) && is(PICTOGRAPH, chars[index - 2]))
}

/**
 * Whether the hidden character at `index` stands where text needs it: a zero-width joiner between two emoji, one
 * presentation selector (VS15, VS16) right after a character that has an emoji or text presentation, a non-joiner or
 * a soft hyphen between two letters, a skin tone right after an emoji that takes one, the keycap mark after a digit,
 * `#` or `*` and VS16.
 */
function placedAsText(chars: readonly string[], index: number): boolean {
  const char = chars[index]
  const before = chars[index - 1]
  switch (char) {
    case "\u200D": return pictographBefore(chars, index) && is(PICTOGRAPH, chars[index + 1])
    case "\u200C": case "\u00AD": return letterBefore(chars, index) && is(LETTER, chars[index + 1])
    case "\uFE0E": case "\uFE0F": return is(EMOJI, before)
    case "\u20E3": return before === "\uFE0F" && is(KEYCAP_BASE, chars[index - 2])
    default: return is(SKIN_TONE, char) && is(MODIFIER_BASE, before)
  }
}

/** Whether `message` has a control character, or a hidden character anywhere text does not need one. */
function hidesText(message: string): boolean {
  const chars = [...message]
  let marks = 0
  let index = 0
  while (index < chars.length) {
    const char = chars[index] ?? ""
    if (char === "\u{1F3F4}" && SUBDIVISION_FLAGS.includes(chars.slice(index, index + FLAG_LENGTH).join(""))) {
      index += FLAG_LENGTH
      continue
    }
    if (CONTROL.test(char)) return true
    if (DIRECTION_MARK.test(char)) marks += 1
    else if (HIDDEN.test(char) && !placedAsText(chars, index)) return true
    if (marks > MAX_DIRECTION_MARKS) return true
    index += 1
  }
  return false
}

/**
 * Text that renders as nothing: white space, default-ignorable characters (direction marks, the soft hyphen and the
 * others `hidesText` lets through) and the blank Braille cell U+2800.
 */
const BLANK = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}\u2800]*$/u

/**
 * Why a change message (already trimmed) is refused, or undefined when it is taken. The server (`parseVersionMessage`)
 * and the MCP tool schema (`mira_save`) both ask this, so they agree on every message.
 */
export function versionMessageProblem(message: string): string | undefined {
  if (message === "") return "message is empty; leave it out to send none"
  if ([...message].length > VERSION_MESSAGE_MAX_CHARS) return `message is at most ${String(VERSION_MESSAGE_MAX_CHARS)} characters`
  if (hidesText(message)) {
    return "message is one line of text; invisible characters only inside emoji sequences and words, and at most two direction marks"
  }
  if (BLANK.test(message)) return "message shows no text; leave it out to send none"
  return undefined
}

/**
 * A change message sent with a write (`message`): trimmed, 1 to 120 characters (code points, as the column's check
 * counts), one line of text that shows something (`versionMessageProblem`). Stored on the version with `message_by`
 * NULL: written by the writer with the version (the writer columns say who), as opposed to a note the Space owner adds
 * later (`user`).
 */
export function parseVersionMessage(raw: string | undefined, field: string): string | undefined {
  if (raw === undefined) return undefined
  const message = raw.trim()
  const problem = versionMessageProblem(message)
  if (problem !== undefined) throw new EngineError("validation_error", 422, problem, field)
  return message
}

/**
 * `writer_name` and a grant's `connection_id` are for anyone who reads the Space; `key_id` (and a connection that is a
 * key), `client` and the client's name and version only for an admin, by the rule of the request log
 * (`cloud-api/lineage.ts`, `seesWriters`).
 */
export const VersionWrittenBySchema = z.object({
  writer_name: z.string().nullable(),
  connection_id: z.string().optional(),
  key_id: z.string().optional(),
  client: z.string().optional(),
  client_name: z.string().optional(),
  client_version: z.string().optional(),
}).strict()

export type VersionWrittenBy = Readonly<z.infer<typeof VersionWrittenBySchema>>

export type VersionWriterFacts = {
  /** Null: the version was written before writers were recorded, or with no request behind it. */
  readonly written_by: VersionWrittenBy | null
  readonly base_version_id?: string
  /** The base was not the version this one replaced: the writer overwrote a newer version than the one it read. */
  readonly stale_base?: true
}

export type VersionWriterRow = {
  readonly id: string
  readonly principal_id: string | null
  readonly connection_id: string | null
  readonly writer_name: string | null
  readonly key_id: string | null
  readonly client: string | null
  readonly client_name: string | null
  readonly client_version: string | null
  readonly base_version_id: string | null
  /** The version this one replaced (`parent_version_ids[1]`), the latest when it was written. */
  readonly parent_version_id: string | null
}

function writtenBy(row: VersionWriterRow, admin: boolean): VersionWrittenBy | null {
  if (row.principal_id === null && row.connection_id === null && row.writer_name === null) return null
  // A key's id is shown to admins only, and a static key is its own connection.
  const grant = row.connection_id !== null && row.connection_id !== row.key_id ? row.connection_id : undefined
  const connection = admin ? row.connection_id ?? undefined : grant
  return {
    writer_name: row.writer_name,
    ...(connection === undefined ? {} : { connection_id: connection }),
    ...(admin && row.key_id !== null ? { key_id: row.key_id } : {}),
    ...(admin && row.client !== null ? { client: row.client } : {}),
    ...(admin && row.client_name !== null ? { client_name: row.client_name } : {}),
    ...(admin && row.client_version !== null ? { client_version: row.client_version } : {}),
  }
}

export function versionWriterFacts(row: VersionWriterRow, options: { readonly admin: boolean }): VersionWriterFacts {
  const base = row.base_version_id
  return {
    written_by: writtenBy(row, options.admin),
    ...(base === null ? {} : { base_version_id: base }),
    ...(base !== null && row.parent_version_id !== null && base !== row.parent_version_id ? { stale_base: true as const } : {}),
  }
}

/**
 * The writer facts of some versions, read by id. The caller has already read these versions through the visibility
 * predicate (`listVisibleVersions`, `readVisibleVersion`) or just wrote them; one statement per page.
 */
export async function readVersionWriters(
  db: Queryable, versionIds: readonly string[], options: { readonly admin: boolean },
): Promise<ReadonlyMap<string, VersionWriterFacts>> {
  if (versionIds.length === 0) return new Map()
  const rows = (await db.query<VersionWriterRow>(
    `/* version-writers */ SELECT id, principal_id, connection_id, writer_name, key_id, client, client_name, client_version,
            base_version_id, parent_version_ids[1] AS parent_version_id
       FROM versions WHERE id = ANY($1::text[])`,
    [[...versionIds]],
  )).rows
  return new Map(rows.map((row) => [row.id, versionWriterFacts(row, options)]))
}
