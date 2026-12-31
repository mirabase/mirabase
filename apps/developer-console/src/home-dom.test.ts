// Home (pages/Home.tsx and pages/home/), rendered and used against a recording engine: which question is asked and what
// waits behind it, what its answers do, what a Member is not shown, how the eight places change, the states of the page.
import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { act, createElement, type ComponentType, type Context } from "react"
import type { Root } from "react-dom/client"
import { Window } from "happy-dom"
import { createServer, type ViteDevServer } from "vite"

type I18n = typeof import("./i18n.ts")
type Props = Readonly<Record<string, unknown>>

const window = new Window({ url: "http://127.0.0.1:4011/?space=sp_a", width: 1280, height: 900 })
const DOM_GLOBALS = [
  "window", "document", "location", "history", "sessionStorage", "localStorage", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "Node", "Element", "HTMLElement", "SVGElement", "HTMLButtonElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLAnchorElement", "Text", "Event",
  "KeyboardEvent", "MouseEvent", "FocusEvent", "InputEvent", "PopStateEvent", "MutationObserver", "ResizeObserver", "dispatchEvent", "addEventListener", "removeEventListener", "CSS", "matchMedia", "scrollTo",
] as const
const BOUND: readonly string[] = ["dispatchEvent", "addEventListener", "removeEventListener", "matchMedia", "scrollTo"]
for (const name of DOM_GLOBALS) {
  const value = (window as unknown as Record<string, unknown>)[name]
  Object.defineProperty(globalThis, name, { value: typeof value === "function" && BOUND.includes(name) ? value.bind(window) : value, configurable: true, writable: true })
}
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true })
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let server: ViteDevServer
let createRoot: typeof import("react-dom/client").createRoot
let i18n: I18n
let Home: ComponentType<Props>
let registry: typeof import("./x/registry.ts")
let needsStore: typeof import("./shell/needs-store.ts")
let held: typeof import("./shell/held.ts")
let routes: typeof import("./routes.ts")
let store: typeof import("./shell/store.ts")
let visitOf: typeof import("./visit.ts")
let uploads: typeof import("./shell/upload-store.ts")
let newSpace: typeof import("./shell/new-space.ts")
let live: typeof import("./live.ts")
let resetSpaceStore: () => void = () => {}
let bindSpaceStore: (account: string) => void = () => {}

before(async () => {
  ;({ createRoot } = await import("react-dom/client"))
  server = await createServer({
    server: { middlewareMode: true }, appType: "custom", logLevel: "silent", optimizeDeps: { noDiscovery: true },
    cacheDir: "node_modules/.vite/test-home-dom", resolve: { conditions: ["mirabase-local"] }, ssr: { resolve: { conditions: ["mirabase-local"] } },
  })
  i18n = await server.ssrLoadModule("/src/i18n.ts") as I18n
  ;({ Home } = await server.ssrLoadModule("/src/pages/Home.tsx") as { Home: ComponentType<Props> })
  registry = await server.ssrLoadModule("/src/x/registry.ts") as typeof import("./x/registry.ts")
  needsStore = await server.ssrLoadModule("/src/shell/needs-store.ts") as typeof import("./shell/needs-store.ts")
  held = await server.ssrLoadModule("/src/shell/held.ts") as typeof import("./shell/held.ts")
  routes = await server.ssrLoadModule("/src/routes.ts") as typeof import("./routes.ts")
  store = await server.ssrLoadModule("/src/shell/store.ts") as typeof import("./shell/store.ts")
  visitOf = await server.ssrLoadModule("/src/visit.ts") as typeof import("./visit.ts")
  uploads = await server.ssrLoadModule("/src/shell/upload-store.ts") as typeof import("./shell/upload-store.ts")
  newSpace = await server.ssrLoadModule("/src/shell/new-space.ts") as typeof import("./shell/new-space.ts")
  live = await server.ssrLoadModule("/src/live.ts") as typeof import("./live.ts")
  ;({ resetSpaceStore, bindSpaceStore } = await server.ssrLoadModule("/src/space-store.ts") as typeof import("./space-store.ts"))
})
after(async () => {
  // The page of the last test is taken down first: its timers would keep the window from closing.
  if (root !== undefined) act(() => { root?.unmount() })
  root = undefined
  await server.close()
  await window.happyDOM.close()
})

// ---- The engine: what it holds, and every call it was asked ----
const NOW = new Date()
const ago = (minutes: number): string => new Date(NOW.getTime() - minutes * 60_000).toISOString()
/** Some minutes ago, but never yesterday: Home counts the failures of today, and the run may start just after midnight. */
const today = (minutes: number): string => new Date(Math.max(NOW.getTime() - minutes * 60_000, new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate()).getTime())).toISOString()
/** Midday of a later day: Home counts calendar days, so the hour of the run must not matter. */
const inDays = (days: number): string => new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + days, 12).toISOString()

type World = {
  entries: Record<string, unknown>[]
  memories: Record<string, unknown>[]
  failed: Record<string, unknown>[]
  review: Record<string, unknown>[]
  superseded: Record<string, unknown>[]
  keys: Record<string, unknown>[]
  logs: Record<string, unknown>[]
  /** How many writes find that a file of that name is there. */
  taken: number
  /** The log in pages, newest first, instead of `logs`. */
  logPages: Record<string, unknown>[][] | undefined
  spaces: Record<string, unknown>[]
  capabilities: readonly string[]
  fail: Set<string>
}
const ALL_CAPABILITIES = ["knowledge:read", "knowledge:answer", "knowledge:write", "knowledge:manage", "memory:candidate", "memory:confirm"]
let world: World
let calls: string[]
const entry = (id: string, path: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, space_id: "sp_a", title: path, created_at: ago(300), file: { path, modified_at: ago(300) }, knowledge: { state: "indexed" }, ...more,
})
const memory = (id: string, text: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({ id, text, status: "candidate", space_id: "sp_a", created_at: ago(200), ...more })

function engine(): Record<string, unknown> {
  const answer = <T,>(name: string, value: () => T) => (...args: unknown[]): Promise<T> => {
    calls.push(`${name}(${args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(",")})`)
    return world.fail.has(name) ? Promise.reject(new Error(`${name} is down`)) : Promise.resolve(value())
  }
  const known: Record<string, unknown> = {
    baseUrl: "http://127.0.0.1:4010",
    fetch: (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method === "PUT" ? "PUT" : "fetch"}(${url})`)
      if (init?.method === "PUT") {
        world.taken -= 1
        return Promise.resolve(world.taken >= 0
          ? new Response(JSON.stringify({ error: { code: "precondition_failed", message: "exists" } }), { status: 412 })
          : new Response(JSON.stringify({ entry: { id: "ent_note" }, version_id: "v1" }), { status: 201 }))
      }
      return Promise.reject(new Error("no network in this test"))
    },
    whoami: answer("whoami", () => ({ effective_capabilities: world.capabilities })),
    entry: (id: string) => answer("entry", () => entry(id, `/sources/${id}.md`))(id),
    entriesEverywhere: answer("entriesEverywhere", () => ({ data: world.failed })),
    memoriesEverywhere: answer("memoriesEverywhere", () => ({ data: world.review })),
    more: (what: string, ...rest: unknown[]) => answer(`more:${what}`, () => ({ items: what === "entries" ? world.entries : what === "memories" ? world.memories : what === "superseded" ? world.superseded : [] }))(...rest),
    spaceActivity: answer("spaceActivity", () => ({ data: [] })),
    listKeys: answer("listKeys", () => ({ data: world.keys })),
    requestLogs: (filters: { auth?: string }, cursor?: string) => answer("requestLogs", () => {
      if (filters.auth !== "api_key") return { data: [] }
      if (world.logPages === undefined) return { data: world.logs }
      const page = Number(cursor ?? 0)
      return { data: world.logPages[page] ?? [], ...(page + 1 < world.logPages.length ? { next_cursor: String(page + 1) } : {}) }
    })(filters),
    usage: answer("usage", () => ({ tenant_totals: [] })),
    listSpaces: answer("listSpaces", () => ({ data: world.spaces })),
    mcpConnections: answer("mcpConnections", () => ({ data: [] })),
  }
  // Anything Home is not expected to call is refused and recorded: a write, a key rotation.
  return new Proxy(known, {
    get: (target, name: string) => target[name] ?? ((...args: unknown[]) => { calls.push(`${name}(${JSON.stringify(args)})`); return Promise.reject(new Error(`${name}: not expected`)) }),
  })
}

const SPACE = { id: "sp_a", name: "Product", access_role: "owner", created_at: ago(90_000) }
const session = (role: string): Record<string, unknown> => ({ account_id: "acc", tenant_id: "ten", principal_id: "usr_1", role, providers: [], current_terms_version: "1", terms_accepted: true, created_at: ago(900_000) })

let root: Root | undefined
let ran: string[]
beforeEach(() => {
  if (root !== undefined) act(() => { root?.unmount() })
  root = undefined
  resetSpaceStore()
  needsStore.resetNeeds()
  held.resetHeld()
  uploads.resetUploads()
  live.setLivePaused(false)
  window.sessionStorage.clear()
  window.localStorage.clear()
  window.history.replaceState(null, "", "/?space=sp_a")
  document.body.innerHTML = '<main id="main" tabindex="-1"><div id="root"></div></main>'
  store.bindStore("usr_1")
  store.clearStore()
  calls = []
  ran = []
  world = { entries: [entry("e1", "/policies/returns.md")], memories: [], failed: [], review: [], superseded: [], keys: [], logs: [], logPages: undefined, spaces: [SPACE], capabilities: ALL_CAPABILITIES, taken: 0, fail: new Set() }
  // The pages' verbs are not under test here: Home must reach them through the registry, whatever they do.
  const verb = (id: string, label: string): Record<string, unknown> => ({
    id, label, allowed: () => true,
    run: (items: readonly { id: string }[]) => { ran.push(`${id}:${items.map((item) => item.id).join("+")}`); return Promise.resolve() },
  })
  registry.registerVerbs("memory", () => Promise.resolve([verb("confirm", "verb.confirm"), verb("reject", "verb.reject"), verb("correct", "verb.correct")] as never))
  registry.registerVerbs("file", () => Promise.resolve([verb("reprocess", "verb.reprocess")] as never))
})

const settle = async (ms = 0): Promise<void> => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) }) }

async function mount(role = "owner", props: Props = {}): Promise<HTMLElement> {
  const host = document.getElementById("root") as unknown as HTMLElement
  root = createRoot(host)
  type Value = { language: import("./i18n.ts").Language; t: import("./i18n.ts").Translate; setLanguage: (language: import("./i18n.ts").Language) => void }
  const value: Value = { language: "en", t: i18n.translator("en"), setLanguage: () => undefined }
  await act(async () => {
    root?.render(createElement((i18n.LanguageContext as Context<Value>).Provider, { value },
      createElement(Home, { api: engine(), session: session(role), space: SPACE, spaces: [SPACE], features: undefined, demo: false, ...props })))
  })
  for (let i = 0; i < 4; i += 1) await settle(5)
  return host
}
const question = (host: HTMLElement): HTMLElement => {
  const found = host.querySelector<HTMLElement>('[data-testid="question"]')
  assert.ok(found, "the question's place")
  return found
}
const waiting = (host: HTMLElement): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('[data-testid="waiting"] > li')]
const button = (host: Element, name: string): HTMLButtonElement | undefined => [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === name)
/** What is asked, in its order: every question is put off once. */
async function typesOf(host: HTMLElement): Promise<string[]> {
  const found: string[] = []
  const seen = new Set<string>()
  for (;;) {
    const now = question(host)
    const key = now.dataset["question"] ?? ""
    if (key === "" || seen.has(key)) return found
    seen.add(key)
    found.push(now.dataset["type"] ?? "")
    const later = button(now, "Later")
    if (later === undefined) return found
    await click(later)
  }
}
const places = (host: HTMLElement): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('[data-testid="feed"] > li')]
const keysOf = (host: HTMLElement): (string | undefined)[] => places(host).map((row) => row.dataset["key"])
/** The three seconds between two changes pass at once. */
async function quick(run: () => Promise<void>): Promise<void> {
  const real = globalThis.setTimeout
  globalThis.setTimeout = ((then: () => void, ms?: number) => real(then, ms !== undefined && ms > 900 && ms <= 3000 ? 1 : ms)) as typeof setTimeout
  try { await run() } finally { globalThis.setTimeout = real }
}
/** Waits for a movement to end; the machine may be busy. */
async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; !done() && tries < 200; tries += 1) await settle(20)
}
/** Something changed, and the page heard of it: a decision that was sent reads the lists again. */
async function reread(): Promise<void> {
  await act(async () => { held.hold({ id: "elsewhere", verb: "confirm", label: "x", send: () => Promise.resolve() } as never) })
  await act(async () => { await held.flushHeld() })
  await settle(5)
}
const click = async (element: Element | null | undefined): Promise<void> => {
  assert.ok(element, "the control is on the page")
  await act(async () => { (element as HTMLElement).click() })
  await settle(5)
}
const key = async (target: Element, name: string): Promise<void> => {
  await act(async () => { target.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }) as unknown as Event) })
  await settle(5)
}

test("one question at a time; behind it memories, failed files, keys, failing agents and other Spaces, two of each", async () => {
  world.review = [memory("m1", "Refund window is 45 days"), memory("m2", "Carrier is DHL"), memory("m3", "Third"), memory("m4", "Fourth"), memory("x1", "elsewhere", { space_id: "sp_b" })]
  world.failed = [entry("f1", "/in/a.pdf", { knowledge: { state: "failed" } }), entry("f2", "/in/b.pdf", { knowledge: { state: "failed" } }), entry("f3", "/in/c.pdf", { knowledge: { state: "failed" } })]
  world.keys = [{ id: "key_1", name: "ci-deploy", created_at: ago(9000), expires_at: inDays(3) }, { id: "key_2", name: "far", created_at: ago(9000), expires_at: inDays(40) }]
  world.logs = [1, 2, 3].map((n) => ({ id: `r${String(n)}`, key_id: "key_9", key_name: "support-bot", principal_id: "p", client: "api", status: 429, created_at: today(n), route: "POST /v2/context" }))
  world.spaces = [SPACE, { id: "sp_b", name: "Research", access_role: "owner", created_at: ago(1) }]
  const host = await mount()
  assert.match(question(host).textContent ?? "", /Refund window is 45 days/u)
  assert.doesNotMatch(question(host).textContent ?? "", /DHL/u)
  // Four lines beside it, the last one for the rest. A line that stands for several counts as that many.
  assert.deepEqual(waiting(host).map((row) => row.dataset["type"]), ["memory", "moreReview", "failed", "rest"])
  assert.match(waiting(host)[3]?.textContent ?? "", /5 others/u)
  assert.match(host.querySelector(".x-home-waiting .x-lab")?.textContent ?? "", /9 more/u)
  // A line of the list becomes the question.
  await click(waiting(host)[2]?.querySelector("button"))
  assert.equal(question(host).dataset["question"], "failed:f1")
  await click(waiting(host).find((row) => row.dataset["type"] === "memory")?.querySelector("button"))
  assert.deepEqual(await typesOf(host), ["memory", "memory", "moreReview", "failed", "failed", "moreFailed", "key", "agent", "space"])
})

test("what the bigger questions say, and where they lead", async () => {
  world.keys = [{ id: "key_1", name: "ci-deploy", created_at: ago(9000), expires_at: inDays(3) }]
  world.logs = [1, 2, 3].map((n) => ({ id: `r${String(n)}`, key_id: "key_9", key_name: "support-bot", principal_id: "p", client: "api", status: 429, created_at: today(n), route: "POST /v2/context" }))
  world.review = [memory("x1", "elsewhere", { space_id: "sp_b" })]
  world.spaces = [SPACE, { id: "sp_b", name: "Research", access_role: "owner", created_at: ago(1) }]
  const host = await mount()
  assert.match(question(host).textContent ?? "", /ci-deploy.*3 days/u)
  await click(button(question(host), "Later"))
  assert.match(question(host).textContent ?? "", /support-bot.*3/u)
  await click(button(question(host), "Later"))
  assert.match(question(host).textContent ?? "", /Research/u)
  assert.equal(question(host).querySelector("a")?.getAttribute("href"), "/?space=sp_b")
})

test("nothing to do: the question's place says so and keeps its height; what changed is under it", async () => {
  const host = await mount()
  assert.equal(question(host).dataset["question"], "")
  assert.match(question(host).textContent ?? "", /Nothing waits for you/u)
  assert.equal(question(host).querySelector("button"), null)
  assert.equal(waiting(host).length, 0)
  assert.ok(host.querySelector('[data-block="activity"]'))
})

test("a key that expires leads to that key by the page's name, whether an agent uses it or not, and rotates nothing itself", async () => {
  world.keys = [{ id: "key_1", name: "ci-deploy", created_at: ago(9000), expires_at: inDays(2) }]
  const host = await mount()
  const link = question(host).querySelector("a")
  assert.equal(link?.textContent?.trim(), "Open Agents")
  assert.equal(link?.getAttribute("href"), "/agents?open=key:key_1")
  assert.equal(question(host).querySelector("button"), null)
  assert.deepEqual(calls.filter((call) => /rotate|createKey|revoke|deleteKey|updateKey/iu.test(call)), [])
})

test("the lines for more keys, here and in other Spaces, lead to a list with the keys that agents use", async () => {
  world.keys = [1, 2, 3].map((n) => ({ id: `key_${String(n)}`, name: `k${String(n)}`, created_at: ago(9000), expires_at: inDays(2) }))
  world.keys.push({ id: "key_b", name: "b", created_at: ago(9000), expires_at: inDays(2), allowed_space_ids: ["sp_b"] })
  const host = await mount()
  const links: Record<string, string | null | undefined> = {}
  for (let n = 0; n < 4; n += 1) {
    links[question(host).dataset["type"] ?? ""] = question(host).querySelector("a")?.getAttribute("href")
    await click(button(question(host), "Later"))
  }
  assert.deepEqual([links["moreKeys"], links["otherKeys"]], ["/agents?expiring=1", "/agents?scope=all&expiring=1"])
})

test("a memory's Confirm, Reject and Correct are the registry's verbs for that memory", async () => {
  world.review = [memory("m1", "Refund window is 45 days"), memory("m2", "Carrier is DHL")]
  const host = await mount()
  assert.deepEqual([...question(host).querySelectorAll("button")].map((item) => item.textContent?.trim()), ["Confirm", "Reject", "Correct", "Later"])
  assert.equal(host.querySelectorAll('[data-primary="true"]').length, 1, "one solid action on the page")
  await click(question(host).querySelector('[data-verb="confirm"]'))
  await click(waiting(host)[0]?.querySelector("button"))
  await click(question(host).querySelector('[data-verb="reject"]'))
  assert.deepEqual(ran, ["confirm:m1", "reject:m2"])
  // Home itself wrote nothing.
  assert.deepEqual(calls.filter((call) => /confirm|reject|patch|update|delete/iu.test(call)), [])
})

test("the focus is not taken when Home loads; Y, N and E answer once the person is on the question", async () => {
  world.review = [memory("m1", "Refund window is 45 days"), memory("m2", "Carrier is DHL")]
  const host = await mount()
  assert.equal(host.contains(document.activeElement), false, "nothing on the page has the focus")
  // A letter typed now decides nothing: nobody is on the question.
  await key(document.body, "y")
  assert.deepEqual(ran, [])
  assert.equal(question(host).tabIndex, 0)
  await act(async () => { question(host).focus() })
  await key(question(host), "y")
  assert.deepEqual(ran, ["confirm:m1"])
  await click(waiting(host)[0]?.querySelector("button"))
  assert.equal(document.activeElement === (question(host) as unknown as Element), true, "a question that was chosen has the focus")
  await key(question(host), "n")
  await key(question(host), "e")
  assert.deepEqual(ran, ["confirm:m1", "reject:m2", "correct:m2"])
})

test("a decision that is held brings the next question and says so in the bar; Undo asks again", async () => {
  world.review = [memory("m1", "Refund window is 45 days"), memory("m2", "Carrier is DHL"), memory("m3", "Third")]
  let sent = 0
  const hold = (id: string, verb: string) => ({ id: `memory:${id}`, verb, label: "a decision", send: () => { sent += 1; return Promise.resolve() } })
  registry.registerVerbs("memory", () => Promise.resolve([{ id: "confirm", label: "verb.confirm", allowed: () => true, run: (items: readonly { id: string }[]) => { held.hold(hold(items[0]?.id ?? "", "confirm") as never); return Promise.resolve() } }] as never))
  const host = await mount()
  await act(async () => { question(host).querySelector<HTMLElement>('[data-verb="confirm"]')?.focus() })
  await click(question(host).querySelector('[data-verb="confirm"]'))
  assert.equal(question(host).dataset["question"], "memory:m2")
  assert.equal(document.activeElement === (question(host) as unknown as Element), true, "whoever answered is on the next question")
  const note = host.querySelector('[data-testid="home-bar-note"]')
  assert.match(note?.textContent ?? "", /Confirming/u)
  await click(host.querySelector('[data-testid="home-bar-note"] button'))
  assert.equal(sent, 0, "nothing was sent")
  assert.equal(question(host).dataset["question"], "memory:m1")
  assert.doesNotMatch(host.querySelector('[data-testid="home-bar-note"]')?.textContent ?? "", /Confirming/u)
})

test("the question stays while newer ones arrive", async () => {
  world.review = [memory("m1", "Refund window is 45 days")]
  const host = await mount()
  world.review = [memory("m9", "Newer", { created_at: ago(0) }), memory("m8", "New", { created_at: ago(1) }), ...world.review]
  await act(async () => { needsStore.refreshNeeds() })
  await settle(20)
  assert.equal(question(host).dataset["question"], "memory:m1")
  assert.ok(waiting(host).length > 0, "the new ones wait behind it")
})

test("Ignore takes a failed file off the list and remembers it for the Space", async () => {
  world.failed = [entry("f1", "/in/a.pdf", { knowledge: { state: "failed" } }), entry("f2", "/in/b.pdf", { knowledge: { state: "failed" } })]
  const host = await mount()
  assert.equal(question(host).dataset["question"], "failed:f1")
  assert.equal(question(host).querySelector('[data-verb="reprocess"]')?.textContent?.trim(), "Reprocess")
  await click(button(question(host), "Ignore"))
  assert.equal(question(host).dataset["question"], "failed:f2")
  assert.equal(waiting(host).length, 0)
  assert.deepEqual(store.stored<readonly string[]>("ignored.sp_a", [])[0](), ["f1"])
  assert.deepEqual(calls.filter((call) => /delete|trash|reprocess/iu.test(call)), [])
})

test("Reprocess on the question about the rest runs the file verb over the files that have no question of their own", async () => {
  world.failed = ["f1", "f2", "f3", "f4"].map((id) => entry(id, `/in/${id}.pdf`, { knowledge: { state: "failed" } }))
  const host = await mount()
  await click(waiting(host).find((row) => row.dataset["type"] === "moreFailed")?.querySelector("button"))
  await click(question(host).querySelector('[data-verb="reprocess"]'))
  assert.deepEqual(ran, ["reprocess:f3+f4"])
})

test("a Member sees no keys, no agents and no link to Activity, and nothing about them is asked", async () => {
  world.review = [memory("m1", "Refund window is 45 days")]
  world.keys = [{ id: "key_1", name: "ci-deploy", created_at: ago(9000), expires_at: inDays(2) }]
  world.logs = [{ id: "r1", key_id: "key_9", key_name: "support-bot", principal_id: "p", client: "api", status: 500, created_at: today(1), route: "POST /v2/context" }]
  const host = await mount("member")
  assert.deepEqual(await typesOf(host), ["memory"])
  assert.equal(host.querySelector('[data-block="activity"] .x-home-head a'), null)
  assert.deepEqual(calls.filter((call) => /listKeys|requestLogs|usage|billingAlerts/u.test(call)), [])
  // The same Space for an Owner shows them.
  act(() => { root?.unmount() })
  root = undefined
  document.body.innerHTML = '<main id="main" tabindex="-1"><div id="root"></div></main>'
  const owner = await mount("owner")
  assert.deepEqual(await typesOf(owner), ["memory", "key", "agent"])
  assert.ok(owner.querySelector('[data-block="activity"] .x-home-head a'))
})

test("what changed since the last visit is in ink, the rest is quiet; the bar says when that visit was", async () => {
  // Someone who was here 100 minutes ago and comes back now: the visit before this one ended then.
  visitOf.touchVisit(window.localStorage as unknown as Storage, "usr_back", new Date(NOW.getTime() - 100 * 60_000))
  world.entries = [entry("new", "/a/new.md", { created_at: ago(10), file: { path: "/a/new.md", modified_at: ago(10) } }), entry("old", "/b/old.md", { created_at: ago(400), file: { path: "/b/old.md", modified_at: ago(400) } })]
  const host = await mount("owner", { session: { ...session("owner"), principal_id: "usr_back" } })
  assert.deepEqual(places(host).map((row) => [row.dataset["key"], row.dataset["fresh"]]), [["file:new", "true"], ["file:old", undefined]])
  assert.match(host.querySelector('[data-testid="home-bar-note"]')?.textContent ?? "", /^Last visit /u)
})

test("more news than there are places is counted once, in the link to Activity; a Member gets the number alone", async () => {
  visitOf.touchVisit(window.localStorage as unknown as Storage, "usr_back", new Date(NOW.getTime() - 100 * 60_000))
  world.entries = Array.from({ length: 11 }, (_, n) => entry(`n${String(n)}`, `/d${String(n)}/a.md`, { created_at: ago(10 + n), file: { path: `/d${String(n)}/a.md`, modified_at: ago(10 + n) } }))
  const props = { session: { ...session("owner"), principal_id: "usr_back" } }
  const host = await mount("owner", props)
  assert.equal(places(host).length, 8)
  assert.equal(host.querySelector('[data-block="activity"] .x-home-head a')?.textContent, "3 more in Activity")
})

/** Files in folders of their own, the first the newest. */
const spread = (ids: readonly string[], from = 200): Record<string, unknown>[] => ids.map((id, n) => entry(id, `/${id}/a.md`, { created_at: ago(from + n), file: { path: `/${id}/a.md`, modified_at: ago(from + n) } }))

test("a new change takes the place of the oldest; the other rows do not move", async () => {
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"]
  world.entries = spread(ids)
  const host = await mount()
  assert.deepEqual(keysOf(host), ids.map((id) => `file:${id}`))
  await quick(async () => {
    world.entries = [...spread(["new"], 1), ...world.entries]
    await reread()
    await until(() => keysOf(host).includes("file:new"))
  })
  assert.deepEqual(keysOf(host), [...ids.slice(0, 7), "new"].map((id) => `file:${id}`))
})

test("many changes come one place at a time, never two at once", async () => {
  world.entries = spread(["a", "b", "c", "d", "e", "f", "g", "h"])
  const host = await mount()
  const before = keysOf(host)
  world.entries = [...spread(Array.from({ length: 300 }, (_, n) => `z${String(n)}`), 1).map((item) => ({ ...item, created_at: ago(1), file: { path: `/${String(item["id"])}/a.md`, modified_at: ago(1) } })), ...world.entries]
  await reread()
  await until(() => keysOf(host).some((now, at) => now !== before[at]))
  await settle(250)
  assert.equal(keysOf(host).filter((now, at) => now !== before[at]).length, 1, "the next one is three seconds away")
})

test("Pause keeps the picture; Resume lets it catch up", async () => {
  world.entries = spread(["a", "b"])
  const host = await mount()
  await quick(async () => {
    await click(button(host, "Pause"))
    assert.match(host.querySelector('[data-testid="home-bar-note"]')?.textContent ?? "", /Paused/u)
    world.entries = [...spread(["new"], 1), ...world.entries]
    await reread()
    await settle(250)
    assert.deepEqual(keysOf(host), ["file:a", "file:b"])
    await click(button(host, "Resume"))
    await until(() => keysOf(host).includes("file:new"))
  })
  assert.deepEqual(keysOf(host), ["file:a", "file:b", "file:new"])
})

test("Home opened again draws the lists it had at once, then what is new", async () => {
  bindSpaceStore("ten:usr_1")
  const first = await mount()
  const had = places(first).map((row) => row.textContent)
  assert.ok(had.length > 0, "a row of the first visit")
  act(() => { root?.unmount() })
  // The second read does not answer yet: what is drawn is what was kept.
  let answer: (value: unknown) => void = () => undefined
  const slow = new Proxy(engine(), { get: (target, name: string) => (name === "more" ? (what: string) => (what === "entries" ? new Promise((resolve) => { answer = resolve }) : Promise.resolve({ items: [] })) : target[name]) })
  const again = await mount("owner", { api: slow })
  assert.deepEqual(places(again).map((row) => row.textContent), had)
  await act(async () => { answer({ items: [...world.entries, entry("e2", "/policies/new.md", { file: { path: "/policies/new.md", modified_at: ago(1) } })] }) })
  await settle(5)
  // The row that stood there stays where it is; what is new joins it.
  assert.deepEqual(keysOf(again), ["file:e1", "file:e2"])
  assert.match(places(again)[0]?.textContent ?? "", /returns\.md/)
  assert.match(places(again)[1]?.textContent ?? "", /new\.md/)
})

test("the row a person is on is not taken from under them", async () => {
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"]
  world.entries = spread(ids)
  const host = await mount()
  await act(async () => { places(host)[7]?.querySelector<HTMLElement>("a")?.focus() })
  await quick(async () => {
    world.entries = [...spread(["new"], 1), ...world.entries]
    await reread()
    await settle(250)
    assert.deepEqual(keysOf(host), ids.map((id) => `file:${id}`))
    await act(async () => { places(host)[7]?.querySelector<HTMLElement>("a")?.blur() })
    await until(() => keysOf(host).includes("file:new"))
  })
  assert.equal(keysOf(host)[7], "file:new")
})

test("a memory row shows the part that changed and the old value struck; one that waits carries the question's square", async () => {
  world.memories = [memory("m2", "Returns are accepted within 45 days", { status: "confirmed", supersedes: "m1", created_at: ago(1) }), memory("m3", "Carrier is DHL", { created_at: ago(2) })]
  world.superseded = [memory("m1", "Returns are accepted within 30 days", { status: "superseded" })]
  world.review = [world.memories[1] as Record<string, unknown>]
  const host = await mount()
  const [first, second] = places(host)
  assert.equal(first?.querySelector("b")?.textContent, "45")
  assert.equal(first?.querySelector("s")?.textContent, "30")
  assert.equal(first?.querySelector(".x-home-square"), null)
  assert.ok(second?.querySelector(".x-home-square"))
})

test("a memory timeout leaves files and failed uploads visible, then both parts recover", async () => {
  const { ApiError } = await server.ssrLoadModule("/src/api.ts") as typeof import("./api.ts")
  const base = engine()
  let slow = true
  const timeout = (): Promise<never> => Promise.reject(new ApiError(504, "deadline_exceeded", "deadline"))
  const api = new Proxy(base, { get: (target, name: string) => {
    if (slow && name === "memoriesEverywhere") return timeout
    if (slow && name === "more") return (kind: string) => kind === "memories" ? timeout() : (target[name] as (what: string) => unknown)(kind)
    return target[name]
  } })
  world.failed = [entry("f1", "/reports/q4.pdf", { knowledge: { state: "failed" } })]
  world.memories = [memory("m1", "Ship on Friday")]
  const host = await mount("owner", { api })
  assert.ok(host.querySelector('[data-testid="feed"] [data-type="file"]'))
  assert.equal(question(host).dataset["question"], "failed:f1")
  assert.match(host.querySelector(".x-home-partial")?.textContent ?? "", /memor/i)
  const warning = host.querySelector('[data-block="activity"] [role="alert"]')
  assert.match(warning?.textContent ?? "", /memor/i)
  assert.doesNotMatch(warning?.textContent ?? "", /narrow the search/i)
  slow = false
  await click(warning?.querySelector("button"))
  assert.ok(host.querySelector('[data-testid="feed"] [data-type="memory"]'))
  assert.equal(host.querySelector('[data-block="activity"] [role="alert"]'), null)
  await click(host.querySelector(".x-home-partial button"))
  assert.equal(host.querySelector(".x-home-partial"), null)
})

test("a slow memory list does not block files and cannot start a history read after leaving", async () => {
  let finish: (value: unknown) => void = () => undefined
  const api = new Proxy(engine(), { get: (target, name: string) => name === "more" ? (kind: string) => (
    kind === "memories" ? new Promise((resolve) => { finish = resolve }) : (target[name] as (what: string) => unknown)(kind)
  ) : target[name] })
  const host = await mount("owner", { api })
  await settle(180)
  assert.ok(host.querySelector('[data-testid="feed"] [data-type="file"]'))
  assert.ok(host.querySelector('[data-block="activity"] [role="status"]'))
  act(() => { root?.unmount() })
  root = undefined
  await act(async () => { finish({ items: [memory("m2", "Friday", { supersedes: "m1" })] }) })
  assert.equal(calls.some((call) => call.startsWith("more:superseded(")), false)
})

test("optional history cannot hold back current changes", async () => {
  world.memories = [memory("m2", "Friday", { supersedes: "m1" })]
  const api = new Proxy(engine(), { get: (target, name: string) => name === "more" ? (kind: string) => (
    kind === "superseded" ? new Promise(() => {}) : (target[name] as (what: string) => unknown)(kind)
  ) : target[name] })
  const host = await mount("owner", { api })
  await settle(180)
  assert.deepEqual(keysOf(host), ["memory:m2", "file:e1"])
  assert.equal(host.querySelector('[data-block="activity"] [role="status"]'), null)
})

test("a refresh keeps the old text of a memory while the history is read again", async () => {
  world.memories = [memory("m2", "Returns are accepted within 45 days", { supersedes: "m1", created_at: ago(1) })]
  world.superseded = [memory("m1", "Returns are accepted within 30 days", { status: "superseded" })]
  let slow = false
  const api = new Proxy(engine(), { get: (target, name: string) => name === "more" ? (kind: string) => (
    slow && kind === "superseded" ? new Promise(() => {}) : (target[name] as (what: string) => unknown)(kind)
  ) : target[name] })
  const host = await mount("owner", { api })
  assert.equal(host.querySelector('[data-type="memory"] s')?.textContent, "30")
  await quick(async () => {
    slow = true
    await reread()
    await settle(250)
    assert.equal(host.querySelector('[data-type="memory"] s')?.textContent, "30")
  })
})

test("a refresh in which one list fails keeps the rows that list had", async () => {
  world.memories = [memory("m1", "Ship on Friday")]
  const host = await mount()
  const had = keysOf(host)
  assert.ok(had.includes("memory:m1") && had.includes("file:e1"))
  await quick(async () => {
    world.fail.add("more:memories")
    await reread()
    await settle(250)
    assert.deepEqual(keysOf(host), had)
    assert.match(host.querySelector('[data-block="activity"] [role="alert"]')?.textContent ?? "", /memor/i)
  })
})

test("a file that changed does not keep the name of who changed it before", async () => {
  const { mergeFeed } = await server.ssrLoadModule("/src/pages/home/Feed.tsx") as typeof import("./pages/home/Feed.tsx")
  const lists = (entries: unknown[], more: object = {}) => ({ entries, memories: [], entriesComplete: true, memoriesComplete: true, superseded: [], actors: undefined, ...more }) as unknown as Parameters<typeof mergeFeed>[1]
  const shown = lists([{ id: "a", updated_at: "1" }, { id: "b", updated_at: "1" }], { actors: new Map([["a", "Dana"], ["b", "Sam"]]) })
  const merged = mergeFeed(shown, lists([{ id: "a", updated_at: "1" }, { id: "b", updated_at: "2" }], { enriching: true }))
  assert.deepEqual([...merged.actors ?? []], [["a", "Dana"]])
})

test("a slow review check is pending, without a retry or an all-clear", async () => {
  const api = new Proxy(engine(), { get: (target, name: string) => name === "memoriesEverywhere" ? () => new Promise(() => {}) : target[name] })
  const host = await mount("owner", { api })
  await settle(2600)
  assert.match(question(host).textContent ?? "", /loading/i)
  assert.equal(button(question(host), "Retry"), undefined)
  assert.ok(host.querySelector('[data-testid="feed"] [data-type="file"]'))
})

test("a file failure leaves recent memories visible, without a history read for new memories", async () => {
  world.fail.add("more:entries")
  world.memories = [memory("m1", "Ship on Friday")]
  const host = await mount()
  assert.ok(host.querySelector('[data-testid="feed"] [data-type="memory"]'))
  assert.match(host.querySelector('[data-block="activity"] [role="alert"]')?.textContent ?? "", /file/i)
  assert.equal(calls.some((call) => call.startsWith("more:superseded(")), false)
})

test("both feed sources failing cannot be mistaken for an empty Space", async () => {
  world.fail.add("more:entries")
  world.fail.add("more:memories")
  const host = await mount()
  assert.ok(host.querySelector('[data-block="activity"] [role="alert"] button'))
  assert.equal(host.querySelector('[data-mode="setup"]'), null)
})

test("the feed that cannot be read says so with Retry, and reads again", async () => {
  world.fail.add("more:entries")
  const host = await mount()
  const alert = host.querySelector('[data-block="activity"] [role="alert"]')
  assert.match(alert?.textContent ?? "", /File changes could not be loaded/u)
  assert.equal(host.querySelector('[data-mode="setup"]'), null)
  world.fail.clear()
  await click(alert?.querySelector("button"))
  assert.ok(host.querySelector('[data-testid="feed"] [data-type="file"]'))
})

test("checks that cannot be read leave one line with Retry, not an empty promise", async () => {
  world.fail.add("listKeys")
  world.review = [memory("m1", "Refund window is 45 days")]
  const host = await mount()
  assert.deepEqual(await typesOf(host), ["memory"])
  const partial = host.querySelector(".x-home-partial")
  assert.ok(partial?.querySelector("button"))
  world.fail.clear()
  world.keys = [{ id: "key_1", name: "ci-deploy", created_at: ago(9000), expires_at: inDays(2) }]
  await click(partial?.querySelector("button"))
  assert.deepEqual(await typesOf(host), ["memory", "key"])
  assert.equal(host.querySelector(".x-home-partial"), null)
})

test("needs that could not be read say so at once, and Retry reads them again", async () => {
  world.fail.add("memoriesEverywhere")
  const host = await mount()
  assert.match(question(host).textContent ?? "", /could not be read/u, "said without waiting for a timeout, and not as nothing to do")
  world.fail.clear()
  world.review = [memory("m1", "Refund window is 45 days")]
  await click(button(question(host), "Retry"))
  assert.deepEqual(await typesOf(host), ["memory"])
  assert.equal(host.querySelector(".x-home-partial"), null)
})

test("Home shares the frame's fresh read even when the review check timed out", async () => {
  const shared = engine()
  world.fail.add("memoriesEverywhere")
  await needsStore.loadNeeds(shared as unknown as import("./shell/needs-store.ts").NeedsApi)
  const host = await mount("owner", { api: shared })
  assert.equal(calls.filter((call) => call.startsWith("memoriesEverywhere(")).length, 1)
  assert.ok(button(question(host), "Retry"))
})

test("Home reads the needs once when it is first opened, and again when it is opened again", async () => {
  const reads = (): number => calls.filter((call) => call.startsWith("memoriesEverywhere(")).length
  const shared = engine()
  await mount("owner", { api: shared })
  assert.equal(reads(), 1)
  act(() => { root?.unmount() })
  root = undefined
  world.review = [memory("m1", "Refund window is 45 days")]
  const host = await mount("owner", { api: shared })
  assert.equal(reads(), 2)
  assert.deepEqual(await typesOf(host), ["memory"])
})

test("a file several memories came from is read once", async () => {
  world.review = ["m1", "m2", "m3"].map((id) => memory(id, id, { entry_id: "far" }))
  const host = await mount()
  assert.match(question(host).textContent ?? "", /sources\/far\.md/u)
  await click(button(question(host), "Later"))
  assert.match(question(host).textContent ?? "", /sources\/far\.md/u)
  assert.deepEqual(calls.filter((call) => call.startsWith("entry(")), ["entry(far)"])
})

test("a decision that was sent, and files that arrived, read the lists of Home again", async () => {
  const host = await mount()
  const reads = (): number => calls.filter((call) => call.startsWith("more:entries(")).length
  const before = reads()
  await act(async () => { held.hold({ id: "m1", verb: "confirm", text: "Confirmed", commit: () => Promise.resolve() } as never) })
  await act(async () => { await held.flushHeld() })
  await settle(5)
  assert.equal(reads(), before + 1)
  // Two files: read when both have arrived, not after each.
  world.entries = [...world.entries, entry("e2", "/in/a.md", { created_at: ago(1), file: { path: "/in/a.md", modified_at: ago(1) } })]
  await act(async () => { uploads.queueUpload([new File(["a"], "a.md"), new File(["b"], "b.md")], { spaceId: "sp_a", folder: "/" }) })
  const [first, second] = uploads.uploadQueue().items
  await act(async () => { uploads.updateUpload(first?.id ?? "", { state: "done" }) })
  await settle(5)
  assert.equal(reads(), before + 1)
  await act(async () => { uploads.updateUpload(second?.id ?? "", { state: "done" }) })
  await settle(5)
  assert.equal(reads(), before + 2)
  assert.ok(keysOf(host).includes("file:e2"))
})

test("a file that has just arrived is looked at again until it is ready; an old one that hangs is not", async () => {
  const real = globalThis.setInterval
  let watching = 0
  // The ten seconds between two looks pass at once here.
  globalThis.setInterval = ((run: () => void, ms?: number) => { if (ms === 10_000) watching += 1; return real(run, ms === 10_000 ? 5 : ms) }) as typeof setInterval
  const looks = (): number => calls.filter((call) => call.startsWith("more:entries(")).length
  try {
    world.entries = [entry("old", "/in/hangs.md", { knowledge: { state: "readable" } })]
    await mount()
    assert.equal(watching, 0)
    act(() => { root?.unmount() })
    root = undefined
    document.body.innerHTML = '<main id="main" tabindex="-1"><div id="root"></div></main>'
    const arrived = (state: string) => [entry("new", "/in/new.md", { created_at: ago(1), file: { path: "/in/new.md", modified_at: ago(1) }, knowledge: { state } })]
    world.entries = arrived("readable")
    const host = await mount()
    assert.equal(watching, 1)
    world.entries = arrived("indexed")
    const parsing = (): boolean => /Parsing/u.test(host.querySelector('[data-testid="feed"]')?.textContent ?? "")
    await until(() => !parsing())
    assert.equal(parsing(), false)
    const before = looks()
    await settle(40)
    assert.equal(looks(), before, "ready: nothing more is asked")
  } finally { globalThis.setInterval = real }
})

test("who may not confirm a memory, or not write a file, is not asked to", async () => {
  world.review = [memory("m1", "Refund window is 45 days")]
  world.failed = [entry("f1", "/in/a.pdf", { knowledge: { state: "failed" } })]
  world.capabilities = ["knowledge:read", "knowledge:write", "memory:candidate"]
  assert.deepEqual(await typesOf(await mount("member")), ["failed"])
  act(() => { root?.unmount() })
  root = undefined
  needsStore.resetNeeds()
  document.body.innerHTML = '<main id="main" tabindex="-1"><div id="root"></div></main>'
  world.capabilities = ALL_CAPABILITIES
  const reader = { ...SPACE, access_role: "viewer" }
  world.spaces = [reader]
  const host = await mount("member", { space: reader, spaces: "ready" })
  assert.equal(question(host).dataset["question"], "", "a Space they only read")
})

test("Ask opens its field in the page and puts the person in it", async () => {
  const host = await mount()
  assert.equal(host.querySelector(".x-home-ask input"), null)
  await click(button(host, "Ask"))
  const field = host.querySelector<HTMLInputElement>(".x-home-ask input")
  assert.equal(field?.placeholder, "Ask Product")
  assert.equal(document.activeElement === (field as unknown as Element), true)
})

test("an address that asks opens the field at once: disabled while Home is read, then the question is sent", async () => {
  // The lists of the Space do not answer yet: it may still turn out to be a new one.
  let answer: (() => void) | undefined
  const slow = new Proxy(engine(), {
    get: (target, name: string) => name !== "more" ? target[name] : (...args: unknown[]) => new Promise((resolve) => { const go = answer; answer = () => { go?.(); resolve((target["more"] as (...rest: unknown[]) => unknown)(...args)) } }),
  })
  window.history.replaceState(null, "", "/?space=sp_a&q=refunds&run=1")
  const host = await mount("owner", { api: slow })
  const field = (): HTMLInputElement | null => host.querySelector<HTMLInputElement>(".x-home-ask input")
  assert.equal(field()?.disabled, true)
  assert.equal(field()?.placeholder, "Ask Product")
  // A question that came with the address waits for the field; it is not lost.
  assert.match(window.location.search, /run=1/u)
  await act(async () => { answer?.() })
  await settle(5)
  assert.equal(field()?.disabled, false)
  assert.doesNotMatch(window.location.search, /run=1/u)
  assert.ok(calls.some((call) => call.startsWith("fetch(") && /retrieval/u.test(call)), "asked once the field was ready")
})

test("an empty Space: who sets up sees the three steps; a Member is told who can add files; its owner connects an agent", async () => {
  world.entries = []
  const host = await mount()
  const steps = [...host.querySelectorAll('[data-testid="setup"] .x-home-step')]
  assert.equal(steps.length, 3)
  assert.equal(host.querySelectorAll('[data-primary="true"]').length, 1, "one solid action")
  assert.match(host.querySelector('[data-testid="home-bar-note"]')?.textContent ?? "", /0 of 3/u)
  // The question waits for the first file, and says so.
  const ask = steps[1]?.querySelector("input")
  assert.equal(ask?.disabled, true)
  assert.match(steps[1]?.textContent ?? "", /once a file is ready/u)
  act(() => { root?.unmount() })
  root = undefined
  document.body.innerHTML = '<main id="main" tabindex="-1"><div id="root"></div></main>'
  world.capabilities = ["knowledge:read", "knowledge:answer"]
  const invited = { ...SPACE, access_role: "editor" }
  world.spaces = [invited]
  const member = await mount("member", { space: invited })
  assert.equal(member.querySelector('[data-testid="setup"]'), null)
  assert.match(member.querySelector('[data-block="activity"]')?.textContent ?? "", /Ask the Space owner to add files\./u)
  assert.equal(member.querySelector('[data-block="activity"] button'), null)
  act(() => { root?.unmount() })
  root = undefined
  document.body.innerHTML = '<main id="main" tabindex="-1"><div id="root"></div></main>'
  world.spaces = [SPACE]
  const owner = await mount("member")
  const empty = owner.querySelector('[data-block="activity"] .x-home-state')
  assert.equal(empty?.textContent?.trim(), "This Space is empty.Connect an agent", "the owner is not sent to the owner")
  assert.equal(empty?.querySelector("a")?.getAttribute("href"), "/agents?connect=1")
})

test("a note written on Home goes under the folder its writer is limited to, and never over another note", async () => {
  world.entries = []
  world.taken = 1
  const space = { ...SPACE, access_role: "editor", write_root: "/team/dana/" }
  world.spaces = [space]
  const host = await mount("owner", { space })
  await click([...host.querySelectorAll('[data-testid="setup"] [role="radio"]')].find((way) => /note/iu.test(way.textContent ?? "")))
  const field = host.querySelector<HTMLTextAreaElement>("#x-home-note")
  assert.ok(field)
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field) as object, "value")?.set?.call(field, "Returns go to dock 4.")
    field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event)
  })
  await click(host.querySelector('.x-home-note [type="submit"]'))
  const written = calls.filter((call) => call.startsWith("PUT(")).map((call) => decodeURIComponent(call))
  assert.equal(written.length, 2)
  assert.match(written[0] ?? "", /\/team\/dana\/notes\/note-\d{4}-\d\d-\d\d-\d{4}\.md/u)
  assert.match(written[1] ?? "", /\/team\/dana\/notes\/note-\d{4}-\d\d-\d\d-\d{6}\.md/u, "the seconds make it another name")
  assert.equal(host.querySelector('.x-home-note [role="alert"]') === null, true)
})

test("no Space: one action for who may create one, which opens the form; none for a Member", async () => {
  let asked = 0
  const stop = newSpace.onNewSpace(() => { asked += 1 })
  const host = await mount("owner", { space: undefined, spaces: "none" })
  await click(host.querySelector('[data-testid="no-space"] button'))
  stop()
  assert.equal(asked, 1)
  act(() => { root?.unmount() })
  root = undefined
  document.body.innerHTML = '<main id="main" tabindex="-1"><div id="root"></div></main>'
  const member = await mount("member", { space: undefined, spaces: "none" })
  assert.ok(member.querySelector('[data-testid="no-space"]'))
  assert.equal(member.querySelector('[data-testid="no-space"] :is(a, button)'), null)
})

/** Runs with an edition whose console adds no content (`fileAdds: false`): agents and keys do. */
async function withoutAdds(run: () => Promise<void>): Promise<void> {
  const { edition } = await server.ssrLoadModule("/src/edition/local.tsx") as { edition: { fileAdds?: boolean } }
  edition.fileAdds = false
  try { await run() } finally { delete edition.fileAdds }
}

test("where the console adds no content, the first step leads to connecting an agent and offers no upload or note", async () => {
  await withoutAdds(async () => {
    world.entries = []
    const host = await mount()
    const first = host.querySelector('[data-testid="setup"] [data-step="1"]') as unknown as HTMLElement
    assert.ok(first, "the first step")
    assert.equal(first.querySelector(".x-seg"), null, "no choice between ways that do not work here")
    assert.equal(first.querySelector('input[type="file"], textarea, .x-home-drop'), null)
    assert.ok(![...first.querySelectorAll("button")].some((button) => /Upload files|Save/u.test(button.textContent ?? "")))
    const link = first.querySelector("a") as unknown as HTMLAnchorElement
    assert.equal(link?.getAttribute("href"), routes.placeHref("agents.connect"))
    assert.match(first.textContent ?? "", /agent/iu)
    // The steps are in the order they can be done, and nothing on the page speaks of adding files here.
    assert.deepEqual([...host.querySelectorAll('[data-testid="setup"] h3')].map((title) => title.textContent), ["Connect an agent", "Let an agent write", "Ask a question"])
    assert.equal(host.querySelectorAll('[data-primary="true"]').length, 1, "one solid action")
  })
})

test("?start=add goes where content can be added: Files, a connected agent, or Files without a question", async () => {
  const away = async (props: Props = {}): Promise<string> => {
    act(() => { root?.unmount() })
    root = undefined
    uploads.resetUploads()
    document.body.innerHTML = '<main id="main" tabindex="-1"><div id="root"></div></main>'
    window.history.replaceState(null, "", "/?space=sp_a&start=add")
    await mount("member", props)
    return `${window.location.pathname}${uploads.uploadQueue().asking === undefined ? "" : ` asks ${uploads.uploadQueue().asking?.folder ?? ""}`}`
  }
  assert.equal(await away(), "/files asks /")
  assert.equal(await away({ space: { ...SPACE, write_root: "/team/dana" } }), "/files asks /team/dana", "the folder their writes are limited to")
  assert.equal(await away({ space: { ...SPACE, access_role: "viewer" } }), "/files", "who only reads is not asked for files")
  world.capabilities = ["knowledge:read"]
  assert.equal(await away(), "/files")
  world.capabilities = ALL_CAPABILITIES
  await withoutAdds(async () => { assert.equal(await away(), new URL(routes.placeHref("agents.connect"), "http://x").pathname) })
})
