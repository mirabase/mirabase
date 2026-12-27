import { afterAll, beforeAll, expect, test } from "vitest"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"

// A management key is created and revoked only with a key that holds all its Owner has: a key issued for less, or
// narrowed later (`narrowApiKey`), stays what it is.

type Json = Record<string, unknown>
let fixture: ApiKeyFixture
let root: SeededApiKey
async function send(method: string, path: string, token: string, body?: unknown, headers: Readonly<Record<string, string>> = {}): Promise<{ status: number; body: Json }> {
  const response = await fixture.app.request(path, { method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await response.text()
  return { status: response.status, body: (text === "" ? {} : JSON.parse(text)) as Json }
}
beforeAll(async () => {
  fixture = await createApiKeyFixture({ appEnv: FILE_ENV, engineEnv: FILE_ENV })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['member', 'tenant_admin'] WHERE id = 'principal-alice'")
  root = await fixture.seedKey({ principalId: "principal-alice" })
}, 180_000)
afterAll(async () => { await fixture.close() })

async function setup(): Promise<{ manage: Json; agent: string; issued: Json }> {
  const manage = (await send("POST", "/v2/management-keys", root.token, { name: "setup" })).body
  const agent = String((await send("POST", "/v2/principals", String(manage["token"]), { kind: "agent", display_name: "A", grant_capabilities: ["knowledge:read", "knowledge:write"] })).body["id"])
  const issued = (await send("POST", "/v2/api-keys", String(manage["token"]), { actor_id: agent, name: "agent key", grant_capabilities: ["knowledge:read", "knowledge:write"] })).body
  return { manage, agent, issued }
}

test("a read-only key of the Owner does not revoke a management key or the keys it issued", async () => {
  const { manage, issued } = await setup()
  const reader = (await send("POST", "/v2/api-keys", root.token, { actor_id: "principal-alice", name: "reader", grant_capabilities: ["knowledge:read"] })).body
  const direct = await send("DELETE", `/v2/api-keys/${String(issued["id"])}`, String(reader["token"]))
  const viaManagement = await send("DELETE", `/v2/management-keys/${String(manage["id"])}?revoke_issued_keys=true`, String(reader["token"]))
  const after = { manage: (await send("GET", "/v2/whoami", String(manage["token"]))).status, issued: (await send("GET", "/v2/whoami", String(issued["token"]))).status }
  expect({ direct: direct.status, viaManagement: viaManagement.status, after }).toEqual({ direct: 403, viaManagement: 403, after: { manage: 200, issued: 200 } })
})

test("a key limited by metadata or to a Space does not revoke a management key", async () => {
  const { manage } = await setup()
  const spaces = ((await send("GET", "/v2/spaces", root.token)).body["data"] as Json[])
  for (const limit of [{ allowed_space_ids: [spaces[0]?.["id"]] }, { metadata_scope: { tag: ["x"] } }]) {
    const key = await send("POST", "/v2/api-keys", root.token, { actor_id: "principal-alice", name: "limited", grant_capabilities: ["knowledge:read"], ...limit })
    expect(key.status).toBe(201)
    expect((await send("DELETE", `/v2/management-keys/${String(manage["id"])}`, String(key.body["token"]))).status).toBe(403)
  }
})

test("a root key narrowed to reading does not create a management key", async () => {
  const second = await fixture.seedKey({ principalId: "principal-alice" })
  expect((await send("PATCH", `/v2/api-keys/${second.id}`, second.token, { grant_capabilities: ["knowledge:read"] })).status).toBe(200)
  expect((await send("POST", "/v2/management-keys", second.token, { name: "more" })).status).toBe(403)
})

test("a management key does not outlast the key it was created with", async () => {
  const ending = await fixture.seedKey({ principalId: "principal-alice", expiresAtSql: "'2030-01-01T00:00:00Z'" })
  const never = await send("POST", "/v2/management-keys", ending.token, { name: "never" })
  const later = await send("POST", "/v2/management-keys", ending.token, { name: "later", expires_at: "2031-01-01T00:00:00Z" })
  const within = await send("POST", "/v2/management-keys", ending.token, { name: "within", expires_at: "2029-01-01T00:00:00Z" })
  expect([never.status, later.status, within.status]).toEqual([403, 403, 201])
})
