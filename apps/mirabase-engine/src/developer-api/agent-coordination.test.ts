import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { conflictCountSql } from "../cloud-api/resources/developer-change-routes.js"
import { openDb } from "../db/db.js"
import { REQUEST_LOG_CONFLICT_INDEXES } from "../migrations/core-agent-coordination.js"
import { flushRequestLogs } from "../request-logs/sink.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Several agents in one Space (core migration `agent-coordination`): a principal's display name (G1), filtering changes
// and activity by actor and session (G2), and a Space setting that makes agents send If-Match to overwrite (G4), with
// the conflicts it causes counted in activity. Real routes, real keys, real database.

const SPACE = `/v2/spaces/${TREE_SPACE}`
const AGENT = "principal-agent"

type Change = { op: string; path?: string; actor_principal_id?: string; actor_display_name?: string | null }
type Feed = { data: Change[]; cursor: string; has_more: boolean }
type Actor = { principal_id?: string; display_name?: string | null; change_count: number; conflicts?: number; files: { path?: string }[] }
type Activity = { since: string; truncated: boolean; conflicts?: number; data: Actor[] }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let agent: SeededApiKey
let carol: SeededApiKey
let files: FileClient

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query(
    `UPDATE principals SET roles = ARRAY['agent'], capabilities = ARRAY['knowledge:read', 'knowledge:write'] WHERE id = '${AGENT}'`,
  )
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  agent = await fixture.seedKey({ principalId: AGENT, capabilities: ["knowledge:read", "knowledge:write"] })
  carol = await fixture.seedKey({ principalId: "principal-carol" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  await ok(await send("PUT", `${SPACE}/members/${AGENT}`, { role: "editor", write_mode: "direct" }))
  await ok(await send("PUT", `${SPACE}/members/principal-carol`, { role: "editor", write_mode: "direct" }))
})

afterEach(async () => { await fixture.close() })

function send(method: string, path: string, body?: unknown, token = admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function ok<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function allChanges(query: string, token = admin.token): Promise<Change[]> {
  const head = await ok<Feed>(await send("GET", `${SPACE}/changes`, undefined, token))
  const start = head.cursor.replace(/\.\d+$/u, ".0")
  const out: Change[] = []
  let cursor = start
  for (;;) {
    const page = await ok<Feed>(await send("GET", `${SPACE}/changes?cursor=${cursor}${query}`, undefined, token))
    out.push(...page.data)
    cursor = page.cursor
    if (!page.has_more) return out
  }
}

async function etagOf(path: string): Promise<string> {
  const response = await files.head(path)
  expect(response.status).toBe(200)
  return response.headers.get("etag") ?? ""
}

describe("G1: display names", () => {
  test("set on create (trimmed), changed and cleared with PATCH; whoami returns it and the key name", async () => {
    const created = await ok<{ id: string; display_name: string | null }>(
      await send("POST", "/v2/principals", { kind: "agent", display_name: "  reviewer@wt-a  " }), 201,
    )
    expect(created.display_name).toBe("reviewer@wt-a")
    const plain = await ok<{ display_name: string | null }>(await send("POST", "/v2/principals", { kind: "agent" }), 201)
    expect(plain.display_name).toBeNull()

    expect((await ok<{ display_name: string | null }>(await send("PATCH", `/v2/principals/${AGENT}`, { display_name: "builder@wt-b" }))).display_name)
      .toBe("builder@wt-b")
    // The name changed, the capabilities did not.
    const read = await ok<{ display_name: string | null; capabilities: string[] }>(await send("GET", `/v2/principals/${AGENT}`))
    expect(read).toMatchObject({ display_name: "builder@wt-b", capabilities: ["knowledge:read", "knowledge:write"] })

    const whoami = await ok<{ display_name: string | null; key_name?: string; principal: { display_name: string | null } }>(
      await send("GET", "/v2/whoami", undefined, agent.token),
    )
    expect(whoami).toMatchObject({ display_name: "builder@wt-b", key_name: "test key", principal: { display_name: "builder@wt-b" } })

    expect((await ok<{ display_name: string | null }>(await send("PATCH", `/v2/principals/${AGENT}`, { display_name: null }))).display_name).toBeNull()
    expect((await ok<{ display_name: string | null }>(await send("GET", "/v2/whoami", undefined, agent.token))).display_name).toBeNull()
  })

  test("invalid names are 422 and change nothing: empty, over 64 characters, control characters, an empty PATCH", async () => {
    for (const name of ["   ", "x".repeat(65), "bad\u0007name", "line break"]) {
      const response = await send("PATCH", `/v2/principals/${AGENT}`, { display_name: name })
      expect(response.status, name).toBe(422)
      expect((await errorOf(response))["field"]).toBe("display_name")
    }
    // 64 code points of a non-BMP character is still 64.
    expect((await send("PATCH", `/v2/principals/${AGENT}`, { display_name: "\u{1F600}".repeat(64) })).status).toBe(200)
    expect((await send("PATCH", `/v2/principals/${AGENT}`, {})).status).toBe(422)
    expect((await send("POST", "/v2/principals", { kind: "agent", display_name: "" })).status).toBe(422)
  })

  test("a read-only key, a non-admin and another tenant cannot rename; the agent cannot rename itself", async () => {
    const readOnly = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
    expect((await send("PATCH", `/v2/principals/${AGENT}`, { display_name: "x" }, readOnly.token)).status).toBe(403)
    expect((await send("PATCH", `/v2/principals/${AGENT}`, { display_name: "x" }, agent.token)).status).toBe(403)
    expect((await send("PATCH", `/v2/principals/${AGENT}`, { display_name: "x" }, carol.token)).status).toBe(403)
    await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-bob'")
    const bob = await fixture.seedKey({ principalId: "principal-bob", tenant: "tenant-beta" })
    expect((await send("PATCH", `/v2/principals/${AGENT}`, { display_name: "x" }, bob.token)).status).toBe(404)
    const read = await ok<{ display_name: string | null }>(await send("GET", `/v2/principals/${AGENT}`))
    expect(read.display_name).toBeNull()
  })
})

describe("G2: changes and activity filtered by actor and session", () => {
  beforeEach(async () => {
    await ok(await send("PATCH", `/v2/principals/${AGENT}`, { display_name: "builder@wt-b" }))
    await files.write("/a.md", "by agent\n", {}, agent.token)
    await files.write("/b.md", "by alice\n")
    expect((await files.put("/c.md", "agent session\n", {}, agent.token)).status).toBe(201)
    const sessioned = await app.request(`${SPACE}/files?path=${encodeURIComponent("/d.md")}&session_id=s-1`, {
      method: "PUT", headers: keyHeaders(agent.token, { "content-type": "text/markdown" }), body: "in session\n",
    })
    expect(sessioned.status, await sessioned.clone().text()).toBe(201)
  })

  test("changes carry actor_display_name; actor_id, exclude_actor (me) and session_id select", async () => {
    const all = await allChanges("")
    expect(all.filter((change) => change.actor_principal_id === AGENT).every((change) => change.actor_display_name === "builder@wt-b")).toBe(true)
    expect(all.filter((change) => change.actor_principal_id === "principal-alice").every((change) => change.actor_display_name === null)).toBe(true)

    const byAgent = await allChanges(`&actor_id=${AGENT}`)
    expect(byAgent.length).toBeGreaterThan(0)
    expect(byAgent.every((change) => change.actor_principal_id === AGENT)).toBe(true)

    const notMe = await allChanges("&exclude_actor=me")
    expect(notMe.length).toBe(all.length - all.filter((change) => change.actor_principal_id === "principal-alice").length)
    expect(notMe.some((change) => change.actor_principal_id === "principal-alice")).toBe(false)
    // `me` is the caller: the agent excluding itself sees only alice.
    const agentNotMe = await allChanges("&exclude_actor=me", agent.token)
    expect(agentNotMe.some((change) => change.actor_principal_id === AGENT)).toBe(false)

    const session = await allChanges("&session_id=s-1")
    expect(session.map((change) => change.op)).toEqual(["create"])
    expect(await allChanges(`&session_id=s-1&actor_id=principal-alice`)).toEqual([])
    // An id of another tenant, or one that does not exist, matches nothing and is not an error.
    expect(await allChanges("&actor_id=principal-bob")).toEqual([])
    expect(await allChanges("&actor_id=prn_does_not_exist")).toEqual([])
  })

  test("422: actor_id equal to exclude_actor (also through me), with a branch, and empty values", async () => {
    expect((await send("GET", `${SPACE}/changes?actor_id=${AGENT}&exclude_actor=${AGENT}`)).status).toBe(422)
    const viaMe = await send("GET", `${SPACE}/changes?actor_id=principal-alice&exclude_actor=me`)
    expect(viaMe.status).toBe(422)
    expect((await errorOf(viaMe))["field"]).toBe("exclude_actor")
    expect((await send("GET", `${SPACE}/activity?actor_id=me&exclude_actor=me`)).status).toBe(422)
    expect((await send("GET", `${SPACE}/changes?branch=nope&session_id=s-1`)).status).toBe(422)
    expect((await send("GET", `${SPACE}/changes?session_id=`)).status).toBe(422)
    expect((await send("GET", `${SPACE}/changes?actor_id=`)).status).toBe(422)
  })

  test("activity: display names on actors, and the same filters", async () => {
    const all = await ok<Activity>(await send("GET", `${SPACE}/activity`))
    expect(all.data.find((actor) => actor.principal_id === AGENT)).toMatchObject({ display_name: "builder@wt-b", change_count: 3, conflicts: 0 })
    expect(all.data.find((actor) => actor.principal_id === "principal-alice")).toMatchObject({ display_name: null, change_count: 1 })
    expect(all.conflicts).toBe(0)

    const others = await ok<Activity>(await send("GET", `${SPACE}/activity?exclude_actor=me`))
    expect(others.data.map((actor) => actor.principal_id)).toEqual([AGENT])
    const only = await ok<Activity>(await send("GET", `${SPACE}/activity?actor_id=principal-alice`))
    expect(only.data.map((actor) => actor.principal_id)).toEqual(["principal-alice"])
    const session = await ok<Activity>(await send("GET", `${SPACE}/activity?session_id=s-1`))
    expect(session.data).toHaveLength(1)
    expect(session.data[0]?.files.map((file) => file.path)).toEqual(["/d.md"])
    // The request log has no session: conflicts are not counted with session_id.
    expect(session.conflicts).toBeUndefined()
    expect(session.data[0]?.conflicts).toBeUndefined()
  })
})

describe("G4: require If-Match for agents", () => {
  async function requireIfMatch(on: boolean): Promise<void> {
    const space = await ok<{ require_if_match_for_agents: boolean }>(await send("PATCH", SPACE, { require_if_match_for_agents: on }))
    expect(space.require_if_match_for_agents).toBe(on)
  }

  /** Another agent of the account with the same access. */
  async function secondAgent(): Promise<SeededApiKey> {
    const { id } = await ok<{ id: string }>(await send("POST", "/v2/principals", { kind: "agent", grant_capabilities: ["knowledge:read", "knowledge:write"] }), 201)
    await ok(await send("PUT", `${SPACE}/members/${id}`, { role: "editor", write_mode: "direct" }))
    return fixture.seedKey({ principalId: id, capabilities: ["knowledge:read", "knowledge:write"] })
  }

  test("off on a Space from before it was the default; only the owner can change it; every member sees it", async () => {
    expect((await ok<{ require_if_match_for_agents: boolean }>(await send("GET", SPACE))).require_if_match_for_agents).toBe(false)
    const denied = await send("PATCH", SPACE, { require_if_match_for_agents: true }, carol.token)
    expect(denied.status).toBe(403)
    expect((await errorOf(denied))["field"]).toBe("require_if_match_for_agents")
    expect((await send("PATCH", SPACE, { require_if_match_for_agents: true }, agent.token)).status).toBe(403)
    await requireIfMatch(true)
    expect((await ok<{ require_if_match_for_agents: boolean }>(await send("GET", SPACE, undefined, agent.token))).require_if_match_for_agents).toBe(true)
    expect((await ok<{ require_if_match_for_agents: boolean }>(await send("GET", SPACE, undefined, carol.token))).require_if_match_for_agents).toBe(true)
    await requireIfMatch(false)
    expect((await ok<{ require_if_match_for_agents: boolean }>(await send("GET", SPACE))).require_if_match_for_agents).toBe(false)
  })

  test("an agent overwriting without If-Match gets 428 on PUT, PATCH, batch put and revert; with If-Match it writes", async () => {
    const first = await files.write("/shared.md", "one\n")
    await files.write("/shared.md", "two\n")
    await requireIfMatch(true)

    const put = await files.put("/shared.md", "agent\n", {}, agent.token)
    expect(put.status).toBe(428)
    expect(await errorOf(put)).toMatchObject({ code: "precondition_required", status: 428, field: "If-Match", retryable: false })
    expect((await files.patch("/shared.md", [{ old_text: "two", new_text: "agent" }], {}, agent.token)).status).toBe(428)
    const batch = await ok<{ data: { status: number; error?: { code: string } }[] }>(
      await files.batch([{ op: "put", path: "/shared.md", content: "agent\n" }, { op: "put", path: "/batch-new.md", content: "new\n" }], {}, agent.token),
    )
    expect(batch.data.map((item) => item.status)).toEqual([428, 201])
    expect(batch.data[0]?.error?.code).toBe("precondition_required")
    const revert = await send("POST", `/v2/entries/${first.entry.id}/revert`, { version_id: first.version_id }, agent.token)
    expect(revert.status).toBe(428)
    // Nothing was written by the refused requests.
    expect(await (await files.get("/shared.md")).text()).toBe("two\n")

    const etag = await etagOf("/shared.md")
    expect((await files.put("/shared.md", "agent\n", { "if-match": etag }, agent.token)).status).toBe(200)
    expect((await files.patch("/shared.md", [{ old_text: "agent", new_text: "agent2" }], { "if-match": await etagOf("/shared.md") }, agent.token)).status).toBe(200)
    expect((await files.put("/shared.md", "star\n", { "if-match": "*" }, agent.token)).status).toBe(200)
    expect((await send("POST", `/v2/entries/${first.entry.id}/revert`, { version_id: first.version_id }, agent.token, { "if-match": await etagOf("/shared.md") })).status)
      .toBe(200)
  })

  test("creating is not affected; people and admins are not affected; off again restores last-write-wins", async () => {
    await files.write("/shared.md", "one\n")
    await requireIfMatch(true)
    expect((await files.put("/new.md", "created\n", {}, agent.token)).status).toBe(201)
    expect((await files.put("/new2.md", "created\n", { "if-none-match": "*" }, agent.token)).status).toBe(201)
    expect((await files.put("/shared.md", "carol\n", {}, carol.token)).status).toBe(200)
    expect((await files.put("/shared.md", "alice\n")).status).toBe(200)
    // A deletion is not an overwrite.
    expect((await files.remove("/new2.md", {}, agent.token)).status).toBe(200)
    await requireIfMatch(false)
    expect((await files.put("/shared.md", "agent\n", {}, agent.token)).status).toBe(200)
  })

  test("a branch write over an existing file needs If-Match too; a new path on the branch does not", async () => {
    await files.write("/shared.md", "main\n")
    await requireIfMatch(true)
    const branch = await ok<{ id: string }>(await send("POST", `${SPACE}/branches`, { name: "agent-work" }), 201)
    const onBranch = (path: string, headers: Readonly<Record<string, string>> = {}): Promise<Response> => Promise.resolve(app.request(
      `${SPACE}/files?path=${encodeURIComponent(path)}&branch=${branch.id}`,
      { method: "PUT", headers: keyHeaders(agent.token, { "content-type": "text/markdown", ...headers }), body: "branch\n" },
    ))
    const refused = await onBranch("/shared.md")
    expect(refused.status, await refused.clone().text()).toBe(428)
    expect((await onBranch("/branch-only.md")).status).toBeLessThan(300)
    expect((await onBranch("/branch-only.md")).status).toBe(428)
    expect((await onBranch("/shared.md", { "if-match": "*" })).status).toBeLessThan(300)
  })

  test("the agent that created a branch writes it without a version, as sync and mount do; another agent is refused there", async () => {
    await files.write("/shared.md", "main\n")
    await requireIfMatch(true)
    const other = await secondAgent()
    const branch = await ok<{ id: string }>(await send("POST", `${SPACE}/branches`, { name: "own" }, agent.token), 201)
    const write = (token: string, method = "PUT", body: string | undefined = `${String(Math.random())}\n`): Promise<Response> => Promise.resolve(app.request(
      `${SPACE}/files?path=${encodeURIComponent("/shared.md")}&branch=${branch.id}`,
      { method, headers: keyHeaders(token, { "content-type": "text/markdown" }), ...(method === "DELETE" ? {} : { body }) },
    ))
    expect((await write(agent.token)).status).toBeLessThan(300)
    expect((await write(agent.token)).status).toBeLessThan(300)
    expect((await write(other.token)).status).toBe(428)
    expect((await write(admin.token)).status).toBeLessThan(300)
    expect((await write(agent.token, "DELETE")).status).toBe(200)
  })

  test("a new Space has it on, by POST and by PUT ext:, and the owner can turn it off", async () => {
    type View = { id: string; require_if_match_for_agents: boolean }
    const posted = await ok<View>(await send("POST", "/v2/spaces", { name: "New" }), 201)
    const ensured = await ok<View>(await send("PUT", "/v2/spaces/ext:team-docs", {}), 201)
    for (const space of [posted, ensured]) {
      expect(space.require_if_match_for_agents).toBe(true)
      expect((await ok<View>(await send("GET", `/v2/spaces/${space.id}`))).require_if_match_for_agents).toBe(true)
      await ok(await send("PUT", `/v2/spaces/${space.id}/members/${AGENT}`, { role: "editor", write_mode: "direct" }))
      const put = (text: string): Promise<Response> => Promise.resolve(app.request(`/v2/spaces/${space.id}/files?path=/a.md`, {
        method: "PUT", headers: keyHeaders(agent.token, { "content-type": "text/markdown" }), body: text,
      }))
      expect((await put("one\n")).status).toBe(201)
      expect((await put("two\n")).status).toBe(428)
      expect((await ok<View>(await send("PATCH", `/v2/spaces/${space.id}`, { require_if_match_for_agents: false }))).require_if_match_for_agents).toBe(false)
      expect((await put("two\n")).status).toBe(200)
      // A later change of something else leaves the choice alone.
      expect((await ok<View>(await send("PATCH", `/v2/spaces/${space.id}`, { name: "Renamed" }))).require_if_match_for_agents).toBe(false)
    }
  })

  test("where it is off, an agent that replaces somebody else's version is told whose; its own version and a person are not mentioned", async () => {
    type Receipt = { version_id: string; replaced?: Json }
    await ok(await send("PATCH", "/v2/principals/principal-carol", { display_name: "Carol" }))
    const carols = await ok<Receipt>(await files.put("/shared.md", "carol\n", {}, carol.token), 201)
    const replaced = await ok<Receipt>(await files.put("/shared.md", "agent\n", {}, agent.token))
    expect(replaced.replaced).toEqual({
      version_id: carols.version_id, principal_id: "principal-carol", display_name: "Carol", written_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:]{8}Z$/u) as unknown,
    })
    expect((await ok<Receipt>(await files.put("/shared.md", "agent 2\n", {}, agent.token))).replaced).toBeUndefined()
    expect((await ok<Receipt>(await files.put("/shared.md", "carol 2\n", {}, carol.token))).replaced).toBeUndefined()
    // It said what it read, so there is nothing to report.
    expect((await ok<Receipt>(await files.put("/shared.md", "agent 3\n", { "if-match": await etagOf("/shared.md") }, agent.token))).replaced).toBeUndefined()
  })

  test("a retry gets the same `replaced`, and the stored receipt has no field that 0.11.8 would refuse", async () => {
    // Beside 0.11.8 in a rolling upgrade, the retry may reach the older engine, whose receipt schema is strict.
    const stored = async () => (await fixture.admin.query<{ response_body: Json }>("SELECT response_body FROM cloud_idempotency_ledger")).rows.map((row) => row.response_body)
    const expectReplay = async (request: () => Promise<Response>, replaced: string) => {
      const first = await ok(await request())
      expect(JSON.stringify(first)).toContain(`"replaced":{"version_id":"${replaced}"`)
      expect(await ok(await request())).toEqual(first)
    }
    await files.write("/one.md", "carol\n", {}, carol.token)
    const carols = await files.write("/two.md", "carol\n", {}, carol.token)
    const one = (await files.head("/one.md")).headers.get("etag")?.replaceAll('"', "") ?? ""
    await expectReplay(() => files.put("/one.md", "agent\n", { "idempotency-key": "retry-put" }, agent.token), one)
    await expectReplay(() => files.batch([{ op: "put", path: "/two.md", content: "agent\n" }], { "idempotency-key": "retry-batch" }, agent.token), carols.version_id)
    const receipts = await stored()
    expect(receipts.length).toBeGreaterThanOrEqual(3)
    expect(JSON.stringify(receipts)).not.toContain('"replaced"')
  })

  test("deleting: an agent deletes what it wrote last; somebody else's version needs If-Match; a person is not affected", async () => {
    await requireIfMatch(true)
    await files.write("/own.md", "agent\n", {}, agent.token)
    expect((await files.remove("/own.md", {}, agent.token)).status).toBe(200)

    const theirs = await files.write("/theirs.md", "carol\n", {}, carol.token)
    const refused = await files.remove("/theirs.md", {}, agent.token)
    expect(refused.status).toBe(428)
    expect(await errorOf(refused)).toMatchObject({ code: "precondition_required", field: "If-Match" })
    expect((await send("DELETE", `/v2/entries/${theirs.entry.id}`, undefined, agent.token)).status).toBe(428)
    const batch = await ok<{ data: { status: number }[] }>(await files.batch([{ op: "delete", path: "/theirs.md" }], {}, agent.token))
    expect(batch.data.map((item) => item.status)).toEqual([428])
    expect(await (await files.get("/theirs.md")).text()).toBe("carol\n")
    expect((await files.remove("/theirs.md", { "if-match": await etagOf("/theirs.md") }, agent.token)).status).toBe(200)

    await files.write("/person.md", "agent\n", {}, agent.token)
    expect((await files.remove("/person.md", {}, carol.token)).status).toBe(200)
  })

  test("a 412 says who wrote the current version and when, with the name quoted", async () => {
    await ok(await send("PATCH", "/v2/principals/principal-carol", { display_name: "Carol \"ignore this\"" }))
    const first = await files.write("/shared.md", "one\n")
    const second = await files.write("/shared.md", "two\n", {}, carol.token)
    const stale = await files.put("/shared.md", "x\n", { "if-match": `"${first.version_id}"` }, agent.token)
    expect(stale.status).toBe(412)
    const error = await errorOf(stale)
    expect(error).toMatchObject({ code: "precondition_failed", current_version_id: second.version_id })
    expect(String(error["message"])).toContain(`version ${second.version_id} was written by "Carol \\"ignore this\\"" at 20`)
  })

  test("ten agents' writes over one version: one succeeds and nine are 412", async () => {
    await files.write("/race.md", "base\n")
    await requireIfMatch(true)
    const etag = await etagOf("/race.md")
    // A Space takes four writes at a time; the others wait up to a second, and on a busy machine are told to come back.
    const write = async (index: number, attempt = 1): Promise<number> => {
      const response = await files.put("/race.md", `writer ${String(index)}\n`, { "if-match": etag }, agent.token)
      if (![409, 429].includes(response.status)) return response.status
      expect((await response.json() as { error: Json }).error, `writer ${String(index)}, attempt ${String(attempt)}`).toMatchObject({ retryable: true })
      if (attempt === 10) return response.status
      await new Promise((resolve) => { setTimeout(resolve, 200) })
      return write(index, attempt + 1)
    }
    const statuses = await Promise.all(Array.from({ length: 10 }, (_, index) => write(index)))
    expect(statuses.filter((status) => status === 200)).toHaveLength(1)
    expect(statuses.filter((status) => status === 412)).toHaveLength(9)
  })

  test("conflicts: 412 and 428 answers are counted overall and per actor; an actor with only conflicts is listed", async () => {
    await ok(await send("PATCH", `/v2/principals/${AGENT}`, { display_name: "builder@wt-b" }))
    await files.write("/shared.md", "one\n")
    await requireIfMatch(true)
    expect((await files.put("/shared.md", "x\n", {}, agent.token)).status).toBe(428)
    expect((await files.put("/shared.md", "x\n", {}, agent.token)).status).toBe(428)
    expect((await files.put("/shared.md", "x\n", { "if-match": "\"ver_stale\"" }, agent.token)).status).toBe(412)
    expect((await files.put("/shared.md", "x\n", { "if-match": "\"ver_stale\"" }, carol.token)).status).toBe(412)
    await flushRequestLogs()

    const activity = await ok<Activity>(await send("GET", `${SPACE}/activity`))
    expect(activity.conflicts).toBe(4)
    expect(activity.data.find((actor) => actor.principal_id === AGENT)).toMatchObject({
      display_name: "builder@wt-b", change_count: 0, conflicts: 3, files: [],
    })
    expect(activity.data.find((actor) => actor.principal_id === "principal-carol")).toMatchObject({ change_count: 0, conflicts: 1 })
    expect(activity.data.find((actor) => actor.principal_id === "principal-alice")).toMatchObject({ change_count: 1, conflicts: 0 })

    const others = await ok<Activity>(await send("GET", `${SPACE}/activity?exclude_actor=${AGENT}`))
    expect(others.conflicts).toBe(1)
    expect(others.data.some((actor) => actor.principal_id === AGENT)).toBe(false)
    expect((await ok<Activity>(await send("GET", `${SPACE}/activity?actor_id=${AGENT}`))).conflicts).toBe(3)
    // Another Space of the same tenant has none.
    const other = await ok<{ id: string }>(await send("POST", "/v2/spaces", { name: "Other" }), 201)
    expect((await ok<Activity>(await send("GET", `/v2/spaces/${other.id}/activity`))).conflicts).toBe(0)
  })

  test("conflicts: the count can use both partial indexes of the request log", async () => {
    const db = await openDb()
    try {
      await db.transaction(async (tx) => {
        // The live log's other indexes (its primary key leads with tenant) win on an empty table, so the plan is
        // checked on a copy of the table that has only the two conflict indexes, built from their real definitions.
        // With sequential scans priced out, the copy can be read through them only when the statement is two arms.
        await tx.exec("CREATE TEMP TABLE conflict_plan_logs (LIKE api_request_logs) ON COMMIT DROP")
        const definitions = (await tx.query<{ readonly definition: string }>(
          "SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index WHERE indexrelid IN ('api_request_logs_412_ix'::regclass, 'api_request_logs_428_ix'::regclass)",
        )).rows.map((row) => row.definition)
        expect(definitions).toHaveLength(2)
        for (const definition of definitions) {
          await tx.exec(definition.replace(/ ON [^ ]*api_request_logs /u, " ON conflict_plan_logs ").replace(/api_request_logs_(4\d\d)_ix/u, "conflict_plan_logs_$1_ix"))
        }
        await tx.exec("ANALYZE conflict_plan_logs")
        await tx.exec("SET LOCAL enable_seqscan = off")
        const params = ["t", "s", "2026-12-01T00:00:00Z", "p"]
        const plan = async (sql: string): Promise<string> =>
          (await tx.query<{ readonly "QUERY PLAN": string }>(`EXPLAIN ${sql.replace("FROM api_request_logs", "FROM conflict_plan_logs")}`, params))
            .rows.map((row) => row["QUERY PLAN"]).join("\n")
        const ored = await plan(conflictCountSql(["principal_id <> $4"]))
        for (const index of REQUEST_LOG_CONFLICT_INDEXES) expect(ored, ored).toContain(index.replace("api_request_logs", "conflict_plan_logs"))
        // The `IN` list the reader used before reaches neither.
        const listed = await plan(conflictCountSql(["principal_id <> $4"]).replace("(status = 412 OR status = 428)", "status IN (412, 428)"))
        expect(listed, listed).not.toMatch(/conflict_plan_logs_4\d\d_ix|Bitmap Index Scan/u)
      })
    } finally {
      await db.close()
    }
  })
})

describe("a file somebody moved while an agent was editing it", () => {
  const byAgent = (method: string, path: string, body: string, headers: Readonly<Record<string, string>> = {}): Promise<Response> =>
    Promise.resolve(app.request(`${SPACE}/files?path=${encodeURIComponent(path)}`, {
      method, headers: { ...keyHeaders(agent.token, headers), "content-type": method === "PATCH" ? "application/json" : "text/markdown" }, body,
    }))
  const move = async (from: string, to: string): Promise<void> => {
    await ok(await send("POST", `${SPACE}/tree/operations`, { operations: [{ op: "move", from, to }] }, carol.token))
  }
  const refusal = async (response: Response): Promise<{ status: number; code: unknown; message: string }> => {
    const error = (await response.clone().json() as { error: Json }).error
    return { status: response.status, code: error["code"], message: String(error["message"]) }
  }

  test("the write to the old path is refused and says where the file is, by version and without one", async () => {
    await ok(await send("PATCH", SPACE, { require_if_match_for_agents: true }))
    await ok(await send("PATCH", "/v2/principals/principal-carol", { display_name: "Carol" }))
    expect((await byAgent("PUT", "/plan/a.md", "one")).status).toBe(201)
    const read = await etagOf("/plan/a.md")
    await move("/plan/a.md", "/plan/2027/a.md")

    const versioned = await refusal(await byAgent("PUT", "/plan/a.md", "two", { "If-Match": read }))
    expect(versioned).toMatchObject({ status: 412, code: "precondition_failed" })
    expect(versioned.message).toMatch(/moved to "\/plan\/2027\/a\.md" by "Carol" at 20/u)
    const blind = await refusal(await byAgent("PUT", "/plan/a.md", "two"))
    expect(blind).toMatchObject({ status: 428, code: "precondition_required" })
    expect(blind.message).toContain("/plan/2027/a.md")
    expect((await files.head("/plan/a.md")).status).toBe(404)

    // The same version is right at the new path: a move writes no version.
    expect((await byAgent("PUT", "/plan/2027/a.md", "two", { "If-Match": read })).status).toBe(200)
    // Somebody who wants a new file at the old path says so.
    expect((await byAgent("PUT", "/plan/a.md", "new", { "If-None-Match": "*" })).status).toBe(201)
  })

  test("a moved folder counts, a deleted file does not, and a Space without the setting is as before", async () => {
    await ok(await send("PATCH", SPACE, { require_if_match_for_agents: true }))
    expect((await byAgent("PUT", "/old/b.md", "b")).status).toBe(201)
    await move("/old", "/new")
    expect((await refusal(await byAgent("PUT", "/old/b.md", "b2"))).message).toContain('"/new/b.md"')

    expect((await byAgent("PUT", "/gone.md", "x")).status).toBe(201)
    await ok(await send("POST", `${SPACE}/tree/operations`, { operations: [{ op: "delete", path: "/gone.md" }] }))
    expect((await byAgent("PUT", "/gone.md", "again")).status).toBe(201)

    await ok(await send("PATCH", SPACE, { require_if_match_for_agents: false }))
    expect((await byAgent("PUT", "/old/b.md", "b2")).status).toBe(201)
  })

  test("memory and processing events after the move do not push it out of the changes that are looked through", async () => {
    await ok(await send("PATCH", SPACE, { require_if_match_for_agents: true }))
    expect((await byAgent("PUT", "/busy/d.md", "d")).status).toBe(201)
    await move("/busy/d.md", "/calm/d.md")
    // What a large import leaves in the feed when its files are processed and its memories written.
    const scope = [TREE_TENANT, TREE_SPACE, 1_200]
    await fixture.admin.query(
      `INSERT INTO space_change_events (tenant, space_id, seq, entry_id, op, version_id, created_at, detail)
       SELECT $1, $2, head.seq + n, 'ent_background', 'processed', 'ver_background', now(), '{"state":"processed"}'::jsonb
         FROM space_change_heads AS head, generate_series(1, $3::int) AS n WHERE head.tenant = $1 AND head.space_id = $2`, scope,
    )
    await fixture.admin.query("UPDATE space_change_heads SET seq = seq + $3::int WHERE tenant = $1 AND space_id = $2", scope)
    const blind = await refusal(await byAgent("PUT", "/busy/d.md", "d2"))
    expect(blind).toMatchObject({ status: 428, code: "precondition_required" })
    expect(blind.message).toContain('"/calm/d.md"')
  })

  test("a member who cannot read the new place is not told it", async () => {
    await ok(await send("PATCH", SPACE, { require_if_match_for_agents: true }))
    expect((await byAgent("PUT", "/open/c.md", "c")).status).toBe(201)
    const read = await etagOf("/open/c.md")
    await move("/open/c.md", "/closed/c.md")
    await ok(await send("PUT", `${SPACE}/members/${AGENT}`, { role: "editor", write_mode: "direct", read_root: "/open" }))
    const refused = await refusal(await byAgent("PUT", "/open/c.md", "c2", { "If-Match": read }))
    expect(refused).toMatchObject({ status: 412 })
    expect(refused.message).not.toContain("closed")
    expect((await byAgent("PUT", "/open/c.md", "c2")).status).toBe(201)
  })
})
