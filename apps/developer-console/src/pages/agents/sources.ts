/**
 * The rows of the Agents page: what was read of sign-ins, principals and keys (`agents-model.ts`), one row per agent
 * and one per key that no agent row holds. An edition may put its own read in front (`edition.agentSources`).
 */
import { createAccessApi, isRefused, type AccessKey } from "../../access-api.ts"
import {
  accessOf, agentKeyParts, agentOfConnection, agentOfKey, agentOfKeyAgent, buildAgents, finishAgents, keyAgentName, olderConnections,
  readAgents, STATIC_KEY_PREFIX, TENANT_ADMIN_ROLE, type Agent, type AgentsRead, type ConnectedAgent,
} from "../../agents-model.ts"
import { ApiError, managesTeam, type Api, type McpConnection, type McpSettings, type Session, type Space } from "../../api.ts"
import { clientOfName, connectClient, localText, parseConnectClient } from "../../connect-clients.ts"
import type { Language } from "../../i18n.ts"
import { isLive } from "../../key-owners.ts"
import { peopleOf } from "../../people.ts"
import type { AccessPhrase, AccessSpace, AgentSource, AgentSourcesInput, AgentSourcesRead, FoundAgent } from "./contract.ts"

/** Spaces are read up to this many; the list says when there are more. */
const SPACES_MAX = 1000

/** The name a row is drawn with. */
export function rowName(row: Pick<AgentSource, "name">, language: Language): string {
  return keyAgentName(row.name, language)
}

/**
 * The name of the client behind a person's key, where the console knows it. A person names a key after a project or a
 * team, so the key's name does not say which agent uses it. A key "Connect an agent" issued names its client itself.
 */
function clientBehind(agent: Agent): string | undefined {
  if (agent.personal !== true || agentKeyParts(agent.name) !== undefined) return undefined
  const client = clientOfName(agent.client?.label ?? "")
  return client === undefined ? undefined : localText(connectClient(client).name, "en")
}

/** Every key id the request log may hold a row of this agent under. */
export function logKeyIds(row: Pick<AgentSource, "keys" | "connection">): readonly string[] {
  return row.connection === undefined ? row.keys.map((key) => key.id) : [row.connection.key_id]
}

/** The log is read for this many of an agent's keys, the newest ones: each is a request of its own. */
export const LOG_KEYS_MAX = 10

/** The row a request or an audit event of this key belongs to. */
export function rowOfKey(rows: readonly AgentSource[], keyId: string | undefined): AgentSource | undefined {
  return keyId === undefined ? undefined : rows.find((row) => logKeyIds(row).includes(keyId))
}

/** The row of an address (`open=agent:<id>`, `open=key:<id>`). A key that belongs to an agent opens that agent. */
export function rowOfRef(rows: readonly AgentSource[], ref: { readonly kind: string; readonly id: string }): AgentSource | undefined {
  return rows.find((row) => row.open === ref.kind && row.id === ref.id) ?? (ref.kind === "key" ? rowOfKey(rows, ref.id) : undefined)
}

const LEVELS: Readonly<Record<ConnectedAgent["access"], AccessPhrase["level"]>> = {
  read_write: "write", review: "review", read_only: "read", revoked: "none", expired: "none",
}

function phraseOf(view: ConnectedAgent, spaces: readonly Space[], read: AgentsRead | undefined, principalId: string | undefined): AccessPhrase {
  const names = new Map(spaces.map((space) => [space.id, space.name]))
  const spaceOf = (id: string): AccessSpace => {
    const name = names.get(id)
    const member = principalId === undefined ? undefined : read?.members.get(id)?.find((item) => item.principal_id === principalId)
    return {
      id, ...(name === undefined ? {} : { name }),
      ...(typeof member?.write_root === "string" ? { writeRoot: member.write_root } : {}),
      ...(typeof member?.read_root === "string" ? { readRoot: member.read_root } : {}),
    }
  }
  return {
    level: LEVELS[view.access], spaces: view.reach === "all" ? "all" : view.reach.map(spaceOf),
    ...(view.unread === true ? { unread: true as const } : {}),
  }
}

/** When the last working key runs out; `undefined` when one never does or none works. */
function expiryOf(keys: readonly AccessKey[]): string | undefined {
  const live = keys.filter((key) => isLive(key))
  const ends = live.flatMap((key) => key.expires_at ?? [])
  return live.length === 0 || ends.length < live.length ? undefined : ends.toSorted((a, b) => Date.parse(a) - Date.parse(b)).at(-1)
}

export type RowsInput = {
  readonly session: Pick<Session, "principal_id" | "role">
  readonly spaces: readonly Space[]
  readonly read?: AgentsRead | undefined
  readonly connections?: readonly McpConnection[] | undefined
  readonly settings?: McpSettings | undefined
  /** Names by principal, and whether the whole list was read (`peopleOf`). */
  readonly people?: { readonly names: ReadonlyMap<string, string>; readonly complete: boolean } | undefined
  readonly found?: readonly FoundAgent[] | undefined
}

/** The rows in the order they are drawn: agents, API keys, what else was found on this computer; what works first in each. */
export function rowsOf({ session, spaces, read, connections = [], settings, people, found = [] }: RowsInput): readonly AgentSource[] {
  const self = session.principal_id
  const input = read === undefined ? undefined
    : { ...read, self, ...(people?.complete === true ? { people: new Set(people.names.keys()) } : {}) }
  const principals = new Map((read?.principals ?? []).map((principal) => [principal.id, principal]))
  const agents: readonly Agent[] = input === undefined ? [] : buildAgents(input)
  const held = new Set(agents.flatMap((agent) => agent.keys.map((key) => key.id)))
  const loose: readonly Agent[] = input === undefined ? []
    : input.keys.filter((key) => key.prefix.startsWith(STATIC_KEY_PREFIX) && !held.has(key.id)).map((key) => agentOfKey(key, input))

  // What another person's sign-in for "all Spaces" reaches is known only when every Space's members were read.
  const membersRead = read !== undefined && read.spacesSkipped === 0 && !read.problems.some((problem) => problem.part === "members")
  const memberSpaces = new Map<string, string[]>()
  if (membersRead) for (const [space, members] of read.members) for (const member of members) memberSpaces.set(member.principal_id, [...(memberSpaces.get(member.principal_id) ?? []), space])
  const writesEnabled = settings?.mcp_writes_enabled ?? true
  const context = {
    writesEnabled, session, spaceIds: new Set(spaces.map((space) => space.id)), older: new Set(olderConnections(connections).keys()),
    ...(membersRead ? { memberSpaces } : {}),
  }

  const personOf = (id: string | undefined): Pick<AgentSource, "personId" | "person"> => {
    if (id === undefined || id === "" || principals.get(id)?.kind === "agent") return {}
    const name = people?.names.get(id) || principals.get(id)?.display_name || undefined
    return { personId: id, ...(name === undefined ? {} : { person: name }) }
  }
  const common = (view: ConnectedAgent) => ({
    name: view.name, status: view.status, createdAt: view.created_at,
    ...(view.twin ? { twin: true as const } : {}), ...(view.older ? { older: true as const } : {}),
    ...(view.last_used_at === undefined ? {} : { lastSeenAt: view.last_used_at }),
    ...(view.ended_at === undefined ? {} : { endedAt: view.ended_at }),
  })
  const rawKeys = new Map((read?.keys ?? []).map((key) => [key.id, key]))

  const connectionRow = (connection: McpConnection) => (view: ConnectedAgent): AgentSource => ({
    ...common(view), id: connection.id, open: "agent", kind: "signin", group: "agent", ...personOf(connection.principal_id),
    access: phraseOf(view, spaces, read, connection.principal_id), keys: [], connection,
    connectionAccess: accessOf(connection, writesEnabled, session),
  })
  const agentRow = (agent: Agent, group: "agent" | "key", keyName?: string) => (view: ConnectedAgent): AgentSource => {
    const keys = agent.keys.flatMap((key) => rawKeys.get(key.id) ?? [])
    const expires = expiryOf(keys)
    const owner = principals.get(agent.principal_id)?.kind === "human" || agent.principal_id === self || people?.names.has(agent.principal_id) === true
    return {
      ...common(view), id: agent.manageable ? agent.principal_id : agent.keys[0]?.id ?? agent.id, open: agent.manageable ? "agent" : "key",
      kind: agent.manageable ? "principal" : "key", group, ...(keyName === undefined ? {} : { keyName }),
      ...(agent.client === undefined ? {} : { client: agent.client }), ...personOf(owner ? agent.principal_id : view.connected_by),
      access: phraseOf(view, spaces, read, agent.principal_id), ...(expires === undefined ? {} : { expiresAt: expires }), keys, agent,
    }
  }
  const drafts = [
    ...connections.map((connection) => ({ view: agentOfConnection(connection, context), row: connectionRow(connection) })),
    ...[...agents.map((agent) => [agent, "agent"] as const), ...loose.map((agent) => [agent, "key"] as const)].map(([agent, group]) => {
      const principal = principals.get(agent.principal_id)
      // A key without a Space limit reaches the Spaces of its principal; an administrator's, every Space.
      const view = agentOfKeyAgent(agent, agent.manageable || principal?.roles.includes(TENANT_ADMIN_ROLE) === true ? undefined : read?.members, self)
      const client = group === "agent" ? clientBehind(agent) : undefined
      const given = agent.manageable ? principal?.display_name || undefined : client
      return { view: given === undefined ? view : { ...view, name: given }, row: agentRow(agent, group, client === undefined ? undefined : agent.name) }
    }),
  ]
  const make = new Map(drafts.map((draft) => [draft.view.id, draft.row]))
  const rows = finishAgents(drafts.map((draft) => draft.view)).flatMap((view) => make.get(view.id)?.(view) ?? [])
  return [
    ...rows.filter((row) => row.group === "agent"), ...rows.filter((row) => row.group === "key"),
    ...found.filter((agent) => !isListed(agent, rows)).map((agent): AgentSource => ({
      id: agent.host, kind: "host", group: "host", name: agent.name, access: { level: "none", spaces: [] },
      status: "active", keys: [], found: agent,
    })),
  ]
}

/** An agent on this computer that is connected and has a row of its own: its second row would say nothing new. */
function isListed(found: FoundAgent, rows: readonly AgentSource[]): boolean {
  const client = parseConnectClient(found.host)
  return found.status === "connected" && client !== undefined && rows.some((row) => row.status === "active" && row.group === "agent"
    && (clientOfName(row.client?.label ?? "") ?? clientOfName(rowName(row, "en"))) === client)
}

async function readSpaces(api: Pick<Api, "listSpaces">): Promise<{ readonly spaces: readonly Space[]; readonly cut: boolean }> {
  const spaces: Space[] = []
  let cursor: string | undefined
  do {
    const page = await api.listSpaces(cursor)
    spaces.push(...page.data)
    cursor = page.next_cursor
  } while (cursor !== undefined && spaces.length < SPACES_MAX)
  return { spaces, cut: cursor !== undefined }
}

type SignInRead = Pick<AgentSourcesRead, "signIn" | "signInError" | "settings"> & { readonly connections?: readonly McpConnection[] }

/** 404 or 403: this deployment has no sign-in for agents, and nothing is said. */
async function readSignIn(api: Pick<Api, "mcpSettings" | "mcpConnections">): Promise<SignInRead> {
  try {
    const [settings, connections] = await Promise.all([api.mcpSettings(), api.mcpConnections()])
    return { signIn: "read", settings, connections: connections.data }
  } catch (error) {
    return error instanceof ApiError && (error.status === 404 || error.status === 403) ? { signIn: "none" } : { signIn: "failed", signInError: error }
  }
}

/**
 * Reads the rows. Keys are read for an Owner or Admin only; anyone else sees their own sign-ins. `signIn`: ask for the
 * connections of agents that signed in. `found`: what the edition knows of this computer; a failure leaves it out.
 */
export async function readAgentSources(
  { api, session, spaces: held }: AgentSourcesInput,
  options: { readonly signIn: boolean; readonly found?: () => Promise<readonly FoundAgent[]> },
): Promise<AgentSourcesRead> {
  const spacesRead = held === undefined ? readSpaces(api) : held()
  const manages = managesTeam(session)
  const keysRead = async (): Promise<Pick<AgentSourcesRead, "read" | "keysError">> => {
    if (!manages) return {}
    try {
      return { read: await readAgents(createAccessApi(api), spacesRead.then((found) => found.spaces), { isRefused }) }
    } catch (error) {
      return { keysError: error }
    }
  }
  // Names of people: for `person`, and to tell a person's key from an agent's where principals cannot be read. Where
  // agents sign in both are likely, so the list is asked for beside the keys and not after them.
  const readPeople = () => peopleOf(api, session.principal_id, "")
  const early = manages && options.signIn ? readPeople() : undefined
  // Without the Spaces nothing can be said of an agent: a failure of that list is the failure of the whole read.
  const [{ spaces, cut }, keys, signIn, found] = await Promise.all([
    spacesRead,
    keysRead(),
    options.signIn ? readSignIn(api) : Promise.resolve<SignInRead>({ signIn: "none" }),
    options.found === undefined ? undefined : options.found().catch(() => undefined),
  ])
  const { read } = keys
  const unnamed = read !== undefined && read.principals === undefined
  const people = unnamed || (manages && signIn.signIn === "read") ? await (early ?? readPeople()) : undefined
  const { connections, ...sign } = signIn
  return {
    rows: rowsOf({ session, spaces, read, connections, settings: signIn.settings, people, found }), spaces, ...keys, ...sign,
    complete: !cut && !("keysError" in keys) && signIn.signIn !== "failed" && (!unnamed || people?.complete === true)
      && (read === undefined || (read.problems.length === 0 && read.truncated !== true && read.spacesSkipped === 0)),
  }
}
