// The Agents page (pages/Agents.tsx, pages/agents/): one row per agent, what each may do in words, and the changes a
// person can make with the requests they send. Sign-ins are shown by mounting the list with rows, because the local
// edition has none.
import assert from "node:assert/strict"
import { act } from "react"
import { after, before, beforeEach, test } from "node:test"

import { click, control, has, json, key as press, pause, rowNames, rowOf, startKit, text, type, until, view, type Kit, type Language } from "./pages/files/test-kit.ts"
import type { AccessKey, Principal, SpaceMember } from "./access-api.ts"
import { readAgents } from "./agents-model.ts"
import type { McpConnection, Session, Space } from "./api.ts"
import type { AgentSourcesRead } from "./pages/agents/contract.ts"

const SESSION = { account_id: "a", tenant_id: "t", principal_id: "prn_me", role: "owner", providers: [], current_terms_version: "", terms_accepted: true, created_at: "" }
const SPACES = [{ id: "s1", name: "Product", access_role: "owner" }, { id: "s2", name: "Research", access_role: "owner" }, { id: "s3", name: "Wiki", access_role: "owner" }] as unknown as readonly Space[]
const soon = new Date(Date.now() + 3 * 86_400_000).toISOString()
const key = (id: string, principal: string, extra: Partial<AccessKey> = {}): AccessKey => ({
  id, name: id, prefix: `mb_live_${id}`, capabilities: ["knowledge:read", "knowledge:write"], created_at: "2026-12-05T00:00:00Z", principal_id: principal, created_by: "prn_me", ...extra,
})
const PRINCIPALS: readonly Principal[] = [
  { id: "prn_me", kind: "human", roles: ["tenant_admin"], capabilities: ["knowledge:read", "knowledge:write", "knowledge:manage"], created_at: "2026-12-01T00:00:00Z" },
  { id: "prn_dana", kind: "human", roles: [], capabilities: ["knowledge:read", "knowledge:write"], created_at: "2026-12-01T00:00:00Z", display_name: "Dana" },
  { id: "prn_bot", kind: "agent", roles: [], capabilities: ["knowledge:read", "knowledge:write"], created_at: "2026-12-02T00:00:00Z", display_name: "Release notes" },
]
const KEYS: readonly AccessKey[] = [
  key("key_bot", "prn_bot", { name: "bot key", allowed_space_ids: ["s1", "s2"] }),
  key("key_ci", "prn_me", { name: "ci", revealable: true, expires_at: soon }),
  key("key_dana", "prn_dana", { name: "laptop", revealable: false, reveal_unavailable: "opted_out" } as Partial<AccessKey>),
  key("key_old", "prn_me", { name: "old", revoked_at: "2026-12-10T00:00:00Z" }),
]
const MEMBERS: Readonly<Record<string, readonly SpaceMember[]>> = {
  s1: [{ principal_id: "prn_me", role: "owner", write_mode: "direct" }, { principal_id: "prn_bot", role: "editor", write_mode: "proposal", write_root: "/eng" }],
  s3: [{ principal_id: "prn_me", role: "owner", write_mode: "direct" }, { principal_id: "prn_dana", role: "viewer", write_mode: "direct" }],
  s2: [{ principal_id: "prn_me", role: "owner", write_mode: "direct" }, { principal_id: "prn_bot", role: "viewer", write_mode: "proposal" }],
}
const LOG = [
  { id: "req_2", created_at: "2026-12-22T10:02:00Z", method: "POST", route: "POST /v2/entries", status: 201, duration_ms: 40 },
  { id: "req_1", created_at: "2026-12-22T10:01:00Z", method: "GET", route: "GET /v2/spaces", status: 403, duration_ms: 4, error_code: "forbidden" },
]

let kit: Kit
let Agents: unknown
before(async () => {
  kit = await startKit("agents")
  Agents = (await kit.load<{ Agents: unknown }>("/src/pages/Agents.tsx")).Agents
})
after(async () => { await kit.close() })
beforeEach(() => { view.width = 1440 })

type Routes = NonNullable<NonNullable<Parameters<Kit["engine"]>[0]>["routes"]>
function engineOf(change: Routes = {}) {
  return kit.engine({
    routes: {
      "GET /v2/spaces": () => json({ data: SPACES }), "GET /v2/api-keys": () => json({ data: KEYS }), "GET /v2/principals": () => json({ data: PRINCIPALS }),
      ...Object.fromEntries(SPACES.map((space) => [`GET /v2/spaces/${space.id}/members`, () => json({ data: MEMBERS[space.id] ?? [] })])),
      "GET /v2/request-logs": () => json({ data: LOG, retention_days: 30 }),
      ...change,
    },
  })
}
async function open(url: string, options: { readonly routes?: Routes; readonly role?: string; readonly language?: Language; readonly space?: number } = {}) {
  kit.reset(url)
  const engine = engineOf(options.routes)
  const host = await kit.mount(options.language ?? "en", Agents, { api: engine.api, session: { ...SESSION, role: options.role ?? "owner" }, space: SPACES[options.space ?? 0], spaces: "ready", features: undefined })
  await until("the list", () => host.querySelector("tr[data-row]") !== null || host.querySelector(".x-list-state") !== null && !/Loading/u.test(text(host)))
  return { host, engine }
}
const inspector = (): HTMLElement => {
  const found = document.querySelector(".x-inspector")
  assert.ok(found, "no inspector")
  return found as unknown as HTMLElement
}
const sent = (engine: { readonly requests: readonly string[] }) => engine.requests.filter((request) => !request.startsWith("GET "))
/** Answers the question on screen; it does not take a click in its first moments. */
const confirm = async (label: string) => {
  await act(async () => { await pause(500) })
  const button = [...document.querySelectorAll(".x-confirm button")].find((item) => item.textContent?.trim() === label)
  assert.ok(button, `no "${label}" in: ${text(document.querySelector(".x-confirm") ?? undefined)}`)
  await click(button)
}
const nameCell = (name: string) => text(rowOf(name).querySelector(".x-cell-name") ?? undefined)

test("one row per agent and per key, in groups, with the person, the access in words and the days left; no total and no tokens", async () => {
  const { host } = await open("/agents?scope=all")
  assert.deepEqual(rowNames(host), ["Agents", "Release notes", "API keys", "ci", "laptop"])
  assert.match(nameCell("laptop"), /laptop, Dana/u)
  assert.match(nameCell("ci"), /ci, You/u)
  assert.match(text(rowOf("Release notes")), /2 Spaces/u)
  assert.match(text(rowOf("laptop")), /Wiki/u, "a person's key without a limit reaches the Spaces of that person")
  assert.match(text(rowOf("ci")), /3 days/u)
  assert.equal(rowOf("ci").querySelector('[data-soon="true"]') !== null, true)
  assert.doesNotMatch(text(host), /Never/u, "a key without an end says nothing about one")
  assert.doesNotMatch(text(host), /tokens?\b/iu)
  assert.equal(text(host.querySelector("h1") ?? undefined), "Agents")
  assert.equal(document.querySelector(".x-inspector"), null)
})

test("the field finds a person; nothing found offers to clear; Expiring keeps what ends within a week", async () => {
  const { host } = await open("/agents?q=dana&scope=all")
  assert.deepEqual(rowNames(host), ["API keys", "laptop"])
  await type(host.querySelector("input[type=search], .x-filterbar input")!, "zzz")
  await until("no rows", () => rowNames(host).length === 0)
  await click(control("Clear filters"))
  await until("all rows", () => rowNames(host).length === 5)
  const chip = [...host.querySelectorAll(".x-filterbar button")].find((item) => /^Expiring/u.test(item.textContent ?? ""))
  assert.match(chip?.textContent ?? "", /1/u)
  await click(chip!)
  assert.deepEqual(rowNames(host), ["API keys", "ci"])
})

test("several connections of one client are one line; it opens to each, and one is revoked alone", async () => {
  const two = [key("key_work", "prn_me", { name: "Work laptop", last_used_at: "2026-12-22T10:02:00Z" }), key("key_home", "prn_me", { name: "Home laptop", last_used_at: "2026-12-20T10:02:00Z", capabilities: ["knowledge:read"] }), ...KEYS]
  const { host, engine } = await open("/agents?scope=all", { routes: {
    "GET /v2/api-keys": () => json({ data: two }), "DELETE /v2/api-keys/key_home": () => json(two[1]),
    "GET /v2/request-logs": (url) => {
      const mine = ["key_work", "key_home"].includes(url.searchParams.get("key_id") ?? "")
      return json({ data: mine ? [{ ...LOG[0], client: "mcp", client_name: "claude-code" }] : [], retention_days: 30 })
    },
  } })
  await until("the client's line", () => rowNames(host).includes("Claude Code"))
  assert.equal(rowNames(host).filter((name) => name === "Claude Code").length, 1)
  assert.equal(rowNames(host).includes("Work laptop"), false)
  assert.match(nameCell("Claude Code"), /You, 2 connections/u)
  assert.match(text(rowOf("Claude Code")), /Varies by connection/u)
  assert.equal(rowOf("Claude Code").getAttribute("aria-expanded"), "false")
  await click(rowOf("Claude Code").querySelector("a.x-row-link")!)
  assert.equal(location.pathname + location.search, "/agents?scope=all")
  assert.deepEqual(rowNames(host).slice(rowNames(host).indexOf("Claude Code")).slice(0, 3).toSorted(), ["Claude Code", "Home laptop", "Work laptop"])
  await click(rowOf("Home laptop").querySelector("input[type=checkbox]")!)
  await until("the bar", () => host.querySelector(".x-selectionbar") !== null)
  await click(control("Revoke access", host.querySelector(".x-selectionbar")!))
  await confirm("Revoke access")
  await until("the notice", () => kit.notice() !== undefined)
  assert.deepEqual(sent(engine), ["DELETE /v2/api-keys/key_home"])
})

test("ended keys are apart, by the address, and cannot be ticked", async () => {
  const { host } = await open("/agents?view=revoked&scope=all")
  assert.deepEqual(rowNames(host), ["API keys", "old"])
  assert.match(text(rowOf("old")), /Revoked/u)
  assert.equal(has("Show active"), true)
})

test("a group closes and opens from its name without leaving the page", async () => {
  const { host } = await open("/agents?scope=all")
  await click(rowOf("API keys").querySelector("a.x-row-link")!)
  assert.deepEqual(rowNames(host), ["Agents", "Release notes", "API keys"])
  assert.equal(location.pathname + location.search, "/agents?scope=all")
  await click(rowOf("API keys").querySelector("a.x-row-link")!)
  assert.equal(rowNames(host).length, 5)
})

test("the inspector: state, access, the last requests with their link, and no count on a tab", async () => {
  const { engine } = await open("/agents?open=agent:prn_bot")
  const panel = inspector()
  await until("the requests", () => /Forbidden|forbidden/u.test(text(panel)))
  assert.match(text(panel), /Active/u)
  assert.match(text(panel), /Product/u)
  assert.match(text(panel), /\/eng/u)
  assert.equal(engine.requests.some((request) => request.includes("key_id=key_bot") && request.includes("limit=5")), true)
  assert.deepEqual([...panel.querySelectorAll("[role=tab]")].map((tab) => tab.textContent?.trim()), ["Overview", "Requests", "Writes", "Credential"])
  assert.equal(has("All requests", panel), true)
  await click([...panel.querySelectorAll("[role=tab]")][2]!)
  await until("the writes", () => panel.querySelectorAll(".x-agt-request").length === 1)
  assert.deepEqual(sent(engine), [])
})

test("making an agent read-only asks, then sends the capabilities and one membership per Space", async () => {
  const { engine } = await open("/agents?open=agent:prn_bot", { routes: { "PATCH /v2/principals/prn_bot": () => json(PRINCIPALS[2]), "PUT /v2/principals/prn_bot/capabilities": () => json(PRINCIPALS[2]), "PUT /v2/spaces/s1/members/prn_bot": () => json({}), "PUT /v2/spaces/s2/members/prn_bot": () => json({}) } })
  const read = [...inspector().querySelectorAll("[role=radio], input[type=radio]")].find((item) => /^Read$/u.test((item.textContent || item.closest("label")?.textContent || "").trim()))
  assert.ok(read, text(inspector()))
  await click(read)
  assert.deepEqual(sent(engine), [])
  await confirm("Set read-only")
  await until("the requests", () => kit.notice() !== undefined)
  assert.ok(sent(engine)[0]?.includes("prn_bot"), sent(engine).join(", "))
  assert.ok(sent(engine).includes("PUT /v2/spaces/s1/members/prn_bot"))
  assert.equal(kit.notice(), "Access changed")
  assert.doesNotMatch(JSON.stringify(engine.bodies[0]?.body), /write/u, "no permission to write is left")
})

test("a change that failed is named with its Space", async () => {
  await open("/agents?open=agent:prn_bot", { routes: { "DELETE /v2/spaces/s1/members/prn_bot": 500 } })
  await click(control("Remove: Product", inspector()))
  await confirm("Remove")
  await until("the notice", () => kit.notice() !== undefined)
  assert.match(kit.notice() ?? "", /Product/u)
})

test("revoking asks with the name, then ends every key and membership of the agent", async () => {
  const { engine } = await open("/agents?open=agent:prn_bot", { routes: { "DELETE /v2/api-keys/key_bot": () => json(KEYS[0]), "DELETE /v2/spaces/s1/members/prn_bot": () => new Response(null, { status: 204 }), "DELETE /v2/spaces/s2/members/prn_bot": () => new Response(null, { status: 204 }) } })
  await until("the verbs", () => has("Revoke access", inspector()))
  await click(control("Revoke access", inspector()))
  assert.match(text(inspector()), /Release notes loses access to every Space at once\./u)
  assert.deepEqual(sent(engine), [])
  await confirm("Revoke access")
  await until("the notice", () => kit.notice() !== undefined)
  assert.deepEqual(sent(engine).toSorted(), ["DELETE /v2/api-keys/key_bot", "DELETE /v2/spaces/s1/members/prn_bot", "DELETE /v2/spaces/s2/members/prn_bot"])
  assert.equal(kit.notice(), "Access revoked")
})

test("ticked rows are revoked together after one question; what failed is counted", async () => {
  const { host, engine } = await open("/agents?scope=all", { routes: { "DELETE /v2/api-keys/key_ci": () => json(KEYS[1]), "DELETE /v2/api-keys/key_dana": 500 } })
  for (const name of ["ci", "laptop"]) await click(rowOf(name).querySelector("input[type=checkbox]")!)
  await until("the bar", () => host.querySelector(".x-selectionbar") !== null)
  await click(control("Revoke access", host.querySelector(".x-selectionbar")!))
  assert.deepEqual(sent(engine), [])
  await confirm("Revoke access")
  await until("the notice", () => kit.notice() !== undefined)
  assert.deepEqual(sent(engine), ["DELETE /v2/api-keys/key_ci", "DELETE /v2/api-keys/key_dana"])
  assert.match(kit.notice() ?? "", /^1 of 2 revoked/u)
})

test("a role is changed from the Space's line, keeping how its writes are handled", async () => {
  const { engine } = await open("/agents?open=agent:prn_bot", { routes: { "PUT /v2/spaces/s2/members/prn_bot": () => json({}) } })
  const select = inspector().querySelector<HTMLSelectElement>('select[aria-label*="Research"]')!
  await act(async () => { select.value = "editor"; select.dispatchEvent(new Event("change", { bubbles: true })) })
  await until("the notice", () => kit.notice() !== undefined)
  assert.deepEqual(engine.bodies.find((item) => item.route.startsWith("PUT"))?.body, { role: "editor", write_mode: "proposal" })
})

test("folders: a write folder outside the read folder is refused here; both are sent", async () => {
  const { engine } = await open("/agents?open=agent:prn_bot", { routes: { "PUT /v2/spaces/s1/members/prn_bot": () => json({}), "PATCH /v2/spaces/s1/members/prn_bot": () => json({}) } })
  await click(inspector().querySelector('button[aria-expanded="false"][aria-label*="Product"]')!)
  const [reads, writes] = [...inspector().querySelectorAll(".x-agt-form input")] as unknown as HTMLInputElement[]
  assert.equal(writes?.value, "/eng")
  await type(reads!, "/other")
  assert.equal((control("Save access", inspector()) as HTMLButtonElement).disabled, true)
  await type(reads!, "/eng")
  await act(async () => { inspector().querySelector("form.x-agt-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
  await until("the notice", () => kit.notice() !== undefined)
  assert.deepEqual(engine.bodies.at(-1)?.body, { role: "editor", write_mode: "proposal", read_root: "/eng", write_root: "/eng" })
})

test("a Space is added, and an agent is renamed", async () => {
  const { engine } = await open("/agents?open=agent:prn_bot", { routes: { "PUT /v2/spaces/s3/members/prn_bot": () => json({}), "PATCH /v2/principals/prn_bot": () => json(PRINCIPALS[2]) } })
  const select = inspector().querySelector<HTMLSelectElement>(".x-agt-add select")!
  await act(async () => { select.value = "s3"; select.dispatchEvent(new Event("change", { bubbles: true })) })
  await click(inspector().querySelector(".x-agt-add button")!)
  await until("the Space", () => sent(engine).includes("PUT /v2/spaces/s3/members/prn_bot"))
  await click([...inspector().querySelectorAll("[role=tab]")][3]!)
  await until("the name", () => inspector().querySelector("form.x-agt-form input") !== null)
  await type(inspector().querySelector("form.x-agt-form input")!, "Notes")
  await act(async () => { inspector().querySelector("form.x-agt-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
  await until("the rename", () => engine.bodies.some((item) => item.route === "PATCH /v2/principals/prn_bot"))
  assert.deepEqual(engine.bodies.at(-1)?.body, { display_name: "Notes" })
})

test("Requests: older ones are loaded on demand; a log that fails says so and is tried again", async () => {
  let fail = true
  await open("/agents?open=agent:prn_bot&tab=requests", { routes: { "GET /v2/request-logs": (url) => {
    if (fail) return json({ error: { code: "internal_error", message: "boom" } }, 500)
    return url.searchParams.get("cursor") === null ? json({ data: [LOG[0]], next_cursor: "c2", retention_days: 30 }) : json({ data: [LOG[1]], retention_days: 30 })
  } } })
  await until("the failure", () => inspector().querySelector('[role="alert"]') !== null)
  assert.doesNotMatch(text(inspector()), /No requests in the log/u)
  fail = false
  await click(control("Retry", inspector()))
  await until("one", () => inspector().querySelectorAll(".x-agt-request").length === 1)
  assert.match(text(inspector()), /1 loaded/u)
  await click(control("Load more", inspector()))
  await until("two", () => inspector().querySelectorAll(".x-agt-request").length === 2)
  assert.equal(has("Load more", inspector()), false)
})

test("an Admin's list waits for the team, and offers nothing on the Owner's key", async () => {
  const { engine } = await open("/agents?open=key:key_dana&tab=credential", { role: "admin", routes: { "GET /v2/team/members": () => json({ data: [{ principal_id: "prn_dana", label: "Dana", role: "owner" }, { principal_id: "prn_me", label: "Me", role: "admin" }] }) } })
  await until("the key", () => /mb_live_key_dana/u.test(text(inspector())))
  assert.equal(engine.requests.some((request) => request.startsWith("GET /v2/team/members")), true)
  assert.equal(has("Rotate", inspector()), false)
})

test("on a phone the rows keep name, access and end; a row is a link to its record", async () => {
  view.width = 390
  const { host } = await open("/agents?scope=all")
  assert.deepEqual(rowNames(host), ["Agents", "Release notes", "API keys", "ci", "laptop"])
  assert.match(text(rowOf("ci")), /days/u)
  assert.equal(rowOf("ci").querySelector("a.x-row-link")?.getAttribute("href")?.includes("open=key"), true)
})

test("no letter key rotates, shows or revokes", async () => {
  const { host, engine } = await open("/agents?open=key:key_ci&tab=credential")
  await until("the tab", () => has("Rotate", inspector()))
  for (const letter of "abdefghijklmnopqrstuvwxyz".split("")) {
    await press(rowOf("ci", host), letter)
    await press(inspector(), letter)
  }
  assert.deepEqual(sent(engine), [])
  assert.equal(document.querySelector(".x-confirm"), null)
})

test("rotate asks, shows the new secret once, and goes on with the new key", async () => {
  let keys = KEYS
  const { engine } = await open("/agents?open=key:key_ci&tab=credential&do=rotate", {
    routes: {
      "GET /v2/api-keys": () => json({ data: keys }),
      "POST /v2/api-keys/key_ci/rotate": () => {
        keys = [...KEYS.filter((item) => item.id !== "key_ci"), key("key_ci2", "prn_me", { name: "ci" })]
        return json({ ...key("key_ci2", "prn_me", { name: "ci" }), token: "mb_test_new_secret" })
      },
    },
  })
  await until("the question", () => /The current key stops working at once\./u.test(text(inspector())))
  assert.deepEqual(sent(engine), [])
  await confirm("Rotate")
  await until("the masked replacement", () => has("Show key", inspector()))
  assert.equal(inspector().innerHTML.includes("mb_test_new_secret"), false)
  await click(control("Show key", inspector()))
  assert.ok(text(inspector()).includes("mb_test_new_secret"))
  assert.equal(location.search.includes("do="), false)
  assert.equal(location.search.includes("secret"), false)
  await click(control("Done", inspector()))
  await until("the new key", () => location.search.includes("key_ci2") && document.querySelector(".x-inspector") !== null && /mb_live_key_ci2/u.test(text(inspector())))
  assert.equal(text(document.body).includes("mb_test_new_secret"), false)
})

test("an agent's new key has its own dates: the strip shows those of the agent and of its ended keys", async () => {
  const keys = [
    key("key_new", "prn_bot", { name: "bot key 2", allowed_space_ids: ["s1", "s2"] }),
    key("key_bot", "prn_bot", { name: "bot key", last_used_at: "2026-12-20T00:00:00Z", revoked_at: "2026-12-21T00:00:00Z" }),
  ]
  await open("/agents?open=agent:prn_bot&tab=credential", { routes: { "GET /v2/api-keys": () => json({ data: keys }) } })
  await until("the key", () => /mb_live_key_new/u.test(text(inspector())))
  const facts = text(inspector().querySelector('section[aria-label="bot key 2"]') ?? undefined)
  assert.match(facts, /Created/u)
  assert.match(facts, /Not used yet/u)
})

test("Show key only for a key that can be shown; an address opens the question, not the secret; the end is text", async () => {
  const { engine } = await open("/agents?open=key:key_ci&tab=credential&do=show", { routes: { "POST /v2/api-keys/key_ci/reveal": () => json({ ...KEYS[1], token: "mb_test_shown" }) } })
  await until("the question", () => document.querySelector(".x-inspector .x-confirm") !== null)
  assert.deepEqual(sent(engine), [])
  await confirm("Show key")
  await until("the secret", () => text(inspector()).includes("mb_test_shown"))
  assert.equal(inspector().querySelector("input[type=date], select"), null)
  await open("/agents?open=key:key_dana&tab=credential")
  await until("the tab", () => has("Rotate", inspector()))
  assert.equal(has("Show key", inspector()), false)
  assert.doesNotMatch(text(inspector()), /undefined|keys\.reveal/u)
})

test("a key that may not be shown now: the refusal is said in words, and no secret is on the page", async () => {
  const refuse = (status: number, code: string) => ({ routes: { "POST /v2/api-keys/key_ci/reveal": () => json({ error: { code, message: code } }, status) } })
  await open("/agents?open=key:key_ci&tab=credential&do=show", refuse(429, "key_reveal_limit_reached"))
  await until("the question", () => document.querySelector(".x-inspector .x-confirm") !== null)
  await confirm("Show key")
  await until("the reason", () => /Keys were shown too often in the last hour\. Try again later\./u.test(text(document.body)))
  await open("/agents?open=key:key_ci&tab=credential&do=show", { ...refuse(403, "recent_sign_in_required"), language: "zh" })
  await until("the question", () => document.querySelector(".x-inspector .x-confirm") !== null)
  await confirm("显示 Key")
  await until("the reason", () => /请重新登录，并在 15 分钟内重试此操作。/u.test(text(document.body)))
})

test("a part that was not read is named with Retry, and an empty rest is not called empty", async () => {
  const { host } = await open("/agents?scope=all", { routes: { "GET /v2/api-keys": 500 } })
  await until("the notice", () => host.querySelector(".x-agt-unread, [role=alert]") !== null)
  assert.equal(has("Retry"), true)
  assert.doesNotMatch(text(host), /No agents or keys yet/u)
  const members = await open("/agents?scope=all", { routes: { "GET /v2/spaces/s2/members": 500 } })
  assert.match(text(members.host.querySelector(".x-agt-unread") ?? undefined), /Research/u)
})

test("nothing at all is said as such, and only when everything was read", async () => {
  const { host } = await open("/agents?scope=all", { routes: { "GET /v2/api-keys": () => json({ data: [] }), "GET /v2/principals": () => json({ data: [PRINCIPALS[0]] }) } })
  assert.match(text(host), /No agents or keys yet\./u)
  assert.equal(host.querySelector(".x-agt-unread"), null)
})

test("a member: no key is asked for, no New API key, no log", async () => {
  const { host, engine } = await open("/agents?scope=all", { role: "member" })
  assert.equal(has("New API key"), false)
  assert.equal(has("Connect agent"), true)
  assert.equal(engine.requests.some((request) => /api-keys|request-logs|principals|oauth/u.test(request)), false)
  assert.doesNotMatch(text(host), /No agents or keys yet/u)
})

test("an address of a record that is not there says so", async () => {
  await open("/agents?open=key:gone")
  assert.match(text(inspector()), /not in the list|not found|No longer/iu)
})

// ---- Sign-ins: the list and the inspector with rows ----

const connection = (change: Partial<McpConnection> = {}): McpConnection => ({
  id: "con_1", client: { name: "Claude Code", client_id: "cli_1", verified: true }, principal_id: "prn_dana", key_id: "key_con", scopes: ["mcp:read", "mcp:write"], toolset: "default",
  read_only: false, spaces: ["s1"], status: "active", created_at: "2026-12-06T00:00:00Z", ...change,
} as unknown as McpConnection)

async function signIns(role: string, connections: readonly McpConnection[], url: string, routes: Routes = {}) {
  const { rowsOf } = await kit.load<typeof import("./pages/agents/sources.ts")>("/src/pages/agents/sources.ts")
  const { withRights } = await kit.load<typeof import("./pages/agents/agents-view.ts")>("/src/pages/agents/agents-view.ts")
  const { AgentInspector } = await kit.load<{ AgentInspector: unknown }>("/src/pages/agents/AgentInspector.tsx")
  const session = { ...SESSION, role } as unknown as Session
  const whole = <T>(items: readonly T[]) => Promise.resolve({ items, truncated: false })
  const read = role === "member" ? undefined : await readAgents({
    principals: () => whole(PRINCIPALS), keys: () => whole(KEYS), members: (space: string) => whole(MEMBERS[space] ?? []),
    lastRequest: () => Promise.resolve(undefined), lastAgentRequest: () => Promise.resolve(undefined),
  }, SPACES, { isRefused: () => false })
  const rows = withRights(rowsOf({ session, spaces: SPACES, read, connections, found: [], settings: { mcp_writes_enabled: true } } as unknown as Parameters<typeof rowsOf>[0]), session)
  const row = rows.find((item) => item.kind === "signin")
  assert.ok(row)
  kit.reset(url)
  const engine = engineOf(routes)
  let changed = 0
  const sources = { rows, spaces: SPACES, read, signIn: "read", complete: true, settings: { mcp_writes_enabled: true } } as unknown as AgentSourcesRead
  const tab = new URLSearchParams(url.split("?")[1]).get("tab") ?? "overview"
  const host = await kit.mount("en", AgentInspector, { api: engine.api, session, space: SPACES[0], spaces: "ready", features: undefined, row, read: sources, tab, onChanged: () => { changed += 1 } })
  await act(async () => { await pause(30) })
  return { host, engine, changed: () => changed }
}

test("another person's sign-in: who, its Space as granted, and a switch that asks because it reaches all their connections", async () => {
  const { host, engine, changed } = await signIns("owner", [connection()], "/agents?open=agent:con_1", { "PATCH /v2/oauth/connections/con_1": () => json(connection({ read_only: true })), "POST *": () => json({}), "PUT *": () => json({}), "PATCH *": () => json({}) })
  assert.match(text(host), /Dana, sign-in/u)
  assert.match(text(host), /This connection may/u)
  assert.match(text(host), /Product ?granted at sign-in/u)
  const read = [...host.querySelectorAll("[role=radio], input[type=radio]")].find((item) => /^Read$/u.test((item.textContent || item.closest("label")?.textContent || "").trim()))
  await click(read!)
  assert.deepEqual(sent(engine), [])
  assert.match(text(host.querySelector(".x-confirm") ?? undefined), /Dana/u)
  await confirm("Set read-only")
  await until("the change", () => changed() === 1)
  assert.equal(sent(engine).length, 1)
})

test("a sign-in shows no end and no key prefix; a member's inspector sends no log request", async () => {
  const tab = await signIns("owner", [connection()], "/agents?open=agent:con_1&tab=credential")
  assert.match(text(tab.host), /cli_1/u)
  assert.equal(has("Rotate", tab.host), false)
  const mine = await signIns("member", [connection({ principal_id: "prn_me" })], "/agents?open=agent:con_1")
  assert.deepEqual(mine.engine.requests.filter((request) => request.includes("request-logs")), [])
  assert.equal(has("All requests", mine.host), false)
  assert.equal(has("Open in Activity", mine.host), false)
})

test("the account's write switch asks before it changes every connection", async () => {
  const { host, engine, changed } = await signIns("owner", [connection()], "/agents?open=agent:con_1&tab=credential", { "PATCH *": () => json({ mcp_writes_enabled: false }), "PUT *": () => json({ mcp_writes_enabled: false }) })
  const off = [...host.querySelectorAll("[role=radio], input[type=radio]")][0]
  await click(off!)
  assert.deepEqual(sent(engine), [])
  await act(async () => { await pause(500) })
  await click(host.querySelector(".x-confirm button")!)
  await until("the change", () => changed() === 1)
  assert.deepEqual(engine.bodies.at(-1)?.body, { mcp_writes_enabled: false })
})

test("Chinese and Spanish draw every state without a key of the table or a brace", async () => {
  for (const language of ["zh", "es"] as const) {
    for (const url of ["/agents", "/agents?view=revoked", "/agents?open=agent:prn_bot", "/agents?open=agent:prn_bot&tab=credential", "/agents?open=key:key_ci&tab=writes", "/agents?open=key:gone"]) {
      const { host } = await open(url, { language })
      await act(async () => { await pause(30) })
      assert.doesNotMatch(text(host), /[{}]|agentKeys\.|undefined/u, `${language} ${url}`)
    }
  }
})

const NEW_TOKEN = "mb_live_brandnew_0123456789"
/** An engine that makes a key, and a clipboard that keeps what was copied (or refuses). */
const making = (extra: Record<string, unknown> = {}): Routes => ({ "POST /v2/api-keys": () => json({ ...key("key_new", "prn_me", { name: "fresh" }), token: NEW_TOKEN, ...extra }, 201) })
const clipboard = (works = true) => {
  const copied: string[] = []
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { if (!works) throw new Error("denied"); copied.push(value) } } })
  return copied
}
const question = () => document.querySelector('[data-testid="leave-question"]')
/** Opens the page and makes a key in one of the two panels. */
async function made(panel: "new" | "connect", extra: Record<string, unknown> = {}) {
  const create = "Create key"
  const opened = await open(panel === "new" ? "/agents?new=key" : "/agents?connect=code", { routes: making(extra) })
  await until("the panel", () => document.querySelector(".x-inspector") !== null && has(create, inspector()))
  if (panel === "new") await type(inspector().querySelector("input[maxlength]")!, "fresh")
  await click(control(create, inspector()))
  await until("the masked key", () => has("Show key", inspector()))
  assert.equal(inspector().innerHTML.includes(NEW_TOKEN), false)
  await click(control("Show key", inspector()))
  assert.equal(text(inspector()).includes(NEW_TOKEN), true)
  return opened
}

for (const panel of ["new", "connect"] as const) {
  test(`a new key that was not copied is asked about before the panel is left (${panel})`, async () => {
    clipboard(false)
    const { host } = await made(panel)
    const stays = async (how: string, leave: () => Promise<unknown>) => {
      await leave()
      await until(`the question after ${how}`, () => question() !== null)
      assert.match(text(inspector()), /If you leave now, the key is no longer shown\./u)
      assert.equal(text(inspector()).includes(NEW_TOKEN), true)
      await click(control("Keep editing", inspector()))
      assert.equal(question(), null)
    }
    await stays("a row", () => click(rowOf("ci", host).querySelector("a.x-row-link")!))
    if (panel === "new") await stays("C", () => press(document.body, "c"))
    else {
      // C opens the panel that is open already: nothing is left, so nothing is asked.
      await press(document.body, "c")
      assert.equal(question() === null && text(inspector()).includes(NEW_TOKEN), true)
    }
    await stays("Escape", () => press(inspector(), "Escape"))
    const closing = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(closing as never)
    assert.equal(closing.defaultPrevented, true, "closing the tab asks too")
    await press(inspector(), "Escape")
    await click(control("Discard", inspector()))
    await until("the panel is gone", () => !text(document.body).includes(NEW_TOKEN))
  })

  test(`a copied key, a key that can be shown again, and Done ask nothing (${panel})`, async () => {
    const copied = clipboard()
    const { host } = await made(panel)
    assert.deepEqual(copied, [], "issuing and showing the key leave the clipboard alone")
    await click(control("Copy: API key", inspector()))
    assert.deepEqual(copied, [NEW_TOKEN])
    await click(rowOf("ci", host).querySelector("a.x-row-link")!)
    await until("the row", () => /Not used yet/u.test(text(document.querySelector(".x-inspector") ?? undefined)))
    assert.equal(question(), null)

    clipboard(false)
    await made(panel)
    await click(control("Done", inspector()))
    await until("closed", () => !text(document.body).includes(NEW_TOKEN))
    assert.equal(question(), null)

    const again = await made(panel, { revealable: true })
    assert.doesNotMatch(text(inspector()), /Save this key before closing\./u)
    await click(rowOf("ci", again.host).querySelector("a.x-row-link")!)
    await until("the row", () => /Not used yet/u.test(text(document.querySelector(".x-inspector") ?? undefined)))
    assert.equal(question(), null)
  })
}

test("leaving while a key is being rotated is asked about, and so is leaving its new secret", async () => {
  let answer: (() => void) | undefined
  const { host } = await open("/agents?scope=all&open=key:key_ci&tab=credential&do=rotate", {
    routes: { "POST /v2/api-keys/key_ci/rotate": () => new Promise<Response>((resolve) => { answer = () => { resolve(json({ ...key("key_ci2", "prn_me", { name: "ci" }), token: "mb_test_new_secret" })) } }) as unknown as Response },
  })
  await until("the question", () => /The current key stops working at once\./u.test(text(inspector())))
  await confirm("Rotate")
  await until("the request", () => answer !== undefined)
  const leave = () => click(rowOf("laptop", host).querySelector("a.x-row-link")!)
  await leave()
  await until("the question", () => question() !== null)
  await click(control("Keep editing", inspector()))
  await act(async () => { answer?.() })
  await until("the masked replacement", () => has("Show key", inspector()))
  assert.equal(inspector().innerHTML.includes("mb_test_new_secret"), false)
  await click(control("Show key", inspector()))
  assert.ok(text(inspector()).includes("mb_test_new_secret"))
  await leave()
  await until("the question again", () => question() !== null)
  const closing = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(closing as never)
  assert.equal(closing.defaultPrevented, true)
  await click(control("Keep editing", inspector()))
  assert.equal(text(inspector()).includes("mb_test_new_secret"), true)
})

test("an agent with eleven keys reads the log of ten and says so", async () => {
  const many = Array.from({ length: 11 }, (_, index) => key(`key_${String(index)}`, "prn_bot", { name: `k${String(index)}` }))
  const { engine } = await open("/agents?open=agent:prn_bot&tab=requests", { routes: { "GET /v2/api-keys": () => json({ data: many }), "GET /v2/request-logs": (url) => json({ data: LOG.map((item) => ({ ...item, id: `${item.id}_${url.searchParams.get("key_id") ?? ""}` })), retention_days: 30 }) } })
  await until("the rows", () => inspector().querySelector(".x-agt-request") !== null)
  const asked = new Set(engine.requests.filter((request) => request.startsWith("GET /v2/request-logs?")).map((request) => new URLSearchParams(request.split("?")[1])).filter((query) => query.get("limit") !== "1").map((query) => query.get("key_id")))
  assert.equal(asked.size, 10)
  assert.match(text(inspector()), /\b10 newest keys\b/u)
})

test("a key pasted into the filter is not written into the address", async () => {
  const { host } = await open("/agents?scope=all")
  await type(host.querySelector("input[type=search], .x-filterbar input")!, "mb_live_a1b2c3d4e5f6")
  await until("the address", () => location.search.includes("mb_live_a1b2"))
  assert.equal(location.href.includes("c3d4"), false)
})

test("what an agent may do with others' files: the choice that stands is the one the engine holds", async () => {
  const { host: _ } = await open("/agents?open=agent:prn_bot&tab=access")
  const stands = (option: string) => inspector().querySelector(`[data-option="${option}"]`)?.getAttribute("aria-checked")
  await until("the choice", () => stands("review") === "true")
  assert.equal(stands("direct"), "false")
  await open("/agents?open=agent:prn_bot&tab=access", { routes: { "GET /v2/spaces/s1/members": () => json({ data: [{ ...MEMBERS["s1"]![1], write_mode: "direct" }] }), "GET /v2/spaces/s2/members": () => json({ data: [{ principal_id: "prn_bot", role: "editor", write_mode: "direct" }] }) } })
  await until("the other choice", () => stands("direct") === "true")
  assert.equal(stands("review"), "false")
})

// ---- The Space in view ----

const scopeOf = (host: HTMLElement) => [...host.querySelectorAll('[aria-label="Spaces shown"] [role=radio]')].map((item) => `${item.textContent ?? ""} ${item.getAttribute("aria-checked") ?? ""}`)

test("the list is of the Space in view, with what each may do there; its counts are of the same rows", async () => {
  const first = await open("/agents?space=s1")
  assert.deepEqual(rowNames(first.host), ["Agents", "Release notes", "API keys", "ci"], "Dana is no member of Product")
  assert.match(text(rowOf("Release notes")), /Reads all files, writes only \/eng after review/u)
  assert.doesNotMatch(text(rowOf("Release notes")), /Product/u, "the page has named the Space")
  assert.match(text(rowOf("Release notes")), /reaches 2 Spaces/u, "it reaches another one too")
  assert.deepEqual(scopeOf(first.host), ["Product true", "All Spaces false"])
  assert.match(text(first.host.querySelector(".x-filterbar") ?? undefined), /Expiring 1/u)
  const second = await open("/agents?space=s2", { space: 1 })
  assert.deepEqual(rowNames(second.host), ["Agents", "Release notes", "API keys", "ci"])
  assert.match(text(rowOf("Release notes")), /Read-only/u, "a viewer there")
  const third = await open("/agents?space=s3", { space: 2 })
  assert.deepEqual(rowNames(third.host), ["API keys", "ci", "laptop"])
  assert.match(text(rowOf("laptop")), /Read-only/u, "its key writes, Dana may only read Wiki")
})

const LIMITED = [...KEYS, key("key_docs", "prn_me", { name: "only docs", allowed_space_ids: ["s1"] })]

test("a key for every Space does not look like one for this Space: in words, on a phone and beside the lanes", async () => {
  const routes: Routes = { ...LANE_ROUTES, "GET /v2/api-keys": () => json({ data: LIMITED }) }
  for (const width of [1440, 390]) {
    view.width = width
    await open("/agents?space=s1", { routes })
    assert.match(text(rowOf("ci")), /Read and write, reaches all Spaces/u)
    assert.match(text(rowOf("only docs")), /Read and write/u)
    assert.doesNotMatch(text(rowOf("only docs")), /reaches/u)
  }
  view.width = 1440
  await withRoom(1200, async () => {
    const { host } = await open("/agents?space=s1", { routes })
    await until("the lanes", () => laneOf("ci", "eng") !== null)
    assert.match(text(rowOf("ci")), /Reaches all Spaces/u)
    assert.match(text(rowOf("Release notes")), /Changed plan\.md, reaches 2 Spaces/u)
    assert.doesNotMatch(text(rowOf("only docs")), /reaches/iu)
    assert.ok(host.querySelector(".x-agt-lane"))
  })
})

test("revoking several from a Space's list says that they lose every Space", async () => {
  const { host } = await open("/agents?space=s1", { routes: { "GET /v2/api-keys": () => json({ data: LIMITED }) } })
  for (const name of ["ci", "only docs"]) await click(rowOf(name).querySelector("input[type=checkbox]")!)
  await until("the bar", () => host.querySelector(".x-selectionbar") !== null)
  await click(control("Revoke access", host.querySelector(".x-selectionbar")!))
  assert.match(text(host.querySelector(".x-confirm") ?? undefined), /2 agents or keys lose access to every Space at once\./u)
})

test("every Space is a choice of the page and of the address; the access then names the Spaces", async () => {
  const { host } = await open("/agents?space=s1")
  await click(control("All Spaces"))
  assert.equal(location.search, "?space=s1&scope=all")
  assert.deepEqual(rowNames(host), ["Agents", "Release notes", "API keys", "ci", "laptop"])
  assert.match(text(rowOf("Release notes")), /2 Spaces/u)
  await click(control("Product"))
  assert.equal(location.search, "?space=s1")
  assert.equal(rowNames(host).includes("laptop"), false)
})

test("a Space that nothing reaches says how many the account has; one step shows them, those without a Space among them", async () => {
  const only = [key("key_dana", "prn_dana", { name: "laptop", allowed_space_ids: ["s3"] }), key("key_lost", "prn_gone", { name: "lost" }), key("key_end", "prn_dana", { name: "ended", allowed_space_ids: ["s3"], revoked_at: "2026-12-10T00:00:00Z" })]
  const { host } = await open("/agents?space=s1", { routes: { "GET /v2/api-keys": () => json({ data: only }), "GET /v2/principals": () => json({ data: PRINCIPALS.slice(0, 2) }) } })
  assert.match(text(host.querySelector(".x-list-state") ?? undefined), /No agent or key reaches Product\. The account has 2\./u)
  assert.equal(has("Revoked or expired"), false, "what ended never reached this Space")
  await click(control("See all Spaces"))
  assert.deepEqual(rowNames(host).toSorted(), ["API keys", "laptop", "lost"])
  assert.match(text(host.querySelector(".x-filterbar-right") ?? undefined), /Revoked or expired 1/u)
})

test("what a filter does not find here but in another Space is one step away", async () => {
  const { host } = await open("/agents?space=s1&q=dana")
  assert.match(text(host.querySelector(".x-list-state") ?? undefined), /No agent or key matches\./u)
  await click(control("See all Spaces"))
  assert.deepEqual(rowNames(host), ["API keys", "laptop"])
  await open("/agents?space=s1&q=zzz")
  assert.equal(has("See all Spaces"), false)
})

test("the address of a record outside the Space in view opens it, says so, and names the Spaces it reaches", async () => {
  const { host } = await open("/agents?space=s1&open=key:key_dana")
  assert.equal(rowNames(host).includes("laptop"), false)
  assert.match(text(inspector()), /laptop/u)
  assert.match(text(inspector()), /Does not reach Product\./u)
  assert.match(text(inspector()), /Wiki/u)
  await open("/agents?space=s1&open=agent:prn_bot")
  assert.doesNotMatch(text(inspector()), /Does not reach/u)
})

test("a new key starts on the Space in view", async () => {
  await open("/agents?space=s2&new=key", { space: 1 })
  const chosen = () => [...document.querySelectorAll(".x-split input[type=checkbox], .x-split input[type=radio], .x-split [aria-checked=true]")]
    .filter((item) => item.getAttribute("aria-checked") === "true" || (item as unknown as HTMLInputElement).checked).map((item) => text((item.closest("label") ?? item) as unknown as HTMLElement))
  await until("the Space", () => chosen().some((label) => /Research/u.test(label)))
  assert.equal(chosen().some((label) => /Product/u.test(label)), false)
})

test("an account with one Space that everything reaches has no switch", async () => {
  const { host } = await open("/agents?space=s1", { routes: { "GET /v2/spaces": () => json({ data: SPACES.slice(0, 1) }), "GET /v2/api-keys": () => json({ data: [KEYS[1]] }), "GET /v2/principals": () => json({ data: PRINCIPALS.slice(0, 1) }) } })
  assert.deepEqual(rowNames(host), ["API keys", "ci"])
  assert.deepEqual(scopeOf(host), [])
})

// ---- Lanes ----

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const wrote = (principal: string, entry: string, path: string, minutes: number) => ({ principal_id: principal, last_changed_at: ago(minutes), change_count: 1, files: [{ entry_id: entry, path, op: "update", changed_at: ago(minutes), change_count: 1 }] })
const LANE_ROUTES: Routes = {
  "GET /v2/principals": () => json({ data: [...PRINCIPALS, { ...PRINCIPALS[2], id: "prn_two", display_name: "Contracts" }] }),
  "GET /v2/api-keys": () => json({ data: [...KEYS, key("key_two", "prn_two", { allowed_space_ids: ["s1"] })] }),
  "GET /v2/spaces/s1/members": () => json({ data: [...(MEMBERS["s1"] ?? []), { principal_id: "prn_two", role: "editor", write_mode: "direct" }] }),
  "GET /v2/spaces/s1/tree": () => json({ data: ["archive", "eng", "legal", "product", "support", "zoo"].map((name) => ({ path: `/${name}`, name, kind: "dir", updated_at: ago(9) })) }),
  "GET /v2/spaces/s1/activity": () => json({ since: ago(9000), truncated: false, data: [wrote("prn_bot", "e1", "/eng/plan.md", 5), wrote("prn_two", "e1", "/eng/plan.md", 7)] }),
}
/** The list as wide as `width`; happy-dom gives nothing a layout. */
async function withRoom(width: number, run: () => Promise<void>): Promise<void> {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { get: () => width, configurable: true })
  try { await run() } finally { Reflect.deleteProperty(HTMLElement.prototype, "clientWidth") }
}
const heads = (host: HTMLElement) => [...host.querySelectorAll("thead th")].map((head) => text(head as HTMLElement))
const laneOf = (name: string, lane: string) => rowOf(name).querySelector<HTMLElement>(`[data-lane="${lane}"]`)

test("with room, a lane per folder says what each agent may do, where it wrote last, and which two met on a file", async () => {
  await withRoom(1200, async () => {
    const { host } = await open("/agents", { routes: LANE_ROUTES })
    await until("the lanes", () => laneOf("Release notes", "eng") !== null)
    const names = heads(host)
    assert.deepEqual(names.filter((name) => ["archive", "eng", "legal", "product", "2 others", "Last action", "Access"].includes(name)), ["archive", "eng", "legal", "product", "2 others", "Last action"])
    assert.equal(laneOf("Release notes", "eng")?.dataset["level"], "review")
    assert.equal(laneOf("Release notes", "legal")?.dataset["level"], "read", "it writes in /eng only")
    assert.equal(laneOf("Contracts", "legal")?.dataset["level"], "write")
    assert.match(text(laneOf("Release notes", "eng") ?? undefined), /Changed the same file as Contracts/u)
    assert.deepEqual([laneOf("Release notes", "eng")?.dataset["join"], laneOf("Contracts", "eng")?.dataset["join"]].toSorted(), ["end", "start"])
    assert.equal(host.querySelectorAll(".x-agt-at").length, 2)
    assert.match(text(rowOf("Release notes")), /Changed plan\.md/u)
    assert.equal(rowNames(host).includes("laptop"), false, "a key that does not reach this Space is not in its list")
  })
})

test("a change of the feed moves the figure of its agent and no row; without room the access is said in words", async () => {
  await withRoom(1200, async () => {
    const live = await kit.load<typeof import("./live.ts")>("/src/live.ts")
    const { host, engine } = await open("/agents", { routes: { ...LANE_ROUTES, "GET /v2/spaces/s1/changes": (url) => (url.searchParams.get("cursor") === null ? json({ data: [], cursor: "c1", has_more: false })
      : url.searchParams.get("cursor") === "c1" ? json({ data: [{ seq: 1, op: "create", entry_id: "e5", path: "/legal/nda.md", actor_principal_id: "prn_two", created_at: ago(0) }], cursor: "c2", has_more: false }) : json({ data: [], cursor: "c2", has_more: false })) } })
    await until("the lanes", () => laneOf("Contracts", "eng")?.querySelector(".x-agt-at") != null)
    const before = rowNames(host)
    const stop = live.connect(engine.api, "a", "s1")
    try {
      await until("the figure in its new lane", () => laneOf("Contracts", "legal")?.querySelector(".x-agt-at") != null)
      assert.equal(laneOf("Contracts", "eng")?.querySelector(".x-agt-at"), null)
      assert.match(text(rowOf("Contracts")), /Added nda\.md/u)
      assert.equal(host.querySelector("[data-join]"), null, "their last changes are to two files now")
      assert.deepEqual(rowNames(host), before)
      await click(control("Pause"))
      assert.equal(control("Resume").getAttribute("aria-pressed"), "true")
    } finally { stop(); live.resetLive() }
  })
  const { host, engine } = await open("/agents", { routes: LANE_ROUTES })
  assert.ok(heads(host).includes("Access"))
  assert.equal(host.querySelector("[data-lane]"), null)
  assert.equal(engine.requests.some((request) => request.includes("/activity") || request.includes("/tree")), false, "nothing is read for lanes that are not drawn")
})

test("a console that may not read who changed what draws the access alone; a Space without folders has no lanes", async () => {
  await withRoom(1200, async () => {
    const { host } = await open("/agents", { routes: { ...LANE_ROUTES, "GET /v2/spaces/s1/activity": { status: 403, code: "api_key_required" }, "GET /v2/request-logs": 500 } })
    await until("the lanes", () => laneOf("Release notes", "eng") !== null)
    assert.equal(host.querySelector(".x-agt-at"), null)
    assert.equal(has("Pause"), false, "nothing moves, so nothing is paused")
  })
  await withRoom(1200, async () => {
    const { host } = await open("/agents", { routes: { ...LANE_ROUTES, "GET /v2/spaces/s1/tree": () => json({ data: [] }) } })
    await until("the list", () => rowNames(host).length > 0)
    assert.ok(heads(host).includes("Access"))
  })
})

test("a member following the manual key link sees a reason and cannot issue keys", async () => {
  const { host, engine } = await open("/agents?new=key", { role: "member" })
  await until("the role explanation", () => text(host).includes("An Owner or Admin can create API keys."))
  assert.equal(has("Create key", host), false)
  assert.equal(engine.requests.some((request) => /api-keys|request-logs|principals/u.test(request)), false)
})
