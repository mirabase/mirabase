import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { textParsers } from "../ingest/distill-test-support.js"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"
import { failureOf, MEMBERS, ok, OPERATIONS } from "./write-root-test-support.js"

// `POST /v2/memories` with a statement that is already stored returns the existing memory (200) and writes nothing.
// With `pinned: true` it also pins that memory. Pinning is an update of it, so it needs what
// `PATCH /v2/memories/{memory_id}` needs (the Space owner, or the agent that wrote the memory) and leaves the same
// `memory.update` audit event. Repeating the statement without pinning, or when the memory is pinned already, changes
// nothing and stays open to every editor.

const FORBIDDEN = { status: 403, code: "forbidden" }

type Memory = { readonly id: string; readonly pinned?: boolean }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
/** Owns the Space. */
let alice: string
/** A person with the editor role. */
let carol: string
/** An agent with the editor role; each test sets its `write_mode`. */
let agent: string

function send(method: string, path: string, body: unknown, token = alice, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(app.request(path, { method, headers: keyHeaders(token, headers), body: JSON.stringify(body) }))
}

const statement = (text: string, extra: Json = {}): Json => ({ scope: "project", space_id: TREE_SPACE, kind: "decision", text, ...extra })

function remember(text: string, extra: Json = {}, token = alice, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return send("POST", "/v2/memories", statement(text, extra), token, headers)
}

/** Stores a new memory and processes it, so that nothing touches its row later in the test. */
async function stored(text: string, token = alice, extra: Json = {}): Promise<string> {
  const { id } = await ok<Memory>(await remember(text, extra, token), 201)
  await processUntilIdle(fixture.engine)
  return id
}

/** What a refused request must leave as it was: the pin, the time of the last change, and the audit of allowed writes. */
async function stateOf(id: string, { admin }: ApiKeyFixture = fixture): Promise<{ readonly pinned: boolean; readonly updatedAt: string; readonly audit: readonly string[] }> {
  const entry = (await admin.query<{ memory_pinned: boolean; updated_at: string }>(
    "SELECT memory_pinned, updated_at::text AS updated_at FROM entries WHERE id = $1", [id],
  )).rows[0]
  if (entry === undefined) throw new Error(`no memory ${id}`)
  const audit = await admin.query<{ action: string }>(
    `SELECT action FROM access_events
      WHERE tenant = $1 AND resource_id = $2 AND outcome = 'allowed' AND action IN ('memory.create', 'memory.update')
      ORDER BY action`,
    [TREE_TENANT, id],
  )
  return { pinned: entry.memory_pinned, updatedAt: entry.updated_at, audit: audit.rows.map((row) => row.action) }
}

async function agentMode(mode: "direct" | "proposal"): Promise<void> {
  await ok(await send("PUT", `${MEMBERS}/principal-editor`, { role: "editor", write_mode: mode }))
}

/** `mira.memory.remember` as a client calls it. `error` is the envelope of a refusal. */
async function rememberByMcp(text: string, extra: Json, token: string): Promise<{ readonly refused: boolean; readonly error: Json | undefined }> {
  const { result } = await ok<{ result: { isError?: boolean; _meta?: Json } }>(await send("POST", "/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mira.memory.remember", arguments: statement(text, extra) },
  }, token))
  return { refused: result.isError === true, error: result._meta?.["dev.mirabase/error"] as Json | undefined }
}

beforeAll(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(), parsers: textParsers(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-editor'")
  alice = (await fixture.seedKey({ principalId: "principal-alice" })).token
  carol = (await fixture.seedKey({ principalId: "principal-carol" })).token
  agent = (await fixture.seedKey({ principalId: "principal-editor" })).token
  app = fixture.appWithEnv(FILE_ENV)
  await ok(await send("PUT", `${MEMBERS}/principal-carol`, { role: "editor" }))
}, 120_000)

afterAll(async () => { await fixture.close() })

describe("pinning through a repeated statement needs the right to manage the memory", () => {
  test("an editor who does not own the Space is refused, as with PATCH, and nothing changes", async () => {
    const text = "Release notes go out on Thursdays."
    const id = await stored(text)
    const before = await stateOf(id)
    expect(before).toMatchObject({ pinned: false, audit: ["memory.create"] })

    expect(await failureOf(await send("PATCH", `/v2/memories/${id}`, { pinned: true }, carol))).toMatchObject(FORBIDDEN)
    expect(await failureOf(await remember(text, { pinned: true }, carol))).toMatchObject(FORBIDDEN)
    expect(await stateOf(id)).toEqual(before)
  })

  test("a refusal is not kept for the Idempotency-Key: the same request is judged again", async () => {
    const text = "The changelog names the author of every entry."
    const id = await stored(text)
    const retry = { "idempotency-key": "pin-refused-1" }
    expect(await failureOf(await remember(text, { pinned: true }, carol, retry))).toMatchObject(FORBIDDEN)
    expect(await failureOf(await remember(text, { pinned: true }, carol, retry))).toMatchObject(FORBIDDEN)
    // Once the owner has pinned it, the request asks for no change and is answered.
    await ok(await send("PATCH", `/v2/memories/${id}`, { pinned: true }))
    expect(await ok<Memory>(await remember(text, { pinned: true }, carol, retry), 200)).toMatchObject({ id, pinned: true })
  })

  test("an agent in direct mode is refused for a memory it did not write, over REST and MCP", async () => {
    const text = "Screenshots in the docs are taken at 1280 pixels."
    const id = await stored(text)
    await agentMode("direct")
    const before = await stateOf(id)
    expect(await failureOf(await remember(text, { pinned: true }, agent))).toMatchObject(FORBIDDEN)
    expect(await rememberByMcp(text, { pinned: true }, agent)).toMatchObject({ refused: true, error: { code: "forbidden" } })
    expect(await stateOf(id)).toEqual(before)
  })
})

describe("a pin through a repeated statement is audited like PATCH", () => {
  test("the owner pins the existing memory: 200, and one memory.update", async () => {
    const text = "Branch names start with the issue number."
    const id = await stored(text)
    expect(await ok<Memory>(await remember(text, { pinned: true }), 200)).toMatchObject({ id, pinned: true })
    expect(await stateOf(id)).toMatchObject({ pinned: true, audit: ["memory.create", "memory.update"] })
  })

  test("the owner pins it over MCP: the same result, and one memory.update", async () => {
    const text = "Support replies name the ticket."
    const id = await stored(text)
    expect(await rememberByMcp(text, { pinned: true }, alice)).toEqual({ refused: false, error: undefined })
    expect(await stateOf(id)).toMatchObject({ pinned: true, audit: ["memory.create", "memory.update"] })
  })

  test.each([
    { memory: "a memory of the Space it wrote itself", mode: "direct", scope: "project", text: "The importer runs before the nightly tests." },
    { memory: "its private memory", mode: "proposal", scope: "agent", text: "The last import stopped at file twelve." },
  ] as const)("an agent in $mode mode pins $memory: 200, and one memory.update", async ({ mode, scope, text }) => {
    await agentMode(mode)
    const id = await stored(text, agent, { scope })
    expect(await ok<Memory>(await remember(text, { scope, pinned: true }, agent), 200)).toMatchObject({ id, pinned: true })
    expect(await stateOf(id)).toMatchObject({ pinned: true, audit: ["memory.create", "memory.update"] })
  })

  test("a retry with the same Idempotency-Key gets the same answer and adds no second event", async () => {
    const text = "Icons are exported as SVG."
    const id = await stored(text)
    const retry = { "idempotency-key": "pin-retry-1" }
    const first = await ok<Memory>(await remember(text, { pinned: true }, alice, retry), 200)
    const second = await ok<Memory>(await remember(text, { pinned: true }, alice, retry), 200)
    expect(second).toEqual(first)
    expect(await stateOf(id)).toMatchObject({ pinned: true, audit: ["memory.create", "memory.update"] })
  })
})

describe("what a repeated statement does otherwise is unchanged", () => {
  test("without pinned, an editor gets the existing memory and nothing is written", async () => {
    const text = "Error messages end without a period"
    const id = await stored(text)
    const before = await stateOf(id)
    expect((await ok<Memory>(await remember(text, {}, carol), 200)).id).toBe(id)
    expect(await stateOf(id)).toEqual(before)
  })

  test("a memory that is pinned already is returned to the owner and to an editor, without a write or an event", async () => {
    const text = "Dates in reports use the ISO format."
    const id = await stored(text, alice, { pinned: true })
    const before = await stateOf(id)
    expect(before).toMatchObject({ pinned: true, audit: ["memory.create"] })
    for (const token of [alice, carol]) expect(await ok<Memory>(await remember(text, { pinned: true }, token), 200)).toMatchObject({ id, pinned: true })
    expect(await stateOf(id)).toEqual(before)
  })

  test("an editor still cannot store a new project memory, and an agent in proposal mode still has to propose", async () => {
    const text = "Backups are tested on the first Monday."
    const id = await stored(text)
    const before = await stateOf(id)
    expect(await failureOf(await remember("A statement nobody has stored.", {}, carol))).toMatchObject(FORBIDDEN)
    await agentMode("proposal")
    expect(await failureOf(await remember(text, { pinned: true }, agent))).toMatchObject({ status: 403, code: "proposal_required" })
    expect(await stateOf(id)).toEqual(before)
  })

  test("a member limited to one directory is still refused before the memory is looked at", async () => {
    const text = "Meeting notes are sent on the same day."
    const id = await stored(text)
    const before = await stateOf(id)
    await ok(await send("POST", OPERATIONS, { operations: [{ op: "mkdir", path: "/team" }] }))
    await ok(await send("PUT", `${MEMBERS}/principal-carol`, { role: "editor", write_root: "/team" }))
    try {
      expect(await failureOf(await remember(text, { pinned: true }, carol))).toMatchObject({ status: 403, code: "outside_write_root" })
      expect(await stateOf(id)).toEqual(before)
    } finally {
      await ok(await send("PUT", `${MEMBERS}/principal-carol`, { role: "editor", write_root: null }))
    }
  })
})

describe("with other connections to the same data", () => {
  let schema: SharedSchema
  let first: ApiKeyFixture
  let second: ApiKeyFixture
  let token: string

  beforeAll(async () => {
    schema = await openSharedSchema()
    first = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir })
    second = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir, provision: false })
    token = (await first.seedKey({ principalId: "principal-alice" })).token
  }, 120_000)

  afterAll(async () => {
    await Promise.allSettled([first.close(), second.close()])
    await schema.dispose()
  })

  const post = (api: ApiKeyFixture, text: string, extra: Json = {}): Promise<Response> => Promise.resolve(api.appWithEnv(FILE_ENV).request("/v2/memories", {
    method: "POST", headers: keyHeaders(token), body: JSON.stringify(statement(text, extra)),
  }))

  test("two requests at the same time pin once and leave one memory.update", async () => {
    const text = "The status page is updated within ten minutes."
    const { id } = await ok<Memory>(await post(first, text), 201)
    // Also warms up the second API: a request waits for the Space for two seconds at most, so both have to get there soon.
    expect(await ok<Memory>(await post(second, text), 200)).toMatchObject({ id })
    const poller = await schema.open()
    const pids = [await backendPidOf(first.engine.db), await backendPidOf(second.engine.db)]
    // Both requests are under way before either may continue: they wait for the Space, which a third connection holds.
    const holder = await schema.openUnscoped()
    await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
    await holder.query("SELECT id FROM collections WHERE id = $1 FOR UPDATE", [TREE_SPACE])
    const pins = [first, second].map((api) => trackSettled(post(api, text, { pinned: true })))
    await waitUntil("both requests wait for the Space", async () => (await lockWaitingPids(poller, pids)).length === pids.length)
    await holder.exec("COMMIT")
    for (const pin of pins) expect(await ok<Memory>(await pin.promise, 200)).toMatchObject({ id, pinned: true })
    expect(await stateOf(id, first)).toMatchObject({ pinned: true, audit: ["memory.create", "memory.update"] })
  })

  test("a memory that a worker holds for a moment is pinned as soon as its row is free", async () => {
    const text = "Invoices are sent on the last working day."
    const { id } = await ok<Memory>(await post(first, text), 201)
    // The worker is played by a third connection that holds the row.
    const holder = await schema.openUnscoped()
    await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
    await holder.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [id])
    const pin = trackSettled(post(first, text, { pinned: true }))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(pin.settled()).toBe(false)
    await holder.exec("COMMIT")
    expect(await ok<Memory>(await pin.promise, 200)).toMatchObject({ id, pinned: true })
  })
})
