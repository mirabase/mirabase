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

type Setup = { routed?: boolean; noTarget?: boolean; start?: string; signIn?: boolean; allowKey?: boolean; language?: Language; spaces?: unknown[]; keys?: string[]; issueError?: Error; own?: boolean; spacesFail?: boolean }
async function open({ routed, noTarget, start = "1", signIn = false, allowKey = true, language = "en", spaces = [SPACE], keys = [], issueError, own = false, spacesFail = false }: Setup = {}) {
  kit.reset(`/agents?connect=${start}`)
  const asked: AgentKeyRequest[] = []
  const calls = { issued: 0, closed: 0, opened: [] as unknown[] }
  const log: { rows: unknown[] } = { rows: [] }
  const connections: { rows: unknown[] } = { rows: [] }
  const engine = kit.engine({ routes: {
    "GET /v2/spaces": spacesFail ? 500 : () => json({ data: spaces }),
    "GET /v2/api-keys": () => json({ data: keys.map((name) => ({ id: name, name, prefix: "mb", capabilities: [], created_at: "" })) }),
    "GET /v2/request-logs": () => json({ data: log.rows }),
    "GET /v2/oauth/connections": () => json({ data: connections.rows }),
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

test("the prompt comes first; copying it creates nothing", async () => {
  const { host, engine, asked } = await open({ signIn: true })
  const button = control("Copy prompt for your agent", host)
  assert.equal(button.getAttribute("data-primary"), null, "outlined: the page bar has the one filled button")
  assert.ok(button.compareDocumentPosition(host.querySelector('[role="radiogroup"]') as Element) & 4, "before the clients")
  await click(button)
  assert.match(copied[0] ?? "", /^Connect yourself to Mirabase\./u)
  assert.doesNotMatch(copied[0] ?? "", /mb_live/u)
  assert.equal(engine.requests.some((request) => !request.startsWith("GET ")), false)
  assert.deepEqual(asked, [])
})

test("before a client is chosen the panel waits for the first request too: the prompt may have connected one", async () => {
  const { host } = await open({ signIn: true })
  assert.match(text(host), /Waiting for the first request/u)
  const code = await open({ start: "code", signIn: true })
  assert.doesNotMatch(text(code.host), /Waiting for the first request/u, "a key of one's own is waited for once it is made")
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
    assert.equal(host.querySelectorAll('select, [data-option="read"]').length, 0, `${start}: no control that would do nothing`)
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
  assert.match(text(host), /Waiting for the first request …/u)
  log.rows = [{ created_at: new Date().toISOString(), client: "mcp" }]
  await until("the first request", () => /Key used\. First request/u.test(text(host)), 200)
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
  await click(control("Copy prompt for your agent", cursor.host))
  assert.match(copied[0] ?? "", /I chose to sign in with OAuth/u)
  const none = await open({ start: "cursor", allowKey: false })
  assert.match(text(none.host), /An Owner or Admin can create API keys\./u)
  assert.equal([...none.host.querySelectorAll("button")].some((item) => /[Cc]reate/u.test(item.textContent ?? "")), false)
  assert.equal(none.engine.requests.some((request) => request.includes("api-keys")), false)
})

test("a new sign-in is seen, first without a request", async () => {
  const { host, connections, calls } = await open({ start: "claude-code", signIn: true })
  await until("the first look", () => host.querySelector('[data-testid="first-request"]') !== null)
  connections.rows = [{ id: "con_1", principal_id: "prn_me", status: "active", created_at: "2026-12-23T10:00:00Z" }]
  await until("the connection", () => text(host).includes("Connected. No request yet."), 200)
  assert.equal(calls.issued, 1, "the list beside the panel is read again")
  await click(control("Open agent", host))
  assert.deepEqual(calls.opened, [{ connectionId: "con_1" }])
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
    assert.ok(text(host).indexOf("Copy prompt for your agent") < text(host).indexOf("Streamable HTTP"))
    assert.match(text(entry), /Streamable HTTP/u)
    assert.match(text(entry), /https:\/\/api\.test\/mcp/u)
    assert.match(text(entry), /stdio/u)
    assert.ok(control("Create an API key manually", host))
    await click(control("Copy prompt for your agent", host))
    assert.doesNotMatch(copied.at(-1)!, /--host HOST/u)
    assert.deepEqual(asked, [])
    assert.ok(engine.requests.every((request) => request.startsWith("GET ")))
    await click(control("Create an API key manually", host))
    assert.equal(new URL(location.href).searchParams.get("new"), "key")
  }
})
test("a member can use browser sign-in and the endpoint but cannot issue a new key", async () => {
  const { host, engine } = await open({ start: "other", signIn: true, allowKey: false })
  assert.match(text(host), /An Owner or Admin/u)
  assert.doesNotMatch(text(host), /Create an API key manually|Use an API key instead/u)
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

test("both Universal MCP entry points preserve the same optional project setup and explain reused sign-ins", async () => {
  for (const start of ["1", "other"]) {
    const { host, asked } = await open({ start, signIn: true })
    await until("authorization status", () => host.querySelector('[data-testid="first-request"]') !== null)
    const choice = host.querySelector<HTMLInputElement>(".x-con-prompt input[type=checkbox]")
    assert.ok(choice)
    assert.equal(choice.checked, false)
    assert.match(text(host), /only detects new sign-ins/u)
    await click(control("Copy prompt for your agent", host))
    assert.doesNotMatch(copied.at(-1)!, /I opt in/u)
    await click(choice)
    assert.match(text(host.querySelector(".x-con-prompt [role=status]")!), /only “Docs”.*clear “Limit access to read-only”.*“Write”/u)
    await click(control("Copy prompt for your agent", host))
    const prompt = copied.at(-1)!
    assert.match(prompt, /I opt in/u)
    assert.match(prompt, /ask me before reauthorizing/u)
    assert.ok(prompt.includes(SPACE.id))
    assert.ok(prompt.includes("~/.agents/skills/mirabase/SKILL.md"))
    assert.doesNotMatch(prompt, /--host HOST|--host other/u)
    await click(control("Use an API key instead", host))
    assert.doesNotMatch(text(host), /only detects new sign-ins/u)
    assert.doesNotMatch(text(host), /Limit access to read-only|ask me before reauthorizing/u)
    assert.deepEqual(asked, [])
  }
})

test("project memory explains the browser controls in the selected language", async () => {
  for (const [language, guidance] of [
    ["zh", /只选“Docs”.*取消勾选“仅授予只读权限”.*再勾选“写入”.*无需勾选“记忆”/u],
    ["es", /solo «Docs».*desmarca «Limitar el acceso a solo lectura».*marca «Escritura».*«Memoria» sin marcar/u],
  ] as const) {
    const { host } = await open({ signIn: true, start: "codex", language })
    await until("the Space name", () => text(host).includes(SPACE.name))
    const checkbox = host.querySelector<HTMLInputElement>(".x-con-prompt input[type=checkbox]")!
    assert.equal(checkbox.checked, false)
    await click(checkbox)
    assert.match(text(host.querySelector(".x-con-prompt [role=status]")!), guidance)
    await click(checkbox)
    assert.doesNotMatch(text(host), guidance)
  }
})

test("memory consent guidance follows the Space, client and sign-in method", async () => {
  const { host, tile, asked } = await open({ routed: true, signIn: true, start: "codex" })
  const choice = () => host.querySelector<HTMLInputElement>(".x-con-prompt input[type=checkbox]")
  const checkOff = () => {
    assert.equal(choice()?.checked, false)
    assert.doesNotMatch(text(host), /Limit access to read-only|I opt in/u)
  }
  checkOff()
  await click(choice()!)
  assert.match(text(host), /clear “Limit access to read-only”/u)
  await click(tile("claude-code"))
  assert.equal(host.querySelector(".x-con-panel")?.getAttribute("data-start"), "claude-code")
  checkOff()
  await click(choice()!)
  await click(control("Use an API key instead", host))
  assert.equal(choice(), null)
  assert.equal(host.querySelector('[data-option="read"]')?.getAttribute("aria-checked"), "true")
  await click(control("Sign in instead", host))
  checkOff()
  assert.deepEqual(asked, [])

  const next = await open({ signIn: true, noTarget: true, spaces: [SPACE, { ...SPACE, id: "design", name: "Design" }] })
  await until("the Space selector", () => next.host.querySelector(".x-con-prompt select") !== null)
  await select(next.host, "Project memory (optional)", SPACE.id)
  await click(next.host.querySelector(".x-con-prompt input[type=checkbox]")!)
  await select(next.host, "Project memory (optional)", "design")
  assert.equal(next.host.querySelector<HTMLInputElement>(".x-con-prompt input[type=checkbox]")?.checked, false)
  assert.doesNotMatch(text(next.host), /Limit access to read-only|I opt in/u)
  await click(next.host.querySelector(".x-con-prompt input[type=checkbox]")!)
  await click(control("Copy prompt for your agent", next.host))
  assert.match(copied.at(-1)!, /select only “Design \(design\)”/u)
  assert.doesNotMatch(copied.at(-1)!, /col_1/u)
})

test("the setup text scrolls inside its box instead of covering the steps below it", async () => {
  const { readFile } = await import("node:fs/promises")
  const css = await readFile(new URL("./pages/agents/connect.css", import.meta.url), "utf8")
  const rule = /\.x-con-prompt \.x-con-code \{([^}]*)\}/.exec(css)?.[1] ?? ""
  assert.match(rule, /max-height:/)
  assert.match(rule, /overflow: auto/)
})
