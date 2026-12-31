/**
 * The lanes of the Agents page: one per top folder of the Space in view, and in each row what that agent may do there
 * and where it changed a file last. Pure: the reads are in `use-lanes.ts`, the drawing in `Lane.tsx`.
 *
 * Nothing is guessed. A change belongs to a row only where the engine names the key, the sign-in or the agent's own
 * principal. What a person's principal changed may be the person's own work, so it is given to no agent.
 */
import { agentActionOf, isAgentWrite } from "../../agent-activity.ts"
import type { Space, SpaceActivity, SpaceChange } from "../../api.ts"
import { isLive } from "../../key-owners.ts"
import type { RequestLog } from "../../observe/types.ts"
import type { TreeItem } from "../../space-data.ts"
import type { AccessPhrase, AccessSpace, AgentSource, AgentSourcesRead } from "./contract.ts"
import { logKeyIds, rowOfKey } from "./sources.ts"

/** So many folders have a lane of their own; the others share the last one. */
export const LANES = 4
/** The id of the lane of the other folders and of the files at the top. A folder's id is its name, never empty. */
export const REST = ""
/** Two agents met on a file when the last change of each is to it, at most this far apart. */
const MET_MS = 3_600_000
/** The log row of a write is a little younger than the change it made. */
const SAME_MS = 5000

export type LaneLevel = "write" | "review" | "read"
export type Reach = { readonly level: LaneLevel; readonly readRoot?: string | undefined; readonly writeRoot?: string | undefined }

export type Folders = {
  /** The folders with a lane, by name. */
  readonly shown: readonly string[]
  readonly others: readonly string[]
  /** There are more folders than were read. */
  readonly more: boolean
  /** Files lie at the top of the Space. */
  readonly loose: boolean
}

/** The top folder of a path; `undefined` for a file at the top. */
export function topFolder(path: string): string | undefined {
  const parts = path.split("/").filter((part) => part !== "")
  return parts.length > 1 ? parts[0] : undefined
}

/** Which folders get a lane: those named in `used` first (what changed last, then what an access is held to). */
export function foldersOf(items: readonly Pick<TreeItem, "name" | "kind">[], more: boolean, used: readonly string[]): Folders {
  const names = items.filter((item) => item.kind === "dir").map((item) => item.name).toSorted((a, b) => Number(a.startsWith(".")) - Number(b.startsWith(".")) || a.localeCompare(b))
  const known = new Set(names)
  const chosen = new Set([...new Set([...used.filter((name) => known.has(name)), ...names])].slice(0, LANES))
  return { shown: names.filter((name) => chosen.has(name)), others: names.filter((name) => !chosen.has(name)), more, loose: items.some((item) => item.kind !== "dir") }
}

/** The lane a path lies in. */
export function laneOfPath(folders: Folders, path: string): string {
  const folder = topFolder(path)
  return folder !== undefined && folders.shown.includes(folder) ? folder : REST
}

/**
 * What a row may do in a Space; `undefined` where it does not reach it. A person's agent reaches no more than the person
 * does now, whatever was granted when it connected. The members of a Space include its owner, so a person missing from
 * a list that was read has no access. `viewer`: whoever looks, and the Space as they have it, for a console that may
 * not read the members.
 */
export function reachIn(
  row: AgentSource, read: AgentSourcesRead["read"], spaceId: string, viewer?: { readonly principalId: string; readonly space?: Space | undefined },
): Reach | undefined {
  const { access, agent, connection } = row
  if (row.status !== "active" || access.level === "none") return undefined
  const named = access.spaces === "all" ? undefined : access.spaces.find((space) => space.id === spaceId)
  if (access.spaces !== "all" && named === undefined) return undefined
  const own = agent === undefined || agent.spaces === "all" ? undefined : agent.spaces.find((space) => space.id === spaceId)
  if (own?.issue !== undefined) return undefined
  const principal = agent?.principal_id ?? connection?.principal_id
  const members = read?.members.get(spaceId)
  const member = members?.find((item) => item.principal_id === principal)
  if (members !== undefined && member === undefined) return undefined
  const mine = members === undefined && principal !== undefined && principal === viewer?.principalId ? viewer.space : undefined
  const keys = agent?.keys.filter((key) => isLive(key) && (key.allowed_space_ids === undefined || key.allowed_space_ids.includes(spaceId)))
  const reads = access.level === "read" || (member?.role ?? mine?.access_role) === "viewer" || own?.role === "viewer"
    || (keys !== undefined && !keys.some((key) => key.capabilities.includes("knowledge:write")))
  const readRoot = named?.readRoot ?? member?.read_root ?? mine?.read_root
  const writeRoot = member?.write_root ?? mine?.write_root ?? named?.writeRoot
  return {
    level: reads ? "read" : access.level === "review" || own?.write_mode === "proposal" ? "review" : "write",
    ...(readRoot === undefined ? {} : { readRoot }),
    ...(writeRoot === undefined ? {} : { writeRoot }),
  }
}

/**
 * The rows of one Space, each with what it may do there (`here`). What no longer works belongs to the Spaces it reached.
 * A row that may reach the Space, where that could not be read, is kept and marked `unread`: nothing with access is
 * left out in silence. An agent found on this computer is an offer to connect it; one that is connected already, but
 * has no row of its own, reaches nobody knows which Space.
 */
export function rowsIn<T extends AgentSource>(
  rows: readonly T[], read: AgentSourcesRead["read"], spaceId: string, viewer?: Parameters<typeof reachIn>[3],
): readonly (T & { readonly here: AccessPhrase })[] {
  return rows.flatMap((row) => {
    if (row.found !== undefined) return row.found.status === "connected" ? [] : [{ ...row, here: row.access }]
    const { spaces } = row.access
    const named = spaces === "all" ? undefined : spaces.find((space) => space.id === spaceId)
    const space = named ?? { id: spaceId }
    if (row.status !== "active") {
      const reached = spaces === "all" || named !== undefined || row.keys.some((key) => key.allowed_space_ids?.includes(spaceId) === true)
      return reached ? [{ ...row, here: { level: "none", spaces: [space] } }] : []
    }
    const reach = reachIn(row, read, spaceId, viewer)
    if (reach !== undefined) {
      const rootOf = (root: string | undefined) => (root === undefined || root === "/" ? undefined : root)
      const [readRoot, writeRoot] = [rootOf(reach.readRoot), rootOf(reach.writeRoot)]
      const at: AccessSpace = {
        id: spaceId, ...(named?.name === undefined ? {} : { name: named.name }),
        ...(readRoot === undefined ? {} : { readRoot }), ...(writeRoot === undefined ? {} : { writeRoot }),
      }
      return [{ ...row, here: { level: reach.level, spaces: [at] } }]
    }
    const unread = row.access.unread === true && row.access.level !== "none" && named === undefined && read?.members.has(spaceId) !== true
    return unread ? [{ ...row, here: { level: row.access.level, spaces: [space], unread: true } }] : []
  })
}

const touches = (folder: string, root: string | undefined): boolean =>
  typeof root !== "string" || root === "/" || root === "" || root === `/${folder}` || root.startsWith(`/${folder}/`)

function levelAt(reach: Reach, folder: string): LaneLevel | undefined {
  if (!touches(folder, reach.readRoot)) return undefined
  return reach.level === "read" || touches(folder, reach.writeRoot) ? reach.level : "read"
}

/** What a row may do in a lane. In the lane of the others: the most it may do in one of them. */
export function laneLevel(reach: Reach | undefined, folders: Folders, lane: string): LaneLevel | undefined {
  if (reach === undefined) return undefined
  if (lane !== REST) return levelAt(reach, lane)
  // A root that lies in no folder on screen lies in one of these, or in one that was not read.
  const held = (root: string | undefined): boolean => typeof root === "string" && root !== "/" && root !== ""
  const levels = [
    ...folders.others.map((folder) => levelAt(reach, folder)),
    ...(folders.loose && !held(reach.readRoot) ? [held(reach.writeRoot) ? "read" as const : reach.level] : []),
  ]
  return levels.includes(reach.level) ? reach.level : levels.find((level) => level !== undefined)
}

// ---- What an agent did ----

/** The last file a row changed in the Space in view. */
export type Change = { readonly op: "create" | "update" | "move" | "delete" | "restore"; readonly path: string; readonly entryId: string; readonly at: string }
export type Changes = ReadonlyMap<string, Change>

const OPS: ReadonlySet<string> = new Set(["create", "update", "move", "delete", "restore"])
const isOp = (op: string): op is Change["op"] => OPS.has(op)

/** The row of an agent that has a principal of its own. */
const rowOfPrincipal = (rows: readonly AgentSource[], id: string | undefined): AgentSource | undefined =>
  id === undefined ? undefined : rows.find((row) => row.kind === "principal" && row.agent?.manageable === true && row.agent.principal_id === id)

export function changesOf(activity: SpaceActivity | undefined, rows: readonly AgentSource[]): Changes {
  const out = new Map<string, Change>()
  for (const actor of activity?.data ?? []) {
    const row = rowOfPrincipal(rows, actor.principal_id)
    const file = actor.files.find((item) => item.path !== undefined && isOp(item.op))
    if (row === undefined || file?.path === undefined || !isOp(file.op)) continue
    out.set(row.id, { op: file.op, path: file.path, entryId: file.entry_id, at: file.changed_at })
  }
  return out
}

/** The changes of the feed put over what was read; the same map when none of them is an agent's. */
export function follow(before: Changes, events: readonly SpaceChange[], rows: readonly AgentSource[]): Changes {
  let out: Map<string, Change> | undefined
  for (const event of events) {
    if (event.path === undefined || event.entry_id === undefined || !isOp(event.op)) continue
    const by = event.written_by
    const row = rows.find((item) => by?.connection_id !== undefined && item.connection?.id === by.connection_id)
      ?? rowOfKey(rows, by?.key_id) ?? rowOfPrincipal(rows, event.actor_principal_id)
    if (row === undefined || ((out ?? before).get(row.id)?.at ?? "") > event.created_at) continue
    out ??= new Map(before)
    out.set(row.id, { op: event.op, path: event.path, entryId: event.entry_id, at: event.created_at })
  }
  return out ?? before
}

export type Last =
  | ({ readonly kind: "change" } & Change)
  /** A write that was refused because the file had changed meanwhile (412, 428). */
  | { readonly kind: "late"; readonly at: string }
  | { readonly kind: "request"; readonly route: string; readonly failed: boolean; readonly at: string }

/**
 * The last thing a row did: its last change, or a later request of today's log. `logs` are newest first. A request
 * known to be for another Space is left out: the lanes beside it are this Space's.
 */
export function lastOf(row: AgentSource, change: Change | undefined, logs: readonly RequestLog[], spaceId: string): Last | undefined {
  const keys = new Set(logKeyIds(row))
  const until = change === undefined ? Number.NEGATIVE_INFINITY : Date.parse(change.at) + SAME_MS
  const log = logs.find((item) => item.key_id !== undefined && keys.has(item.key_id) && (item.space_id === undefined || item.space_id === spaceId))
  if (log === undefined || Date.parse(log.created_at) <= until) return change === undefined ? undefined : { kind: "change", ...change }
  if ((log.status === 412 || log.status === 428) && isAgentWrite(agentActionOf(log.route))) return { kind: "late", at: log.created_at }
  return { kind: "request", route: log.route, failed: log.status >= 400, at: log.created_at }
}

export type Meeting = { readonly entryId: string; readonly lane: string; readonly rows: readonly [string, string] }

/** The two agents whose last changes are to one file, the newest such pair. `order` is the order of the rows on screen. */
export function meetingOf(changes: Changes, order: readonly string[], folders: Folders, now: number = Date.now()): Meeting | undefined {
  const newest = order.flatMap((id) => { const change = changes.get(id); return change === undefined || now - Date.parse(change.at) > MET_MS ? [] : [{ id, change }] })
    .toSorted((a, b) => b.change.at.localeCompare(a.change.at))
  for (const [index, one] of newest.entries()) {
    const other = newest.slice(index + 1).find((item) => item.change.entryId === one.change.entryId)
    if (other === undefined) continue
    const rows = [one.id, other.id].toSorted((a, b) => order.indexOf(a) - order.indexOf(b))
    return { entryId: one.change.entryId, lane: laneOfPath(folders, one.change.path), rows: [rows[0] ?? one.id, rows[1] ?? other.id] }
  }
  return undefined
}
