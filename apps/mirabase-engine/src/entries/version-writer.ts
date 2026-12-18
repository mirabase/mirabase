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

/**
 * What a message may not contain: control characters, line and paragraph separators, and invisible format characters
 * (bidirectional embeddings, overrides and isolates, zero-width spaces, tag characters), which could reorder or hide
 * text where the message is shown. Format characters that text needs stay allowed: the zero-width joiner and non-joiner
 * (emoji sequences, several scripts), the direction marks (LRM, RLM, ALM), which only set the direction of neutral
 * characters, and the soft hyphen.
 */
const NOT_ONE_LINE = /[\p{Cc}\p{Zl}\p{Zp}]|(?![\u00AD\u061C\u200C-\u200F])\p{Cf}/u

/**
 * The three subdivision flags emoji has (England, Scotland, Wales): the black flag, the tag letters of gbeng, gbsct or
 * gbwls, the cancel tag. The only use of tag characters a message keeps; they are checked with the flag taken out. Only
 * these exact sequences: any other tag run would show as a plain black flag while carrying text a reader cannot see.
 */
const SUBDIVISION_FLAG = /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu

/**
 * Text that renders as nothing: white space, default-ignorable characters (fillers such as U+3164 and U+FFA0, the
 * grapheme joiner U+034F, variation selectors, direction marks, the soft hyphen) and the blank Braille cell U+2800.
 */
const BLANK = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}\u2800]*$/u

/**
 * A change message sent with a write (`message`): trimmed, 1 to 120 characters (code points, as the column's check
 * counts), one line of text that shows something. Stored on the version with `message_by` NULL: written by the writer
 * with the version (the writer columns say who), as opposed to a note the Space owner adds later (`user`).
 */
export function parseVersionMessage(raw: string | undefined, field: string): string | undefined {
  if (raw === undefined) return undefined
  const message = raw.trim()
  if (message === "") throw new EngineError("validation_error", 422, "message is empty; leave it out to send none", field)
  if ([...message].length > VERSION_MESSAGE_MAX_CHARS) {
    throw new EngineError("validation_error", 422, `message is at most ${String(VERSION_MESSAGE_MAX_CHARS)} characters`, field)
  }
  if (NOT_ONE_LINE.test(message.replace(SUBDIVISION_FLAG, "\u{1F3F4}"))) {
    throw new EngineError("validation_error", 422, "message is one line of text, without control or invisible formatting characters", field)
  }
  if (BLANK.test(message)) throw new EngineError("validation_error", 422, "message shows no text; leave it out to send none", field)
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
