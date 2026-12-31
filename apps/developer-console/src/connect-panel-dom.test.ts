// "Connect agent" as a page draws it: the prompt first, a client's steps with the address alone where agents sign in, a
// key of its own where they do not, and the line that waits for the first request.
import assert from "node:assert/strict"
import { act, createElement, type ComponentType } from "react"
import { after, before, beforeEach, test } from "node:test"

import type { AgentKeyRequest } from "./connect-agent.ts"
import { click, control, has, json, PAGE_PROPS, SPACE, startKit, text, until, type Kit, type Language } from "./pages/files/test-kit.ts"

const SESSION = { account_id: "a", tenant_id: "t", principal_id: "prn_me", role: "owner", providers: [], current_terms_version: "", terms_accepted: true, created_at: "" }
const TOKEN = "mb_live_secret_0123456789"
let kit: Kit
let ConnectPanel: unknown
let copied: string[] = []
before(async () => {
  kit = await startKit("connect-panel")
  ConnectPanel = (await kit.load<{ ConnectPanel: unknown }>("/src/pages/agents/ConnectPanel.tsx")).ConnectPanel
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { copied.push(value) } } })
})
after(async () => { await kit.close() })
beforeEach(() => { copied = [] })

type Setup = { routed?: boolean; noTarget?: boolean; start?: string; signIn?: boolean; allowKey?: boolean; language?: Language; spaces?: unknown[]; keys?: string[]; issueError?: Error; own?: boolean; spacesFail?: boolean; connectionsFail?: boolean }
async function open({ routed, noTarget, start = "1", signIn = false, allowKey = true, language = "en", spaces = [SPACE], keys = [], issueError, own = false, spacesFail = false, connectionsFail = false }: Setup = {}) {
  kit.reset(`/agents?connect=${start}`)
  const asked: AgentKeyRequest[] = []
  const calls = { issued: 0, closed: 0, opened: [] as unknown[] }
  const log: { rows: unknown[] } = { rows: [] }
  const connections: { rows: unknown[] } = { rows: [] }
  const engine = kit.engine({ routes: {
    "GET /v2/spaces": spacesFail ? 500 : () => json({ data: spaces }),
    "GET /v2/api-keys": () => json({ data: keys.map((name) => ({ id: name, name, prefix: "mb", capabilities: [], created_at: "" })) }),
    "GET /v2/request-logs": () => json({ data: log.rows }),
    "GET /v2/oauth/connections": connectionsFail ? 404 : () => json({ data: connections.rows }),
    "GET /v2/oauth/settings": () => json({ mcp_writes_enabled: true }),
  } })
  const props = {
    ...PAGE_PROPS, api: engine.api, session: SESSION, spaceId: noTarget ? undefined : SPACE.id, start, signIn, allowKey,
    onClose: () => { calls.closed += 1 }, onIssued: () => { calls.issued += 1 }, onOpenAgent: (what: unknown) => { calls.opened.push(what) },
    ...(own ? {} : { issue: async (request: AgentKeyRequest) => { asked.push(request); if (issueError !== undefined) throw issueError; return { name: request.name, token: TOKEN, keyId: "key_new", personal: false } } }),
  }
  const { useAddress } = await kit.load<typeof import("./x/open.ts")>("/src/x/open.ts")
  function RoutedPanel() {
    const { params } = useAddress()
    return createElement(ConnectPanel as ComponentType<typeof props>, { ...props, start: params.get("connect") ?? start })
  }
  const host = await kit.mount(language, routed ? RoutedPanel : ConnectPanel, props)
  const tile = (id: string) => host.querySelector(`[data-option="${id}"]`) as HTMLElement
  return { host, engine, asked, calls, log, connections, tile }
}
const select = async (host: Element, label: string, value: string) => {
  const field = [...host.querySelectorAll("label")].find((item) => item.textContent === label)
  const box = host.querySelector(`[id="${field?.getAttribute("for") ?? ""}"]`) as HTMLSelectElement
  await act(async () => { box.value = value; box.dispatchEvent(new Event("change", { bubbles: true }) as unknown as globalThis.Event) })
}

/** The prompt can be copied once the Spaces were read: it names the chosen one. */
const ready = async (host: Element) => { await until("the prompt", () => control("Copy prompt for your agent", host).hasAttribute("disabled") === false) }

test("with sign-in the prompt is the one solid action, after the client and the Space; copying it creates nothing", async () => {
  const { host, engine, asked } = await open({ signIn: true })
  await ready(host)
  const button = control("Copy prompt for your agent", host)
  assert.deepEqual([...host.querySelectorAll('[data-primary="true"]')], [button])
  assert.ok(button.compareDocumentPosition(host.querySelector('[role="radiogroup"]') as Element) & 2, "after the clients")
  await click(button)
  assert.match(copied[0] ?? "", /^Connect yourself to Mirabase\./u)
  assert.doesNotMatch(copied[0] ?? "", /mb_live/u)
  assert.equal(engine.requests.some((request) => !request.startsWith("GET ")), false)
  assert.deepEqual(asked, [])
})

test("before a client is chosen the panel waits for the first request too: the prompt may have connected one", async () => {
  const { host } = await open({ signIn: true })
  assert.match(text(host), /Waiting for you to sign in from your agent\. ?A client that was already connected does not appear here/u)
  const code = await open({ start: "code", signIn: true })
  assert.doesNotMatch(text(code.host), /Waiting for/u, "a key of one's own is waited for once it is made")
})

test("every client has a tile, with Other agents last; a tile writes the choice to the address", async () => {
  const { host, tile } = await open({ signIn: true })
  const names = [...host.querySelectorAll('.x-con-tiles [role="radio"]')].map((item) => item.textContent)
  assert.deepEqual(names, ["Claude", "ChatGPT", "Claude Code", "Cursor", "VS Code", "Codex", "Devin Desktop (formerly Windsurf)", "Universal MCP", "Other agents API / SDK"])
  assert.equal(host.querySelector('.x-con-tiles [aria-checked="true"]')?.textContent, "Universal MCP")
  await click(tile("cursor"))
  assert.equal(new URLSearchParams(location.search).get("connect"), "cursor")
})

test("with sign-in every client gets the address alone, and the entry is not spelled out twice", async () => {
  for (const start of ["claude", "chatgpt", "claude-code", "cursor", "vscode", "codex", "windsurf", "other"]) {
    const { host, engine } = await open({ start, signIn: true })
    const manual = host.querySelector<HTMLDetailsElement>("details.x-con-manual")
    if (start === "claude" || start === "chatgpt") assert.equal(manual, null)
    else {
      assert.equal(manual?.open, false)
      await click(manual!.querySelector("summary")!)
      assert.equal(manual?.open, true)
    }
    const page = text(host)
    assert.match(page, /https:\/\/api\.test\/mcp/u, start)
    const code = [...host.querySelectorAll(".x-con-step pre")].map((item) => item.textContent).join("\n")
    // Every address in the code is the endpoint itself, not one that only holds it.
    const addresses = code.match(/https?:\/\/[^\s"'\\]+/gu) ?? []
    assert.deepEqual([...new Set(addresses)], ["https://api.test/mcp"], start)
    assert.doesNotMatch(code, /Bearer|Authorization/u, start)
    await until("the Space", () => host.querySelector("select") !== null)
    assert.equal(host.querySelectorAll('select, [data-option="read"]').length, 2, `${start}: the Space and the access, once`)
    assert.ok(page.split('"mcpServers"').length <= 2, `${start}: one entry`)
    assert.equal(engine.requests.some((request) => request.includes("/v2/api-keys")), false, start)
    if (start === "vscode") assert.ok(page.includes("Add to ~/.copilot/mcp-config.json"))
    if (start === "windsurf") assert.ok(page.includes("Add to ~/.config/devin/mcp_config.json"))
    if (start === "cursor") assert.match(control("Add to Cursor", host).getAttribute("href") ?? "", /^https:\/\/cursor\.com\/en\/install-mcp\?name=mirabase&config=/u)
  }
})

test("sign-in leads and the key is the fallback below its steps", async () => {
  for (const start of ["1", "codex", "claude"]) {
    const { host } = await open({ start, signIn: true })
    const page = text(host)
    const fallback = page.indexOf("Use an API key instead")
    assert.ok(fallback > page.indexOf("Choose a client"), start)
    assert.ok(fallback > page.indexOf("https://api.test/mcp"), start)
    await click(control("Use an API key instead", host))
    assert.ok(text(host).indexOf("Sign in instead") < text(host).indexOf("Choose a client"), start)
  }
})

test("a client that signs in may use a key instead, and go back; ChatGPT has no key", async () => {
  const { host } = await open({ start: "cursor", signIn: true })
  await click(control("Use an API key instead", host))
  await until("the key step", () => has("Create key", host))
  await click(control("Sign in instead", host))
  assert.equal(has("Create key", host), false)
  const chatgpt = await open({ start: "chatgpt", signIn: true })
  assert.equal(has("Use an API key instead", chatgpt.host), false)
  const selfHosted = await open({ start: "chatgpt" })
  assert.match(text(selfHosted.host), /ChatGPT cannot connect to this engine/u)
  assert.equal(selfHosted.host.querySelector("section[data-step]"), null, "there are no steps")
  assert.equal(has("Create key", selfHosted.host), false)
})

test("a key for one client: named after it, for the Space in view, reading unless more is chosen", async () => {
  const day = new Date().toISOString().slice(0, 10)
  const { host, asked, calls, log, engine } = await open({ start: "claude-code", keys: [`Agent: claude-code ${day}`] })
  await until("the names in use", () => host.querySelector("select") !== null && engine.requests.some((request) => request.includes("/v2/api-keys")))
  assert.doesNotMatch(text(host), /[Ss]ign in|OAuth/u)
  await click(control("Create key", host))
  await until("the key", () => has("Show key", host))
  assert.deepEqual(asked, [{ name: `Agent: claude-code ${day} (2)`, space_ids: [SPACE.id], role: "viewer" }])
  assert.ok(text(host).includes(`Agent: claude-code ${day} (2)`))
  assert.equal(calls.issued, 1)
  assert.deepEqual(copied, [])
  assert.equal(host.innerHTML.includes(TOKEN), false)
  assert.equal(has("Remember project decisions automatically", host), false)
  await click(control("Copy prompt for your agent", host))
  assert.match(copied[0] ?? "", /claude mcp add .*\n.*'Authorization: Bearer \$\{MIRABASE_AUTH_NEW\}'/u)
  assert.equal(String(copied[0]).includes(TOKEN), false)
  assert.match(text(host), /CreatedReads Docs/u)
  assert.doesNotMatch(text(host), /Expires/u, "no date is claimed for a key that was made without one")
  await until("the wait", () => engine.requests.some((request) => request.startsWith("GET /v2/request-logs?key_id=key_new")))
  assert.match(text(host), /Waiting for the first request with this key\./u)
  log.rows = [{ created_at: new Date().toISOString(), client: "mcp", client_name: "claude-code" }]
  await until("the first request", () => /Claude Code used the key\. First request/u.test(text(host)), 200)
  await click(control("Open agent", host))
  assert.deepEqual(calls.opened, [{ keyId: "key_new" }])
  assert.equal(`${location.href}${JSON.stringify({ ...localStorage })}${JSON.stringify({ ...sessionStorage })}`.includes(TOKEN), false)
})

for (const start of ["claude-code", "codex", "cursor", "vscode", "windsurf", "other", "claude"]) {
  test(`${start}: manual setup previews and copies a template independently of revealing the key`, async () => {
    const { host } = await open({ start })
    await until("the Spaces", () => host.querySelector("select") !== null)
    await click(control("Create key", host))
    await until("the key", () => has("Show key", host))
    const manual = host.querySelector<HTMLDetailsElement>("details.x-con-manual")
    assert.ok(manual)
    await act(async () => {
      manual.open = true
      manual.dispatchEvent(new Event("toggle"))
    })
    await until("the manual setup", () => manual.querySelector("pre") !== null)
    const snippet = manual.querySelector("pre")?.textContent ?? ""
    assert.equal(host.innerHTML.includes(TOKEN), false)
    assert.doesNotMatch(text(manual), /\.zshrc|\.bashrc/u)
    if (start === "claude-code" || start === "codex") {
      assert.match(snippet, /read -rs MIRABASE_AUTH_NEW /u)
      assert.match(text(manual), /Bash or Zsh/u)
    } else if (start === "claude") {
      assert.match(snippet, /\/mcp\/lean$/u)
    } else {
      assert.equal(JSON.parse(snippet).mcpServers.mirabase.headers.Authorization, "Bearer YOUR_API_KEY")
      assert.match(text(manual), /plain text/u)
    }
    await click(manual.querySelector(".x-con-named button") as Element)
    assert.deepEqual(copied, [snippet])
    await click(control("Show key", host))
    assert.equal(host.innerHTML.split(TOKEN).length - 1, 1)
    assert.equal(manual.innerHTML.includes(TOKEN), false)
    await click(control("Hide key", host))
    assert.equal(host.innerHTML.includes(TOKEN), false)
  })
}

test("without sign-in, setup uses the selected Space and leaves the credential separate", async () => {
  const { host, asked } = await open({})
  await until("the Spaces", () => host.querySelector("select") !== null)
  await click(host.querySelector('[data-option="write"]') as Element)
  await select(host, "Writes", "editor_confirm")
  await click(control("Create key", host))
  await until("the key", () => has("Show key", host))
  assert.equal(asked[0]?.role, "editor_confirm")
  assert.deepEqual(copied, [])
  await click(host.querySelector('.x-con-prompt input[type="checkbox"]') as Element)
  await click(control("Copy prompt for your agent", host))
  assert.match(copied[0] ?? "", /I opt in.*col_1/u)
  assert.equal(String(copied[0]).includes(TOKEN), false)
  await click(control("Copy: API key", host))
  assert.equal(copied[1], TOKEN)
  await click(control("Connect another agent", host))
  assert.equal(text(host).includes(TOKEN), false, "the key is gone")
})

test("writes that wait for review are taken away where the engine cannot do it, and nothing was made", async () => {
  const { AgentKeysUnavailable } = await kit.load<typeof import("./connect-agent.ts")>("/src/connect-agent.ts")
  const { host, calls } = await open({ start: "cursor", issueError: new AgentKeysUnavailable("review") })
  await until("the Spaces", () => host.querySelector("select") !== null)
  await click(host.querySelector('[data-option="write"]') as Element)
  const offered = () => [...host.querySelectorAll("option")].map((item) => item.getAttribute("value"))
  if (offered().includes("editor_review")) await select(host, "Writes", "editor_review")
  await click(control("Create key", host))
  await until("the reason", () => host.querySelector('[role="alert"]') !== null)
  assert.equal(offered().includes("editor_review"), false)
  assert.equal(calls.issued, 0)
  assert.deepEqual(copied, [])
})

test("a key of the person carries 90 days, and says so", async () => {
  const { host, engine } = await open({ start: "codex", own: true })
  engine.routes["POST /v2/api-keys"] = () => json({ id: "key_mine", name: "x", prefix: "mb", capabilities: ["knowledge:read"], created_at: "", token: TOKEN }, 201)
  await until("the Spaces", () => host.querySelector("select") !== null)
  await click(control("Create key", host))
  await until("the key", () => has("Show key", host))
  const body = engine.bodies.find((item) => item.route === "POST /v2/api-keys")?.body as { expires_at: string; allowed_space_ids: string[] }
  assert.equal(Math.round((Date.parse(body.expires_at) - Date.now()) / 86_400_000), 90)
  assert.deepEqual(body.allowed_space_ids, [SPACE.id])
  assert.match(text(host), /Expires /u)
  assert.match(text(host), /This key acts as you/u)
})

test("Other agents: a key, then the variable, the first call and the wait", async () => {
  const { host, engine } = await open({ start: "code", signIn: true })
  engine.routes["POST /v2/api-keys"] = () => json({ id: "key_code", name: "Other agents", prefix: "mb", capabilities: ["knowledge:read"], created_at: "", token: TOKEN }, 201)
  await until("the Spaces", () => host.querySelector("select") !== null)
  await click(control("Create key", host))
  await until("the key", () => has("Show key", host))
  const body = engine.bodies.find((item) => item.route === "POST /v2/api-keys")?.body as Record<string, unknown>
  assert.deepEqual(body["grant_capabilities"], ["knowledge:read"])
  assert.deepEqual(body["allowed_space_ids"], [SPACE.id])
  assert.equal(copied.length, 0)
  assert.deepEqual([...host.querySelectorAll(".x-con-step h3")].map((item) => item.textContent), ["Set the variable", "See what the key may do"])
  assert.ok(host.querySelector('[data-testid="first-request"]') !== null)
  assert.match(text(host), /v2\/whoami/u)
  assert.doesNotMatch(text(host), /Quokka|launch\.md/u)
})

test("a person who may not create keys: sign-in still works; without it they are told who can", async () => {
  const code = await open({ start: "code", signIn: true, allowKey: false })
  assert.match(text(code.host), /An Owner or Admin can create API keys\./u)
  const cursor = await open({ start: "cursor", signIn: true, allowKey: false })
  assert.equal(has("Use an API key instead", cursor.host), false)
  await ready(cursor.host)
  await click(control("Copy prompt for your agent", cursor.host))
  assert.match(copied[0] ?? "", /I sign in through my browser/u)
  const none = await open({ start: "cursor", allowKey: false })
  assert.match(text(none.host), /An Owner or Admin can create API keys\./u)
  assert.equal([...none.host.querySelectorAll("button")].some((item) => /[Cc]reate/u.test(item.textContent ?? "")), false)
  assert.equal(none.engine.requests.some((request) => request.includes("api-keys")), false)
})

test("a new sign-in is seen, first without a request", async () => {
  const { host, connections, calls } = await open({ start: "claude-code", signIn: true })
  await until("the first look", () => host.querySelector('[data-testid="first-request"]') !== null)
  connections.rows = [{ id: "con_1", principal_id: "prn_me", status: "active", client: { name: "Codex" }, scopes: ["mcp:read", "mcp:write"], read_only: false, spaces: [SPACE.id], created_at: "2026-12-23T10:00:00Z" }]
  await until("the connection", () => text(host).includes("Codex is connected. No request yet."), 200)
  assert.match(text(host), /Reads and writes Docs/u, "what the API says it may do")
  assert.equal(calls.issued, 1, "the list beside the panel is read again")
  await click(control("Open agent", host))
  assert.deepEqual(calls.opened, [{ connectionId: "con_1" }])
})

test("where sign-ins cannot be read the panel says so, and what to do instead", async () => {
  const { host, engine } = await open({ start: "codex", signIn: true, connectionsFail: true })
  await until("the refusal", () => /This console cannot show the sign-in\. Ask your agent for its own check\./u.test(text(host)))
  assert.ok(engine.requests.every((request) => request.startsWith("GET ")))
})

test("a hidden tab does not ask whether the first request arrived", async (t) => {
  let seen: "visible" | "hidden" = "visible"
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => seen })
  t.after(() => { seen = "visible" })
  const { host, engine } = await open({ start: "claude-code", signIn: true })
  await until("the first look", () => host.querySelector('[data-testid="first-request"]') !== null)
  const looks = () => engine.requests.filter((request) => request.startsWith("GET /v2/oauth/connections")).length
  await until("one look", () => looks() > 0)
  seen = "hidden"
  const before = looks()
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 3400) }) })
  assert.equal(looks(), before)
  seen = "visible"
  await until("it asks again", () => looks() > before, 200)
})

test("no Space, and Spaces that could not be read, are said; nothing can be created", async () => {
  const empty = await open({ start: "cursor", spaces: [] })
  await until("the reason", () => text(empty.host).includes("Create a Space first."))
  await click(control("Create key", empty.host))
  assert.deepEqual(empty.asked, [])
  const failed = await open({ start: "cursor", spacesFail: true })
  await until("the reason", () => /The Spaces could not be read/u.test(text(failed.host)))
  failed.engine.routes["GET /v2/spaces"] = () => json({ data: [SPACE] })
  await click(control("Retry", failed.host))
  await until("the Spaces", () => failed.host.querySelector("select") !== null)
})

test("Chinese and Spanish have their own words", async () => {
  const zh = await open({ start: "codex", language: "zh" })
  await until("the Spaces", () => zh.host.querySelector("select") !== null)
  assert.ok(has("创建 Key", zh.host))
  assert.equal(zh.tile("code").textContent, "其他 Agent API / SDK")
  const es = await open({ start: "cursor", signIn: true, language: "es" })
  assert.match(text(es.host), /Elige un cliente/u)
  assert.equal(es.tile("code").textContent, "Otros agentes API / SDK")
})

test("when the clipboard is unavailable the complete prompt opens for manual copying", async () => {
  const { host } = await open({ start: "codex", signIn: true, language: "zh" })
  await until("the prompt", () => !control("复制给 Agent", host).hasAttribute("disabled"))
  const clipboard = navigator.clipboard
  try {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined })
    await click(control("复制给 Agent", host))
    const preview = host.querySelector<HTMLDetailsElement>(".x-con-prompt details")
    assert.equal(preview?.open, true)
    assert.ok(preview?.textContent?.includes("--auth oauth --host codex "))
    assert.doesNotMatch(preview?.textContent ?? "", /mb_live_|MIRABASE_AGENT_AUTH/u)
    assert.equal(copied.length, 0)
  } finally {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard })
  }
})

test("the default and generic routes surface Streamable HTTP, a manual key route and stdio without creating anything", async () => {
  for (const start of ["1", "other"]) {
    const { host, asked, engine } = await open({ start, signIn: true })
    const entry = host.querySelector(".x-con-universal")
    assert.ok(entry)
    assert.ok(!entry.closest("details"))
    await ready(host)
    assert.ok(text(host).indexOf("Copy prompt for your agent") < text(host).indexOf("Streamable HTTP"))
    assert.match(text(entry), /Streamable HTTP/u)
    assert.match(text(entry), /https:\/\/api\.test\/mcp/u)
    assert.match(text(entry), /stdio/u)
    assert.equal(has("Create an API key manually", host), false, "a key is one choice, not two")
    await click(control("Copy prompt for your agent", host))
    assert.doesNotMatch(copied.at(-1)!, /--host HOST/u)
    assert.deepEqual(asked, [])
    assert.ok(engine.requests.every((request) => request.startsWith("GET ")))
    await click(control("Use an API key instead", host))
    await click(control("Create an API key manually", host))
    assert.equal(new URL(location.href).searchParams.get("new"), "key")
  }
})
test("a member can use browser sign-in and the endpoint but cannot issue a new key", async () => {
  const { host, engine } = await open({ start: "other", signIn: true, allowKey: false })
  assert.doesNotMatch(text(host), /An Owner or Admin|Create an API key manually|Use an API key instead/u)
  assert.ok(host.querySelector(".x-con-universal"))
  assert.ok(engine.requests.every((request) => request.startsWith("GET ")))
})

test("a key without an active Space needs an explicit choice, even with a single default", async () => {
  const { host, asked } = await open({ start: "other", noTarget: true, spaces: [{ ...SPACE, is_default: true }] })
  await until("the Space selector", () => host.querySelector("select") !== null)
  assert.equal(host.querySelector("select")?.value, "")
  await click(control("Create key", host))
  assert.deepEqual(asked, [])
  await select(host, "Space", SPACE.id)
  await click(control("Create key", host))
  assert.deepEqual(asked.map(({ space_ids, role }) => [space_ids, role]), [[[SPACE.id], "viewer"]])
})

test("a write choice is specific to its Space and does not carry over when switching", async () => {
  const { host, asked } = await open({ start: "other", spaces: [SPACE, { ...SPACE, id: "design", name: "Design" }] })
  await until("the Space selector", () => host.querySelector("select") !== null)
  await click(host.querySelector('[data-option="write"]')!)
  await select(host, "Writes", "editor_confirm")
  await select(host, "Space", "design")
  assert.equal(host.querySelector('[data-option="read"]')?.getAttribute("aria-checked"), "true")
  await click(host.querySelector('[data-option="write"]')!)
  assert.equal(host.querySelectorAll("select")[1]?.value, "editor")
  await select(host, "Space", SPACE.id)
  await click(control("Create key", host))
  assert.deepEqual(asked.map(({ space_ids, role }) => [space_ids, role]), [[[SPACE.id], "viewer"]])
})

test("a missing target never silently authorizes the default Space", async () => {
  const { host, asked } = await open({ start: "other", spaces: [{ ...SPACE, id: "replacement", is_default: true }] })
  await until("the unavailable Space", () => text(host).includes("The previous one is unavailable."))
  assert.equal(control("Create key", host).getAttribute("aria-disabled"), "true")
  await click(control("Create key", host))
  assert.equal(asked.length, 0)
  await select(host, "Space", "replacement")
  await click(host.querySelector('[data-option="read"]')!)
  await click(control("Create key", host))
  await until("a key with the new scope", () => asked.length === 1)
  assert.deepEqual(asked[0]?.space_ids, ["replacement"])
})
test("the two stdio options preserve the chosen authorization method without leaking credentials", async () => {
  const { host } = await open({ start: "other", signIn: true })
  const command = () => JSON.parse(host.querySelector(".x-con-local pre")!.textContent ?? "")
  assert.deepEqual(command(), { command: "npx", args: ["-y", "mcp-remote@0.16.6", "https://api.test/mcp", "--transport", "http-only"] })
  assert.equal(has("Download mirabase-stdio.mjs", host), false)
  assert.equal(host.querySelector(".x-con-legacy"), null)
  await click(control("Use an API key instead", host))
  assert.deepEqual(command(), { command: "node", args: ["/absolute/path/mirabase-stdio.mjs"] })
  assert.ok(control("Download mirabase-stdio.mjs", host))
  assert.ok(control("Download mirabase-legacy-sse.mjs", host))
  assert.match(text(host.querySelector(".x-con-legacy")!), /GET and POST.*--start/u)
  await click(control("Copy prompt for your agent", host))
  assert.match(copied.at(-1)!, /MIRABASE_AGENT_AUTH/u)
  assert.doesNotMatch(copied.at(-1)!, /--auth oauth|mb_live_/u)
  assert.ok(!text(host).includes(TOKEN))
})

test("with sign-in the Space and the access are chosen here, and the prompt repeats them for the sign-in page", async () => {
  const design = { ...SPACE, id: "design", name: "Design" }
  for (const [start, language, read, write] of [
    ["codex", "en", /select only “Docs” and make sure “Limit access to read-only” is checked/u, /select only “Design”, clear “Limit access to read-only” and select “Write”/u],
    ["cursor", "zh", /只选“Docs”，并确认已勾选“仅授予只读权限”/u, /只选“Design”，取消勾选“仅授予只读权限”，再勾选“写入”/u],
    ["1", "es", /elige solo «Docs» y comprueba que «Limitar el acceso a solo lectura»/u, /elige solo «Design», desmarca «Limitar el acceso a solo lectura» y marca «Escritura»/u],
  ] as const) {
    const { host, asked } = await open({ start, signIn: true, language, spaces: [SPACE, design] })
    await until("the Space", () => host.querySelector("select") !== null)
    const shown = () => text(host.querySelector(".x-con-prompt > p")!)
    const prompt = () => host.querySelector(".x-con-prompt pre")?.textContent ?? ""
    assert.equal(host.querySelector('[data-option="read"]')?.getAttribute("aria-checked"), "true", "read-only is the default")
    assert.match(shown(), read)
    assert.match(prompt(), read)
    await click(host.querySelector('[data-option="write"]')!)
    const box = host.querySelector("select")!
    await act(async () => { box.value = "design"; box.dispatchEvent(new Event("change", { bubbles: true }) as unknown as globalThis.Event) })
    assert.equal(host.querySelector('[data-option="read"]')?.getAttribute("aria-checked"), "true", "another Space starts read-only")
    await click(host.querySelector('[data-option="write"]')!)
    assert.match(shown(), write)
    assert.match(prompt(), write)
    assert.doesNotMatch(prompt(), /col_1/u)
    assert.deepEqual(asked, [])
  }
})

test("project memory is offered with write access, for clients that have the skill, and only when chosen", async () => {
  for (const start of ["1", "other", "codex", "claude-code"]) {
    const { host } = await open({ start, signIn: true })
    await ready(host)
    const choice = () => host.querySelector<HTMLInputElement>(".x-con-prompt input[type=checkbox]")
    assert.equal(choice(), null, "a read-only agent saves nothing")
    await click(host.querySelector('[data-option="write"]')!)
    assert.equal(choice()?.checked, false)
    await click(control("Copy prompt for your agent", host))
    assert.doesNotMatch(copied.at(-1)!, /I opt in/u)
    await click(choice()!)
    await click(control("Copy prompt for your agent", host))
    assert.match(copied.at(-1)!, /I opt in.*col_1/u)
    assert.match(copied.at(-1)!, /select “Write”/u)
    assert.match(copied.at(-1)!, /ask me before signing in again/u)
    assert.doesNotMatch(copied.at(-1)!, /--host other/u)
    await click(host.querySelector('[data-option="read"]')!)
    assert.equal(choice(), null)
    await click(control("Copy prompt for your agent", host))
    assert.doesNotMatch(copied.at(-1)!, /I opt in|select “Write”/u)
  }
  const cursor = await open({ start: "cursor", signIn: true })
  await ready(cursor.host)
  await click(cursor.host.querySelector('[data-option="write"]')!)
  assert.equal(cursor.host.querySelector(".x-con-prompt input[type=checkbox]"), null)
})

test("another client starts read-only again; the way to connect does not carry write access over either", async () => {
  const { host, tile, asked } = await open({ routed: true, signIn: true, start: "codex" })
  await ready(host)
  const reading = () => { assert.equal(host.querySelector('[data-option="read"]')?.getAttribute("aria-checked"), "true") }
  await click(host.querySelector('[data-option="write"]')!)
  await click(tile("claude-code"))
  assert.equal(host.querySelector(".x-con-panel")?.getAttribute("data-start"), "claude-code")
  reading()
  await click(host.querySelector('[data-option="write"]')!)
  await click(control("Use an API key instead", host))
  reading()
  assert.doesNotMatch(text(host), /Limit access to read-only/u)
  await click(control("Sign in instead", host))
  reading()
  assert.deepEqual(asked, [])
})

test("with sign-in and no Space to name the person chooses on the sign-in page", async () => {
  for (const setup of [{ spaces: [SPACE, { ...SPACE, id: "design", name: "Design" }] }, { spacesFail: true }]) {
    const { host } = await open({ start: "codex", signIn: true, noTarget: true, ...setup })
    await ready(host)
    await click(control("Copy prompt for your agent", host))
    assert.match(copied.at(-1)!, /select the Spaces and make sure “Limit access to read-only” is checked/u)
    assert.doesNotMatch(copied.at(-1)!, /must be visible/u)
  }
})

test("with sign-in and no Space at all there is nothing to copy or to choose yet", async () => {
  for (const start of ["codex", "claude"]) {
    const { host } = await open({ start, signIn: true, noTarget: true, spaces: [] })
    await until("the reason", () => text(host).includes("Create a Space first."))
    assert.doesNotMatch(text(host), /On the sign-in page|View prompt/u)
    if (start === "codex") assert.ok(control("Copy prompt for your agent", host).hasAttribute("disabled"))
  }
})

test("with sign-in the Space the person came from is never dropped without a word", async () => {
  const gone = await open({ start: "claude-code", signIn: true, spaces: [{ ...SPACE, id: "design", name: "Design" }] })
  await until("the unavailable Space", () => text(gone.host).includes("The previous one is unavailable."))
  assert.ok(control("Copy prompt for your agent", gone.host).hasAttribute("disabled"))
  assert.doesNotMatch(text(gone.host), /On the sign-in page/u)
  await select(gone.host, "Space", "design")
  await ready(gone.host)
  await click(control("Copy prompt for your agent", gone.host))
  assert.match(copied.at(-1)!, /“Design \(design\)” must be visible/u)
  // The list could not be read: the ID is known, so the agent still checks for it.
  const failed = await open({ start: "claude-code", signIn: true, spacesFail: true })
  await until("the reason", () => /The Spaces could not be read/u.test(text(failed.host)))
  await ready(failed.host)
  await click(control("Copy prompt for your agent", failed.host))
  assert.match(copied.at(-1)!, /“col_1” must be visible\. If it is not, stop\. Never use another Space/u)
})

test("Claude and ChatGPT have no prompt, so the panel itself says what to choose on the sign-in page", async () => {
  for (const start of ["claude", "chatgpt"]) {
    const { host } = await open({ start, signIn: true })
    await until("the Space", () => host.querySelector("select") !== null)
    assert.match(text(host), /select only “Docs” and make sure “Limit access to read-only” is checked/u)
    await click(host.querySelector('[data-option="write"]')!)
    assert.match(text(host), /select only “Docs”, clear “Limit access to read-only” and select “Write”/u)
    assert.equal(has("Copy prompt for your agent", host), false)
  }
})

test("a deployment without sign-in starts with the key and never speaks of a sign-in", async () => {
  for (const language of ["en", "zh", "es"] as const) for (const start of ["1", "codex", "other"]) {
    const { host } = await open({ start, language })
    await until("the Space", () => host.querySelector("select") !== null)
    assert.ok(has({ en: "Create key", zh: "创建 Key", es: "Crear clave" }[language], host), `${start} ${language}`)
    assert.doesNotMatch(text(host), /[Ss]ign in instead|sign-in page|改用登录|在登录页|[Ii]nicia sesión|página de inicio de sesión/u)
    assert.equal(host.querySelectorAll('[data-primary="true"]').length, 0)
    // The one prompt before a key is made is for a key the person already has.
    for (const prompt of host.querySelectorAll(".x-con-prompt pre")) assert.match(prompt.textContent ?? "", /MIRABASE_AGENT_AUTH/u)
  }
})

test("the setup text scrolls inside its box instead of covering the steps below it", async () => {
  const { readFile } = await import("node:fs/promises")
  const css = await readFile(new URL("./pages/agents/connect.css", import.meta.url), "utf8")
  const rule = /\.x-con-prompt \.x-con-code \{([^}]*)\}/.exec(css)?.[1] ?? ""
  assert.match(rule, /max-height:/)
  assert.match(rule, /overflow: auto/)
})
