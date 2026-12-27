import { afterEach, beforeEach, expect, test } from "vitest"

import { keyHeaders } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type Json } from "./file-test-support.js"
import { openProposalWorld, PREFER, SPACE, type ProposalWorld, type Receipt } from "./proposal-test-support.js"

// The contract the console's Members, Space access and Reviews pages rely on (apps/developer-console/src/access-api.ts),
// against the open build (`developer-app.ts`): the same routes a self-hosted engine serves, with the request bodies
// the console sends. The rules themselves are covered in proposals.test.ts and the member tests; this file pins that
// the open build has them and that the shapes the console reads are there.

let world: ProposalWorld
let open: ReturnType<ProposalWorld["fixture"]["openDeveloperAppWithEnv"]>

beforeEach(async () => {
  world = await openProposalWorld()
  open = world.fixture.openDeveloperAppWithEnv(FILE_ENV)
}, 60_000)
afterEach(async () => { await world.fixture.close() })

function call(method: string, path: string, token: string, body?: unknown): Promise<Response> {
  return Promise.resolve(open.request(path, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function json<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

test("Space access: the console's PUT body sets role and write mode, null clears a folder, and the list reports them", async () => {
  const set = await json(await call("PUT", `${SPACE}/members/principal-carol`, world.owner.token, {
    role: "editor", write_mode: "proposal", read_root: null, write_root: null,
  }))
  expect(set).toMatchObject({ principal_id: "principal-carol", role: "editor", write_mode: "proposal" })
  expect(set).not.toHaveProperty("read_root")
  expect(set).not.toHaveProperty("write_root")
  const members = await json<{ data: Json[] }>(await call("GET", `${SPACE}/members?limit=100`, world.owner.token))
  expect(members.data.find((member) => member["principal_id"] === "principal-carol")).toMatchObject({ role: "editor", write_mode: "proposal" })
  expect(members.data.find((member) => member["role"] === "owner")).toMatchObject({ principal_id: "principal-alice" })
  // The owner's membership is not editable, and a viewer cannot change anyone's.
  expect((await call("PUT", `${SPACE}/members/principal-alice`, world.owner.token, { role: "viewer", write_mode: "direct", read_root: null, write_root: null })).status).toBe(409)
  expect((await call("PUT", `${SPACE}/members/principal-carol`, world.viewer.token, { role: "viewer", write_mode: "direct", read_root: null, write_root: null })).status).toBe(403)
  expect((await call("DELETE", `${SPACE}/members/principal-agent`, world.owner.token)).status).toBe(204)
})

test("Reviews: a proposal-mode member's write waits in the list; approving it creates the file version; a second decision is 409; a viewer's write is 403", async () => {
  const files = fileClient(open, () => world.owner.token)
  const original = await files.write("/plan.md", "human text")
  // Without the preference the agent's write is refused, with it the write becomes a proposal.
  const refused = await files.put("/plan.md", "agent text", {}, world.author.token)
  expect(refused.status).toBe(403)
  expect(((await refused.json()) as { error: Json }).error["code"]).toBe("proposal_required")
  const receipt = await json<Receipt>(await files.put("/plan.md", "agent text", PREFER, world.author.token), 202)
  expect(await (await files.get("/plan.md")).text()).toBe("human text")

  const list = await json<{ data: Json[] }>(await call("GET", `${SPACE}/proposals?status=open&limit=100`, world.owner.token))
  expect(list.data).toHaveLength(1)
  expect(list.data[0]).toMatchObject({
    id: receipt.proposal_id, entry_id: original.entry.id, path: "/plan.md", status: "open", author_principal_id: "principal-carol",
    base_version_id: original.version_id, proposed_version_id: receipt.proposed_version_id, media_type: expect.any(String) as unknown,
    size_bytes: "agent text".length, created_at: expect.any(String) as unknown,
  })
  const one = await json(await call("GET", `/v2/proposals/${receipt.proposal_id}`, world.owner.token))
  expect(one).toMatchObject({ id: receipt.proposal_id, status: "open" })
  const diff = await json(await call("GET", `/v2/proposals/${receipt.proposal_id}/diff`, world.owner.token))
  expect(diff).toMatchObject({ identical: false })
  expect(String(diff["unified_diff"])).toContain("-human text")
  expect(String(diff["unified_diff"])).toContain("+agent text")

  // A member who only reads sees no decision: the viewer cannot approve, and cannot write the file either.
  expect((await call("POST", `/v2/proposals/${receipt.proposal_id}/approve`, world.viewer.token, {})).status).toBeGreaterThanOrEqual(403)
  expect((await files.put("/plan.md", "viewer text", {}, world.viewer.token)).status).toBe(403)
  expect((await files.put("/plan.md", "viewer text", PREFER, world.viewer.token)).status).toBe(403)

  const approved = await json(await call("POST", `/v2/proposals/${receipt.proposal_id}/approve`, world.owner.token, {}))
  expect(approved).toMatchObject({ id: receipt.proposal_id, status: "approved", reviewed_by_principal_id: "principal-alice", approved_version_id: expect.any(String) as unknown })
  expect(await (await files.get("/plan.md")).text()).toBe("agent text")
  const meta = await json<{ latest_version_id: string }>(await files.get("/plan.md", "&view=meta"))
  expect(meta.latest_version_id).toBe(approved["approved_version_id"])
  expect(meta.latest_version_id).not.toBe(original.version_id)
  const versions = await json<{ data: { id: string }[] }>(await call("GET", `${SPACE}/files/versions?path=${encodeURIComponent("/plan.md")}`, world.owner.token))
  expect(versions.data.map((version) => version.id)).toContain(meta.latest_version_id)

  // The list the console reads again is empty, and a late decision gets the sentence the page shows.
  expect((await json<{ data: Json[] }>(await call("GET", `${SPACE}/proposals?status=open&limit=100`, world.owner.token))).data).toEqual([])
  const late = await call("POST", `/v2/proposals/${receipt.proposal_id}/reject`, world.owner.token, {})
  expect(late.status).toBe(409)
  expect(((await late.json()) as { error: Json }).error).toMatchObject({ code: "proposal_closed", message: "this proposal is no longer open" })
  expect((await json<{ data: Json[] }>(await call("GET", `${SPACE}/proposals?status=approved&limit=100`, world.owner.token))).data).toHaveLength(1)
})

test("Members: a person is added with grant_capabilities, given a key with actor_id, narrowed with PATCH; the key list says whose each key is", async () => {
  const person = await json(await call("POST", "/v2/principals", world.owner.token, { kind: "human", grant_capabilities: ["knowledge:read"] }), 201)
  expect(person).toMatchObject({ kind: "human", roles: ["member"], capabilities: ["knowledge:read"], created_at: expect.any(String) as unknown })
  const id = String(person["id"])
  const issued = await json(await call("POST", "/v2/api-keys", world.owner.token, { actor_id: id, name: "laptop", grant_capabilities: ["knowledge:read"] }), 201)
  expect(issued).toMatchObject({ name: "laptop", capabilities: ["knowledge:read"], token: expect.any(String) as unknown })
  const principals = await json<{ data: Json[] }>(await call("GET", "/v2/principals?limit=100", world.owner.token))
  expect(principals.data.find((principal) => principal["id"] === id)).toBeDefined()
  expect(principals.data.find((principal) => principal["id"] === "principal-alice")).toMatchObject({ roles: ["tenant_admin"] })
  const keys = await json<{ data: Json[] }>(await call("GET", "/v2/api-keys?limit=100", world.owner.token))
  expect(keys.data.find((key) => key["id"] === issued["id"])).toMatchObject({ principal_id: id })
  // `capabilities` in a body is an identity override; the console never sends it.
  expect((await call("PATCH", `/v2/principals/${id}`, world.owner.token, { capabilities: [] })).status).toBe(403)
  expect(await json(await call("PATCH", `/v2/principals/${id}`, world.owner.token, { grant_capabilities: ["knowledge:read", "knowledge:write"] })))
    .toMatchObject({ id, capabilities: ["knowledge:read", "knowledge:write"] })
  // Removing access: the key is revoked, and the principal stays listed (DELETE removes agents only, not a person).
  expect(await json(await call("DELETE", `/v2/api-keys/${String(issued["id"])}`, world.owner.token))).toMatchObject({ revoked_at: expect.any(String) as unknown })
  expect((await call("DELETE", `/v2/principals/${id}`, world.owner.token)).status).toBe(403)
  // A key that does not administer the tenant cannot read the principals.
  expect((await call("GET", "/v2/principals?limit=100", world.viewer.token)).status).toBe(403)
})
