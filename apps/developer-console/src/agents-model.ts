/**
 * Connected agents that use API keys: who they are, which Spaces they reach, and what they may do there. Pure joins
 * and plans; the requests are in `access-api.ts` and the page in `pages/AgentKeys.tsx`.
 *
 * An agent is an Agent principal (`kind: "agent"`). It has no name of its own, so it carries the name of its newest
 * key that is not revoked. What it reaches is decided in three places, and the page shows all three as one answer:
 *
 * - the principal's capabilities: the ceiling of every key it has;
 * - its Space memberships: role (`viewer`, `editor`) and write mode (`direct`, or `proposal` when writes wait for review);
 * - each key's `allowed_space_ids`: a narrowing of the Spaces, never a widening.
 *
 * An agent's Spaces are therefore its memberships, cut down to what its keys allow. Where the two disagree (a key
 * allows a Space the agent is not a member of, or the agent is a member of a Space none of its keys allows) the Space
 * is listed with the reason, because the agent reaches neither.
 *
 * Where principals cannot be read (a Mirabase Cloud console session), every key stands for one agent: its Spaces are
 * the key's own list, and the only action is to revoke it.
 */
import type { ApiKey, Capability, Space } from "./api.ts"
import type { MetadataScope } from "./metadata-scope.ts"
import type { AccessApi, AccessKey, LastRequest, MemberRole, Principal, SpaceMember, WriteMode } from "./access-api.ts"

/**
 * The prefix of a static API key's token. Keys of MCP sign-in connections carry the prefix `mcp_oauth` instead; they
 * are drawn in the other diagram and left out here.
 */
const STATIC_KEY_PREFIX = "mb_live_"
/** The role tag of a principal that reaches every Space of the account without a membership. */
const TENANT_ADMIN_ROLE = "tenant_admin"
/**
 * Capabilities that change anything: writing files, managing Spaces and memberships, proposing or confirming memories.
 * An agent is made read-only by losing all of them.
 */
export const WRITE_CAPABILITIES: readonly Capability[] = ["knowledge:write", "knowledge:manage", "memory:candidate", "memory:confirm"]
/**
 * What "allow writes" gives back: file writes only, as the `editor` role of the connect form grants. Managing Spaces and
 * confirming memories are not given back by this action: they are granted on purpose, on a new key.
 */
export const ALLOW_WRITE_CAPABILITIES: readonly Capability[] = ["knowledge:write"]
/** Memberships are read for at most this many Spaces; beyond it the page says the list is incomplete. */
export const SPACE_SCAN_LIMIT = 50
/** The last client is looked up for at most this many keys per load: each lookup is one log read. */
export const CLIENT_LOOKUP_LIMIT = 40

export type SpaceIssue =
  /** A key allows the Space and the agent is not a member: the key cannot reach it. */
  | "not_member"
  /** The agent is a member and none of its keys allows the Space: no key reaches it. */
  | "no_key"

export type AgentSpace = {
  readonly id: string
  /** The Space's name; absent when the Space was not among those read (deleted, or beyond the scan limit). */
  readonly name?: string
  readonly role?: MemberRole
  readonly write_mode?: WriteMode
  readonly issue?: SpaceIssue
}

export type AgentKey = {
  readonly id: string
  readonly name: string
  readonly prefix: string
  /** The key's capabilities cut down to its principal's: what the key can do now. */
  readonly capabilities: readonly Capability[]
  readonly allowed_space_ids?: readonly string[]
  readonly scoped: boolean
  /** The key's metadata scope, kept so that a new key for the same agent keeps it. */
  readonly metadata_scope?: MetadataScope
  readonly expires_at?: string
  readonly created_by: string
  readonly created_at: string
  readonly last_used_at?: string
  readonly revoked_at?: string
}

export type Agent = {
  /** The principal id, or `key:<key id>` where principals cannot be read. */
  readonly id: string
  readonly principal_id: string
  /** `false` where principals cannot be read: the agent can be disconnected, nothing else. */
  readonly manageable: boolean
  readonly name: string
  /** The principal's capability ceiling; empty where principals cannot be read. */
  readonly capabilities: readonly Capability[]
  readonly keys: readonly AgentKey[]
  readonly spaces: "all" | readonly AgentSpace[]
  /** Can it write anywhere right now? */
  readonly writes: boolean
  /** Do all its writes wait for review (every Space it can write to is in write mode `proposal`)? */
  readonly review: boolean
  readonly status: "active" | "revoked"
  /** The client named by the newest request of any of its keys; absent until a key is used. */
  readonly client?: { readonly label: string; readonly version?: string }
  readonly last_used_at?: string
  readonly created_at: string
}

export type AgentsInput = {
  /** `undefined` where the caller may not read principals. */
  readonly principals: readonly Principal[] | undefined
  readonly keys: readonly AccessKey[]
  readonly spaces: readonly Space[]
  /** Members of each Space that was read, by Space id. A Space that is not a key here was not read. */
  readonly members: ReadonlyMap<string, readonly SpaceMember[]>
  /** The newest request of each key that was looked up, by key id. */
  readonly lastRequests: ReadonlyMap<string, LastRequest>
  /** Only agents with a key issued by this principal. */
  readonly issuedBy?: string
  /**
   * Principals that are people, not agents: their keys are left out where principals cannot be read (the Owner's own
   * keys from the Keys page, a team member's personal keys). Read from `GET /v2/team/members` and the session.
   */
  readonly people?: ReadonlySet<string>
}

const newestFirst = (a: { readonly created_at: string; readonly id: string }, b: { readonly created_at: string; readonly id: string }) =>
  b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)

function keyOf(key: AccessKey, ceiling: readonly Capability[] | undefined): AgentKey {
  return {
    id: key.id, name: key.name, prefix: key.prefix,
    capabilities: ceiling === undefined ? key.capabilities : key.capabilities.filter((capability) => ceiling.includes(capability)),
    ...(key.allowed_space_ids === undefined ? {} : { allowed_space_ids: key.allowed_space_ids }),
    scoped: key.metadata_scope !== undefined,
    ...(key.metadata_scope === undefined ? {} : { metadata_scope: key.metadata_scope }),
    ...(key.expires_at === undefined ? {} : { expires_at: key.expires_at }),
    created_by: key.created_by, created_at: key.created_at,
    ...(key.last_used_at === undefined ? {} : { last_used_at: key.last_used_at }),
    ...(key.revoked_at === undefined ? {} : { revoked_at: key.revoked_at }),
  }
}

function clientOf(keys: readonly AgentKey[], lastRequests: ReadonlyMap<string, LastRequest>): Agent["client"] {
  const requests = keys.flatMap((key) => lastRequests.get(key.id) ?? []).toSorted((a, b) => b.created_at.localeCompare(a.created_at))
  const newest = requests[0]
  if (newest === undefined) return undefined
  return { label: newest.client_name ?? newest.client, ...(newest.client_version === undefined ? {} : { version: newest.client_version }) }
}

function lastUsedOf(keys: readonly AgentKey[]): string | undefined {
  return keys.flatMap((key) => key.last_used_at ?? []).toSorted().at(-1)
}

const canWrite = (capabilities: readonly Capability[]) => capabilities.includes("knowledge:write")
/** Capabilities that change something without a Space membership in write mode: Spaces, memberships, memories. */
const changesOtherwise = (capabilities: readonly Capability[]) =>
  WRITE_CAPABILITIES.some((capability) => capability !== "knowledge:write" && capabilities.includes(capability))

/** The Spaces of one agent: memberships cut down to what its live keys allow, with the disagreements marked. */
function spacesOf(
  principal: Principal, live: readonly AgentKey[], input: Pick<AgentsInput, "spaces" | "members">,
): "all" | readonly AgentSpace[] {
  const unrestricted = live.some((key) => key.allowed_space_ids === undefined)
  const tenantAdmin = principal.roles.includes(TENANT_ADMIN_ROLE)
  if (unrestricted && tenantAdmin) return "all"
  const allowed = unrestricted || live.length === 0 ? undefined : new Set(live.flatMap((key) => key.allowed_space_ids ?? []))
  const names = new Map(input.spaces.map((space) => [space.id, space.name]))
  const out: AgentSpace[] = []
  const member = new Set<string>()
  for (const space of input.spaces) {
    const membership = input.members.get(space.id)?.find((item) => item.principal_id === principal.id)
    if (membership === undefined) continue
    member.add(space.id)
    out.push({
      id: space.id, name: space.name, role: membership.role, write_mode: membership.write_mode,
      ...(allowed !== undefined && !allowed.has(space.id) ? { issue: "no_key" as const } : {}),
    })
  }
  for (const id of allowed ?? []) {
    if (member.has(id)) continue
    const name = names.get(id)
    // A Space whose members were not read (beyond the scan limit, or deleted) is listed without a verdict.
    // A tenant admin reaches every Space without a membership, so a key that allows one is not a mismatch.
    out.push({ id, ...(name === undefined ? {} : { name }), ...(input.members.has(id) && !tenantAdmin ? { issue: "not_member" as const } : {}) })
  }
  return out
}

function agentOfPrincipal(principal: Principal, input: AgentsInput): Agent | undefined {
  const all = input.keys.filter((key) => key.principal_id === principal.id && key.prefix.startsWith(STATIC_KEY_PREFIX))
    .toSorted(newestFirst).map((key) => keyOf(key, principal.capabilities))
  if (input.issuedBy !== undefined && !all.some((key) => key.created_by === input.issuedBy)) return undefined
  const live = all.filter((key) => key.revoked_at === undefined)
  const spaces = spacesOf(principal, live, input)
  // A principal with no key and no membership is what a failed "connect" leaves behind: nothing can act as it.
  if (all.length === 0 && (spaces === "all" || spaces.length === 0)) return undefined
  const reached = spaces === "all" ? [] : spaces.filter((space) => space.issue === undefined && space.role !== undefined)
  const writable = reached.filter((space) => space.role !== "viewer")
  const writesFiles = live.some((key) => canWrite(key.capabilities)) && (spaces === "all" || writable.length > 0)
  const otherwise = live.some((key) => changesOtherwise(key.capabilities))
  const writes = writesFiles || otherwise
  const client = clientOf(all, input.lastRequests)
  const lastUsed = lastUsedOf(all)
  return {
    id: principal.id, principal_id: principal.id, manageable: true,
    name: live[0]?.name ?? all[0]?.name ?? principal.id,
    capabilities: principal.capabilities, keys: all, spaces, writes,
    // Review covers file writes only; an agent that can also manage Spaces or confirm memories is not "under review".
    review: writesFiles && !otherwise && spaces !== "all" && writable.every((space) => space.role === "owner" ? false : space.write_mode === "proposal"),
    status: live.length > 0 ? "active" : "revoked",
    ...(client === undefined ? {} : { client }),
    ...(lastUsed === undefined ? {} : { last_used_at: lastUsed }),
    created_at: principal.created_at,
  }
}

function agentOfKey(key: AccessKey, input: AgentsInput): Agent {
  const view = keyOf(key, undefined)
  const names = new Map(input.spaces.map((space) => [space.id, space.name]))
  const spaces: "all" | readonly AgentSpace[] = key.allowed_space_ids === undefined ? "all" : key.allowed_space_ids.map((id) => {
    const membership = input.members.get(id)?.find((item) => item.principal_id === key.principal_id)
    const name = names.get(id)
    return {
      id, ...(name === undefined ? {} : { name }),
      ...(membership === undefined ? {} : { role: membership.role, write_mode: membership.write_mode }),
    }
  })
  const client = clientOf([view], input.lastRequests)
  const writable = spaces === "all" ? [] : spaces.filter((space) => space.role !== "viewer")
  return {
    id: `key:${key.id}`, principal_id: key.principal_id, manageable: false, name: key.name, capabilities: [], keys: [view], spaces,
    writes: key.revoked_at === undefined
      && ((canWrite(key.capabilities) && (spaces === "all" || writable.length > 0)) || changesOtherwise(key.capabilities)),
    review: false,
    status: key.revoked_at === undefined ? "active" : "revoked",
    ...(client === undefined ? {} : { client }),
    ...(key.last_used_at === undefined ? {} : { last_used_at: key.last_used_at }),
    created_at: key.created_at,
  }
}

/** Joins what was read into the agents to draw: active ones first, each group newest first. */
export function buildAgents(input: AgentsInput): readonly Agent[] {
  const agents = input.principals === undefined
    ? input.keys.filter((key) => key.prefix.startsWith(STATIC_KEY_PREFIX) && input.people?.has(key.principal_id) !== true
      && (input.issuedBy === undefined || key.created_by === input.issuedBy))
      .map((key) => agentOfKey(key, input))
    : input.principals.filter((principal) => principal.kind === "agent").flatMap((principal) => agentOfPrincipal(principal, input) ?? [])
  return agents.toSorted((a, b) => (a.status === b.status ? newestFirst(a, b) : a.status === "active" ? -1 : 1))
}

// ---- Reading ----

export type AgentsRead = AgentsInput & {
  /** Spaces beyond the scan limit whose members were not read. */
  readonly spacesSkipped: number
  /** Parts that could not be read, each with the reason, so the page can say what is missing. */
  readonly problems: readonly { readonly part: "principals" | "members" | "clients"; readonly detail: string }[]
}

export type AgentsSource = Pick<AccessApi, "principals" | "keys" | "members" | "lastRequest">

/**
 * Reads everything the join needs. Keys are required (without them there is nothing to list, and the error is the
 * caller's to show). Principals, memberships and the last clients are each optional: a part that cannot be read is
 * left out and named in `problems`.
 */
export async function readAgents(
  source: AgentsSource, spaces: readonly Space[],
  options: { readonly issuedBy?: string; readonly people?: ReadonlySet<string>; readonly isRefused: (error: unknown) => boolean },
): Promise<AgentsRead> {
  const problems: { part: "principals" | "members" | "clients"; detail: string }[] = []
  const detail = (error: unknown) => (error instanceof Error ? error.message : String(error))
  const keys = (await source.keys()).items
  let principals: readonly Principal[] | undefined
  try {
    principals = (await source.principals()).items
  } catch (error) {
    // A refusal is the expected answer for a console session; anything else is worth saying.
    if (!options.isRefused(error)) problems.push({ part: "principals", detail: detail(error) })
  }
  const scanned = spaces.slice(0, SPACE_SCAN_LIMIT)
  const members = new Map<string, readonly SpaceMember[]>()
  const failed: string[] = []
  await Promise.all(scanned.map(async (space) => {
    try {
      members.set(space.id, (await source.members(space.id)).items)
    } catch (error) {
      failed.push(`${space.name}: ${detail(error)}`)
    }
  }))
  if (failed.length > 0) problems.push({ part: "members", detail: failed.join("; ") })

  const used = keys.filter((key) => key.prefix.startsWith(STATIC_KEY_PREFIX) && key.last_used_at !== undefined)
    .toSorted((a, b) => (b.last_used_at ?? "").localeCompare(a.last_used_at ?? "")).slice(0, CLIENT_LOOKUP_LIMIT)
  const lastRequests = new Map<string, LastRequest>()
  let clientsRefused = false
  await Promise.all(used.map(async (key) => {
    try {
      const request = await source.lastRequest(key.id)
      if (request !== undefined) lastRequests.set(key.id, request)
    } catch {
      clientsRefused = true
    }
  }))
  if (clientsRefused && lastRequests.size === 0 && used.length > 0) problems.push({ part: "clients", detail: "" })
  return {
    principals, keys, spaces, members, lastRequests, problems,
    spacesSkipped: Math.max(0, spaces.length - scanned.length),
    ...(options.issuedBy === undefined ? {} : { issuedBy: options.issuedBy }),
    ...(options.people === undefined ? {} : { people: options.people }),
  }
}

// ---- Actions ----

/** One request of an action, in the order it is sent. */
export type AgentStep =
  | { readonly kind: "capabilities"; readonly principal_id: string; readonly capabilities: readonly Capability[] }
  | { readonly kind: "member"; readonly principal_id: string; readonly space_id: string; readonly role: "editor" | "viewer"; readonly write_mode?: WriteMode }
  | { readonly kind: "remove_member"; readonly principal_id: string; readonly space_id: string }
  | { readonly kind: "revoke_key"; readonly key_id: string }

/** Memberships an action may change: the agent's own rows. An owner's row is not a membership and cannot be set. */
function memberships(agent: Agent): readonly (AgentSpace & { readonly role: "editor" | "viewer" })[] {
  if (agent.spaces === "all") return []
  return agent.spaces.flatMap((space) => (space.role === "editor" || space.role === "viewer" ? [{ ...space, role: space.role }] : []))
}

/**
 * Make read-only: the principal loses every capability that changes something (`WRITE_CAPABILITIES`: file writes,
 * managing Spaces, proposing and confirming memories; its keys narrow with it, at once), and every membership becomes
 * `viewer`. The capability change goes first: it alone already stops every write.
 */
export function readOnlyPlan(agent: Agent): readonly AgentStep[] {
  return [
    { kind: "capabilities", principal_id: agent.principal_id, capabilities: agent.capabilities.filter((capability) => !WRITE_CAPABILITIES.includes(capability)) },
    ...memberships(agent).filter((space) => space.role !== "viewer")
      .map((space) => ({ kind: "member" as const, principal_id: agent.principal_id, space_id: space.id, role: "viewer" as const })),
  ]
}

/**
 * Allow writes: file writes back (`ALLOW_WRITE_CAPABILITIES`), up to what the console's own key can grant
 * (`grantable`, from `GET /v2/whoami`): a capability the console does not hold is not asked for. Memberships become
 * `editor` and keep their write mode, so an agent under review stays under review. Memberships first: until the
 * capability is back the agent cannot write, so no write lands with half the change applied.
 *
 * The engine intersects a key's capabilities with its principal's, so this only widens keys that already hold
 * `knowledge:write`. Keys issued read-only stay read-only: `needsWriteKey` then says a new key is needed.
 */
export function allowWritesPlan(agent: Agent, grantable: readonly Capability[]): readonly AgentStep[] {
  const added = ALLOW_WRITE_CAPABILITIES.filter((capability) => grantable.includes(capability) && !agent.capabilities.includes(capability))
  return [
    ...memberships(agent).filter((space) => space.role === "viewer")
      .map((space) => ({ kind: "member" as const, principal_id: agent.principal_id, space_id: space.id, role: "editor" as const })),
    { kind: "capabilities", principal_id: agent.principal_id, capabilities: [...agent.capabilities, ...added] },
  ]
}

/**
 * Whether the agent may write files (its ceiling allows it, and it is an editor somewhere) but no live key of it holds
 * `knowledge:write`: only a new key makes writes take effect.
 */
export function needsWriteKey(agent: Agent): boolean {
  if (!agent.manageable || agent.status !== "active" || !canWrite(agent.capabilities)) return false
  if (memberships(agent).every((space) => space.role !== "editor")) return false
  return agent.keys.filter((key) => key.revoked_at === undefined).every((key) => !canWrite(key.capabilities))
}

/** Whether `allowWritesPlan` would change anything: a viewer membership to raise, or file writes to grant. */
export function canAllowWrites(agent: Agent, grantable: readonly Capability[]): boolean {
  const ceiling = canWrite(agent.capabilities) || grantable.includes("knowledge:write")
  return ceiling && (!canWrite(agent.capabilities) || memberships(agent).some((space) => space.role === "viewer"))
}

/** Require review, or stop requiring it: every membership's write mode, with its role unchanged. */
export function reviewPlan(agent: Agent, review: boolean): readonly AgentStep[] {
  const mode: WriteMode = review ? "proposal" : "direct"
  return memberships(agent).filter((space) => space.write_mode !== mode)
    .map((space) => ({ kind: "member" as const, principal_id: agent.principal_id, space_id: space.id, role: space.role, write_mode: mode }))
}

/** The membership a newly added Space gets: the agent's present role and write mode, so one agent has one answer. */
export function addSpaceStep(agent: Agent, spaceId: string): AgentStep {
  const own = memberships(agent)
  const writes = agent.capabilities.includes("knowledge:write") && (own.length === 0 || own.some((space) => space.role === "editor"))
  const review = own.length > 0 ? own.filter((space) => space.role === "editor").every((space) => space.write_mode === "proposal") : false
  return { kind: "member", principal_id: agent.principal_id, space_id: spaceId, role: writes ? "editor" : "viewer", write_mode: writes && !review ? "direct" : "proposal" }
}

export function removeSpaceStep(agent: Agent, spaceId: string): AgentStep {
  return { kind: "remove_member", principal_id: agent.principal_id, space_id: spaceId }
}

/** Whether the agent's live keys list their Spaces, so a Space added to the agent is not reached until a key allows it. */
export function keysLimitSpaces(agent: Agent): boolean {
  const live = agent.keys.filter((key) => key.revoked_at === undefined)
  return live.length > 0 && live.every((key) => key.allowed_space_ids !== undefined)
}

/**
 * The starting point of a new key for the agent in the Keys page's own form, taken from the newest live key (with
 * several live keys, that is the one the hints call "the current key"): its name, capabilities, metadata scope and
 * expiry. The form can only narrow from here: it keeps the metadata scope as it is and caps the expiry at the old key's.
 *
 * Without `writes` ("Issue key" for a Space the agent is a member of but no key allows) the Spaces are every Space the
 * agent is a member of. That is wider than the old key on purpose: reaching those Spaces is what the button is for, and
 * membership is what already grants the agent access to them.
 *
 * `writes`: the key that makes "allow writes" take effect. Its capabilities are the old key's plus file writes, as far
 * as the agent's own ceiling allows; scope, expiry and Spaces stay those of the old key, so the new key is never
 * broader than the one it replaces: a key limited to some Spaces stays limited to those (not to every Space the agent
 * is a member of), and a key with no Space limit stays without one. Of a limited key's Spaces only those the page has
 * read are kept, in the old key's order: a deleted Space, or one the console cannot see, could neither be shown nor
 * unticked in the form, and the engine refuses a key that names it. Dropping it only narrows the key. When none is
 * left the form says so instead of offering an empty list.
 */
export function newKeyBase(agent: Agent, writes: boolean): ApiKey | undefined {
  const live = agent.keys.find((key) => key.revoked_at === undefined)
  if (live === undefined || agent.spaces === "all") return undefined
  const member = agent.spaces.filter((space) => space.role !== undefined).map((space) => space.id)
  const added = writes ? ALLOW_WRITE_CAPABILITIES.filter((capability) => agent.capabilities.includes(capability) && !live.capabilities.includes(capability)) : []
  // Only the `writes` key keeps the old key's Spaces; "Issue key" widens to the memberships on purpose (see above).
  const known = new Set(agent.spaces.flatMap((space) => (space.name === undefined ? [] : [space.id])))
  const spaces = writes ? live.allowed_space_ids?.filter((id) => known.has(id)) : member
  return {
    id: live.id, name: live.name, prefix: live.prefix, capabilities: [...live.capabilities, ...added],
    ...(spaces === undefined ? {} : { allowed_space_ids: [...spaces] }),
    ...(live.metadata_scope === undefined ? {} : { metadata_scope: live.metadata_scope }),
    ...(live.expires_at === undefined ? {} : { expires_at: live.expires_at }),
    created_at: live.created_at,
  }
}

/**
 * Disconnect: every key that is not revoked, then every membership. Keys first: once they are revoked nothing can act
 * as the agent, whatever happens to the rest.
 */
export function disconnectPlan(agent: Agent): readonly AgentStep[] {
  return [
    ...agent.keys.filter((key) => key.revoked_at === undefined).map((key) => ({ kind: "revoke_key" as const, key_id: key.id })),
    ...(agent.manageable ? memberships(agent).map((space) => removeSpaceStep(agent, space.id)) : []),
  ]
}

export type StepFailure = { readonly step: AgentStep; readonly detail: string }
export type AgentActions = Pick<AccessApi, "setPrincipalCapabilities" | "setMember" | "removeMember" | "revokeKey">

async function runStep(api: AgentActions, step: AgentStep): Promise<void> {
  if (step.kind === "capabilities") await api.setPrincipalCapabilities(step.principal_id, step.capabilities)
  else if (step.kind === "member") {
    await api.setMember(step.space_id, step.principal_id, { role: step.role, ...(step.write_mode === undefined ? {} : { write_mode: step.write_mode }) })
  } else if (step.kind === "remove_member") await api.removeMember(step.space_id, step.principal_id)
  else await api.revokeKey(step.key_id)
}

/**
 * Sends the steps one after another and returns the ones that failed. A failed step does not stop the rest: each step
 * only takes access away or is independent of the others, so finishing what can be finished is the safer outcome.
 * The exception is a failed capability change, which later steps may rely on: `stopOnFailure` ends the run there.
 */
export async function runSteps(
  api: AgentActions, steps: readonly AgentStep[], options: { readonly stopOnFailure?: boolean } = {},
): Promise<readonly StepFailure[]> {
  const failures: StepFailure[] = []
  for (const step of steps) {
    try {
      await runStep(api, step)
    } catch (error) {
      failures.push({ step, detail: error instanceof Error ? error.message : String(error) })
      if (options.stopOnFailure === true) break
    }
  }
  return failures
}
