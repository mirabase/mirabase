import assert from "node:assert/strict"
import { test } from "node:test"

import { ApiError, type NewKey } from "./api.ts"
import {
  agentAddress, AgentKeysUnavailable, filterSpaces, issueAgentKey, methodsFor, ROLE_CAPABILITIES, suggestKeyName, type AgentKeyRequest,
} from "./connect-agent.ts"
import { connectClient } from "./connect-clients.ts"

const SPACE = { is_default: false, access_role: "owner", created_at: "2026-12-01T00:00:00Z" }

test("OAuth where the engine signs in and the client can; a key where the client sends one and the session may issue it", () => {
  const cloud = { mode: "cloud" as const, signIn: true, allowKey: true }
  assert.deepEqual(methodsFor(connectClient("cursor"), cloud), { oauth: true, key: true, preferred: "oauth" })
  assert.deepEqual(methodsFor(connectClient("chatgpt"), cloud), { oauth: true, key: false, preferred: "oauth" })
  assert.deepEqual(methodsFor(connectClient("cursor"), { ...cloud, signIn: false }), { oauth: false, key: true, preferred: "key" })
  assert.deepEqual(methodsFor(connectClient("cursor"), { ...cloud, allowKey: false }), { oauth: true, key: false, preferred: "oauth" })
  const selfHosted = { mode: "self-hosted" as const, signIn: false, allowKey: true }
  assert.deepEqual(methodsFor(connectClient("codex"), selfHosted), { oauth: false, key: true, preferred: "key" })
  assert.deepEqual(methodsFor(connectClient("chatgpt"), selfHosted), { oauth: false, key: false, preferred: undefined })
})

test("a key for Claude's web connector goes to the lean address; everything else to /mcp", () => {
  assert.equal(agentAddress("https://api.mirabase.io", connectClient("claude"), "key"), "https://api.mirabase.io/mcp/lean")
  assert.equal(agentAddress("https://api.mirabase.io", connectClient("claude"), "oauth"), "https://api.mirabase.io/mcp")
  assert.equal(agentAddress("https://api.mirabase.io/", connectClient("cursor"), "key"), "https://api.mirabase.io/mcp")
})

test("a suggested name is the client and the day, numbered when this flow used it already", () => {
  const now = new Date("2026-12-18T09:00:00Z")
  assert.equal(suggestKeyName("cursor", now), "cursor-2026-12-18")
  assert.equal(suggestKeyName("cursor", now, ["cursor-2026-12-18"]), "cursor-2026-12-18-2")
  assert.equal(suggestKeyName("cursor", now, ["cursor-2026-12-18", "cursor-2026-12-18-2"]), "cursor-2026-12-18-3")
})

test("the Space search matches name or id, case ignored", () => {
  const spaces = [{ ...SPACE, id: "col_a", name: "Product" }, { ...SPACE, id: "col_b", name: "Research" }]
  assert.deepEqual(filterSpaces(spaces, "").map((space) => space.id), ["col_a", "col_b"])
  assert.deepEqual(filterSpaces(spaces, " prod ").map((space) => space.id), ["col_a"])
  assert.deepEqual(filterSpaces(spaces, "COL_B").map((space) => space.id), ["col_b"])
})

test("a person's key for an agent: the writing roles can propose memories, so the MCP server offers remember", () => {
  assert.deepEqual(ROLE_CAPABILITIES.viewer, ["knowledge:read"])
  assert.deepEqual(ROLE_CAPABILITIES.editor, ["knowledge:read", "knowledge:write", "memory:candidate"])
  assert.deepEqual(ROLE_CAPABILITIES.editor_review, ["knowledge:read", "knowledge:write", "memory:candidate"])
  assert.deepEqual(ROLE_CAPABILITIES.editor_confirm, ["knowledge:read", "knowledge:write", "memory:candidate", "memory:confirm"])
})

const REQUEST: AgentKeyRequest = { name: "cursor-2026-12-18", space_ids: ["col_a"], role: "editor" }

test("the agent-keys route first: its key is the agent's own", async () => {
  const sent: unknown[] = []
  const issued = await issueAgentKey({
    createAgentKey: async (input) => { sent.push(input); return { agent_id: "prn_a", key_id: "key_a", token: "mb_live_a", capabilities: ["knowledge:read"] } },
    createKey: async () => { throw new Error("not called") },
  }, { principalId: "prn_me", request: REQUEST, allSpaces: false })
  assert.deepEqual(sent, [REQUEST])
  assert.deepEqual(issued, { name: REQUEST.name, token: "mb_live_a", keyId: "key_a", personal: false })
})

test("without the route (404): a key of the person, limited to the Spaces and the role's capabilities; all Spaces sends no limit", async () => {
  const keys: NewKey[] = []
  const api = {
    createAgentKey: async () => { throw new ApiError(404, "not_found", "not found") },
    createKey: async (input: NewKey) => { keys.push(input); return { id: "key_p", name: input.name, prefix: "mb", capabilities: input.grant_capabilities, created_at: "", token: "mb_live_p" } },
  }
  const now = new Date("2026-12-18T00:00:00Z")
  const issued = await issueAgentKey(api, { principalId: "prn_me", request: REQUEST, allSpaces: false, expiresInDays: 90, now })
  assert.deepEqual(issued, { name: REQUEST.name, token: "mb_live_p", keyId: "key_p", personal: true })
  assert.deepEqual(keys[0], {
    actor_id: "prn_me", name: REQUEST.name, grant_capabilities: ["knowledge:read", "knowledge:write", "memory:candidate"], allowed_space_ids: ["col_a"],
    expires_at: "2027-03-18T00:00:00.000Z",
  })
  await issueAgentKey(api, { principalId: "prn_me", request: REQUEST, allSpaces: true })
  assert.equal(keys[1]?.allowed_space_ids, undefined)
  assert.equal(keys[1]?.expires_at, undefined)
  await assert.rejects(issueAgentKey(api, { principalId: "prn_me", request: { ...REQUEST, role: "editor_review" }, allSpaces: false }), AgentKeysUnavailable)
  assert.equal(keys.length, 2, "nothing is made for a choice a person's key cannot keep")
})

test("a session the route does not take (403 api_key_required) gets the person's key too", async () => {
  const issued = await issueAgentKey({
    createAgentKey: async () => { throw new ApiError(403, "api_key_required", "key only") },
    createKey: async (input: NewKey) => ({ id: "key_p", name: input.name, prefix: "mb", capabilities: input.grant_capabilities, created_at: "", token: "mb_live_p" }),
  }, { principalId: "prn_me", request: REQUEST, allSpaces: false })
  assert.equal(issued.personal, true)
})

test("a 404 that names a field is the route's answer, not a missing route: no key of the person is made", async () => {
  let made = 0
  await assert.rejects(issueAgentKey({
    createAgentKey: async () => { throw new ApiError(404, "not_found", "space not found", "space_ids") },
    createKey: async () => { made += 1; throw new Error("not called") },
  }, { principalId: "prn_me", request: REQUEST, allSpaces: false }), /space not found/u)
  assert.equal(made, 0)
})

test("any other refusal of the route is the answer: no key of the person is made", async () => {
  let made = 0
  await assert.rejects(issueAgentKey({
    createAgentKey: async () => { throw new ApiError(403, "forbidden", "no") },
    createKey: async () => { made += 1; throw new Error("not called") },
  }, { principalId: "prn_me", request: REQUEST, allSpaces: false }), /no/u)
  assert.equal(made, 0)
})
