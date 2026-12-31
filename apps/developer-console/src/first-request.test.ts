// The wait for a first request: what each answer means, when the time is the first request's, and when it stops.
import assert from "node:assert/strict"
import { test } from "node:test"

import { ApiError, type McpConnection, type McpSettings } from "./api.ts"
import { FIRST_WITHIN_MS, lookAtKey, lookForSignIn, SLOW_AFTER_MS, SLOW_INTERVAL_MS, STOP_AFTER_MS, watchFirstRequest, type Seen, type WaitState } from "./pages/agents/first-request.ts"

/** A clock and a timer that only run when the test says so. */
function bench(looks: readonly (() => Promise<Seen>)[]) {
  let time = 0
  let next: (() => void) | undefined
  let at = 0
  const states: WaitState[] = []
  const flags = { hidden: false, cleared: false }
  const stop = watchFirstRequest({
    look: () => { const look = looks[Math.min(at, looks.length - 1)]; at += 1; assert.ok(look); return look() },
    onState: (state) => { states.push(state) }, hidden: () => flags.hidden, now: () => time,
    timers: { set: (run) => { next = run; return 1 }, clear: () => { flags.cleared = true } },
  })
  const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve() }
  return {
    states, flags, stop, settle, looked: () => at, waiting: () => next !== undefined,
    tick: async (ms = 3000) => { time += ms; const run = next; next = undefined; run?.(); await settle() },
  }
}
const nothing = async (): Promise<Seen> => undefined
const request = async (): Promise<Seen> => ({ what: { keyId: "key_1" }, at: "2026-12-23T10:44:00Z" })

test("a request seen moments after nothing was seen is the first one, and the wait ends", async () => {
  const b = bench([nothing, request])
  await b.settle()
  await b.tick()
  assert.deepEqual(b.states.map((state) => state.state), ["waiting", "seen"])
  assert.equal((b.states[1] as { first: boolean }).first, true)
  assert.equal(b.waiting(), false)
})

test("after a pause only the newest request is known, so it is not called the first", async () => {
  const b = bench([nothing, request])
  await b.settle()
  b.flags.hidden = true
  await b.tick(FIRST_WITHIN_MS)
  assert.equal(b.looked(), 1, "a tab in the background asks nothing")
  b.flags.hidden = false
  await b.tick()
  assert.equal((b.states.at(-1) as { first: boolean }).first, false)
})

test("a failed look is tried again; a refusal is not", async () => {
  const broken = async (): Promise<Seen> => { throw new ApiError(500, "internal", "x") }
  const refused = async (): Promise<Seen> => { throw new ApiError(403, "forbidden", "x") }
  const b = bench([broken, nothing, refused])
  await b.settle()
  await b.tick()
  await b.tick()
  assert.deepEqual(b.states.map((state) => state.state), ["retrying", "waiting", "never"])
  assert.equal(b.waiting(), false)
})

test("a stopped wait says nothing more", async () => {
  const b = bench([request])
  b.stop()
  await b.settle()
  assert.deepEqual(b.states, [])
  assert.equal(b.flags.cleared, true)
})

test("a sign-in counts when this person made it after the wait began", async () => {
  const connection = (id: string, change: Partial<McpConnection> = {}): McpConnection => ({ id, principal_id: "prn_me", status: "active", client: { name: "Codex" }, scopes: ["mcp:read"], read_only: true, spaces: ["col_1"], created_at: "2026-12-23T10:00:00Z", ...change }) as McpConnection
  const lists = [
    [connection("old", { last_used_at: "2026-12-23T09:00:00Z" })],
    [connection("old"), connection("other", { principal_id: "prn_dana" }), connection("gone", { status: "revoked" })],
    [connection("old"), connection("new")],
    [connection("old"), connection("new", { last_used_at: "2026-12-23T10:44:00Z" })],
  ]
  let at = 0
  const look = lookForSignIn({ mcpConnections: async () => ({ data: lists[at++] ?? [] }), mcpSettings: async () => assert.fail("a read-only grant needs no settings") }, "prn_me")
  const who = { client: "Codex", access: { spaces: ["col_1"], capabilities: ["knowledge:read"] } }
  assert.equal(await look(), undefined)
  assert.equal(await look(), undefined)
  assert.deepEqual(await look(), { what: { connectionId: "new" }, at: undefined, who })
  assert.deepEqual(await look(), { what: { connectionId: "new" }, at: "2026-12-23T10:44:00Z", who })
})

test("what a new sign-in may do follows the account's switch, and is left out when that cannot be read", async () => {
  const fresh = { id: "new", principal_id: "prn_me", status: "active", client: { name: "Cursor" }, scopes: ["mcp:read", "mcp:write"], read_only: false, spaces: "all", created_at: "" } as unknown as McpConnection
  const seen = async (mcpSettings: () => Promise<McpSettings>) => {
    let looks = 0
    const look = lookForSignIn({ mcpConnections: async () => ({ data: looks++ === 0 ? [] : [fresh] }), mcpSettings }, "prn_me")
    await look()
    return (await look())?.who
  }
  const settings = (writes: boolean) => async () => ({ mcp_writes_enabled: writes }) as McpSettings
  assert.deepEqual((await seen(settings(true)))?.access, { spaces: "all", capabilities: ["knowledge:read", "knowledge:write"] })
  assert.deepEqual((await seen(settings(false)))?.access, { spaces: "all", capabilities: ["knowledge:read"] })
  assert.deepEqual(await seen(async () => { throw new ApiError(403, "forbidden", "x") }), { client: "Cursor", access: undefined })
})

test("a key names the client only from a request over MCP that carries a name", async () => {
  const seen = async (row: Record<string, unknown>) => lookAtKey({ lastRequest: async () => ({ created_at: "2026-12-23T10:44:00Z", ...row }) } as unknown as Parameters<typeof lookAtKey>[0], "key_1")()
  assert.deepEqual((await seen({ client: "mcp", client_name: "claude-code" }))?.who, { client: "claude-code" })
  assert.equal((await seen({ client: "mcp" }))?.who, undefined)
  assert.equal((await seen({ client: "sdk", client_name: "curl" }))?.who, undefined)
})

test("the wait asks less after two minutes and stops after ten; hidden time does not count", async () => {
  let time = 0
  let asked = 0
  let hidden = false
  let next: (() => void) | undefined
  let delay = 0
  const states: WaitState[] = []
  const paces: number[] = []
  watchFirstRequest({
    look: async () => { asked += 1; return undefined }, onState: (state) => { states.push(state) },
    hidden: () => hidden, now: () => time, timers: { set: (run, ms) => { next = run; delay = ms; if (paces.at(-1) !== ms) paces.push(ms); return 1 }, clear: () => undefined },
  })
  const turn = async () => { const run = next; next = undefined; time += delay; run?.(); for (let i = 0; i < 5; i += 1) await Promise.resolve() }
  await turn()
  hidden = true
  const before = asked
  for (let i = 0; i < 400; i += 1) await turn()
  assert.equal(asked, before, "a hidden tab asks nothing")
  assert.equal(next !== undefined, true, "and still waits")
  hidden = false
  for (let i = 0; i < 400 && next !== undefined; i += 1) await turn()
  assert.deepEqual(paces, [3000, SLOW_INTERVAL_MS])
  assert.equal(states.at(-1)?.state, "paused")
  assert.ok(asked <= SLOW_AFTER_MS / 3000 + STOP_AFTER_MS / SLOW_INTERVAL_MS, `${String(asked)} requests`)
})
