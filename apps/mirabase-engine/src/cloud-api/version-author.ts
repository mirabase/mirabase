import type { Queryable } from "@mirabase/database"
import { z } from "zod"

import type { AuthContext } from "../access/auth/index.js"
import { baselineMoved, assertPreconditions } from "./file-precondition.js"
import type { FilePreconditions } from "./file-write.js"

/**
 * Who wrote the version a write is about to replace, and when: named in a 412 and in the receipt of an agent that
 * replaced somebody else's version without saying which one it had read. The same name the change feed shows to every
 * reader of the Space (`actor_display_name`), so it discloses nothing new.
 */
export const ReplacedVersionSchema = z.object({
  version_id: z.string(),
  /** Absent on a version written before the writer was recorded. */
  principal_id: z.string().optional(),
  display_name: z.string().nullable(),
  written_at: z.string(),
}).strict()

export type ReplacedVersion = Readonly<z.infer<typeof ReplacedVersionSchema>>

export async function readVersionAuthor(db: Queryable, tenant: string, versionId: string): Promise<ReplacedVersion | undefined> {
  const row = (await db.query<{ readonly principal_id: string | null; readonly display_name: string | null; readonly written_at: string }>(
    `SELECT v.principal_id, p.display_name, to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS written_at
       FROM versions AS v JOIN entries AS e ON e.id = v.entry_id
       LEFT JOIN principals AS p ON p.tenant = e.tenant AND p.id = v.principal_id
      WHERE v.id = $1 AND e.tenant = $2`,
    [versionId, tenant],
  )).rows[0]
  if (row === undefined) return undefined
  return {
    version_id: versionId, ...(row.principal_id === null ? {} : { principal_id: row.principal_id }),
    display_name: row.display_name, written_at: row.written_at,
  }
}

/**
 * One line for people and models. The name is data somebody else chose, so it is quoted; a display name is at most 64
 * characters without control characters (`PrincipalDisplayName`).
 */
export function describeVersionAuthor(author: ReplacedVersion): string {
  const name = author.display_name === null ? author.principal_id ?? "a writer that was not recorded" : JSON.stringify(author.display_name)
  return `version ${author.version_id} was written by ${name} at ${author.written_at}`
}

/** `assertPreconditions`, whose 412 also says who wrote the current version and when. */
export async function assertPreconditionsNamingAuthor(
  db: Queryable, auth: AuthContext, latest: string | undefined, preconditions: FilePreconditions,
): Promise<void> {
  const expected = preconditions.ifMatch
  if (latest !== undefined && expected !== undefined && expected !== "*" && expected !== latest) throw await baselineMovedNamingAuthor(db, auth, latest)
  assertPreconditions(latest, preconditions)
}

export async function baselineMovedNamingAuthor(db: Queryable, auth: AuthContext, latest: string | undefined): Promise<Error> {
  const author = latest === undefined ? undefined : await readVersionAuthor(db, auth.tenant_id, latest)
  return baselineMoved(latest, author === undefined ? undefined : describeVersionAuthor(author))
}
