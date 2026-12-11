// Members, Space access and Reviews (pages/Members.tsx, pages/SpaceAccess.tsx, pages/Reviews.tsx), rendered and
// clicked against a recording engine; and the local edition's routes for them (edition/local.tsx).
import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { act, createElement, type ComponentType, type Context } from "react"
import type { Root } from "react-dom/client"
import { Window } from "happy-dom"
import { createServer, type ViteDevServer } from "vite"

type I18n = typeof import("./i18n.ts")
type Language = import("./i18n.ts").Language
type Props = Readonly<Record<string, unknown>>

const window = new Window({ url: "http://127.0.0.1:4011/team", width: 1280, height: 900 })
const DOM_GLOBALS = [
  "window", "document", "location", "history", "sessionStorage", "localStorage", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "Node", "Element", "HTMLElement", "SVGElement", "HTMLButtonElement", "HTMLInputElement", "HTMLSelectElement", "Text", "Event", "KeyboardEvent",
  "MouseEvent", "FocusEvent", "InputEvent", "MutationObserver", "ResizeObserver", "dispatchEvent", "CSS",
] as const
for (const name of DOM_GLOBALS) {
  const value = (window as unknown as Record<string, unknown>)[name]
  Object.defineProperty(globalThis, name, { value: typeof value === "function" && name === "dispatchEvent" ? value.bind(window) : value, configurable: true, writable: true })
}
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true })
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let server: ViteDevServer
let createRoot: typeof import("react-dom/client").createRoot
let i18n: I18n
let Members: ComponentType<Props>
let SpaceAccess: ComponentType<Props>
let Reviews: ComponentType<Props>
let Spaces: ComponentType<Props>
let Sidebar: ComponentType<Props>
let local: typeof import("./edition/local.tsx")
let routes: typeof import("./routes.ts")
let reviewCount: typeof import("./review-count.ts")
let access: typeof import("./access-api.ts")
let resetSpaceStore: () => void = () => {}
let CONFIRM_GUARD_MS = 350

before(async () => {
  ;({ createRoot } = await import("react-dom/client"))
  // The local edition: `#edition` resolves to edition/local.tsx, as `vite build --mode selfhost` does.
  server = await createServer({
    server: { middlewareMode: true }, appType: "custom", logLevel: "silent", optimizeDeps: { noDiscovery: true },
    cacheDir: "node_modules/.vite/test-access-dom", resolve: { conditions: ["mirabase-local"] }, ssr: { resolve: { conditions: ["mirabase-local"] } },
  })
  i18n = await server.ssrLoadModule("/src/i18n.ts") as I18n
  access = await server.ssrLoadModule("/src/access-api.ts") as typeof import("./access-api.ts")
  ;({ Members } = await server.ssrLoadModule("/src/pages/Members.tsx") as { Members: ComponentType<Props> })
  ;({ SpaceAccess } = await server.ssrLoadModule("/src/pages/SpaceAccess.tsx") as { SpaceAccess: ComponentType<Props> })
  ;({ Reviews } = await server.ssrLoadModule("/src/pages/Reviews.tsx") as { Reviews: ComponentType<Props> })
  ;({ Spaces } = await server.ssrLoadModule("/src/pages/Spaces.tsx") as { Spaces: ComponentType<Props> })
  ;({ Sidebar } = await server.ssrLoadModule("/src/shell/Sidebar.tsx") as { Sidebar: ComponentType<Props> })
  local = await server.ssrLoadModule("/src/edition/local.tsx") as typeof import("./edition/local.tsx")
  routes = await server.ssrLoadModule("/src/routes.ts") as typeof import("./routes.ts")
  reviewCount = await server.ssrLoadModule("/src/review-count.ts") as typeof import("./review-count.ts")
  ;({ resetSpaceStore } = await server.ssrLoadModule("/src/space-store.ts") as typeof import("./space-store.ts"))
  ;({ CONFIRM_GUARD_MS } = await server.ssrLoadModule("/src/ui.tsx") as { CONFIRM_GUARD_MS: number })
})
after(async () => {
  await server.close()
  await window.happyDOM.close()
})

let root: Root | undefined
beforeEach(() => {
  if (root !== undefined) act(() => { root?.unmount() })
  root = undefined
  resetSpaceStore()
  reviewCount.setOpenReviews(undefined)
  document.body.innerHTML = '<main id="main" tabindex="-1"><div id="root"></div></main>'
})

const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms) })
const settle = async () => { await act(async () => { await pause(25) }) }

async function mount(component: ComponentType<Props>, props: Props, language: Language = "en"): Promise<HTMLElement> {
  const host = document.getElementById("root") as unknown as HTMLElement
  root = createRoot(host)
  const context = i18n.LanguageContext as Context<{ language: Language; t: import("./i18n.ts").Translate; toggle: () => void }>
  await act(async () => {
    root?.render(createElement(context.Provider, { value: { language, t: i18n.translator(language), toggle: () => undefined } }, createElement(component, props)))
  })
  await settle()
  return host
}

const text = (node: Element | null): string => node?.textContent ?? ""
function button(scope: Element, label: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)
  assert.ok(found, `no button "${label}"`)
  return found as unknown as HTMLButtonElement
}
const hasButton = (scope: Element, label: string): boolean => [...scope.querySelectorAll("button")].some((item) => item.textContent?.trim() === label)
async function click(element: Element): Promise<void> {
  await act(async () => { (element as unknown as HTMLElement).click() })
  await settle()
}
async function type(input: Element, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
async function choose(select: Element, value: string): Promise<void> {
  await act(async () => {
    ;(select as unknown as HTMLSelectElement).value = value
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
}

// ---- A recording engine: every request the pages make, answered from a table ----

type Call = { readonly method: string; readonly path: string; readonly body: unknown }
type Answer = { readonly status?: number; readonly body: unknown }
type Handler = (call: Call) => Answer | undefined

const ALL = ["knowledge:read", "knowledge:answer", "knowledge:write", "knowledge:manage", "memory:candidate", "memory:confirm"] as const
const SPACE = { id: "spc_1", name: "Handbook", is_default: true, access_role: "owner", created_at: "2026-12-01T00:00:00Z" }
const page = (data: readonly unknown[]): Answer => ({ body: { data } })
const refused = (status: number, code: string, message: string): Answer => ({ status, body: { error: { code, message } } })

function engine(handler: Handler, capabilities: readonly string[] = ALL, spaces: readonly unknown[] = [SPACE]) {
  const calls: Call[] = []
  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const call: Call = { method: init?.method ?? "GET", path: `${url.pathname}${url.search}`, body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined }
    calls.push(call)
    const answer = handler(call) ?? refused(404, "not_found", `no route for ${call.method} ${call.path}`)
    if (answer.status === 204) return new Response(null, { status: 204 })
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { "content-type": "application/json" } })
  }
  const api = {
    baseUrl: "http://127.0.0.1:4010",
    fetch: fetchFake,
    whoami: async () => ({ tenant_id: "tnt_1", principal: { id: "prn_root" }, effective_capabilities: capabilities }),
    listSpaces: async () => ({ data: spaces }),
    createKey: async (input: unknown) => {
      calls.push({ method: "POST", path: "/v2/api-keys", body: input })
      return { id: "key_new", name: "laptop", prefix: "mb_live_new", capabilities: ["knowledge:read"], created_at: "2026-12-11T00:00:00Z", token: "mb_live_new_secret" }
    },
  }
  const writes = () => calls.filter((call) => call.method !== "GET")
  return { api, calls, writes }
}

const ROOT = { id: "prn_root", kind: "human", roles: ["tenant_admin"], capabilities: ALL, created_at: "2026-12-01T00:00:00Z" }
const ANA = { id: "prn_ana", kind: "human", roles: [], capabilities: ["knowledge:read", "knowledge:write"], created_at: "2026-12-02T00:00:00Z" }
const BOT = { id: "prn_bot", kind: "agent", roles: [], capabilities: ["knowledge:read"], created_at: "2026-12-03T00:00:00Z" }
const KEY = (id: string, principal: string, extra: object = {}) => ({ id, name: id, prefix: `mb_${id}`, capabilities: ["knowledge:read"], created_at: "2026-12-02T00:00:00Z", principal_id: principal, created_by: "prn_root", ...extra })
const SESSION = { tenant_id: "tnt_1", principal_id: "prn_root", role: "owner" }

const TEAM_SPACE = { id: "spc_2", name: "Team notes", is_default: false, access_role: "editor", created_at: "2026-12-02T00:00:00Z" }

function membersEngine(capabilities: readonly string[] = ALL, options: { readonly spaces?: readonly unknown[]; readonly refuse?: readonly string[] } = {}) {
  return engine((call) => {
    if (options.refuse?.includes(`${call.method} ${call.path}`)) return refused(403, "forbidden", "only the owner of this Space can remove members")
    if (call.method === "GET" && call.path.startsWith("/v2/spaces/spc_2/members")) return page([{ principal_id: "prn_other", role: "owner", write_mode: "direct" }, { principal_id: "prn_ana", role: "viewer", write_mode: "direct" }])
    if (call.method === "GET" && call.path.startsWith("/v2/principals")) return page([ROOT, ANA, BOT])
    if (call.method === "GET" && call.path.startsWith("/v2/api-keys")) return page([KEY("key_root", "prn_root"), KEY("key_a1", "prn_ana"), KEY("key_a2", "prn_ana"), KEY("key_old", "prn_ana", { revoked_at: "2026-12-05T00:00:00Z" }), KEY("key_bot", "prn_bot")])
    if (call.method === "GET" && call.path.startsWith("/v2/spaces/spc_1/members")) return page([{ principal_id: "prn_root", role: "owner", write_mode: "direct" }, { principal_id: "prn_ana", role: "editor", write_mode: "direct" }])
    if (call.method === "POST" && call.path === "/v2/principals") return { status: 201, body: { id: "prn_new", kind: "human", roles: [], capabilities: (call.body as { grant_capabilities: string[] }).grant_capabilities, created_at: "2026-12-11T00:00:00Z" } }
    if (call.method === "PATCH" && call.path === "/v2/principals/prn_ana") return { body: { ...ANA, capabilities: (call.body as { grant_capabilities: string[] }).grant_capabilities } }
    if (call.method === "DELETE" && call.path.startsWith("/v2/api-keys/")) return { body: KEY("x", "prn_ana", { revoked_at: "2026-12-11T00:00:00Z" }) }
    if (call.method === "DELETE" && /^\/v2\/spaces\/spc_[12]\/members\/prn_ana$/u.test(call.path)) return { status: 204, body: null }
    return undefined
  }, capabilities, options.spaces)
}

const row = (host: HTMLElement, id: string) => host.querySelector(`tr[data-principal="${id}"]`) as unknown as HTMLElement

test("Members lists the principals with role, capabilities, live keys and Spaces; the owner's row has no actions", async () => {
  const fake = membersEngine()
  const host = await mount(Members, { api: fake.api, session: SESSION, navigate: () => undefined })
  assert.equal(text(host.querySelector("h1")), "Members")
  assert.equal(host.querySelectorAll("tbody tr").length, 3)
  const owner = row(host, "prn_root")
  assert.equal(owner.getAttribute("data-role"), "owner")
  assert.match(text(owner), /Owner/u)
  assert.match(text(owner), /All capabilities/u)
  assert.match(text(owner), /This console/u)
  assert.equal(owner.querySelectorAll(".col-actions button, .col-actions a").length, 0)
  const ana = row(host, "prn_ana")
  assert.match(text(ana), /Member/u)
  assert.equal(text(ana.querySelectorAll("td")[3] ?? null), "2")
  assert.match(text(ana), /Handbook \(Editor\)/u)
  for (const label of ["Issue key", "Change capabilities", "Remove access"]) assert.ok(hasButton(ana, label), label)
  // An agent is managed on Connected agents; without that page's path there is no link and no button.
  assert.equal(row(host, "prn_bot").querySelectorAll(".col-actions button, .col-actions a").length, 0)
  // (e) Nothing here asks the account system.
  assert.ok(!fake.calls.some((call) => call.path.startsWith("/v2/team")))
  assert.deepEqual(fake.writes(), [])
})

test("an agent's row links to Connected agents where the edition has that page", async () => {
  const fake = membersEngine()
  const went: string[] = []
  const host = await mount(Members, { api: fake.api, session: SESSION, navigate: (path: string) => { went.push(path) }, connectionsPath: "/connections" })
  const link = row(host, "prn_bot").querySelector("a")
  assert.equal(link?.getAttribute("href"), "/connections")
  await click(link as unknown as Element)
  assert.deepEqual(went, ["/connections"])
})

test("adding a person sends POST /v2/principals with the chosen capabilities, then a key for that principal; the key is shown once", async () => {
  const fake = membersEngine()
  const host = await mount(Members, { api: fake.api, session: SESSION, navigate: () => undefined })
  await click(button(host, "Add person"))
  const form = host.querySelector("form") as unknown as HTMLElement
  const boxes = [...form.querySelectorAll('input[type="checkbox"]')] as unknown as HTMLInputElement[]
  assert.equal(boxes.length, 6)
  assert.deepEqual(boxes.filter((box) => box.checked).length, 1)
  await click(button(form, "Add person"))
  assert.deepEqual(fake.writes(), [{ method: "POST", path: "/v2/principals", body: { kind: "human", grant_capabilities: ["knowledge:read"] } }])
  // The key form offers only what the new person holds.
  const keyForm = host.querySelector("form") as unknown as HTMLElement
  assert.equal(keyForm.querySelectorAll(".check-grid code.capability").length, 1)
  await type(keyForm.querySelector("input[required]") as unknown as Element, "laptop")
  await click(button(keyForm, i18n.translator("en")("keys.create")))
  const issued = fake.writes()[1]
  assert.equal(issued?.path, "/v2/api-keys")
  assert.deepEqual(issued?.body, { actor_id: "prn_new", name: "laptop", grant_capabilities: ["knowledge:read"] })
  assert.match(text(host), /mb_live_new_secret/u)
  await click(button(host, "Close"))
  assert.doesNotMatch(text(host), /mb_live_new_secret/u)
})

test("a capability the console's own key lacks is not offered; with none to give, there is no Add person", async () => {
  const narrow = membersEngine(["knowledge:read", "knowledge:write"])
  const host = await mount(Members, { api: narrow.api, session: SESSION, navigate: () => undefined })
  await click(button(host, "Add person"))
  const offered = [...host.querySelectorAll("form code.capability")].map((item) => item.textContent)
  assert.deepEqual(offered, ["knowledge:read", "knowledge:write"])
  beforeEachReset()
  const none = membersEngine([])
  const empty = await mount(Members, { api: none.api, session: SESSION, navigate: () => undefined })
  assert.equal(hasButton(empty, "Add person"), false)
})

function beforeEachReset(): void {
  act(() => { root?.unmount() })
  root = undefined
  resetSpaceStore()
  document.body.innerHTML = '<main id="main" tabindex="-1"><div id="root"></div></main>'
}

test("changing capabilities sends PATCH /v2/principals/{id} with grant_capabilities", async () => {
  const fake = membersEngine()
  const host = await mount(Members, { api: fake.api, session: SESSION, navigate: () => undefined })
  await click(button(row(host, "prn_ana"), "Change capabilities"))
  const form = host.querySelector("form") as unknown as HTMLElement
  const boxes = [...form.querySelectorAll('input[type="checkbox"]')] as unknown as HTMLInputElement[]
  assert.deepEqual(boxes.map((box) => box.checked), [true, false, true, false, false, false])
  await click(boxes[2] as unknown as Element)
  await click(button(form, "Save changes"))
  assert.deepEqual(fake.writes(), [{ method: "PATCH", path: "/v2/principals/prn_ana", body: { grant_capabilities: ["knowledge:read"] } }])
})

test("removing access revokes the person's live keys and removes their memberships, and says the principal stays", async () => {
  const fake = membersEngine()
  const host = await mount(Members, { api: fake.api, session: SESSION, navigate: () => undefined })
  await click(button(row(host, "prn_ana"), "Remove access"))
  const panel = host.querySelector(".confirm-panel") as unknown as HTMLElement
  assert.match(text(panel), /Revokes 2 API keys and removes 1 membership in Spaces that the key of this console owns\./u)
  assert.match(text(panel), /cannot see are not listed and are not removed/u)
  assert.match(text(panel), /principals cannot be deleted/u)
  await act(async () => { await pause(CONFIRM_GUARD_MS + 20) })
  await click(button(panel, "Remove access"))
  assert.deepEqual(fake.writes().map((call) => `${call.method} ${call.path}`), [
    "DELETE /v2/api-keys/key_a1", "DELETE /v2/api-keys/key_a2", "DELETE /v2/spaces/spc_1/members/prn_ana",
  ])
  assert.equal(host.querySelector(".confirm-panel"), null)
})

test("removing access touches only Spaces the console's key owns, and names the memberships that remain", async () => {
  const fake = membersEngine(ALL, { spaces: [SPACE, TEAM_SPACE] })
  const host = await mount(Members, { api: fake.api, session: SESSION, navigate: () => undefined })
  await click(button(row(host, "prn_ana"), "Remove access"))
  const panel = host.querySelector(".confirm-panel") as unknown as HTMLElement
  assert.match(text(panel), /removes 1 membership/u)
  assert.match(text(panel), /Memberships in Spaces that this key does not own remain: Team notes\./u)
  await act(async () => { await pause(CONFIRM_GUARD_MS + 20) })
  await click(button(panel, "Remove access"))
  assert.deepEqual(fake.writes().map((call) => `${call.method} ${call.path}`), [
    "DELETE /v2/api-keys/key_a1", "DELETE /v2/api-keys/key_a2", "DELETE /v2/spaces/spc_1/members/prn_ana",
  ])
  assert.ok(!fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/v2/spaces/spc_2/")))
  assert.match(text(host), /Removed access of prn_ana in part: 2 API keys revoked, 1 Space membership removed\. Memberships remain in: Team notes\./u)
})

test("a refused membership removal does not stop the rest, and is named afterwards", async () => {
  const fake = membersEngine(ALL, { spaces: [SPACE, { ...TEAM_SPACE, access_role: "owner" }], refuse: ["DELETE /v2/spaces/spc_1/members/prn_ana"] })
  const host = await mount(Members, { api: fake.api, session: SESSION, navigate: () => undefined })
  await click(button(row(host, "prn_ana"), "Remove access"))
  const panel = host.querySelector(".confirm-panel") as unknown as HTMLElement
  await act(async () => { await pause(CONFIRM_GUARD_MS + 20) })
  await click(button(panel, "Remove access"))
  assert.deepEqual(fake.writes().map((call) => `${call.method} ${call.path}`), [
    "DELETE /v2/api-keys/key_a1", "DELETE /v2/api-keys/key_a2", "DELETE /v2/spaces/spc_1/members/prn_ana", "DELETE /v2/spaces/spc_2/members/prn_ana",
  ])
  assert.match(text(host), /1 Space membership removed\. Memberships remain in: Handbook\./u)
})

test("a narrowed console key offers a member's key only what both hold, and does not save capabilities it cannot see", async () => {
  const fake = membersEngine(["knowledge:read"])
  const host = await mount(Members, { api: fake.api, session: SESSION, navigate: () => undefined })
  await click(button(row(host, "prn_ana"), "Issue key"))
  assert.deepEqual([...host.querySelectorAll("form code.capability")].map((item) => item.textContent), ["knowledge:read"])
  await click(button(host, "Cancel"))
  await click(button(row(host, "prn_ana"), "Change capabilities"))
  const form = host.querySelector("form") as unknown as HTMLElement
  assert.match(text(form), /does not hold: Write\b/u)
  assert.equal(button(form, "Save changes").disabled, true)
  assert.deepEqual(fake.writes(), [])
})

test("a key that does not administer the engine is told so, without a table", async () => {
  const fake = engine((call) => (call.path.startsWith("/v2/principals") ? refused(403, "forbidden", "tenant admin required") : page([])))
  const host = await mount(Members, { api: fake.api, session: SESSION, navigate: () => undefined })
  assert.match(text(host), /Members require the owner key/u)
  assert.equal(host.querySelector("table"), null)
})

// ---- Space access ----

function accessEngine() {
  const members = [
    { principal_id: "prn_root", role: "owner", write_mode: "direct" },
    { principal_id: "prn_bot", role: "editor", write_mode: "proposal", read_root: "/docs", write_root: "/docs/drafts" },
  ]
  return engine((call) => {
    if (call.method === "GET" && call.path.startsWith("/v2/spaces/spc_1/members")) return page(members)
    if (call.method === "PUT" && call.path.startsWith("/v2/spaces/spc_1/members/")) return { body: { principal_id: call.path.split("/").pop(), ...(call.body as object) } }
    if (call.method === "DELETE" && call.path.startsWith("/v2/spaces/spc_1/members/")) return { status: 204, body: null }
    return undefined
  })
}

test("Space access lists each member with role, write mode and folders; the owner's row is fixed", async () => {
  const fake = accessEngine()
  const host = await mount(SpaceAccess, { api: fake.api, space: SPACE, capabilities: ALL, onClose: () => undefined })
  const owner = host.querySelector('tr[data-member="prn_root"]') as unknown as HTMLElement
  assert.match(text(owner), /Owner.*Write directly.*Whole Space/u)
  assert.equal(owner.querySelectorAll("button").length, 0)
  const bot = host.querySelector('tr[data-member="prn_bot"]') as unknown as HTMLElement
  assert.match(text(bot), /Editor.*Propose changes.*\/docs.*\/docs\/drafts/u)
  assert.ok(hasButton(bot, "Edit access"))
  assert.ok(hasButton(bot, "Remove member"))
})

test("an edit sends PUT with the role and write mode as chosen, and null for a cleared folder", async () => {
  const fake = accessEngine()
  const host = await mount(SpaceAccess, { api: fake.api, space: SPACE, capabilities: ALL, onClose: () => undefined })
  await click(button(host.querySelector('tr[data-member="prn_bot"]') as unknown as Element, "Edit access"))
  const form = host.querySelector("form") as unknown as HTMLElement
  await choose(form.querySelector('select[name="role"]') as unknown as Element, "viewer")
  await choose(form.querySelector('select[name="write_mode"]') as unknown as Element, "direct")
  await type(form.querySelector('input[name="write_root"]') as unknown as Element, "")
  await click(button(form, "Save access"))
  assert.deepEqual(fake.writes(), [{
    method: "PUT", path: "/v2/spaces/spc_1/members/prn_bot",
    body: { role: "viewer", write_mode: "direct", read_root: "/docs", write_root: null },
  }])
  assert.equal(host.querySelector("form"), null)
})

test("a write folder outside the read folder is refused before anything is sent", async () => {
  const fake = accessEngine()
  const host = await mount(SpaceAccess, { api: fake.api, space: SPACE, capabilities: ALL, onClose: () => undefined })
  await click(button(host, "Add member"))
  const form = host.querySelector("form") as unknown as HTMLElement
  await type(form.querySelector('input[name="principal"]') as unknown as Element, "prn_ana")
  await choose(form.querySelector('select[name="role"]') as unknown as Element, "editor")
  await type(form.querySelector('input[name="read_root"]') as unknown as Element, "/docs")
  await type(form.querySelector('input[name="write_root"]') as unknown as Element, "/docs-private")
  await click(button(form, "Save access"))
  assert.match(text(form), /The write folder must be inside the read folder\./u)
  assert.deepEqual(fake.writes(), [])
  await type(form.querySelector('input[name="write_root"]') as unknown as Element, "docs/shared/")
  await click(button(form, "Save access"))
  assert.deepEqual(fake.writes(), [{
    method: "PUT", path: "/v2/spaces/spc_1/members/prn_ana",
    body: { role: "editor", write_mode: "proposal", read_root: "/docs", write_root: "/docs/shared" },
  }])
})

test("removing a member sends DELETE; a caller who is not the owner, or lacks knowledge:manage, sees the list and the reason", async () => {
  const fake = accessEngine()
  const host = await mount(SpaceAccess, { api: fake.api, space: SPACE, capabilities: ALL, onClose: () => undefined })
  await click(button(host.querySelector('tr[data-member="prn_bot"]') as unknown as Element, "Remove member"))
  await act(async () => { await pause(CONFIRM_GUARD_MS + 20) })
  await click(button(host, "Confirm removal"))
  assert.deepEqual(fake.writes().map((call) => `${call.method} ${call.path}`), ["DELETE /v2/spaces/spc_1/members/prn_bot"])
  beforeEachReset()
  const editor = await mount(SpaceAccess, { api: accessEngine().api, space: { ...SPACE, access_role: "editor" }, capabilities: ALL, onClose: () => undefined })
  assert.match(text(editor), /Only the Space owner can change access\./u)
  assert.equal(hasButton(editor, "Add member"), false)
  assert.equal(hasButton(editor, "Edit access"), false)
  beforeEachReset()
  const reader = await mount(SpaceAccess, { api: accessEngine().api, space: SPACE, capabilities: ["knowledge:read"], onClose: () => undefined })
  assert.match(text(reader), /Changing access requires the knowledge:manage capability\./u)
  assert.equal(hasButton(reader, "Edit access"), false)
})

test("the Spaces page offers Manage access to those who administer the tenant, not to a Member", async () => {
  const api = { ...accessEngine().api, listSpaces: async () => ({ data: [SPACE] }) }
  const host = await mount(Spaces, { api, session: { role: "owner" } })
  await click(button(host, "Manage access"))
  assert.ok(host.querySelector('[data-space-access="spc_1"]'))
  beforeEachReset()
  const member = await mount(Spaces, { api, session: { role: "member" } })
  assert.equal(hasButton(member, "Manage access"), false)
})

// ---- Reviews ----

const PROPOSAL = {
  id: "prp_1", space_id: "spc_1", entry_id: "ent_1", path: "/docs/plan.md", status: "open", base_version_id: "ver_1", proposed_version_id: "ver_2",
  author_principal_id: "prn_bot", size_bytes: 42, media_type: "text/markdown", created_at: "2026-12-10T08:00:00Z",
}

function reviewsEngine(decision: (call: Call) => Answer, capabilities: readonly string[] = ALL) {
  let open = [PROPOSAL]
  const fake = engine((call) => {
    if (call.method === "GET" && call.path.startsWith("/v2/spaces/spc_1/proposals")) return page(call.path.includes("status=open") ? open : [])
    if (call.method === "GET" && call.path === "/v2/proposals/prp_1") return { body: PROPOSAL }
    if (call.method === "GET" && call.path === "/v2/proposals/prp_1/diff") return { body: { identical: false, unified_diff: "--- a\n+++ b\n@@ -1 +1 @@\n-old line\n+new line" } }
    if (call.method === "POST" && call.path.startsWith("/v2/proposals/prp_1/")) {
      const answer = decision(call)
      open = []
      return answer
    }
    return undefined
  }, capabilities)
  return fake
}

test("Reviews lists open proposals, opens one with its diff, and approve calls the engine's decision route once and reads the list again", async () => {
  const fake = reviewsEngine(() => ({ body: { ...PROPOSAL, status: "approved", approved_version_id: "ver_3" } }))
  const host = await mount(Reviews, { api: fake.api, session: SESSION })
  assert.equal(text(host.querySelector("h1")), "Reviews")
  assert.match(text(host.querySelector('tr[data-proposal-row="prp_1"]')), /\/docs\/plan\.md.*Handbook.*prn_bot/u)
  assert.equal(reviewCount.openReviews(), 1)
  await click(button(host, "View changes"))
  const panel = host.querySelector('[data-proposal="prp_1"]') as unknown as HTMLElement
  assert.equal(panel.querySelectorAll('.review-diff [data-line="added"]').length, 1)
  assert.equal(text(panel.querySelector('.review-diff [data-line="removed"]')).trim(), "-old line")
  const listsBefore = fake.calls.filter((call) => call.path.startsWith("/v2/spaces/spc_1/proposals")).length
  await click(button(panel, "Approve change"))
  assert.deepEqual(fake.writes(), [{ method: "POST", path: "/v2/proposals/prp_1/approve", body: {} }])
  assert.equal(fake.calls.filter((call) => call.path.startsWith("/v2/spaces/spc_1/proposals")).length, listsBefore + 1)
  assert.equal(host.querySelector('[data-proposal="prp_1"]'), null)
  assert.match(text(host), /No proposals have this status\./u)
  assert.match(text(host), /Approved the change to \/docs\/plan\.md\./u)
  assert.equal(reviewCount.openReviews(), 0)
})

test("reject calls …/reject; a decision that was already made (409) shows the engine's sentence and reads the list again", async () => {
  const fake = reviewsEngine(() => refused(409, "proposal_closed", "this proposal is no longer open"))
  const host = await mount(Reviews, { api: fake.api, session: SESSION })
  await click(button(host, "View changes"))
  await click(button(host, "Reject change"))
  assert.deepEqual(fake.writes().map((call) => `${call.method} ${call.path}`), ["POST /v2/proposals/prp_1/reject"])
  assert.match(text(host.querySelector('[data-proposal="prp_1"] [role="alert"]')), /this proposal is no longer open/u)
  assert.equal(host.querySelector('tr[data-proposal-row="prp_1"]'), null)
})

test("a key without knowledge:write reads the same list and the diff, without the two decisions", async () => {
  const fake = reviewsEngine(() => refused(403, "forbidden", "no"), ["knowledge:read"])
  const host = await mount(Reviews, { api: fake.api, session: SESSION })
  assert.match(text(host), /Deciding on a proposal requires the knowledge:write capability\./u)
  await click(button(host, "View changes"))
  assert.ok(host.querySelector(".review-diff"))
  assert.equal(hasButton(host, "Approve change"), false)
  assert.equal(hasButton(host, "Reject change"), false)
})

test("the proposal's own author does not see the two decisions; the oldest 100 per Space are named when there are more", async () => {
  const fake = engine((call) => {
    if (call.method === "GET" && call.path.startsWith("/v2/spaces/spc_1/proposals")) return { body: { data: [PROPOSAL], next_cursor: "cur_2" } }
    if (call.method === "GET" && call.path === "/v2/proposals/prp_1") return { body: PROPOSAL }
    if (call.method === "GET" && call.path === "/v2/proposals/prp_1/diff") return { body: { identical: true } }
    return undefined
  })
  const host = await mount(Reviews, { api: fake.api, session: { ...SESSION, principal_id: "prn_bot" } })
  assert.match(text(host), /the oldest 100 of each Space are listed/u)
  await click(button(host, "View changes"))
  assert.equal(hasButton(host, "Approve change"), false)
  assert.equal(hasButton(host, "Reject change"), false)
})

test("where proposals are not served to this sign-in (a Cloud console session), the page says to use an API key", async () => {
  const fake = engine(() => refused(403, "api_key_required", "this operation needs an API key"))
  const host = await mount(Reviews, { api: fake.api, session: SESSION })
  assert.match(text(host), /Reviews require an API key on this deployment/u)
  assert.equal(host.querySelector("table"), null)
  assert.equal(reviewCount.openReviews(), undefined)
})

// ---- The local edition and the sidebar ----

test("the local edition has /team (Members) and /reviews; its /team page is Members and asks nothing of /v2/team", async () => {
  const { edition } = local
  assert.equal(edition.name, "local")
  for (const path of ["/team", "/reviews", "/spaces", "/connections"]) assert.equal(edition.hasRoute(path), true, path)
  for (const path of ["/billing"]) assert.equal(edition.hasRoute(path), false, path)
  assert.equal(edition.navLabels?.["/team"], "nav.members")
  assert.ok(routes.ROUTES.some((route) => route.path === "/reviews" && route.group === "nav.manage"))
  const fake = membersEngine()
  const host = await mount(edition.Page as unknown as ComponentType<Props>, {
    api: fake.api, route: "/team", session: SESSION, features: undefined, navigate: () => undefined, onSignOut: () => undefined, onSession: () => undefined, onClosed: () => undefined,
  })
  assert.equal(text(host.querySelector("h1")), "Members")
  // This edition has Connected agents, so an agent's row links there.
  assert.equal(row(host, "prn_bot").querySelector("a")?.getAttribute("href"), "/connections")
  assert.ok(fake.calls.some((call) => call.path.startsWith("/v2/principals")))
  assert.ok(!fake.calls.some((call) => call.path.startsWith("/v2/team")))
})

test("the sidebar calls /team Members here, and shows the number of open proposals only once it has been read", async () => {
  const shell = { mode: "docked", open: false, drawer: undefined, collapsed: false, expanded: true, apple: false, toggle: () => undefined, dismiss: () => undefined, navigated: () => undefined }
  const listed = routes.ROUTES.filter((route) => local.edition.hasRoute(route.path))
  const props = { shell, routes: listed, route: "/", go: () => undefined, session: SESSION, onSignOut: () => undefined, navRef: { current: null } }
  const host = await mount(Sidebar, props)
  const link = (path: string) => host.querySelector(`a[href="${path}"]`)
  assert.equal(text(link("/team")).trim(), "Members")
  assert.equal(text(link("/reviews")).trim(), "Reviews")
  assert.equal(host.querySelector(".sidebar-count"), null)
  await act(async () => { reviewCount.setOpenReviews(3) })
  assert.equal(text(host.querySelector('a[href="/reviews"] .sidebar-count')), "3")
  assert.equal(host.querySelector(".sidebar-count")?.getAttribute("aria-label"), "3 open proposals")
  await act(async () => { reviewCount.setOpenReviews(0) })
  assert.equal(host.querySelector(".sidebar-count"), null)
  const zh = i18n.translator("zh")
  assert.equal(zh("nav.members"), "成员")
  assert.equal(zh("nav.reviews"), "审阅")
})

test("folders and capabilities: what the forms send and what they refuse", () => {
  assert.equal(access.rootValue(""), null)
  assert.equal(access.rootValue(" / "), null)
  assert.equal(access.rootValue("docs/a/"), "/docs/a")
  assert.equal(access.rootValue("/docs"), "/docs")
  assert.equal(access.writeRootInsideReadRoot(null, "/anything"), true)
  assert.equal(access.writeRootInsideReadRoot("/docs", null), true)
  assert.equal(access.writeRootInsideReadRoot("/docs", "/docs"), true)
  assert.equal(access.writeRootInsideReadRoot("/docs", "/docs/a"), true)
  assert.equal(access.writeRootInsideReadRoot("/docs", "/docs-private"), false)
  assert.equal(access.writeRootInsideReadRoot("/docs/a", "/docs"), false)
  assert.deepEqual(access.grantable(ALL, ["knowledge:manage", "knowledge:read"]), ["knowledge:read", "knowledge:manage"])
  assert.deepEqual(access.grantable(ALL, undefined), [])
  // The decisions are the engine's route names.
  assert.deepEqual(access.REVIEW_DECISIONS, ["approve", "reject"])
})
