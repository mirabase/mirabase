import type { Queryable } from "@mirabase/database"

import { CONTENT_CHANGE_OPS } from "../change-feed/feed.js"
import { EngineError } from "../engine-error.js"
import { nodeInReadRoot } from "../paths/read-root.js"
import type { PathScope } from "../paths/resolve.js"
import { NODE_PATH_SQL } from "../paths/resolve.js"

/**
 * Where the file went that a writer still looks for at its old path. A colleague renames a file while an agent edits
 * it: the agent then writes to a path that holds nothing. Without this the write made a second file with the old
 * content, or failed without saying where the file is now.
 */
type MovedFile = { readonly path: string; readonly by: string | null; readonly at: string }

/** How many changes to files are looked through for a move when the writer names no version. */
const RECENT_CHANGES = 1_000
/** And how far back in the feed: processing and memory events lie between them, thousands after a large import. */
const FEED_SCAN = 20_000
const CONTENT_OPS_SQL = CONTENT_CHANGE_OPS.map((op) => `'${op}'`).join(", ")

type Scope = PathScope & { readonly readRoot: string | undefined }

/** The live file of an entry, or undefined when it is gone or the caller may not read where it is now. */
async function whereNow(db: Queryable, scope: Scope, entryId: string): Promise<MovedFile | undefined> {
  const row = (await db.query<{ readonly id: string; readonly ancestor_ids: readonly string[]; readonly path: string; readonly by: string | null; readonly at: string | null }>(
    `SELECT n.id, n.ancestor_ids, ${NODE_PATH_SQL} AS path, moved.by, moved.at
       FROM path_nodes AS n
       JOIN entries AS e ON e.tenant = n.tenant AND e.id = n.entry_id AND NOT e.deleted
       LEFT JOIN LATERAL (
         SELECT p.display_name AS by, to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
           FROM space_change_events AS c LEFT JOIN principals AS p ON p.tenant = c.tenant AND p.id = c.actor_principal_id
          WHERE c.tenant = n.tenant AND c.space_id = n.space_id AND c.entry_id = n.entry_id AND c.path IS NOT NULL AND c.op = 'move'
          ORDER BY c.seq DESC LIMIT 1
       ) AS moved ON true
      WHERE n.tenant = $1 AND n.space_id = $2 AND n.entry_id = $3`,
    [scope.tenantId, scope.spaceId, entryId],
  )).rows[0]
  if (row === undefined || row.at === null || !nodeInReadRoot(scope.readRoot, row)) return undefined
  return { path: row.path, by: row.by, at: row.at }
}

/** The file of a version the writer read at `path`, when it is at another path now. */
export async function movedByVersion(db: Queryable, scope: Scope, path: string, versionId: string): Promise<MovedFile | undefined> {
  const row = (await db.query<{ readonly entry_id: string }>(
    `SELECT v.entry_id FROM versions AS v
      WHERE v.id = $3 AND EXISTS (SELECT 1 FROM space_change_events AS c
        WHERE c.tenant = $1 AND c.space_id = $2 AND c.entry_id = v.entry_id AND c.path = $4)`,
    [scope.tenantId, scope.spaceId, versionId, path],
  )).rows[0]
  return row === undefined ? undefined : await whereNow(db, scope, row.entry_id)
}

/** The file that was last at `path`, when it was moved away lately and is still there to be written. */
export async function movedFromPath(db: Queryable, scope: Scope, path: string): Promise<MovedFile | undefined> {
  const row = (await db.query<{ readonly entry_id: string }>(
    `SELECT recent.entry_id
       FROM (SELECT seq, entry_id, path FROM space_change_events
              WHERE tenant = $1 AND space_id = $2 AND op IN (${CONTENT_OPS_SQL})
                AND seq > (SELECT head.seq FROM space_change_heads AS head WHERE head.tenant = $1 AND head.space_id = $2) - ${String(FEED_SCAN)}
              ORDER BY seq DESC LIMIT ${String(RECENT_CHANGES)}) AS recent
      WHERE recent.path = $3 ORDER BY recent.seq DESC LIMIT 1`,
    [scope.tenantId, scope.spaceId, path],
  )).rows[0]
  return row === undefined ? undefined : await whereNow(db, scope, row.entry_id)
}

/** The path and the name are data somebody else chose, so they are quoted. */
function describe(moved: MovedFile): string {
  return `the file that was at this path was moved to ${JSON.stringify(moved.path)} by ${moved.by === null ? "somebody else" : JSON.stringify(moved.by)} at ${moved.at}`
}

/** 404 of an edit: nothing is at the path because the file was moved. */
export function movedNotFound(moved: MovedFile, field: string): EngineError {
  return new EngineError("not_found", 404, `Path not found: ${describe(moved)}`, field)
}

/** 412: the version the writer read lives at another path now. */
export function movedBaseline(moved: MovedFile): EngineError {
  return new EngineError("precondition_failed", 412, `${describe(moved)}. Read it there, then apply your change to it`, "If-Match")
}

/** 428: an agent is about to make a second file where one was moved away. */
export function movedAway(moved: MovedFile): EngineError {
  return new EngineError(
    "precondition_required", 428,
    `${describe(moved)}. Read it there and apply your change to it; to make a new file at the old path, send If-None-Match: * (create_only: true)`,
    "If-None-Match",
  )
}
