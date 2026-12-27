import type { Queryable } from "@mirabase/database"
import { hasCapability, type AuthContext } from "../../access/auth/index.js"
import { spaceLabel, spaceLabelText } from "../../contracts/space-label.js"
import { log } from "../../observability/logger.js"
import { externalIdOfSpaceRef, findVisibleSpaceByExternalId, resolveDefaultSpace } from "../developer-default-space.js"
import { isSharedWithOthers } from "../space-names.js"
import { readSpace } from "../space-statements.js"
import { escapeHintLines } from "./agent-guide.js"

/**
 * Where a save went. An agent that sees several Spaces may leave the Space out of a call, so every receipt says which one
 * was used: the user hears it, and a wrong one is noticed at once.
 */
export type SavedSpace = {
  readonly id: string
  readonly name: string
  /** The caller's own Space (`VisibleSpace.own` in `space-names.ts`). */
  readonly own: boolean
  /** The caller's own Space that others have been let into. */
  readonly shared?: true
}

/**
 * Reads the Space a reference stands for. A failure is logged and gives `undefined`: the save itself is already done. So
 * does a key without `knowledge:read`, which `GET /v2/spaces/{space_id}` does not tell a Space's name either.
 */
export async function readSavedSpace(queryable: Queryable, auth: AuthContext, ref: string): Promise<SavedSpace | undefined> {
  if (!hasCapability(auth, "knowledge:read")) return undefined
  try {
    const externalId = externalIdOfSpaceRef(ref)
    const id = ref === "default" ? await resolveDefaultSpace(queryable, auth)
      : externalId === undefined ? ref : await findVisibleSpaceByExternalId(queryable, auth, externalId)
    const space = id === undefined ? undefined : await readSpace({ db: queryable }, auth, id)
    if (space === undefined) return undefined
    const own = space.is_default && space.access_role === "owner"
    return { id: space.id, name: space.name, own, ...(own && await isSharedWithOthers(queryable, auth, space.id) ? { shared: true } : {}) }
  } catch (error) {
    log.warn("mcp.receipt_space_unknown", {}, error)
    return undefined
  }
}

/** The fields of a receipt that say where the save went. The name is written by members: it cannot carry a hint. */
export function savedSpaceFields(space: SavedSpace): { readonly space_id: string; readonly space_name: string; readonly own_space: boolean; readonly own_space_shared?: true } {
  return { space_id: space.id, space_name: escapeHintLines(space.name), own_space: space.own, ...(space.shared === true ? { own_space_shared: true } : {}) }
}

/** The same in the text of a receipt: the name as one short quoted token. */
export function savedSpaceText(space: SavedSpace): string {
  return `in ${escapeHintLines(spaceLabel(space.name))}${!space.own ? "" : space.shared === true ? " (the user's own Space, shared with others)" : " (the user's own Space)"}`
}

/** The same in the `data` of a receipt hint: beside Mirabase's sentence (`say`), never in it. */
export function savedSpaceData(space: SavedSpace | undefined): { readonly space?: string; readonly own_space?: boolean } {
  return space === undefined ? {} : { space: escapeHintLines(spaceLabelText(space.name)), own_space: space.own }
}
