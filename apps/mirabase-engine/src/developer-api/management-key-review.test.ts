import { afterAll, beforeAll, expect, test } from "vitest"

import { jobAuth } from "../cloud-api/tree-jobs/auth.js"
import { ALL_CAPABILITIES, createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"

// Ways around the limits of a management key that the tests of its own routes (`management-key.test.ts`) do not try:
// the audit log, routes outside `/v2`, MCP methods other than tools, background jobs, another tenant, and what is left
// of an earlier role after a Space changes its owner.

const ENV = { ...FILE_ENV, MIRABASE_KNOWLEDGE_MAP: "on", MIRABASE_MEMORY_EVIDENCE: "on" }
const CAROL_HOME = "col-default-carol"
const CAROL_SHARED = "col-carol-shared"
const SECRET = "xylophone-secret-of-carol"

type Json = Record<string, unknown>
type Issued = { readonly id: string; readonly token: string }

let fixture: ApiKeyFixture
let root: SeededApiKey
let carol: SeededApiKey
let manage: Issued
let agentManage: Issued
let agent = ""

async function send(method: string, path: string, token: string, body?: unknown, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return fixture.app.request(path, { method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function ok<T = Json>(response: Response | Promise<Response>): Promise<T> {
  const settled = await response
  const text = await settled.text()
  if (settled.status >= 300) throw new Error(`expected 2xx, got ${String(settled.status)}: ${text}`)
  return JSON.parse(text === "" ? "null" : text) as T
}

async function put(space: string, path: string, token: string, text: string): Promise<void> {
  await ok(fixture.app.request(`/v2/spaces/${space}/files?path=${path}`, { method: "PUT", headers: keyHeaders(token, { "content-type": "text/markdown" }), body: text }))
}

async function memberEvents(token: string, space: string): Promise<readonly { readonly detail?: { readonly before: Json | null; readonly after: Json | null } }[]> {
  const page = await ok<{ data: { action: string; outcome: string; detail?: { before: Json | null; after: Json | null } }[] }>(send("GET", `/v2/audit/events?limit=100&space_id=${space}`, token))
  return page.data.filter((event) => event.action === "acl.set" && event.outcome === "allowed" && event.detail !== undefined)
}

beforeAll(async () => {
  fixture = await createApiKeyFixture({ appEnv: ENV, engineEnv: ENV })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['member', 'tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query(
    `INSERT INTO collections (id, tenant, name, owner_principal_id, is_default, state, revision, metadata)
     VALUES ($1, 'tenant-acme', 'Carol shared', 'principal-carol', FALSE, 'active', 1, '{}'::jsonb)`, [CAROL_SHARED],
  )
  root = await fixture.seedKey({ principalId: "principal-alice" })
  carol = await fixture.seedKey({ principalId: "principal-carol" })
  await put(CAROL_HOME, "/divorce/lawyer.md", carol.token, `# ${SECRET}`)
  await put(CAROL_SHARED, "/open/a.md", carol.token, "# open")
  await put(CAROL_SHARED, "/closed/b.md", carol.token, "# closed")
  manage = await ok(send("POST", "/v2/management-keys", root.token, { name: "scripts" }))
  agentManage = await ok(send("POST", "/v2/management-keys", root.token, { name: "agent", agent_use: true, expires_at: "2099-01-01T00:00:00Z" }))
  agent = (await ok<{ id: string }>(send("POST", "/v2/principals", manage.token, { kind: "agent", display_name: "Mira", grant_capabilities: ["knowledge:read", "knowledge:write"] }))).id
}, 180_000)

afterAll(async () => { await fixture.close() })

test("the audit log names no folder of a Space its reader cannot list the members of", async () => {
  await ok(send("PUT", `/v2/spaces/${CAROL_HOME}/members/${agent}`, carol.token, { role: "viewer", read_root: "/divorce" }))
  await ok(send("PUT", `/v2/spaces/${CAROL_SHARED}/members/${agent}`, carol.token, { role: "viewer", read_root: "/open" }))
  // An Admin who is not the Owner: sees the log, and is no member of either Space.
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['member', 'tenant_admin'] WHERE id = 'principal-editor'")
  await fixture.admin.query("DELETE FROM space_acl WHERE principal_id = 'principal-editor' AND space_id = $1", [CAROL_SHARED])
  const editor = await fixture.seedKey({ principalId: "principal-editor" })
  // Without accounts, only a key that was issued to them tells an Admin from the operator (`isOwnerInPerson`).
  await fixture.admin.query("UPDATE api_keys SET issued_by_key_id = $2 WHERE id = $1", [editor.id, root.id])
  for (const token of [manage.token, root.token, editor.token]) {
    const events = await memberEvents(token, CAROL_HOME)
    expect(events).toHaveLength(1)
    expect(JSON.stringify(events)).not.toContain("divorce")
    // What changed is still there.
    expect(events[0]?.detail?.after).toMatchObject({ role: "viewer" })
  }
  // The management key lists the members of the shared Space, with their folders.
  expect((await memberEvents(manage.token, CAROL_SHARED))[0]?.detail?.after).toMatchObject({ role: "viewer", read_root: "/open" })
  expect(JSON.stringify(await memberEvents(editor.token, CAROL_SHARED))).not.toContain("/open")
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['member'] WHERE id = 'principal-editor'")
})

test("no route of the whole server answers a management key outside its allowlist, whatever the prefix", async () => {
  const outside = [...new Set(fixture.app.routes
    .filter((route) => route.method !== "ALL" && !route.path.startsWith("/v2/") && !route.path.startsWith("/mcp"))
    .map((route) => `${route.method} ${route.path}`))]
  const answered: string[] = []
  for (const route of outside) {
    const [method = "", path = ""] = route.split(" ")
    const url = path.replaceAll(/:[A-Za-z_]+(\{[^}]*\})?/gu, CAROL_HOME).replaceAll("*", "x")
    const init = { ...(["GET", "HEAD", "DELETE"].includes(method) ? {} : { body: "{}" }) }
    const withKey = await fixture.app.request(url, { method, headers: keyHeaders(agentManage.token), ...init })
    const without = await fixture.app.request(url, { method, ...init, headers: { "content-type": "application/json" } })
    expect(await withKey.text()).not.toContain(SECRET)
    // A public route answers everybody the same; anything the key opens is a finding.
    if (withKey.status < 400 && without.status >= 400) answered.push(`${route} -> ${String(withKey.status)}`)
  }
  expect(outside.length).toBeGreaterThan(3)
  expect(answered).toEqual([])
}, 120_000)

test("MCP offers a management key no resource, template or prompt with content", async () => {
  const rpc = async (method: string, params: Json = {}): Promise<string> =>
    (await send("POST", "/mcp", agentManage.token, { jsonrpc: "2.0", id: 1, method, params }, { accept: "application/json, text/event-stream" })).text()
  for (const [method, params] of [
    ["resources/list", {}], ["resources/templates/list", {}], ["prompts/list", {}],
    ["resources/read", { uri: `mirabase://spaces/${CAROL_HOME}/files/divorce/lawyer.md` }],
    ["resources/read", { uri: "mirabase://spaces" }],
    ["completion/complete", { ref: { type: "ref/prompt", name: "x" }, argument: { name: "space", value: "" } }],
  ] as const) {
    const text = await rpc(method, params)
    expect(text, method).not.toContain(SECRET)
    expect(text, method).not.toContain("lawyer")
    expect(text, method).not.toContain(CAROL_HOME + "\"")
  }
})

test("a background job never runs as a management key", async () => {
  await expect(jobAuth(fixture.admin, { tenant: "tenant-acme", principal_id: "principal-alice", key_id: manage.id }))
    .rejects.toMatchObject({ status: 403 })
})

test("another tenant's people and Spaces do not exist for it", async () => {
  const space = await ok<{ id: string }>(send("POST", "/v2/spaces", manage.token, { name: "Border" }))
  expect((await send("POST", `/v2/spaces/${space.id}/transfer`, manage.token, { actor_id: "principal-bob" })).status).toBe(404)
  expect((await send("PUT", `/v2/spaces/${space.id}/members/principal-bob`, manage.token, { role: "viewer" })).status).toBe(404)
  expect((await send("GET", "/v2/spaces/col-default-bob/members", manage.token)).status).toBe(404)
  expect((await send("DELETE", "/v2/principals/principal-bob", manage.token)).status).toBeGreaterThanOrEqual(403)
  expect(JSON.stringify(await ok(send("GET", "/v2/principals?limit=100", manage.token)))).not.toContain("principal-bob")
  expect(JSON.stringify(await ok(send("GET", "/v2/spaces?limit=100", manage.token)))).not.toContain("bob")
})

test("the person who receives a Space gets all of it, also when they were limited to a folder before", async () => {
  const space = await ok<{ id: string }>(send("POST", "/v2/spaces", root.token, { name: "Handbook" }))
  await put(space.id, "/open/a.md", root.token, "# open")
  await put(space.id, "/closed/b.md", root.token, "# closed")
  await ok(send("PUT", `/v2/spaces/${space.id}/members/principal-carol`, manage.token, { role: "editor", write_mode: "proposal", read_root: "/open", write_root: "/open" }))
  expect((await send("GET", `/v2/spaces/${space.id}/files?path=/closed/b.md`, carol.token)).status).toBe(404)
  await ok(send("POST", `/v2/spaces/${space.id}/transfer`, manage.token, { actor_id: "principal-carol" }))
  expect((await send("GET", `/v2/spaces/${space.id}/files?path=/closed/b.md`, carol.token)).status).toBe(200)
  await put(space.id, "/closed/c.md", carol.token, "# new")
  // The previous owner is out at once, with every key.
  expect((await send("GET", `/v2/spaces/${space.id}/files?path=/open/a.md`, root.token)).status).toBe(404)
})

test("an ordinary key of the Owner that was issued through the API does not administer colleagues' Spaces", async () => {
  const issued = await ok<Issued>(send("POST", "/v2/api-keys", root.token, { actor_id: "principal-alice", name: "codex", grant_capabilities: [...ALL_CAPABILITIES] }))
  expect((await send("PUT", `/v2/spaces/${CAROL_SHARED}/members/principal-alice`, issued.token, { role: "editor" })).status).toBe(404)
  expect((await send("POST", `/v2/spaces/${CAROL_SHARED}/transfer`, issued.token, { actor_id: "principal-alice" })).status).toBe(404)
  // Rotating it does not turn it into the root key.
  const rotated = await ok<Issued>(send("POST", `/v2/api-keys/${issued.id}/rotate`, root.token))
  expect((await send("PUT", `/v2/spaces/${CAROL_SHARED}/members/principal-alice`, rotated.token, { role: "editor" })).status).toBe(404)
  expect((await send("POST", "/v2/management-keys", rotated.token, { name: "x" })).status).toBe(403)
})

test("an empty list of Spaces or capabilities never reads as no limit", async () => {
  await ok(send("PUT", `/v2/spaces/${CAROL_SHARED}/members/${agent}`, manage.token, { role: "viewer", read_root: null }))
  const key = await ok<Issued>(send("POST", "/v2/api-keys", manage.token, { actor_id: agent, name: "n", grant_capabilities: ["knowledge:read"] }))
  expect((await send("GET", `/v2/spaces/${CAROL_SHARED}/files?path=/open/a.md`, key.token)).status).toBe(200)
  const spaces = await send("PATCH", `/v2/api-keys/${key.id}`, manage.token, { allowed_space_ids: [] })
  if (spaces.status < 300) expect((await send("GET", `/v2/spaces/${CAROL_SHARED}/files?path=/open/a.md`, key.token)).status).toBeGreaterThanOrEqual(403)
  else expect(spaces.status).toBe(422)
  const capabilities = await send("PATCH", `/v2/api-keys/${key.id}`, manage.token, { grant_capabilities: [] })
  if (capabilities.status < 300) expect((await send("GET", `/v2/spaces/${CAROL_SHARED}/files?path=/open/a.md`, key.token)).status).toBe(403)
  else expect(capabilities.status).toBe(422)
})

test("removing an agent while keys and memberships are being added leaves it with neither", async () => {
  for (let round = 0; round < 6; round += 1) {
    const target = (await ok<{ id: string }>(send("POST", "/v2/principals", manage.token, { kind: "agent", grant_capabilities: ["knowledge:read"] }))).id
    const [removed, ...others] = await Promise.all([
      send("DELETE", `/v2/principals/${target}`, manage.token),
      send("POST", "/v2/api-keys", manage.token, { actor_id: target, name: "race", grant_capabilities: ["knowledge:read"] }),
      send("PUT", `/v2/spaces/${CAROL_SHARED}/members/${target}`, manage.token, { role: "viewer" }),
    ])
    expect(removed?.status).toBe(200)
    for (const response of others) expect(response.status).toBeLessThan(500)
    const usable = await fixture.admin.query(
      `SELECT 1 FROM api_keys AS key JOIN principals AS p ON p.id = key.principal_id
        WHERE key.principal_id = $1 AND key.revoked_at IS NULL AND key.capabilities && p.capabilities`, [target])
    expect(usable.rows).toEqual([])
  }
})

test("a key that may write but not read is not told where a file was moved", async () => {
  const space = await ok<{ id: string }>(send("POST", "/v2/spaces", root.token, { name: "Moves" }))
  await put(space.id, "/plan.md", root.token, "# plan")
  await ok(send("POST", `/v2/spaces/${space.id}/tree/operations`, root.token, { operations: [{ op: "move", from: "/plan.md", to: "/merger-with-acme/plan.md" }] }))
  await ok(send("PUT", `/v2/spaces/${space.id}/members/${agent}`, manage.token, { role: "editor", write_mode: "direct" }))
  const issue = (capabilities: readonly string[]) => ok<Issued>(send("POST", "/v2/api-keys", manage.token, { actor_id: agent, name: "w", grant_capabilities: capabilities }))
  const write = async (token: string) => {
    const response = await fixture.app.request(`/v2/spaces/${space.id}/files?path=/plan.md`, { method: "PUT", headers: keyHeaders(token, { "content-type": "text/markdown" }), body: "# mine" })
    return { status: response.status, text: await response.text() }
  }
  // A reader is told, before it makes a second file.
  const reader = await write((await issue(["knowledge:read", "knowledge:write"])).token)
  expect(reader.status).toBe(428)
  expect(reader.text).toContain("merger-with-acme")
  expect((await write((await issue(["knowledge:write"])).token)).text).not.toContain("merger-with-acme")
})
