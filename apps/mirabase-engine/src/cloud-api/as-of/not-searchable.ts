import type { AuthContext } from "../../access/auth/index.js"
import type { Engine } from "../../engine.js"
import { readClosedMemoriesSince, type ClosedMemoriesSince } from "../memory-view.js"
import { readNotSearchableEntriesAt, type NotSearchableEntriesAt } from "./files.js"
import type { AsOf } from "./parse.js"

/**
 * `as_of.not_searchable` of retrieval: what the present index cannot answer for the moment.
 *
 * Not re-exported from `index.ts`: the memory part reads through `memory-view.ts`, which itself imports the moment from
 * `index.ts`, so routes import this file directly.
 */
export type NotSearchableAt = NotSearchableEntriesAt & {
  /**
   * Contract `2026-12`: distilled memories in effect at the moment and closed since (`readClosedMemoriesSince`). Search
   * reads current memories only, so these are not in the result; read them with `GET /v2/memories/{id}?as_of=`.
   */
  readonly memories?: ClosedMemoriesSince
}

export async function readNotSearchableAt(engine: Engine, auth: AuthContext, spaceIds: readonly string[], asOf: AsOf): Promise<NotSearchableAt> {
  const entries = await readNotSearchableEntriesAt(engine, auth, spaceIds, asOf)
  if (spaceIds.length === 0 || asOf.contract !== "2026-12") return entries
  return { ...entries, memories: await readClosedMemoriesSince(engine.db, auth, spaceIds, asOf) }
}
