import { afterAll, beforeAll, expect, test } from "vitest"

import { API_KEY_ISSUER, generateApiKeyToken, hashApiKeyToken, MANAGEMENT_KEY_TOKEN_PREFIX, type AuthContext } from "../access/auth/index.js"
import { authSpaceBound, spaceAccessMode, spaceAccessPredicate } from "../access/space-access.js"
import {
  MANAGEMENT_KEY_AGENT_ROUTES, MANAGEMENT_KEY_PERSON_ROUTES, MANAGEMENT_KEY_ROUTES,
} from "../cloud-api/management-key.js"
import { MANAGEMENT_KEYS_PER_ACCOUNT } from "../cloud-api/management-key-service.js"
import { MANAGE_MCP_TOOL_NAMES } from "../cloud-api/mcp/manage-tools.js"
import { PrincipalIdSchema, TenantIdSchema } from "../access/auth/model.js"
import { ALL_CAPABILITIES, createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { schemaBuild } from "../migrations/registry.js"
import { FILE_ENV } from "./file-test-support.js"

// Management keys (`cloud-api/management-key.ts`): what they may do, and above all what they must not do.
//
// principal-alice is the account's Owner (a `tenant_admin` without an account row, the root of a self-hosted server).
// principal-carol is a colleague with a personal (default) Space and a shared Space of her own. principal-editor is an
// Admin: `tenant_admin` with an account row would need the hosted build, so an Admin's agent is made by hand.

const ENV = { ...FILE_ENV, MIRABASE_KNOWLEDGE_MAP: "on", MIRABASE_MEMORY_EVIDENCE: "on" }
const CAROL_HOME = "col-default-carol"
const CAROL_SHARED = "col-carol-shared"
const SECRET = "xylophone-secret-of-carol"

type Json = Record<string, unknown>
type ManagementReceipt = { readonly id: string; readonly token: string; readonly prefix: string }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
/** The operator's root key: nobody can sign in on this server, so it stands for the Owner. */
let root: SeededApiKey
let carol: SeededApiKey
/** Management key for a person's scripts, and one an AI agent may use. */
let manage: ManagementReceipt
let agentManage: ManagementReceipt
let ownerAgent = ""
let adminAgent = ""

async function send(method: string, path: string, token: string, body?: unknown, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return app.request(path, { method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function ok<T = Json>(response: Response | Promise<Response>): Promise<T> {
  const settled = await response
  const text = await settled.text()
  if (settled.status >= 300) throw new Error(`expected 2xx, got ${String(settled.status)}: ${text}`)
  return JSON.parse(text === "" ? "null" : text) as T
}

async function refusal(response: Response | Promise<Response>): Promise<{ readonly status: number; readonly code: unknown; readonly field?: unknown; readonly action?: unknown }> {
  const settled = await response
  const error = ((await settled.json()) as { error?: Json }).error ?? {}
  return { status: settled.status, code: error["code"], field: error["field"], action: (error["remediation"] as Json | undefined)?.["action"] }
}

async function rpc(token: string, method: string, params: Json = {}, path = "/mcp"): Promise<Json> {
  const response = await send("POST", path, token, { jsonrpc: "2.0", id: 1, method, params }, { accept: "application/json, text/event-stream" })
  const text = await response.text()
  const data = text.startsWith("event:") || text.startsWith("data:") ? (text.split("\n").find((line) => line.startsWith("data:")) ?? "").slice(5) : text
  return { status: response.status, ...(JSON.parse(data) as Json) }
}

async function toolNames(token: string): Promise<readonly string[]> {
  return ((await rpc(token, "tools/list"))["result"] as { tools: { name: string }[] }).tools.map((tool) => tool.name)
}

async function audit(action: string): Promise<readonly { readonly outcome: string | null; readonly detail: Json | null; readonly key_id: string | null; readonly resource_id: string | null }[]> {
  return (await fixture.admin.query<{ outcome: string | null; detail: Json | null; key_id: string | null; resource_id: string | null }>(
    "SELECT outcome, detail, key_id, resource_id FROM access_events WHERE tenant = 'tenant-acme' AND action = $1 ORDER BY created_at, id", [action],
  )).rows
}

/** An AI agent row as another Admin created it. */
async function agentCreatedBy(creator: string, capabilities: readonly string[] = ["knowledge:read", "knowledge:write"]): Promise<string> {
  const id = `principal-agent-of-${creator}-${String(Math.random()).slice(2, 8)}`
  await fixture.admin.query(
    "INSERT INTO principals (id, tenant, roles, entitlements, capabilities, created_by) VALUES ($1, 'tenant-acme', ARRAY['agent'], '{}', $2::text[], $3)",
    [id, capabilities, creator],
  )
  return id
}

beforeAll(async () => {
  fixture = await createApiKeyFixture({ appEnv: ENV, engineEnv: ENV })
  app = fixture.app
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['member', 'tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query(
    `INSERT INTO collections (id, tenant, name, owner_principal_id, is_default, state, revision, metadata)
     VALUES ($1, 'tenant-acme', 'Carol shared', 'principal-carol', FALSE, 'active', 1, '{}'::jsonb)`, [CAROL_SHARED],
  )
  root = await fixture.seedKey({ principalId: "principal-alice" })
  carol = await fixture.seedKey({ principalId: "principal-carol" })
  for (const space of [CAROL_HOME, CAROL_SHARED]) {
    await ok(app.request(`/v2/spaces/${space}/files?path=/secret.md`, { method: "PUT", headers: keyHeaders(carol.token, { "content-type": "text/markdown" }), body: `# ${SECRET}` }))
  }
  manage = await ok(send("POST", "/v2/management-keys", root.token, { name: "scripts" }))
  agentManage = await ok(send("POST", "/v2/management-keys", root.token, { name: "agent", agent_use: true, expires_at: "2099-01-01T00:00:00Z" }))
  ownerAgent = (await ok<{ id: string }>(send("POST", "/v2/principals", manage.token, {
    kind: "agent", display_name: "Mira", grant_capabilities: ["knowledge:read", "knowledge:write"],
  }))).id
  adminAgent = await agentCreatedBy("principal-editor")
}, 180_000)

afterAll(async () => { await fixture.close() })

test("the token has its own prefix, is shown once and says what it is", async () => {
  expect(manage.token).toMatch(/^mb_manage_[A-Za-z0-9_-]{43}$/u)
  expect(manage.prefix).toBe(manage.token.slice(0, MANAGEMENT_KEY_TOKEN_PREFIX.length + 8))
  const whoami = await ok<{ key: Json; effective_capabilities: unknown }>(send("GET", "/v2/whoami", manage.token))
  expect(whoami.key).toMatchObject({ id: manage.id, capabilities: [], management: true, agent_use: false })
  expect(whoami.effective_capabilities).toEqual([])
  const listed = await ok<{ data: Json[] }>(send("GET", "/v2/management-keys", root.token))
  expect(listed.data.map((key) => key["id"]).sort()).toEqual([manage.id, agentManage.id].sort())
  expect(JSON.stringify(listed)).not.toContain(manage.token)
  // The ordinary key list does not mention it, so no client meets a key of a kind it does not know.
  expect(JSON.stringify(await ok(send("GET", "/v2/api-keys", root.token)))).not.toContain(manage.id)
  expect(await refusal(send("GET", `/v2/api-keys/${manage.id}`, root.token))).toMatchObject({ status: 404 })
  expect(await refusal(send("POST", `/v2/api-keys/${manage.id}/rotate`, root.token))).toMatchObject({ status: 404 })
  expect(await refusal(send("DELETE", `/v2/api-keys/${manage.id}`, root.token))).toMatchObject({ status: 404 })
})

test("every route of the runtime table is on the allowlist or answers 403 management_key_route_unavailable", async () => {
  const routed = [...new Set(app.routes.filter((route) => route.method !== "ALL" && (route.path.startsWith("/v2/") || route.path.startsWith("/mcp"))).map((route) => `${route.method} ${route.path}`))]
  expect(routed.length).toBeGreaterThan(100)
  const allowed = new Set([...MANAGEMENT_KEY_ROUTES, ...MANAGEMENT_KEY_AGENT_ROUTES])
  // No entry of the list names a route that does not exist (a typo would leave the real one closed).
  expect([...allowed].filter((route) => !routed.includes(route) && !route.endsWith("openapi.yaml"))).toEqual([])
  const open: string[] = []
  for (const route of routed) {
    const [method = "", path = ""] = route.split(" ")
    const url = path.replaceAll(/:[A-Za-z_]+(\{[^}]*\})?/gu, "nothing-here").replaceAll("*", "x")
    const hasBody = !["GET", "HEAD", "DELETE"].includes(method)
    // `agent_use` opens /mcp and closes the deletion; the other key is the reverse.
    for (const [key, own] of [[manage.token, [...MANAGEMENT_KEY_ROUTES]], [agentManage.token, [...MANAGEMENT_KEY_ROUTES, ...MANAGEMENT_KEY_AGENT_ROUTES].filter((entry) => !MANAGEMENT_KEY_PERSON_ROUTES.includes(entry))]] as const) {
      const response = await send(method, url, key, hasBody ? {} : undefined)
      const text = await response.text()
      const refused = response.status === 403 && (method === "HEAD" || text.includes("management_key_route_unavailable"))
      if (refused === own.includes(route)) open.push(`${route} -> ${String(response.status)} ${text.slice(0, 120)}`)
      expect(text).not.toContain(SECRET)
    }
  }
  expect(open).toEqual([])
}, 120_000)

test("without the allowlist the key still reads nothing: it holds no capability and is bound to no Space", async () => {
  const auth: AuthContext = {
    principal_id: PrincipalIdSchema.parse("principal-carol"), tenant_id: TenantIdSchema.parse("tenant-acme"), roles: ["member", "tenant_admin"], entitlements: [],
    // As if the capability check had failed too: every capability, and still no Space.
    capabilities: ALL_CAPABILITIES, api_key: { key_id: manage.id, management: { agent_use: true } },
  }
  expect(authSpaceBound(auth)).toEqual([])
  const readable = await fixture.admin.query(
    `SELECT space.id FROM collections AS space WHERE space.tenant = $1 AND ${spaceAccessPredicate("space", "$2", spaceAccessMode(auth))}`,
    ["tenant-acme", "principal-carol"],
  )
  expect(readable.rows).toEqual([])
  // The same query with her ordinary key finds both of her Spaces: the predicate is what refused.
  const { api_key: _key, ...person } = auth
  const own = await fixture.admin.query(
    `SELECT space.id FROM collections AS space WHERE space.tenant = $1 AND ${spaceAccessPredicate("space", "$2", spaceAccessMode(person))}`,
    ["tenant-acme", "principal-carol"],
  )
  expect(own.rows).toHaveLength(2)
})

test("it creates a Space, gives access with a folder limit, and lists it as manager without content settings", async () => {
  const space = await ok<Json & { id: string }>(send("POST", "/v2/spaces", manage.token, { name: "Mirabase design", external_id: "design" }))
  expect(space).toMatchObject({ access_role: "manager", external_id: "design" })
  expect(space).not.toHaveProperty("extraction")
  // A folder that is there is used as it is; one that is not is made (the next test).
  await ok(app.request("/v2/spaces/ext:design/files?path=/brand/logo.md", { method: "PUT", headers: keyHeaders(root.token, { "content-type": "text/markdown" }), body: "# Logo" }))
  const member = await ok<Json>(send("PUT", "/v2/spaces/ext:design/members/principal-carol", manage.token, { role: "editor", read_root: "/brand" }))
  expect(member).toMatchObject({ principal_id: "principal-carol", role: "editor", read_root: "/brand" })
  await ok(send("PUT", "/v2/spaces/ext:design/members/principal-carol", manage.token, { role: "viewer" }))
  const rows = await audit("acl.set")
  const mine = rows.filter((row) => row.key_id === manage.id && row.detail !== null)
  expect(mine.at(-1)?.detail).toMatchObject({ before: { role: "editor", read_root: "/brand" }, after: { role: "viewer" } })
  expect(await ok<{ name: string }>(send("PATCH", "/v2/spaces/ext:design", manage.token, { name: "Design" }))).toMatchObject({ name: "Design", access_role: "manager" })
  expect(await refusal(send("PATCH", "/v2/spaces/ext:design", manage.token, { extraction: { preset: "x" } }))).toMatchObject({ status: expect.any(Number) as number })
  await ok(send("DELETE", "/v2/spaces/ext:design/members/principal-carol", manage.token))
  expect((await audit("acl.remove")).filter((row) => row.key_id === manage.id).at(-1)?.detail).toMatchObject({ before: { role: "viewer" }, after: null })
})

test("limiting a member to a folder that is not there makes the folder; for everybody else it stays a 404", async () => {
  const space = await ok<Json & { id: string }>(send("POST", "/v2/spaces", manage.token, { name: "Fresh" }))
  const member = `/v2/spaces/${space.id}/members/${ownerAgent}`
  // The Owner sees the Space's folders and can make one: a mistyped name is still an error there.
  expect(await refusal(send("PUT", member, root.token, { role: "editor", write_root: "/copy/drafts" }))).toMatchObject({ status: 404, field: "write_root" })
  expect(await ok(send("PUT", member, manage.token, { role: "editor", write_mode: "direct", read_root: "/copy", write_root: "/copy/drafts" })))
    .toMatchObject({ read_root: "/copy", write_root: "/copy/drafts" })
  // Again, and with other letter case: the same folders.
  await ok(send("PUT", member, manage.token, { role: "editor", write_root: "/Copy/drafts" }))
  const nodes = await fixture.admin.query<{ name: string; kind: string }>("SELECT name, kind FROM path_nodes WHERE space_id = $1 ORDER BY name", [space.id])
  expect(nodes.rows).toEqual([{ name: "copy", kind: "dir" }, { name: "drafts", kind: "dir" }])
  // A refused request leaves no folder behind, and the system folder is not to be had.
  expect(await refusal(send("PUT", member, manage.token, { role: "editor", read_root: "/other" }))).toMatchObject({ status: 422, code: "write_root_outside_read_root" })
  expect(await refusal(send("PUT", member, manage.token, { role: "editor", write_root: "/.mirabase/memory" }))).toMatchObject({ field: "write_root" })
  expect((await fixture.admin.query("SELECT 1 FROM path_nodes WHERE space_id = $1", [space.id])).rows).toHaveLength(2)
})

test("it manages a colleague's shared Space, and a colleague's personal Space does not exist for it", async () => {
  const listed = await ok<{ data: { id: string; access_role: string }[] }>(send("GET", "/v2/spaces?limit=100", manage.token))
  expect(listed.data.find((space) => space.id === CAROL_SHARED)?.access_role).toBe("manager")
  expect(listed.data.map((space) => space.id)).not.toContain(CAROL_HOME)
  await ok(send("PUT", `/v2/spaces/${CAROL_SHARED}/members/${ownerAgent}`, manage.token, { role: "viewer" }))
  expect((await ok<{ data: Json[] }>(send("GET", `/v2/spaces/${CAROL_SHARED}/members`, manage.token))).data.map((row) => row["principal_id"]).sort())
    .toEqual(["principal-carol", ownerAgent].sort())
  // A folder limit on the Owner's own membership binds the Owner's other keys, not the management key.
  await ok(send("PUT", `/v2/spaces/${CAROL_SHARED}/members/principal-alice`, manage.token, { role: "editor", read_root: "/limited" }))
  expect(await refusal(send("PATCH", `/v2/spaces/${CAROL_SHARED}`, root.token, { name: "By a member" }))).toMatchObject({ status: 403, code: "outside_write_root" })
  expect(await ok(send("PATCH", `/v2/spaces/${CAROL_SHARED}`, manage.token, { name: "By the manager" }))).toMatchObject({ name: "By the manager", access_role: "manager" })
  await ok(send("DELETE", `/v2/spaces/${CAROL_SHARED}/members/principal-alice`, manage.token))
  // The Space's owner cannot be overwritten by a membership.
  expect(await refusal(send("PUT", `/v2/spaces/${CAROL_SHARED}/members/principal-carol`, manage.token, { role: "viewer" }))).toMatchObject({ status: 409, code: "owner_membership_immutable" })
  for (const [method, path, body] of [
    ["GET", `/v2/spaces/${CAROL_HOME}`, undefined],
    ["PATCH", `/v2/spaces/${CAROL_HOME}`, { name: "x" }],
    ["GET", `/v2/spaces/${CAROL_HOME}/members`, undefined],
    ["PUT", `/v2/spaces/${CAROL_HOME}/members/${ownerAgent}`, { role: "viewer" }],
    ["POST", `/v2/spaces/${CAROL_HOME}/transfer`, { actor_id: "principal-alice" }],
    ["DELETE", `/v2/spaces/${CAROL_HOME}?confirm_name=My%20Knowledge`, undefined],
    ["GET", "/v2/spaces/default", undefined],
  ] as const) {
    expect(await refusal(send(method, path, manage.token, body)), `${method} ${path}`).toMatchObject({ status: 404, code: "not_found" })
  }
  // Account memory lives in a hidden Space of its own.
  await fixture.admin.query(
    `INSERT INTO collections (id, tenant, name, owner_principal_id, is_default, state, revision, metadata)
     VALUES ('col-hidden', 'tenant-acme', 'hidden', 'principal-alice', FALSE, 'active', 1, '{"account_memory": "true"}'::jsonb)`,
  )
  expect(JSON.stringify(await ok(send("GET", "/v2/spaces?limit=100", manage.token)))).not.toContain("col-hidden")
  expect(await refusal(send("PUT", `/v2/spaces/col-hidden/members/${ownerAgent}`, manage.token, { role: "viewer" }))).toMatchObject({ status: 404 })
  expect(await refusal(send("DELETE", "/v2/spaces/col-hidden?confirm_name=hidden", manage.token))).toMatchObject({ status: 404 })
})

test("it issues keys for the Owner's agents within the fixed list, and nothing else", async () => {
  const key = await ok<{ id: string; token: string; issued_by_key_id?: string }>(send("POST", "/v2/api-keys", manage.token, {
    actor_id: ownerAgent, name: "carol laptop", grant_capabilities: ["knowledge:read", "knowledge:write"],
  }))
  expect(key.token).toMatch(/^mb_live_/u)
  const issue = (actor: string, capabilities: readonly string[]) =>
    refusal(send("POST", "/v2/api-keys", manage.token, { actor_id: actor, name: "x", grant_capabilities: capabilities }))
  // Never `knowledge:manage`, never a person, never an agent an Admin created.
  expect(await issue(ownerAgent, ["knowledge:manage"])).toMatchObject({ status: 403 })
  expect(await issue("principal-carol", ["knowledge:read"])).toMatchObject({ status: 403 })
  expect(await issue("principal-alice", ["knowledge:read"])).toMatchObject({ status: 403 })
  expect(await issue(adminAgent, ["knowledge:read"])).toMatchObject({ status: 403 })
  expect(await refusal(send("POST", "/v2/principals", manage.token, { kind: "human" }))).toMatchObject({ status: 403 })
  expect(await refusal(send("POST", "/v2/principals", manage.token, { kind: "agent", grant_capabilities: ["knowledge:manage"] }))).toMatchObject({ status: 403 })
  expect(await refusal(send("PATCH", `/v2/principals/${ownerAgent}`, manage.token, { grant_capabilities: ["knowledge:read", "knowledge:manage"] }))).toMatchObject({ status: 403 })
  expect(await refusal(send("PATCH", "/v2/principals/principal-carol", manage.token, { grant_capabilities: ["knowledge:read"] }))).toMatchObject({ status: 403 })
  expect(await refusal(send("PATCH", `/v2/principals/${adminAgent}`, manage.token, { grant_capabilities: ["knowledge:read"] }))).toMatchObject({ status: 403 })
  // It sees the keys of agents only.
  const keys = await ok<{ data: { principal_id: string }[] }>(send("GET", "/v2/api-keys?limit=100", manage.token))
  expect(new Set(keys.data.map((row) => row.principal_id))).toEqual(new Set([ownerAgent]))
  expect(await refusal(send("GET", `/v2/api-keys/${carol.id}`, manage.token))).toMatchObject({ status: 404 })
  expect(await refusal(send("DELETE", `/v2/api-keys/${carol.id}`, manage.token))).toMatchObject({ status: 403 })
  // An agent with `knowledge:manage` keeps it out of reach.
  const strong = await agentCreatedBy("principal-alice", ["knowledge:read", "knowledge:manage"])
  expect(await refusal(send("PATCH", `/v2/principals/${strong}`, manage.token, { grant_capabilities: ["knowledge:read"] }))).toMatchObject({ status: 403 })
})

test("a key is only narrowed: fewer capabilities, fewer Spaces, an earlier expiry", async () => {
  const space = await ok<{ id: string }>(send("POST", "/v2/spaces", manage.token, { name: "Narrow" }))
  await ok(send("PUT", `/v2/spaces/${space.id}/members/${ownerAgent}`, manage.token, { role: "editor" }))
  const key = await ok<{ id: string; token: string }>(send("POST", "/v2/api-keys", manage.token, {
    actor_id: ownerAgent, name: "n", grant_capabilities: ["knowledge:read", "knowledge:write"], expires_at: "2098-01-01T00:00:00Z",
  }))
  const patch = (body: Json, token = manage.token) => send("PATCH", `/v2/api-keys/${key.id}`, token, body)
  expect(await refusal(patch({ grant_capabilities: ["knowledge:read", "knowledge:answer"] }))).toEqual({
    status: 409, code: "api_key_only_narrows", field: "grant_capabilities", action: "issue_new_key",
  })
  expect(await refusal(patch({ expires_at: "2099-01-01T00:00:00Z" }))).toMatchObject({ status: 409, code: "api_key_only_narrows", field: "expires_at" })
  expect(await refusal(patch({ allowed_space_ids: [CAROL_HOME] }))).toMatchObject({ status: 404 })
  expect(await refusal(patch({}))).toMatchObject({ status: 422 })
  expect(await ok(patch({ grant_capabilities: ["knowledge:read"], allowed_space_ids: [space.id], expires_at: "2097-01-01T00:00:00Z", name: "narrow" })))
    .toMatchObject({ name: "narrow", capabilities: ["knowledge:read"], allowed_space_ids: [space.id] })
  expect(await refusal(patch({ allowed_space_ids: [space.id, CAROL_SHARED] }))).toMatchObject({ status: 409, code: "api_key_only_narrows", field: "allowed_space_ids" })
  // The holder's next request has the narrower key.
  expect(await ok<{ effective_capabilities: string[] }>(send("GET", "/v2/whoami", key.token))).toMatchObject({ effective_capabilities: ["knowledge:read"] })
  const row = (await audit("api_key.narrow")).findLast((event) => event.resource_id === key.id && event.outcome !== "denied")
  expect(row?.detail).toMatchObject({ before: { capabilities: ["knowledge:read", "knowledge:write"] }, after: { capabilities: ["knowledge:read"] } })
  // The key cannot narrow another person's key or itself.
  expect(await refusal(send("PATCH", `/v2/api-keys/${carol.id}`, manage.token, { name: "x" }))).toMatchObject({ status: 403 })
  expect(await refusal(send("PATCH", `/v2/api-keys/${manage.id}`, manage.token, { name: "x" }))).toMatchObject({ status: 404 })
})

test("only the Owner creates management keys, never with a management key, an issued key or another account member", async () => {
  expect(await refusal(send("POST", "/v2/management-keys", manage.token, { name: "x" }))).toMatchObject({ status: 403, code: "management_key_route_unavailable" })
  expect(await refusal(send("POST", "/v2/management-keys", carol.token, { name: "x" }))).toMatchObject({ status: 403 })
  const issued = await ok<{ token: string }>(send("POST", "/v2/api-keys", root.token, { actor_id: "principal-alice", name: "issued", grant_capabilities: [...ALL_CAPABILITIES] }))
  expect(await refusal(send("POST", "/v2/management-keys", issued.token, { name: "x" }))).toMatchObject({ status: 403, code: "forbidden" })
  const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-default-alice"] })
  expect(await refusal(send("POST", "/v2/management-keys", narrowed.token, { name: "x" }))).toMatchObject({ status: 403 })
  expect(await refusal(send("GET", "/v2/management-keys", carol.token))).toMatchObject({ status: 403 })
  // A key for an AI agent always expires.
  expect(await refusal(send("POST", "/v2/management-keys", root.token, { name: "x", agent_use: true }))).toMatchObject({ status: 422, field: "expires_at" })
  // Year 10000 in UTC, which no RFC 3339 time can say, and year 0, which PostgreSQL does not read.
  for (const expiresAt of ["9999-12-31T23:59:59-08:00", "0000-12-31T23:59:59-08:00"]) {
    for (const [path, body] of [["/v2/management-keys", { name: "x" }], ["/v2/api-keys", { actor_id: ownerAgent, name: "x", grant_capabilities: ["knowledge:read"] }]] as const) {
      expect(await refusal(send("POST", path, root.token, { ...body, expires_at: expiresAt })), `${path} ${expiresAt}`).toMatchObject({ status: 422, code: "validation_error", field: "expires_at" })
    }
  }
  // It lists only itself and revokes no other.
  expect((await ok<{ data: { id: string }[] }>(send("GET", "/v2/management-keys", manage.token))).data.map((key) => key.id)).toEqual([manage.id])
  expect(await refusal(send("DELETE", `/v2/management-keys/${agentManage.id}`, manage.token))).toMatchObject({ status: 403 })
})

test("a replayed creation does not return the token again, and an account has at most five live keys", async () => {
  const headers = { "idempotency-key": "mk-replay" }
  const first = await ok<ManagementReceipt>(send("POST", "/v2/management-keys", root.token, { name: "replay" }, headers))
  const again = await ok<Json>(send("POST", "/v2/management-keys", root.token, { name: "replay" }, headers))
  expect(again["id"]).toBe(first.id)
  expect(again).not.toHaveProperty("token")
  const attempts = await Promise.all(Array.from({ length: 4 }, (_, index) => send("POST", "/v2/management-keys", root.token, { name: `p${String(index)}` })))
  const live = await fixture.admin.query("SELECT id FROM api_keys WHERE tenant = 'tenant-acme' AND management AND revoked_at IS NULL")
  expect(live.rows).toHaveLength(MANAGEMENT_KEYS_PER_ACCOUNT)
  const refusedKey = attempts.find((response) => response.status !== 201)
  if (refusedKey === undefined) throw new Error("one of the four creations is refused")
  expect(await refusal(refusedKey)).toMatchObject({ status: 409, code: "management_key_limit_reached", action: "revoke_unused_management_key" })
  for (const row of live.rows as { id: string }[]) {
    if (row.id !== manage.id && row.id !== agentManage.id) await ok(send("DELETE", `/v2/management-keys/${row.id}`, root.token))
  }
})

test("revoking can take the keys it issued along, and a revoked key is refused at once", async () => {
  const issuer = await ok<ManagementReceipt>(send("POST", "/v2/management-keys", root.token, { name: "issuer" }))
  const make = () => ok<{ id: string; token: string }>(send("POST", "/v2/api-keys", issuer.token, { actor_id: ownerAgent, name: "k", grant_capabilities: ["knowledge:read"] }))
  const [kept, taken] = [await make(), await make()]
  expect((await ok<{ data: { id: string; issued_keys: number }[] }>(send("GET", "/v2/management-keys", root.token))).data.find((key) => key.id === issuer.id)?.issued_keys).toBe(2)
  await ok(send("DELETE", `/v2/api-keys/${kept.id}`, root.token))
  // The key revokes itself, with what it issued.
  expect(await ok(send("DELETE", `/v2/management-keys/${issuer.id}?revoke_issued_keys=true`, issuer.token))).toMatchObject({ id: issuer.id, revoked_issued_keys: 1 })
  expect((await send("GET", "/v2/whoami", issuer.token)).status).toBe(401)
  expect((await send("GET", "/v2/whoami", taken.token)).status).toBe(401)
  const events = await audit("management_key.revoke")
  expect(events.at(-1)?.detail).toEqual({ revoked_issued_keys: 1 })
})

test("an expired key, a token whose prefix does not match its row, and a former Owner's key are refused on the next request", async () => {
  const insert = async (token: string, management: boolean, expires = "NULL") => {
    const id = `key-raw-${String(Math.random()).slice(2, 9)}`
    await fixture.admin.query(
      `INSERT INTO api_keys (tenant, id, principal_id, name, prefix, secret_hash, capabilities, created_by, expires_at, management, agent_use)
       VALUES ('tenant-acme', $1, 'principal-alice', 'raw', $2, $3, '{}', 'principal-alice', ${expires}, $4, FALSE)`,
      [id, token.slice(0, 16), hashApiKeyToken(token), management],
    )
    await fixture.admin.query("INSERT INTO principal_identities (issuer, subject, principal_id) VALUES ($1, $2, 'principal-alice')", [API_KEY_ISSUER, id])
    return token
  }
  expect((await send("GET", "/v2/spaces", await insert(generateApiKeyToken(MANAGEMENT_KEY_TOKEN_PREFIX), true, "now() - interval '1 second'"))).status).toBe(401)
  expect((await send("GET", "/v2/spaces", await insert(generateApiKeyToken(MANAGEMENT_KEY_TOKEN_PREFIX), false))).status).toBe(401)
  expect((await send("GET", "/v2/spaces", await insert(generateApiKeyToken(), true))).status).toBe(401)
  expect((await send("GET", "/v2/spaces", manage.token)).status).toBe(200)
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['member'] WHERE id = 'principal-alice'")
  try {
    expect((await send("GET", "/v2/spaces", manage.token)).status).toBe(401)
  } finally {
    await fixture.admin.query("UPDATE principals SET roles = ARRAY['member', 'tenant_admin'] WHERE id = 'principal-alice'")
  }
  expect((await send("GET", "/v2/spaces", manage.token)).status).toBe(200)
})

test("MCP: closed unless an AI agent may use the key, then exactly seven tools; an ordinary key's list is unchanged", async () => {
  expect(await rpc(manage.token, "tools/list")).toMatchObject({ status: 403 })
  expect(await toolNames(agentManage.token)).toEqual([...MANAGE_MCP_TOOL_NAMES])
  expect((await toolNames(root.token)).filter((name) => (MANAGE_MCP_TOOL_NAMES as readonly string[]).includes(name))).toEqual([])
  const call = async (name: string, args: Json) => (await rpc(agentManage.token, "tools/call", { name, arguments: args }))
  const created = (await call("mira.spaces.create", { name: "By agent", external_id: "by-agent" }))["result"] as { isError: boolean; content: { text: string }[] }
  expect(created.isError).toBe(false)
  expect((await call("mira.access.set", { space_id: "ext:by-agent", person_id: ownerAgent, role: "editor", write_mode: "direct" }))["result"]).toMatchObject({ isError: false })
  expect(JSON.stringify(await call("mira.access.list", { space_id: "ext:by-agent" }))).toContain(ownerAgent)
  expect((await call("mira.access.remove", { space_id: "ext:by-agent", person_id: ownerAgent }))["result"]).toMatchObject({ isError: false })
  expect((await call("mira.people.list", {}))["result"]).toMatchObject({ isError: false })
  // A content tool does not exist for it, and an ordinary key does not reach these.
  expect(await call("mira.files.read", { path: "/secret.md" })).toHaveProperty("error")
  expect(await rpc(root.token, "tools/call", { name: "mira.spaces.create", arguments: { name: "x" } })).toHaveProperty("error")
})

test("agent_use: what the refusals and the API document say holds over MCP and REST alike", async () => {
  // Over REST the key does what any management key does: the server cannot tell that an agent sends the request.
  const key = await ok<{ id: string }>(send("POST", "/v2/api-keys", agentManage.token, { actor_id: ownerAgent, name: "over REST", grant_capabilities: ["knowledge:read"] }))
  await ok(send("DELETE", `/v2/api-keys/${key.id}`, agentManage.token))
  expect((await toolNames(agentManage.token)).filter((name) => name.includes("key"))).toEqual([])
  // One limit, both ways in; and one door that only agent_use opens.
  const message = async (response: Promise<Response>) => ((await (await response).json()) as { error: { message: string } }).error.message
  expect(await message(send("DELETE", "/v2/spaces/col-default-alice", agentManage.token))).toContain("cannot delete a Space, over MCP or the REST API")
  const refused = await message(send("POST", "/mcp", manage.token, { jsonrpc: "2.0", id: 1, method: "tools/list" }))
  expect(refused).toContain("does not work over MCP")
  expect(refused).not.toContain("did not allow an AI agent")
  const document = (await (await app.request("/v2/openapi.yaml")).text()).replaceAll(/\s+/gu, " ")
  expect(document).not.toContain("Whether an AI agent may use the key")
  expect(document).toContain("cannot delete a Space, over MCP or the REST API")
  expect(document).toContain("issuing keys included: Mirabase cannot tell who sends a request")
})

test("deleting a Space needs its exact name and is refused to a key an AI agent may use", async () => {
  const space = await ok<{ id: string }>(send("POST", "/v2/spaces", manage.token, { name: "Old notes" }))
  expect(await refusal(send("DELETE", `/v2/spaces/${space.id}?confirm_name=Old%20notes`, agentManage.token))).toMatchObject({ status: 403, code: "management_key_route_unavailable" })
  expect(await refusal(send("DELETE", `/v2/spaces/${space.id}`, manage.token))).toMatchObject({ status: 422, field: "confirm_name" })
  expect(await refusal(send("DELETE", `/v2/spaces/${space.id}?confirm_name=old`, manage.token))).toMatchObject({ status: 422, field: "confirm_name" })
  expect(await ok(send("DELETE", `/v2/spaces/${space.id}?confirm_name=Old%20notes`, manage.token))).toMatchObject({ deleted: true })
  // An ordinary owner's call is unchanged: no name needed, a wrong one refused.
  const own = await ok<{ id: string }>(send("POST", "/v2/spaces", root.token, { name: "Mine" }))
  expect(await refusal(send("DELETE", `/v2/spaces/${own.id}?confirm_name=other`, root.token))).toMatchObject({ status: 422 })
  expect(await ok(send("DELETE", `/v2/spaces/${own.id}`, root.token))).toMatchObject({ deleted: true })
})

test("a Space is handed to a person with a Space of their own; never a default Space, never to an agent", async () => {
  const space = await ok<{ id: string }>(send("POST", "/v2/spaces", manage.token, { name: "Hand over" }))
  const transfer = (id: string, to: string, token = manage.token) => send("POST", `/v2/spaces/${id}/transfer`, token, { actor_id: to })
  expect(await refusal(transfer(space.id, ownerAgent))).toMatchObject({ status: 422, field: "actor_id" })
  expect(await refusal(transfer(space.id, "principal-nobody"))).toMatchObject({ status: 404 })
  // principal-reader has no Space: this one would become their personal Space.
  expect(await refusal(transfer(space.id, "principal-reader"))).toMatchObject({ status: 409, code: "personal_space_required" })
  expect(await refusal(transfer("col-default-alice", "principal-carol"))).toMatchObject({ status: 409, code: "default_space_protected" })
  expect(await refusal(transfer(space.id, "principal-carol", carol.token))).toMatchObject({ status: 404 })
  expect(await ok(transfer(space.id, "principal-carol"))).toEqual({ space_id: space.id, owner_id: "principal-carol", previous_owner_id: "principal-alice" })
  expect((await audit("space.transfer_owner")).at(-1)?.detail).toEqual({ before: { owner_id: "principal-alice" }, after: { owner_id: "principal-carol" } })
  // The Owner gave it away and still administers it, with the key and signed in as a person, without reading it.
  expect(await ok(send("PUT", `/v2/spaces/${space.id}/members/principal-alice`, root.token, { role: "viewer" }))).toMatchObject({ role: "viewer" })
  expect((await send("GET", `/v2/spaces/${CAROL_SHARED}`, root.token)).status).toBe(404)
  expect((await send("GET", `/v2/spaces/${CAROL_HOME}/members`, root.token)).status).toBe(404)
})

test("removing an agent revokes its keys and memberships; a person is not removed here", async () => {
  const agent = (await ok<{ id: string }>(send("POST", "/v2/principals", manage.token, { kind: "agent", grant_capabilities: ["knowledge:read"] }))).id
  const key = await ok<{ token: string }>(send("POST", "/v2/api-keys", manage.token, { actor_id: agent, name: "k", grant_capabilities: ["knowledge:read"] }))
  await ok(send("PUT", `/v2/spaces/${CAROL_SHARED}/members/${agent}`, manage.token, { role: "viewer" }))
  expect(await refusal(send("DELETE", "/v2/principals/principal-carol", manage.token))).toMatchObject({ status: 403 })
  expect(await refusal(send("DELETE", "/v2/principals/principal-carol", root.token))).toMatchObject({ status: 403 })
  expect(await ok(send("DELETE", `/v2/principals/${agent}`, manage.token))).toEqual({ id: agent, removed: true, keys_revoked: 1, memberships_removed: 1, owned_spaces: 0 })
  expect((await send("GET", "/v2/whoami", key.token)).status).toBe(401)
  expect((await audit("principal.remove")).at(-1)).toMatchObject({ outcome: "allowed", resource_id: agent })
  // An agent another Admin created can be taken away, not extended.
  expect(await ok(send("DELETE", `/v2/principals/${await agentCreatedBy("principal-editor")}`, manage.token))).toMatchObject({ removed: true })
})

/** An agent with a default Space of its own (its first one) and a second Space, as an agent that creates Spaces has them. */
async function agentWithSpaces(agent: string): Promise<{ readonly home: string; readonly second: string }> {
  const home = `col-home-of-${agent}`
  const second = `col-second-of-${agent}`
  for (const [id, name, isDefault] of [[home, "Agent notes", true], [second, "Agent project", false]] as const) {
    await fixture.admin.query(
      `INSERT INTO collections (id, tenant, name, owner_principal_id, is_default, state, revision, metadata)
       VALUES ($1, 'tenant-acme', $2, $3, $4, 'active', 1, '{}'::jsonb)`, [id, name, agent, isDefault],
    )
  }
  return { home, second }
}

test("what the documentation says about its reach: a key it issues reads that agent's own Space, and the Owner's once the agent is added", async () => {
  const agent = (await ok<{ id: string }>(send("POST", "/v2/principals", manage.token, { kind: "agent", grant_capabilities: ["knowledge:read"] }))).id
  const { home } = await agentWithSpaces(agent)
  const listed = JSON.stringify(await ok(send("GET", "/v2/spaces?limit=100", manage.token)))
  expect(listed).not.toContain(home)
  const key = await ok<{ token: string }>(send("POST", "/v2/api-keys", manage.token, { actor_id: agent, name: "second", grant_capabilities: ["knowledge:read"] }))
  const reached = async () => (await ok<{ data: { id: string }[] }>(send("GET", "/v2/spaces?limit=100", key.token))).data.map((space) => space.id)
  expect(await reached()).toContain(home)
  expect(await reached()).not.toContain("col-default-alice")
  await ok(send("PUT", `/v2/spaces/col-default-alice/members/${agent}`, manage.token, { role: "viewer" }))
  expect(await reached()).toContain("col-default-alice")
  expect((await send("PUT", `/v2/spaces/${CAROL_HOME}/members/${agent}`, manage.token, { role: "viewer" })).status).toBe(404)
})

test("a removed agent is marked as removed until it is given capabilities again", async () => {
  const agent = (await ok<{ id: string; removed: unknown }>(send("POST", "/v2/principals", manage.token, { kind: "agent", grant_capabilities: ["knowledge:read"] })))
  expect(agent.removed).toBe(false)
  const listed = async () => (await ok<{ data: Json[] }>(send("GET", "/v2/principals?limit=100", manage.token))).data
  const mark = async () => (await listed()).find((row) => row["id"] === agent.id)?.["removed"]
  expect(await mark()).toBe(false)
  // No capabilities is not the same as removed.
  await ok(send("PATCH", `/v2/principals/${agent.id}`, manage.token, { grant_capabilities: [] }))
  expect(await mark()).toBe(false)
  await ok(send("DELETE", `/v2/principals/${agent.id}`, manage.token))
  expect(await mark()).toBe(true)
  expect(await ok(send("GET", `/v2/principals/${agent.id}`, manage.token))).toMatchObject({ removed: true, owned_spaces: [] })
  expect((await listed()).filter((row) => row["id"] !== agent.id && row["id"] === "principal-alice")).toMatchObject([{ removed: false }])
  // A name is not access; a capability is.
  expect(await ok(send("PATCH", `/v2/principals/${agent.id}`, manage.token, { display_name: "Old" }))).toMatchObject({ removed: true })
  expect(await ok(send("PATCH", `/v2/principals/${agent.id}`, manage.token, { grant_capabilities: ["knowledge:read"] }))).toMatchObject({ removed: false })
  expect(await mark()).toBe(false)
})

test("a retried request for a principal gets the same answer, and the stored one has no field that 0.11.8 would refuse", async () => {
  // Beside 0.11.8 in a rolling upgrade, the retry may reach the older engine, whose response schema is strict.
  const twice = async (method: string, path: string, body: Json, key: string): Promise<Json> => {
    const [first, again] = [await ok(send(method, path, root.token, body, { "idempotency-key": key })), await ok(send(method, path, root.token, body, { "idempotency-key": key }))]
    expect(again).toEqual(first)
    return first
  }
  const agent = await twice("POST", "/v2/principals", { kind: "agent", grant_capabilities: ["knowledge:read"] }, "principal-create-1")
  const path = `/v2/principals/${String(agent["id"])}`
  expect(await twice("PATCH", path, { display_name: "Retried" }, "principal-update-1")).toMatchObject({ removed: false })
  await ok(send("DELETE", path, root.token))
  expect(await twice("PATCH", path, { display_name: "Retired" }, "principal-update-2")).toMatchObject({ removed: true })
  const stored = (await fixture.admin.query<{ body: Json }>(
    "SELECT response_body AS body FROM cloud_idempotency_ledger WHERE response_body ->> 'id' = $1", [agent["id"]],
  )).rows
  expect(stored.length).toBe(3)
  for (const { body } of stored) expect(Object.keys(body).sort()).toEqual(["capabilities", "created_at", "display_name", "id", "kind", "roles"])
})

test("an agent that 0.11.8 gave capabilities again is not a removed one: its default Space stays its own", async () => {
  const agent = (await ok<{ id: string }>(send("POST", "/v2/principals", manage.token, { kind: "agent", grant_capabilities: ["knowledge:read"] }))).id
  const { home } = await agentWithSpaces(agent)
  await ok(send("DELETE", `/v2/principals/${agent}`, manage.token))
  // The statement of 0.11.8, which does not know the mark.
  await fixture.admin.query("UPDATE principals SET capabilities = ARRAY['knowledge:read'] WHERE id = $1", [agent])
  for (const token of [manage.token, root.token]) {
    const seen = await ok(send("GET", `/v2/principals/${agent}`, token))
    expect(seen).toMatchObject({ removed: false })
    expect(seen).not.toHaveProperty("owned_spaces")
    expect(await refusal(send("POST", `/v2/spaces/${home}/transfer`, token, { actor_id: "principal-carol" }))).toMatchObject({ status: 404 })
  }
  expect((await ok<{ data: Json[] }>(send("GET", "/v2/spaces?limit=100", manage.token))).data.map((space) => space["id"])).not.toContain(home)
})

test("a person whose team account is removed is marked too, and only that person", async () => {
  // This build has no team accounts, so the statement that reads them is replaced by one that knows a single account.
  const accounts = schemaBuild().accountSql as { DEVELOPER_ACCOUNT_ROLES_SQL: string }
  const own = accounts.DEVELOPER_ACCOUNT_ROLES_SQL
  accounts.DEVELOPER_ACCOUNT_ROLES_SQL = `SELECT 'principal-reader'::text AS principal_id, 'member'::text AS role, 'removed'::text AS status
     WHERE $1::text = 'tenant-acme' AND 'principal-reader' = ANY($2::text[])`
  try {
    const { data } = await ok<{ data: Json[] }>(send("GET", "/v2/principals?limit=100", root.token))
    expect(data.filter((row) => ["principal-reader", "principal-carol"].includes(String(row["id"]))).map((row) => [row["id"], row["removed"]]))
      .toEqual([["principal-carol", false], ["principal-reader", true]])
    const one = await ok(send("GET", "/v2/principals/principal-reader", root.token))
    expect(one).toMatchObject({ removed: true })
    expect(one).not.toHaveProperty("owned_spaces")
  } finally {
    accounts.DEVELOPER_ACCOUNT_ROLES_SQL = own
  }
})

test("a removed agent's default Space is seen and handed to a person; before that it stays the agent's own", async () => {
  const agent = (await ok<{ id: string }>(send("POST", "/v2/principals", manage.token, { kind: "agent", grant_capabilities: ["knowledge:read"] }))).id
  const { home, second } = await agentWithSpaces(agent)
  const listed = async () => (await ok<{ data: Json[] }>(send("GET", "/v2/spaces?limit=100", manage.token))).data.map((space) => space["id"])
  const transfer = (id: string, to: string, token = manage.token) => send("POST", `/v2/spaces/${id}/transfer`, token, { actor_id: to })
  // While the agent works, its default Space is private to it, for the key and for the Owner in person.
  expect(await listed()).not.toContain(home)
  for (const token of [manage.token, root.token]) {
    expect(await refusal(transfer(home, "principal-carol", token))).toMatchObject({ status: 404 })
    expect(await ok(send("GET", `/v2/principals/${agent}`, token))).not.toHaveProperty("owned_spaces")
  }
  expect(await ok(send("DELETE", `/v2/principals/${agent}`, manage.token))).toMatchObject({ owned_spaces: 2 })
  expect(await listed()).toEqual(expect.arrayContaining([home, second]))
  for (const token of [manage.token, root.token]) {
    expect(await ok(send("GET", `/v2/principals/${agent}`, token))).toMatchObject({
      removed: true, owned_spaces: [{ id: home, name: "Agent notes", is_default: true }, { id: second, name: "Agent project", is_default: false }],
    })
  }
  expect(await refusal(transfer(home, ownerAgent))).toMatchObject({ status: 422, field: "actor_id" })
  expect(await refusal(transfer(home, "principal-carol", carol.token))).toMatchObject({ status: 404 })
  expect(await ok(transfer(home, "principal-carol"))).toEqual({ space_id: home, owner_id: "principal-carol", previous_owner_id: agent })
  // It arrives as an ordinary Space: Carol keeps her own default, and the agent's remaining Space takes its place.
  const spaces = async (owner: string) => (await fixture.admin.query<{ id: string }>(
    "SELECT id FROM collections WHERE owner_principal_id = $1 AND is_default AND state = 'active' ORDER BY id", [owner],
  )).rows.map((row) => row.id)
  expect(await spaces("principal-carol")).toEqual([CAROL_HOME])
  expect(await spaces(agent)).toEqual([second])
  // The Owner in person hands over the rest.
  expect(await ok(transfer(second, "principal-alice", root.token))).toMatchObject({ owner_id: "principal-alice" })
  expect(await ok(send("GET", `/v2/principals/${agent}`, root.token))).toMatchObject({ removed: true, owned_spaces: [] })
})

test("removing an agent another Admin created does not open its default Space to a management key, only to the Owner in person", async () => {
  const agent = await agentCreatedBy("principal-editor")
  const { home, second } = await agentWithSpaces(agent)
  await ok(app.request(`/v2/spaces/${home}/files?path=/notes.md`, {
    method: "PUT", headers: keyHeaders((await fixture.seedKey({ principalId: agent })).token, { "content-type": "text/markdown" }), body: `# ${SECRET}`,
  }))
  await ok(send("DELETE", `/v2/principals/${agent}`, manage.token))
  // The key could otherwise remove the agent, add an agent of its own to the Space and read that Admin's notes.
  expect(await refusal(send("PUT", `/v2/spaces/${home}/members/${ownerAgent}`, manage.token, { role: "viewer" }))).toMatchObject({ status: 404 })
  expect(await refusal(send("POST", `/v2/spaces/${home}/transfer`, manage.token, { actor_id: "principal-alice" }))).toMatchObject({ status: 404 })
  expect(await ok(send("GET", `/v2/principals/${agent}`, manage.token))).toMatchObject({ removed: true, owned_spaces: [{ id: second }] })
  expect((await ok<{ owned_spaces: Json[] }>(send("GET", `/v2/principals/${agent}`, root.token))).owned_spaces.map((space) => space["id"])).toEqual([home, second])
  expect(await ok(send("POST", `/v2/spaces/${home}/transfer`, root.token, { actor_id: "principal-alice" }))).toMatchObject({ owner_id: "principal-alice" })
})

test("refused attempts are recorded, and no audit row holds a token", async () => {
  const refused = (await audit("api_key.issue")).filter((row) => row.key_id === manage.id && row.outcome === "denied")
  expect(refused.length).toBeGreaterThan(0)
  expect((await audit("acl.set")).some((row) => row.key_id === manage.id && row.outcome === "denied")).toBe(true)
  const text = JSON.stringify((await fixture.admin.query("SELECT * FROM access_events WHERE tenant = 'tenant-acme'")).rows)
  expect(text).not.toMatch(/mb_(live|manage)_[A-Za-z0-9_-]{20,}/u)
  // The audit route shows what changed.
  const page = await ok<{ data: Json[] }>(send("GET", "/v2/audit/events?limit=100", manage.token))
  expect(page.data.some((event) => event["detail"] !== undefined)).toBe(true)
})

test("membership changes, transfers and revocations at the same time end without a deadlock", async () => {
  const space = await ok<{ id: string }>(send("POST", "/v2/spaces", manage.token, { name: "Race" }))
  const settle = await Promise.all(Array.from({ length: 6 }, (_, round) => [
    send("PUT", `/v2/spaces/${space.id}/members/${ownerAgent}`, manage.token, { role: round % 2 === 0 ? "viewer" : "editor" }),
    send("PUT", `/v2/spaces/${space.id}/members/principal-editor`, agentManage.token, { role: "viewer" }),
    send("POST", `/v2/spaces/${space.id}/transfer`, manage.token, { actor_id: round % 2 === 0 ? "principal-carol" : "principal-alice" }),
  ]).flat())
  // Every answer is a success or a retryable refusal, never a 500.
  for (const response of settle) {
    if (response.status < 300) continue
    const body = await response.json() as { error: { retryable: boolean; code: string } }
    expect([response.status, body.error.retryable, body.error.code]).toEqual([expect.any(Number), true, expect.stringMatching(/space_busy|conflict|too_many|rate_limited/u)])
    expect(response.status).toBeLessThan(500)
  }
})
