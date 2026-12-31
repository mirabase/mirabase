// The rows of the Agents page (pages/agents/sources.ts): one row per agent, one per key no agent holds, and nothing
// called complete that was not read whole.
import assert from "node:assert/strict"
import { test } from "node:test"

import { createAccessApi, type AccessKey, type Principal, type SpaceMember } from "./access-api.ts"
import { createApi, type McpConnection, type Session, type Space } from "./api.ts"
import { readAgents } from "./agents-model.ts"
import { logKeyIds, readAgentSources, rowName, rowOfKey, rowOfRef, rowsOf } from "./pages/agents/sources.ts"
import { rowsIn } from "./pages/agents/lanes.ts"
import { clustersOf } from "./pages/agents/agents-view.ts"

const SPACES = [{ id: "s1", name: "Product" }, { id: "s2", name: "Research" }] as unknown as readonly Space[]
const SESSION = { principal_id: "prn_me", role: "owner" } as Session
const FAR = "2099-01-01T00:00:00Z"
const key = (id: string, principal: string, extra: Partial<AccessKey> = {}): AccessKey => ({
  id, name: id, prefix: "mb_live_ab", capabilities: ["knowledge:read", "knowledge:write"], created_at: "2026-12-05T00:00:00Z", principal_id: principal, created_by: "prn_me", ...extra,
})
const PRINCIPALS: readonly Principal[] = [
  { id: "prn_me", kind: "human", roles: ["tenant_admin"], capabilities: ["knowledge:read", "knowledge:write", "knowledge:manage"], created_at: "2026-12-01T00:00:00Z" },
  { id: "prn_dana", kind: "human", roles: [], capabilities: ["knowledge:read"], created_at: "2026-12-01T00:00:00Z", display_name: "Dana" },
  { id: "prn_bot", kind: "agent", roles: [], capabilities: ["knowledge:read", "knowledge:write"], created_at: "2026-12-02T00:00:00Z", display_name: null },
  { id: "prn_named", kind: "agent", roles: [], capabilities: ["knowledge:read"], created_at: "2026-12-03T00:00:00Z", display_name: "Release notes" },
]
const KEYS: readonly AccessKey[] = [
  key("key_bot", "prn_bot", { name: "Agent · cursor · 2026-12-05", allowed_space_ids: ["s1", "s2"], expires_at: FAR }),
  key("key_bot_old", "prn_bot", { revoked_at: "2026-12-04T00:00:00Z", created_at: "2026-12-03T00:00:00Z" }),
  key("key_named", "prn_named", { allowed_space_ids: ["s1"] }),
  key("key_mine", "prn_me", { name: "ci" }),
  key("key_dana", "prn_dana", { name: "laptop", revoked_at: "2026-12-04T00:00:00Z" }),
  key("key_oauth", "prn_me", { prefix: "mcp_oauth" }),
]
const MEMBERS: Readonly<Record<string, readonly SpaceMember[]>> = {
  s1: [{ principal_id: "prn_bot", role: "editor", write_mode: "proposal", write_root: "/eng" }, { principal_id: "prn_named", role: "viewer", write_mode: "direct" }],
  s2: [{ principal_id: "prn_bot", role: "editor", write_mode: "proposal" }],
}
const whole = <T>(items: readonly T[]) => Promise.resolve({ items, truncated: false })
const source = {
  principals: () => whole(PRINCIPALS), keys: () => whole(KEYS), members: (space: string) => whole(MEMBERS[space] ?? []),
  lastRequest: () => Promise.resolve(undefined), lastAgentRequest: () => Promise.resolve(undefined),
}
const connection = {
  id: "con_1", client: { name: "Claude Code", verified: true }, principal_id: "prn_dana", key_id: "key_con", scopes: ["mcp:read"], read_only: false,
  spaces: ["s1"], status: "active", created_at: "2026-12-06T00:00:00Z",
} as unknown as McpConnection
const read = await readAgents(source, SPACES, { isRefused: () => false })
const rows = rowsOf({ session: SESSION, spaces: SPACES, read, connections: [connection], found: [{ host: "cursor", name: "Cursor", status: "manual" }] })

test("an agent found on this computer is listed once: not again when it is connected and has its row", () => {
  const found = (host: string, name: string, status: "connected" | "manual") => ({ host, name, status })
  const hosts = (list: Parameters<typeof rowsOf>[0]["found"]) => rowsOf({ session: SESSION, spaces: SPACES, read, connections: [connection], found: list }).filter((row) => row.kind === "host").map((row) => row.id)
  assert.deepEqual(hosts([found("claude-code", "Claude Code", "connected"), found("codex", "Codex", "connected")]), ["codex"])
  assert.deepEqual(hosts([found("claude-code", "Claude Code", "manual")]), ["claude-code"], "what is left to do on this computer is still said")
})

test("an agent is one row with all its keys; a person's key is a row of its own; a sign-in's key is not listed twice", () => {
  assert.deepEqual(rows.map((row) => [row.group, row.kind, row.open, row.id]).toSorted(), [
    ["agent", "principal", "agent", "prn_bot"], ["agent", "principal", "agent", "prn_named"], ["agent", "signin", "agent", "con_1"],
    ["host", "host", undefined, "cursor"],
    ["key", "key", "key", "key_dana"], ["key", "key", "key", "key_mine"],
  ].toSorted())
  assert.deepEqual([...new Set(rows.map((row) => row.group))], ["agent", "key", "host"], "the order of the groups")
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length)
})

test("a row's access is one phrase with its folder, its name is its own, its person is a person", () => {
  const bot = rowOfRef(rows, { kind: "agent", id: "prn_bot" })!
  assert.deepEqual(bot.access, { level: "review", spaces: [{ id: "s1", name: "Product", writeRoot: "/eng" }, { id: "s2", name: "Research" }] })
  assert.deepEqual([rowName(bot, "en"), bot.expiresAt, bot.personId, bot.person], ["Cursor", FAR, "prn_me", undefined])
  assert.deepEqual(bot.keys.map((item) => item.id), ["key_bot", "key_bot_old"])
  assert.equal(rowOfRef(rows, { kind: "agent", id: "prn_named" })?.name, "Release notes")
  const signIn = rowOfRef(rows, { kind: "agent", id: "con_1" })!
  assert.deepEqual([signIn.person, signIn.access.level, signIn.connectionAccess?.reason], ["Dana", "read", "not_granted"])
  const revoked = rowOfRef(rows, { kind: "key", id: "key_dana" })!
  assert.deepEqual([revoked.status, revoked.access.level, revoked.person], ["revoked", "none", "Dana"])
  assert.equal(rowOfRef(rows, { kind: "key", id: "key_mine" })?.access.spaces, "all", "an administrator's key without a limit")
})

test("one rule for what a key reaches: another administrator's key without a limit, and a key for a Space its person has left", async () => {
  const boss: Principal = { ...PRINCIPALS[0]!, id: "prn_boss", display_name: "Boss" }
  const reach = async (members: readonly SpaceMember[]) => {
    const read = await readAgents({
      ...source, principals: () => whole([...PRINCIPALS, boss]), members: (space: string) => whole(space === "s1" ? members : []),
      keys: () => whole([key("key_boss", "prn_boss"), key("key_left", "prn_dana", { allowed_space_ids: ["s1"] })]),
    }, SPACES, { isRefused: () => false })
    const all = rowsOf({ session: SESSION, spaces: SPACES, read })
    return { all: all.map((row) => [row.id, row.access.spaces === "all" ? "all" : row.access.spaces.map((space) => space.id), row.access.unread]), here: rowsIn(all, read, "s1").map((row) => row.id) }
  }
  assert.deepEqual(await reach([]), { all: [["key_boss", [], true], ["key_left", [], undefined]], here: [] }, "neither list nor phrase says it reaches Product")
  const both = await reach(["prn_boss", "prn_dana"].map((id) => ({ principal_id: id, role: "editor", write_mode: "direct" })))
  assert.deepEqual(both, { all: [["key_boss", ["s1"], undefined], ["key_left", ["s1"], undefined]], here: ["key_boss", "key_left"] })
})

test("a key opens the agent that holds it, and a request finds its row", () => {
  assert.equal(rowOfRef(rows, { kind: "key", id: "key_bot_old" })?.id, "prn_bot")
  assert.equal(rowOfKey(rows, "key_con")?.id, "con_1")
  assert.deepEqual(logKeyIds(rowOfKey(rows, "key_bot")!), ["key_bot", "key_bot_old"])
  assert.equal(rowOfKey(rows, undefined), undefined)
  assert.equal(rowOfRef(rows, { kind: "agent", id: "gone" }), undefined)
})

/** An engine that answers the given routes; anything else is `404`. */
function engine(routes: Readonly<Record<string, unknown>>) {
  const asked: string[] = []
  const api = createApi("https://api.test", (async (input) => {
    const { pathname } = new URL(String(input))
    asked.push(pathname)
    const body = routes[pathname]
    if (typeof body === "number") return Response.json({ error: { code: "refused", message: "refused" } }, { status: body })
    return body === undefined ? Response.json({ error: { code: "not_found", message: pathname } }, { status: 404 }) : Response.json(body)
  }) as typeof fetch)
  return { api, asked }
}
const ALL = {
  "/v2/spaces": { data: SPACES }, "/v2/api-keys": { data: KEYS }, "/v2/principals": { data: PRINCIPALS },
  "/v2/spaces/s1/members": { data: MEMBERS["s1"] }, "/v2/spaces/s2/members": { data: MEMBERS["s2"] },
}

test("a read without sign-ins asks for none, and is complete when every part was read", async () => {
  const { api, asked } = engine(ALL)
  const result = await readAgentSources({ api, session: SESSION }, { signIn: false, found: () => Promise.reject(new Error("no hosts")) })
  assert.equal(asked.some((path) => path.startsWith("/v2/oauth")), false)
  assert.deepEqual([result.complete, result.signIn, result.rows.length], [true, "none", 4])
})

test("what could not be read is said: keys refused, people unread", async () => {
  const refused = await readAgentSources({ api: engine({ ...ALL, "/v2/api-keys": 403 }).api, session: SESSION }, { signIn: false })
  assert.equal(refused.complete, false)
  assert.notEqual(refused.keysError, undefined)
  const unnamed = await readAgentSources({ api: engine({ ...ALL, "/v2/principals": 403 }).api, session: SESSION }, { signIn: false })
  assert.equal(unnamed.complete, false, "whose keys are people's is not known")
})

test("a member sees sign-ins only: the keys are not asked for", async () => {
  const { api, asked } = engine({ ...ALL, "/v2/oauth/settings": { mcp_writes_enabled: true, default_connection_token_limit: null }, "/v2/oauth/connections": { data: [{ ...connection, principal_id: "prn_me" }] } })
  const result = await readAgentSources({ api, session: { ...SESSION, role: "member" } }, { signIn: true })
  assert.equal(asked.includes("/v2/api-keys"), false)
  assert.deepEqual(result.rows.map((row) => row.id), ["con_1"])
  assert.equal(result.complete, true)
})

test("the calls the pages build on: a page of the log, a page of changes, a principal's name", async () => {
  const sent: string[] = []
  const api = createApi("https://api.test", (async (input, init) => {
    const url = new URL(String(input))
    sent.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}${typeof init?.body === "string" ? ` ${init.body}` : ""}`)
    return Response.json({ data: [] })
  }) as typeof fetch)
  await api.requestLogs({ auth: "token" }, undefined, 100)
  await api.requestLogs({ request_id: "req_1" })
  await api.auditEvents({ key_id: "key_1" }, "next")
  await createAccessApi(api).setPrincipalName("prn_bot", "Release notes")
  assert.deepEqual(sent, [
    "GET /v2/request-logs?limit=100&auth=token", "GET /v2/request-logs?limit=50&request_id=req_1",
    "GET /v2/audit/events?limit=100&key_id=key_1&cursor=next", 'PATCH /v2/principals/prn_bot {"display_name":"Release notes"}',
  ])
})

test("an agent that uses a key a person named is listed under its client's name, with the key's name beside it", async () => {
  const used = "2026-12-20T00:00:00Z"
  const keys = [
    key("key_team", "prn_me", { name: "Acme team", last_used_at: used }), key("key_own", "prn_me", { name: "My own client", last_used_at: used }),
    key("key_laptop", "prn_me", { name: "Laptop", last_used_at: used }),
  ]
  const clients: Readonly<Record<string, string>> = { key_team: "claude-code", key_own: "acme-runner", key_laptop: "claude-code" }
  const mine = await readAgents({
    ...source, keys: () => whole(keys),
    lastRequest: (id: string) => Promise.resolve({ client: "mcp", client_name: clients[id], created_at: used }),
  } as unknown as Parameters<typeof readAgents>[0], SPACES, { isRefused: () => false })
  const named = rowsOf({ session: SESSION, spaces: SPACES, read: mine }).filter((row) => row.group === "agent" && row.kind === "key")
  assert.deepEqual(named.map((row) => [row.id, rowName(row, "zh"), row.keyName, row.twin]).toSorted(), [
    ["key_laptop", "Claude Code", "Laptop", true],
    ["key_own", "My own client", undefined, undefined],
    ["key_team", "Claude Code", "Acme team", true],
  ], "two keys of one client stay two rows, told apart by the key's name; an unknown client keeps the key's name")
})

test("one client used by one person is one line; another person's, another client's and an agent of its own stay apart", () => {
  const row = (id: string, name: string, personId: string | undefined, extra: Record<string, unknown> = {}) =>
    ({ id, open: "key", kind: "key", group: "agent", name, status: "active", keys: [], access: { level: "read", spaces: "all" }, ...(personId === undefined ? {} : { personId }), ...extra }) as unknown as Parameters<typeof clustersOf>[0][number]
  const lines = (list: readonly ReturnType<typeof row>[]) => clustersOf(list, "en").map((cluster) => cluster.map((item) => item.id))
  assert.deepEqual(lines([
    row("a", "Claude Code", "prn_me"), row("b", "Cursor", "prn_me"), row("c", "claude code", "prn_me", { kind: "signin" }), row("d", "Claude Code", "prn_dana"),
  ]), [["a", "c"], ["b"], ["d"]])
  assert.deepEqual(lines([row("a", "Claude Code", undefined), row("b", "Claude Code", undefined)]), [["a"], ["b"]], "whose they are is not known")
  assert.deepEqual(lines([row("a", "Bot", "prn_me", { kind: "principal" }), row("b", "Bot", "prn_me", { kind: "principal" })]), [["a"], ["b"]])
  assert.deepEqual(lines([row("a", "ci", "prn_me", { group: "key" }), row("b", "ci", "prn_me", { group: "key" })]), [["a"], ["b"]], "keys no agent uses are listed one by one")
})
