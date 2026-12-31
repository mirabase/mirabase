// "Management keys" under the list of the Agents page, rendered and clicked against a stand-in engine: who sees the section, what the
// form sends, the token shown once, revoking, the days left, and "Issued by" on an API key a management key issued.
import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { act, createElement, type ComponentType, type Context } from "react"
import type { Root } from "react-dom/client"
import { Window } from "happy-dom"
import { calendarDaysUntil } from "./time.ts"
import { createServer, defaultClientConditions, defaultServerConditions, type ViteDevServer } from "vite"

type I18n = typeof import("./i18n.ts")
type Language = import("./i18n.ts").Language
type Props = Readonly<Record<string, unknown>>

const ENGINE = "http://127.0.0.1:4010"
const window = new Window({ url: "http://127.0.0.1:4011/agents", width: 1280, height: 900 })
const DOM_GLOBALS = [
  "window", "document", "location", "history", "sessionStorage", "localStorage", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "Node", "Element", "HTMLElement", "SVGElement", "HTMLButtonElement", "HTMLInputElement", "Text", "Event", "KeyboardEvent",
  "MouseEvent", "FocusEvent", "InputEvent", "MutationObserver", "ResizeObserver", "dispatchEvent", "CSS", "matchMedia",
  "addEventListener", "removeEventListener", "PopStateEvent", "HTMLAnchorElement", "HTMLIFrameElement", "getSelection",
] as const
for (const name of DOM_GLOBALS) {
  const value = (window as unknown as Record<string, unknown>)[name]
  Object.defineProperty(globalThis, name, { value: typeof value === "function" && !/^[A-Z]/u.test(name) ? value.bind(window) : value, configurable: true, writable: true })
}
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true })
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TOKEN = `mb_manage_test_${"x".repeat(32)}`
const KEYS = [
  { id: "key_lin", name: "Lin", prefix: "mb_live_abcd", capabilities: ["knowledge:read"], created_at: "2026-12-01T00:00:00Z", principal_id: "prn_lin", created_by: "prn_root", issued_by_key_id: "mk_setup" },
]
const MANAGEMENT = [
  { id: "mk_setup", name: "team setup", prefix: "mb_manage_ab", agent_use: true, expires_at: "2999-01-01T00:00:00Z", created_by: "prn_root", created_at: "2026-12-01T00:00:00Z", issued_keys: 2 },
  { id: "mk_gone", name: "old setup", prefix: "mb_manage_cd", agent_use: false, revoked_at: "2026-12-02T00:00:00Z", created_by: "prn_root", created_at: "2026-11-01T00:00:00Z", issued_keys: 0 },
]
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

type Sent = { readonly method: string; readonly path: string; readonly query?: string; readonly body?: unknown }
let sent: Sent[] = []
let management: readonly Record<string, unknown>[] = MANAGEMENT
let listAnswer: () => Response = () => json(200, { data: management })

function engine(method: string, path: string, body: unknown): Response {
  if (method === "GET" && path === "/v2/api-keys") return json(200, { data: KEYS })
  if (path === "/v2/management-keys" && method === "GET") return listAnswer()
  if (path === "/v2/management-keys" && method === "POST") {
    const input = body as Record<string, unknown>
    const made = { id: "mk_new", prefix: "mb_manage_te", created_by: "prn_root", created_at: "2026-12-24T00:00:00Z", issued_keys: 0, ...input }
    management = [made, ...management]
    return json(201, { ...made, token: TOKEN })
  }
  if (method === "DELETE" && path === "/v2/management-keys/mk_setup") {
    management = management.filter((key) => key["id"] !== "mk_setup")
    return json(200, { ...MANAGEMENT[0], revoked_at: "2026-12-24T00:00:00Z", revoked_issued_keys: 0 })
  }
  if (method === "GET" && path === "/.well-known/mirabase") return json(200, { service: "mirabase-service", features: [] })
  if (method === "GET") return json(200, { data: [] })
  return json(404, { error: { code: "not_found", message: "Not Found" } })
}

let server: ViteDevServer
let createRoot: typeof import("react-dom/client").createRoot
let i18n: I18n
let Agents: ComponentType<Props>
let managementKeyDay: typeof import("./pages/agents/ManagementKeys.tsx").managementKeyDay
let leaveBlocked: typeof import("./unsaved.ts").leaveBlocked
let createApi: typeof import("./api.ts").createApi

before(async () => {
  ;({ createRoot } = await import("react-dom/client"))
  server = await createServer({
    mode: "selfhost",
    server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom", logLevel: "silent", optimizeDeps: { noDiscovery: true },
    cacheDir: "node_modules/.vite/test-management-keys-dom",
    resolve: { conditions: ["mirabase-local", ...defaultClientConditions] },
    ssr: { resolve: { conditions: ["mirabase-local", ...defaultServerConditions] } },
  })
  i18n = await server.ssrLoadModule("/src/i18n.ts") as I18n
  ;({ createApi } = await server.ssrLoadModule("/src/api.ts") as typeof import("./api.ts"))
  ;({ Agents } = await server.ssrLoadModule("/src/pages/Agents.tsx") as { Agents: ComponentType<Props> })
  ;({ managementKeyDay } = await server.ssrLoadModule("/src/pages/agents/ManagementKeys.tsx") as typeof import("./pages/agents/ManagementKeys.tsx"))
  ;({ leaveBlocked } = await server.ssrLoadModule("/src/unsaved.ts") as typeof import("./unsaved.ts"))
})
after(async () => {
  if (root !== undefined) act(() => { root?.unmount() })
  root = undefined
  await new Promise((resolve) => setTimeout(resolve, 100))
  await server.close()
  await window.happyDOM.close()
})

let root: Root | undefined
beforeEach(() => {
  if (root !== undefined) act(() => { root?.unmount() })
  root = undefined
  document.body.innerHTML = '<main id="main"><div id="root"></div></main>'
  sent = []
  management = MANAGEMENT
  listAnswer = () => json(200, { data: management })
})

const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms) })
const settle = async () => { await act(async () => { await pause(30) }) }
const textOf = (element: Element | null | undefined): string => (element?.textContent ?? "").replace(/\s+/gu, " ").trim()

const api = () => createApi(ENGINE, async (input, init) => {
  const url = new URL(String(input))
  const method = (init?.method ?? "GET").toUpperCase()
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined
  sent.push({ method, path: url.pathname, ...(url.search === "" ? {} : { query: url.search }), ...(body === undefined ? {} : { body }) })
  return engine(method, url.pathname, body)
})

async function mount(page: ComponentType<Props>, props: Props, language: Language = "en"): Promise<HTMLElement> {
  const host = document.getElementById("root") as unknown as HTMLElement
  root = createRoot(host)
  const context = i18n.LanguageContext as Context<{ language: Language; t: import("./i18n.ts").Translate; setLanguage: (language: Language) => void }>
  await act(async () => {
    root?.render(createElement(context.Provider, { value: { language, t: i18n.translator(language), setLanguage: () => undefined } }, createElement(page, props)))
  })
  await settle()
  return host
}
const OWNER = { account_id: "ten_local", tenant_id: "ten_local", principal_id: "prn_root", role: "owner" }
const mountKeys = (session: Props = OWNER, language: Language = "en", address = "/agents") => {
  window.happyDOM.setURL(`http://127.0.0.1:4011${address}`)
  return mount(Agents, { api: api(), session, space: undefined, spaces: "ready", features: undefined }, language)
}

const click = async (element: Element | null | undefined) => {
  assert.ok(element, "nothing to click")
  await act(async () => { (element as unknown as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true })) })
  await settle()
}
const section = (host: HTMLElement) => host.querySelector(".x-agt-manage")
const buttonIn = (scope: Element | null | undefined, label: string) => [...(scope?.querySelectorAll("button") ?? [])].find((item) => item.textContent?.trim() === label) as unknown as HTMLButtonElement | undefined
const writes = () => sent.filter((item) => item.method !== "GET")

const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, "value")?.set?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
    input.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await settle()
}
const submit = async (form: Element) => {
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
  await settle()
}
/** Calendar days from today to the chosen day. */
const daysTo = (value: string) => calendarDaysUntil(value)

test("the Owner sees the live management keys under the list of agents and keys, with what they can and cannot do", async () => {
  const host = await mountKeys()
  const text = textOf(section(host))
  assert.match(text, /Management keys ?Creates Spaces and changes who can use them\. It reads no content itself, but it can issue keys that do: keep it like a password\./u)
  assert.match(text, /team setup ?For an AI agent: works over MCP, cannot delete Spaces/u)
  assert.doesNotMatch(text, /old setup/u, "a revoked key is not listed")
  assert.equal(host.querySelectorAll('.button-primary, [data-primary="true"]').length, 1, "the page keeps one primary action")
})

test("an Admin does not see the section and does not ask for it", async () => {
  const host = await mountKeys({ ...OWNER, role: "admin" })
  assert.equal(section(host), null)
  assert.equal(sent.some((item) => item.path === "/v2/management-keys"), false)
})

test("an engine without the route, or one that refuses, shows no section and no error", async () => {
  for (const status of [404, 403]) {
    listAnswer = () => json(status, { error: { code: status === 404 ? "not_found" : "forbidden", message: "no" } })
    const host = await mountKeys()
    assert.equal(section(host), null)
    assert.equal(host.querySelector("[role=alert]"), null)
    act(() => { root?.unmount() })
    root = undefined
  }
})

test("a new key: 90 days, not for an agent; the token is shown once and leaves with Done", async () => {
  const host = await mountKeys()
  await click(buttonIn(section(host), "New management key"))
  const form = section(host)?.querySelector("form")
  assert.ok(form)
  await submit(form)
  assert.match(textOf(form), /Enter a name\./u)
  assert.equal(writes().length, 0)
  await type(form.querySelector("input") as HTMLInputElement, " setup ")
  await submit(form)
  const body = writes()[0]?.body as { name: string; agent_use: boolean; expires_at: string }
  assert.deepEqual({ name: body.name, agent_use: body.agent_use, days: daysTo(body.expires_at) }, { name: "setup", agent_use: false, days: 90 })
  assert.equal(host.innerHTML.includes(TOKEN), false)
  const copied: string[] = []
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { copied.push(value) } } })
  await click(buttonIn(section(host), "Copy"))
  assert.deepEqual(copied, [TOKEN])
  assert.equal(host.innerHTML.includes(TOKEN), false)
  await click(buttonIn(section(host), "Show key"))
  assert.ok(textOf(section(host)).includes(TOKEN))
  await click(buttonIn(section(host), "Hide key"))
  assert.equal(host.innerHTML.includes(TOKEN), false)
  // Leaving the page would lose it: asked, and "no" keeps the person here.
  const asked: string[] = []
  Object.assign(globalThis.window, { confirm: (message: string) => { asked.push(message); return false } })
  assert.equal(leaveBlocked(), true)
  assert.deepEqual(asked, ["If you leave now, the key is no longer shown."])
  await click(buttonIn(section(host), "Done"))
  assert.equal(document.body.innerHTML.includes(TOKEN), false)
  assert.equal(leaveBlocked(), false)
  assert.match(textOf(section(host)), /setup/u)
})

test("a key for an AI agent starts at 30 days and must have an end; a date chosen by hand stays", async () => {
  const host = await mountKeys()
  await click(buttonIn(section(host), "New management key"))
  const form = section(host)?.querySelector("form")
  assert.ok(form)
  await type(form.querySelector("input") as HTMLInputElement, "agent")
  const date = form.querySelector('input[type="date"]') as HTMLInputElement
  const box = form.querySelector('input[type="checkbox"]') as HTMLInputElement
  await act(async () => { box.click() })
  await settle()
  assert.equal(daysTo(`${date.value}T23:59:59`), 30)
  await type(date, "")
  await submit(form)
  assert.match(textOf(form), /A key for an AI agent needs an expiry date\./u)
  assert.equal(writes().length, 0)
  await type(date, "2998-05-01")
  await act(async () => { box.click() })
  await settle()
  assert.equal(date.value, "2998-05-01")
})

test("Revoke asks first, says that the keys it issued stay active, and removes the row", async () => {
  const host = await mountKeys()
  await click(buttonIn(section(host), "Revoke"))
  assert.match(textOf(section(host)), /The 2 API keys it issued stay active\./u)
  assert.equal(writes().length, 0)
  await pause(600)
  await click(section(host)?.querySelector(".confirm .button-danger"))
  assert.deepEqual(writes(), [{ method: "DELETE", path: "/v2/management-keys/mk_setup" }])
  assert.doesNotMatch(textOf(section(host)), /team setup/u)
})

test("Revoke asks whether the keys it issued go too: off at first, off again after Cancel, sent when chosen", async () => {
  const host = await mountKeys()
  const choice = () => section(host)?.querySelector('.confirm input[type="checkbox"]') as unknown as HTMLInputElement | null
  await click(buttonIn(section(host), "Revoke"))
  assert.match(textOf(choice()?.closest("label")), /^Also revoke the 2 API keys it issued$/u)
  assert.equal(choice()?.checked, false)
  await act(async () => { choice()?.click() })
  await settle()
  assert.equal(choice()?.checked, true)
  assert.match(textOf(section(host)), /The 2 API keys it issued stop working at once\./u)
  assert.doesNotMatch(textOf(section(host)), /stay active/u)
  await click(buttonIn(section(host), "Cancel"))
  await click(buttonIn(section(host), "Revoke"))
  assert.equal(choice()?.checked, false, "a choice that was cancelled does not come back")
  await act(async () => { choice()?.click() })
  await pause(600)
  await click(section(host)?.querySelector(".confirm .button-danger"))
  assert.deepEqual(writes(), [{ method: "DELETE", path: "/v2/management-keys/mk_setup", query: "?revoke_issued_keys=true" }])
})

test("a management key that issued nothing asks no second question", async () => {
  management = [{ ...MANAGEMENT[0], issued_keys: 0 }]
  const host = await mountKeys()
  await click(buttonIn(section(host), "Revoke"))
  assert.equal(section(host)?.querySelector('.confirm input[type="checkbox"]'), null)
})

test("an API key issued by a management key says so with its credential, not in its row", async () => {
  const host = await mountKeys(OWNER, "en", "/agents?open=key:key_lin&tab=credential")
  assert.doesNotMatch(textOf(host.querySelector(".x-agt-list")), /team setup/u)
  assert.match(textOf(host.querySelector(".x-inspector")), /Issued by ?team setup/u)
})

test("the days left are calendar days: today, one day, and red within a week", async () => {
  const at = (days: number) => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 23, 59, 59).toISOString() }
  management = [0, 1, 7, 8].map((days) => ({ ...MANAGEMENT[0], id: `mk_${String(days)}`, name: `in ${String(days)}`, expires_at: at(days) }))
  const host = await mountKeys()
  const cells = [...section(host)?.querySelectorAll("tbody time[data-soon], tbody td:nth-child(2) time") ?? []]
  assert.deepEqual(cells.map((cell) => [textOf(cell), cell.getAttribute("data-soon")]), [["Today", "true"], ["1 day", "true"], ["7 days", "true"], ["8 days", null]])
})

test("a new key's end is counted in calendar days, also when the clocks change on the way", () => {
  const zone = process.env["TZ"]
  process.env["TZ"] = "America/New_York"
  try {
    // 14 March 2027 has 23 hours in New York, 7 November 2027 has 25.
    assert.equal(managementKeyDay(true, new Date("2027-03-02T04:30:00Z")), "2027-03-31")
    assert.equal(managementKeyDay(true, new Date("2027-11-01T04:30:00Z")), "2027-12-01")
  } finally {
    if (zone === undefined) delete process.env["TZ"]
    else process.env["TZ"] = zone
  }
})

test("Chinese", async () => {
  const text = textOf(section(await mountKeys(OWNER, "zh")))
  assert.match(text, /管理 Key ?可创建 Space 并更改谁能使用它们。它本身不能读取内容，但可以签发能读取内容的 Key：请像密码一样保管。/u)
})
