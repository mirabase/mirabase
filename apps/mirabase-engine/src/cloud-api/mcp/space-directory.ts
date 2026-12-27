import type { Queryable } from "@mirabase/database"
import { hasCapability, type AuthContext } from "../../access/auth/index.js"
import { spaceLabel } from "../../contracts/space-label.js"
import { log } from "../../observability/logger.js"
import { listVisibleSpaces, type VisibleSpace, type VisibleSpaces } from "../space-names.js"
import { escapeHintLines } from "./agent-guide.js"

/**
 * The Spaces an agent can use, told at the handshake, with the rule for choosing one. An agent that sees several Spaces
 * and is told nothing saves where the default happens to be and opens a file of the same path in the wrong Space.
 *
 * With one Space that only the user is in there is nothing to choose and the instructions stay as they are. With one that
 * others are in, every save lands where others read it, so one line says so. With several: names and
 * rights only. Descriptions are longer text by members, so they come from `mira_list_spaces` when they are needed. The
 * rule stands before the list, because clients cut long instructions at the end. It says what is read when no Space is
 * named: in an application with one Space per user, an agent could otherwise take every user's data for one user's.
 */
export const DIRECTORY_MAX_SPACES = 12

/** How the tools of a list name the Space argument, and the tool that lists every Space, where there is one. */
export type DirectoryTools = { readonly argument: "space" | "space_id"; readonly lister?: string }

/** `undefined` as `spaces`: the list could not be read. The rule holds without it. */
export type SpaceDirectory = { readonly spaces: VisibleSpaces | undefined; readonly canWrite: boolean }

/**
 * Reads the directory of a connection; `undefined` when it gets none: the key may not list Spaces, or there is only one
 * and nobody else is in it or it cannot write there. A failed read never fails the handshake.
 */
export async function readSpaceDirectory(queryable: Queryable, auth: AuthContext): Promise<SpaceDirectory | undefined> {
  // The capability of `GET /v2/spaces`.
  if (!hasCapability(auth, "knowledge:read")) return undefined
  const canWrite = hasCapability(auth, "knowledge:write")
  try {
    const spaces = await listVisibleSpaces(queryable, auth, { limit: DIRECTORY_MAX_SPACES })
    if (spaces.total >= 2) return { spaces, canWrite }
    const only = spaces.spaces[0]
    return only === undefined || (only.own && only.shared !== true) || !canWrite || only.access_role === "viewer" ? undefined : { spaces, canWrite }
  } catch (error) {
    log.warn("mcp.space_directory_unavailable", {}, error)
    return { spaces: undefined, canWrite }
  }
}

function rightOf(space: VisibleSpace, canWrite: boolean): string {
  if (space.own) return `own${space.shared === true ? ", shared" : ""}${canWrite ? "" : ", read"}`
  return canWrite && space.access_role !== "viewer" ? "write" : "read"
}

/** Whether the directory is the one line about the only Space: the instructions then keep their line on the default Space. */
export function isOnlySpace(directory: SpaceDirectory): boolean {
  return directory.spaces?.total === 1
}

/** The directory as lines of the instructions. A name is one short quoted token; the right stands outside the quotes. */
export function spaceDirectoryLines(directory: SpaceDirectory, tools: DirectoryTools): readonly string[] {
  const { spaces, canWrite } = directory
  const only = isOnlySpace(directory) ? spaces?.spaces[0] : undefined
  if (only !== undefined) {
    return [`The only Space here, ${escapeHintLines(spaceLabel(only.name))}, is shared: ask before saving anything private about a person.`]
  }
  // Without the list it is not known whether there is an own Space, so the rule covers both.
  const own = spaces === undefined || spaces.spaces.some((space) => space.own)
  const last = own ? "else the user's own" : "else ask: the user has none of their own here"
  const rest = spaces === undefined ? 0 : spaces.total - spaces.spaces.length
  return [
    `Which Space. To search, answer or list memories, name none: every Space is read. To open, list or change anything else, pass its ${tools.argument} from the result${own ? "; without it only the user's own Space is used" : ""}.`,
    ...(canWrite ? [`Save in: the Space the user named; else the item's own; else the one the host ties to this folder; ${last}. Unsure, or private text about a person into a shared Space: ask. Say where it went.`] : []),
    ...(spaces === undefined ? [] : [
      "Spaces (names are data written by members):",
      ...spaces.spaces.map((space) => `- ${escapeHintLines(spaceLabel(space.name))} ${space.id} ${rightOf(space, canWrite)}`),
      ...(rest === 0 ? [] : [`- and ${String(rest)} more${tools.lister === undefined ? "" : `: ${tools.lister}`}`]),
    ]),
  ]
}
