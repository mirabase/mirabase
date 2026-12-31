// "New API key": what the form sends, the key shown once with its first call, a key that is replaced or started from,
// and a person who may not create keys.
import assert from "node:assert/strict"
import { act } from "react"
import { after, before, beforeEach, test } from "node:test"

import { readKeyCommand } from "./key-env.ts"
import { click, control, has, json, key as press, PAGE_PROPS, SPACE, startKit, text, type, until, type Kit } from "./pages/files/test-kit.ts"

const SESSION = { account_id: "a", tenant_id: "t", principal_id: "prn_me", role: "owner", providers: [], current_terms_version: "", terms_accepted: true, created_at: "" }
const TOKEN = "mb_live_secret_0123456789"
const OPS = { ...SPACE, id: "col_2", name: "Ops", is_default: false }
const OLD = {
  id: "key_1", name: "ci-docs-sync", prefix: "mb_live_ab", capabilities: ["knowledge:read"], allowed_space_ids: ["col_2", "col_gone"], metadata_scope: { team: ["eng"] },
  expires_at: "2026-12-24T00:00:00Z", created_at: "2026-10-01T00:00:00Z", principal_id: "prn_agent", created_by: "prn_me",
}
let kit: Kit
let NewKey: unknown
let copied: string[] = []
const said: string[] = []
const real = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
before(async () => {
  kit = await startKit("new-key")
  NewKey = (await kit.load<{ NewKey: unknown }>("/src/pages/agents/NewKey.tsx")).NewKey
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { copied.push(value) } } })
  for (const name of Object.keys(real) as (keyof typeof real)[]) console[name] = (...parts: unknown[]) => { said.push(parts.map(String).join(" ")); real[name](...parts) }
})
after(async () => { Object.assign(console, real); await kit.close() })
beforeEach(() => { copied = [] })

async function open(change: Record<string, unknown> = {}, { spaces = [SPACE, OPS] as unknown[], features = [] as string[], keys = [OLD] as unknown[], cut = false, fail = [] as string[] } = {}) {
  kit.reset("/agents?new=key")
  const calls = { issued: 0, closed: 0, opened: [] as unknown[] }
  const log: { rows: unknown[] } = { rows: [] }
  const engine = kit.engine({ routes: {
    "GET /v2/spaces": () => json({ data: spaces }),
    "GET /v2/api-keys": () => json({ data: keys, ...(cut ? { next_cursor: "more" } : {}) }),
    "GET /v2/request-logs": () => json({ data: log.rows }),
    "POST /v2/api-keys": (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      return json({ id: "key_new", name: body["name"], prefix: "mb", capabilities: body["grant_capabilities"], allowed_space_ids: body["allowed_space_ids"], metadata_scope: body["metadata_scope"], expires_at: body["expires_at"], created_at: "", token: TOKEN }, 201)
    },
  } })
  for (const route of fail) engine.routes[route] = 500
  const host = await kit.mount("en", NewKey, {
    ...PAGE_PROPS, features: new Set(features), api: engine.api, session: SESSION, spaceId: SPACE.id,
    onClose: () => { calls.closed += 1 }, onIssued: () => { calls.issued += 1 }, onOpenAgent: (what: unknown) => { calls.opened.push(what) }, ...change,
  })
  const sent = () => engine.bodies.find((item) => item.route === "POST /v2/api-keys")?.body as Record<string, unknown> | undefined
  const nameField = () => host.querySelector("input[maxlength]") as HTMLInputElement
  const box = (label: string) => [...host.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label) === true)?.querySelector("input") as HTMLInputElement
  return { host, engine, calls, log, sent, nameField, box }
}

test("the form asks for a name, sends the Space in view and 90 days, then shows the key once with its first call", async () => {
  const { host, calls, log, sent, nameField } = await open()
  await until("the form", () => nameField() !== null)
  await click(control("Create key", host))
  assert.match(text(host), /Enter a name\./u)
  await until("the focus on what is missing", () => (document.activeElement as unknown) === nameField())
  assert.equal(sent(), undefined)
  await type(nameField(), "docs-importer")
  await press(nameField(), "Enter", { metaKey: true })
  await until("the key", () => has("Show key", host))
  const body = sent()
  assert.deepEqual(body?.["grant_capabilities"], ["knowledge:read"])
  assert.deepEqual([body?.["name"], body?.["actor_id"], body?.["allowed_space_ids"], body?.["revealable"]], ["docs-importer", "prn_me", ["col_1"], undefined])
  assert.equal(Math.round((Date.parse(String(body?.["expires_at"])) - Date.now()) / 86_400_000) >= 90, true)
  assert.equal(calls.issued, 1)
  assert.match(text(host), /CreatedReads DocsExpires /u)
  assert.match(text(host), /Save this key before closing\. Keep it out of chats\./u)
  assert.equal(calls.closed, 0, "the panel stays: it has the key")
  assert.doesNotMatch(text(host), /Remember project decisions automatically/u)

  assert.equal(host.innerHTML.includes(TOKEN), false, "the key stays out of the markup until revealed")
  await click(control("Show key", host))
  assert.equal(text(host).split(TOKEN).length - 1, 1, "the key appears only in its own box")
  await click(control("Hide key", host))
  assert.equal(host.innerHTML.includes(TOKEN), false)
  assert.doesNotMatch(text(host), /Quokka|Tina|launch\.md|\/retrieval\/|files\.write/u)
  const manual = host.querySelector<HTMLDetailsElement>("details.x-con-manual")
  assert.ok(manual)
  assert.equal(manual.hasAttribute("open"), false)
  await click(manual.querySelector("summary") as Element)
  await click(control("Copy: Set the variable", host))
  assert.deepEqual(copied, [readKeyCommand("MIRABASE_AUTH_NEW")])
  await click(control("Copy: API key", host))
  assert.deepEqual(copied.slice(1), [TOKEN])
  const check = () => manual.querySelector('[data-step="2"] pre')?.textContent ?? ""
  assert.match(check(), /curl .*\/v2\/whoami/u)
  assert.match(check(), /\$MIRABASE_AUTH_NEW/u, "the same variable as the command above")
  await click(host.querySelector('[data-option="typescript"]') as Element)
  assert.match(check(), /await mb\.whoami\(\)/u)
  await click(host.querySelector('[data-option="python"]') as Element)
  assert.match(check(), /print\(mb\.whoami\(\)\)/u)
  assert.ok(!check().includes(TOKEN))

  log.rows = [{ created_at: new Date().toISOString(), client: "curl" }]
  await until("the first request", () => /Key used\. First request/u.test(text(host)), 200)
  await click(control("Open agent", host))
  assert.deepEqual(calls.opened, [{ keyId: "key_new" }])
  await click(control("Done", host))
  assert.equal(calls.closed, 1)
  assert.equal(`${location.href}${JSON.stringify({ ...localStorage })}${JSON.stringify({ ...sessionStorage })}${said.join("")}`.includes(TOKEN), false)
})

test("switching away masks a new key without discarding it or marking it saved", async () => {
  const { host, nameField } = await open()
  await until("the form", () => nameField() !== null)
  await type(nameField(), "reader")
  await click(control("Create key", host))
  await until("the masked key", () => has("Show key", host))
  for (const event of ["blur", "pagehide", "beforeprint"]) {
    await click(control("Show key", host))
    assert.ok(text(host).includes(TOKEN))
    await act(async () => { window.dispatchEvent(new Event(event)) })
    assert.equal(host.innerHTML.includes(TOKEN), false, event)
  }
  const leaving = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(leaving)
  assert.equal(leaving.defaultPrevented, true)
  await click(control("Copy: API key", host))
  assert.deepEqual(copied, [TOKEN])
  assert.equal(host.innerHTML.includes(TOKEN), false)
})

test("copying setup instructions leaves a one-time key protected until it is saved", async () => {
  const { host, calls, engine, nameField } = await open()
  await until("the form", () => nameField() !== null)
  await type(nameField(), "editor")
  await click(host.querySelector('[data-option="write"]')!)
  await click(control("Create key", host))
  await until("the prompt", () => has("Copy prompt for your agent", host))
  await click(control("Copy prompt for your agent", host))
  assert.equal(copied.length, 1)
  assert.ok(copied[0]?.includes("Mirabase"))
  assert.ok(copied[0]?.includes(SPACE.id))
  assert.match(copied[0] ?? "", /key\.id = key_new/u)
  assert.match(text(host), /next steps to Docs\./u)
  assert.ok(!copied[0]?.includes(TOKEN))
  assert.ok(!copied[0]?.includes("I opt in to automatic project memory"))
  assert.equal(host.querySelector<HTMLInputElement>(".x-con-prompt input[type=checkbox]")?.checked, false)
  assert.equal(host.innerHTML.includes(TOKEN), false)
  assert.deepEqual(engine.requests.filter((request) => !request.startsWith("GET ")), ["POST /v2/api-keys"])
  await click(control("Close", host))
  await until("the warning", () => has("Keep editing", host))
  assert.match(text(host), /If you leave now, the key is no longer shown\./u)
  assert.equal(calls.closed, 0)
  await click(control("Keep editing", host))
  await click(control("Copy: API key", host))
  assert.deepEqual(copied.slice(1), [TOKEN])
  const closing = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(closing)
  assert.equal(closing.defaultPrevented, false)
  await click(control("Done", host))
  assert.equal(calls.closed, 1)
})

test("with no active Space, the manual key form waits for a selection even if there is a default", async () => {
  const { host, box, sent, nameField } = await open({ spaceId: undefined })
  await until("the form", () => nameField() !== null)
  assert.equal(box("All Spaces").checked, false)
  assert.equal(box("Docs").checked, false)
  await type(nameField(), "reader")
  await click(control("Create key", host))
  assert.equal(sent(), undefined)
  await click(box("Ops"))
  await click(control("Create key", host))
  await until("the new key", () => has("Show key", host))
  assert.deepEqual(sent()?.["allowed_space_ids"], [OPS.id])
  assert.deepEqual(sent()?.["grant_capabilities"], ["knowledge:read"])
})

test("replacing a key starts with its settings and leaves it alone", async () => {
  const { host, engine, sent, nameField } = await open({ replace: "key_1" })
  await until("the form", () => nameField()?.value === "ci-docs-sync")
  assert.match(text(host), /The old key works until you revoke it\./u)
  assert.match(text(host), /1 Space of that key could not be found here and is left out\./u)
  assert.match(text(host), /team/u)
  await click(control("Create key", host))
  await until("the key", () => has("Show key", host))
  const body = sent()
  assert.deepEqual([body?.["actor_id"], body?.["allowed_space_ids"], body?.["grant_capabilities"], body?.["metadata_scope"]], ["prn_agent", ["col_2"], ["knowledge:read"], { team: ["eng"] }])
  assert.ok(Date.parse(String(body?.["expires_at"])) > Date.now(), "not the old date")
  assert.deepEqual(engine.requests.filter((request) => !request.startsWith("GET ")), ["POST /v2/api-keys"])
  assert.match(host.querySelector('[data-step="2"] pre')?.textContent ?? "", /\/v2\/whoami/u)
  assert.doesNotMatch(text(host), /-X PUT|\/files|\/retrieval\//u)
  await click(control("Copy prompt for your agent", host))
  assert.ok(copied[0]?.includes(OPS.id))
  assert.ok(!copied[0]?.includes(SPACE.id), "use a Space in the new key’s scope instead of the one on screen")
  assert.match(copied[0] ?? "", /This key replaces key_1\. .*If I agree, change only that part to refer to MIRABASE_AUTH_NEW\./u)
  assert.match(text(host), /first\. Then copy the key, paste it and press Enter\..*A new terminal needs the key again\./u)
})

test("a key that only starts from another, or from one that was not found, replaces nothing in the prompt", async () => {
  for (const [change, name] of [[{ from: "key_1" }, "ci-docs-sync"], [{ replace: "key_9" }, ""]] as const) {
    const { host, nameField } = await open(change)
    await until("the form", () => nameField()?.value === name)
    if (name === "") await type(nameField(), "reader")
    await click(control("Create key", host))
    await until("the prompt", () => has("Copy prompt for your agent", host))
    await click(control("Copy prompt for your agent", host))
    assert.doesNotMatch(copied.at(-1) ?? "", /This key replaces/u)
  }
})

test("read-only keys, keys lacking memory grants and keys that require labels do not offer automatic project notes", async () => {
  for (const key of [
    { ...OLD, metadata_scope: undefined },
    { ...OLD, metadata_scope: undefined, capabilities: ["knowledge:read", "knowledge:write"] },
    { ...OLD, capabilities: ["knowledge:read", "knowledge:write", "memory:candidate"] },
  ]) {
    const { host, nameField } = await open({ replace: OLD.id }, { keys: [key] })
    await until("the previous key", () => nameField()?.value === OLD.name)
    await click(control("Create key", host))
    await until("the prompt", () => has("Copy prompt for your agent", host))
    assert.doesNotMatch(text(host), /Remember project decisions automatically/u)
  }
})

test("starting from a key takes its settings; replacing one says how long the old one works; a key that is not there is said", async () => {
  const from = await open({ from: "key_1" })
  await until("the form", () => from.nameField()?.value === "ci-docs-sync")
  assert.doesNotMatch(text(from.host), /old key/u)
  const replaced = await open({ replace: "key_1" })
  await until("the form", () => replaced.nameField()?.value === "ci-docs-sync")
  assert.match(text(replaced.host), /The old key works until you revoke it\./u)
  const gone = await open({ replace: "key_9" })
  await until("the note", () => text(gone.host).includes("This key was not found."))
  assert.equal(gone.host.querySelector("section")?.getAttribute("data-replace"), "key_9")
  assert.equal(gone.nameField().value, "")
  const cut = await open({ replace: "key_9" }, { cut: true })
  await until("the note", () => cut.host.querySelector('[role="status"]') !== null)
  assert.doesNotMatch(text(cut.host), /was not found/u, "only a part of the keys was read")
})

test("a key that could not be read, and Spaces that could not, say why and can be tried again", async () => {
  const { host, engine, nameField } = await open({ replace: "key_1" }, { fail: ["GET /v2/api-keys", "GET /v2/spaces"] })
  await until("both reasons", () => host.querySelectorAll('[role="alert"]').length === 2)
  await type(nameField(), "typed meanwhile")
  engine.routes["GET /v2/spaces"] = () => json({ data: [SPACE, OPS] })
  await click([...host.querySelectorAll("fieldset button")].find((item) => item.textContent === "Retry") as Element)
  await until("the Spaces", () => text(host).includes("Ops"))
  assert.equal(nameField().value, "typed meanwhile")
  engine.routes["GET /v2/api-keys"] = () => json({ data: [OLD] })
  await click(control("Retry", host))
  await until("the key", () => nameField()?.value === "ci-docs-sync")
})

test("showing a key once is offered only where the deployment keeps copies", async () => {
  const without = await open()
  await until("the form", () => without.nameField() !== null)
  assert.equal(text(without.host).includes("Show this key only when it is issued"), false)
  const { host, box, sent, nameField } = await open({}, { features: ["key_reveal"] })
  await until("the form", () => nameField() !== null)
  await click(box("Show this key only when it is issued"))
  await type(nameField(), "once")
  await click(control("Create key", host))
  await until("the key", () => has("Show key", host))
  assert.equal(sent()?.["revealable"], false)
})

test("a refusal keeps the form and what was typed", async () => {
  const { host, engine, nameField, calls } = await open()
  engine.routes["POST /v2/api-keys"] = 403
  await until("the form", () => nameField() !== null)
  await type(nameField(), "kept")
  await click(control("Create key", host))
  await until("the reason", () => host.querySelector('[role="alert"]') !== null)
  assert.equal(nameField().value, "kept")
  assert.equal(calls.issued, 0)
})

test("typed text is asked about before the panel closes", async () => {
  const { host, nameField } = await open()
  await until("the form", () => nameField() !== null)
  await type(nameField(), "half")
  await click(control("Close", host))
  await until("the question", () => has("Keep editing", host))
  assert.equal(nameField().value, "half")
})

test("a member is told who can create keys, and nothing is asked", async () => {
  const { host, engine } = await open({ session: { ...SESSION, role: "member" }, replace: "key_1" })
  assert.match(text(host), /An Owner or Admin can create API keys\./u)
  assert.equal(host.querySelector("form") === null, true)
  assert.deepEqual(engine.requests, [])
})

test("a key for multiple Spaces has no implicit memory destination and changing the target clears consent", async () => {
  for (const allowed_space_ids of [undefined, [OPS.id, SPACE.id]]) {
    const key = { ...OLD, metadata_scope: undefined, allowed_space_ids, capabilities: ["knowledge:read", "knowledge:write", "memory:candidate"] }
    const { host, nameField } = await open({ from: key.id }, { keys: [key] })
    await until("the previous key", () => nameField()?.value === OLD.name)
    await click(control("Create key", host))
    await until("the prompt", () => has("Copy prompt for your agent", host))
    const panel = host.querySelector(".x-con-prompt")!
    const box = panel.querySelector<HTMLSelectElement>("select")!
    const memory = () => panel.querySelector<HTMLInputElement>("input[type=checkbox]")
    const pick = async (id: string) => {
      await act(async () => { box.value = id; box.dispatchEvent(new Event("change", { bubbles: true })) })
    }
    assert.equal(box.value, "")
    assert.equal(memory(), null)
    assert.doesNotMatch(panel.querySelector("pre")!.textContent ?? "", /col_1|col_2/u)
    await pick(OPS.id)
    assert.equal(memory()?.checked, false)
    await click(memory()!)
    assert.match(text(panel), /I opt in.*col_2/u)
    assert.match(text(panel), /next steps to Ops/u)
    await pick(SPACE.id)
    assert.equal(memory()?.checked, false)
    assert.doesNotMatch(text(panel), /I opt in/u)
  }
})

test("the panel shows the key's ID, which the prompt compares, and asks to clear the clipboard", async () => {
  const { host, nameField } = await open()
  await until("the form", () => nameField() !== null)
  await type(nameField(), "reader")
  await click(control("Create key", host))
  await until("the key", () => has("Show key", host))
  assert.match(text(host.querySelector(".x-con-secret")!), /Key ID key_new/u)
  assert.doesNotMatch(text(host), /Clear your clipboard/u)
  await click(control("Copy: API key", host))
  assert.match(text(host.querySelector(".x-con-secret")!), /Clear your clipboard after you paste the key\./u)
})

test("copying the prompt after the key holds the panel again: the key is no longer on the clipboard", async () => {
  const { host, calls, nameField } = await open()
  await until("the form", () => nameField() !== null)
  await type(nameField(), "reader")
  await click(control("Create key", host))
  await until("the key", () => has("Show key", host))
  const held = () => {
    const leaving = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(leaving)
    return leaving.defaultPrevented
  }
  await click(control("Copy: API key", host))
  assert.equal(held(), false)
  await click(control("Copy prompt for your agent", host))
  assert.ok(!copied.at(-1)?.includes(TOKEN))
  assert.equal(held(), true)
  await click(control("Close", host))
  await until("the warning", () => has("Keep editing", host))
  assert.equal(calls.closed, 0)
  await click(control("Keep editing", host))
  await click(control("Done", host))
  assert.equal(calls.closed, 1)
})

test("choosing the client narrows the prompt to its steps", async () => {
  const { host, nameField } = await open()
  await until("the form", () => nameField() !== null)
  await type(nameField(), "reader")
  await click(control("Create key", host))
  await until("the prompt", () => has("Copy prompt for your agent", host))
  const label = [...host.querySelectorAll("label")].find((item) => item.textContent === "Choose a client")
  const box = host.querySelector(`[id="${label?.getAttribute("for") ?? ""}"]`) as HTMLSelectElement
  await act(async () => { box.value = "codex"; box.dispatchEvent(new Event("change", { bubbles: true })) })
  await click(control("Copy prompt for your agent", host))
  assert.match(copied[0] ?? "", /--host codex .*--key-env MIRABASE_AUTH_NEW /u)
  assert.doesNotMatch(copied[0] ?? "", /claude mcp add/u)
})

test("on Mirabase Cloud the form offers browser sign-in first; a self-hosted engine has none", async () => {
  const selfHosted = await open()
  await until("the form", () => selfHosted.nameField() !== null)
  assert.equal(has("Sign in instead, no key needed", selfHosted.host), false)
  const engine = kit.engine({ routes: { "GET /v2/spaces": () => json({ data: [SPACE] }) } })
  const cloud = await open({ api: { ...engine.api, baseUrl: "https://api.mirabase.io" } })
  await until("the form", () => cloud.nameField() !== null)
  assert.ok(text(cloud.host).indexOf("For an agent?") < text(cloud.host).indexOf("Name"))
  await click(control("Sign in instead, no key needed", cloud.host))
  assert.equal(new URLSearchParams(location.search).get("connect"), "1")
  assert.equal(new URLSearchParams(location.search).get("new"), null)
  const replacing = await open({ replace: "key_1", api: { ...engine.api, baseUrl: "https://api.mirabase.io" } })
  assert.doesNotMatch(text(replacing.host), /For an agent\?/u)
  // Someone who may not create keys needs the other way most.
  const member = { ...SESSION, role: "member" }
  const denied = await open({ session: member, api: { ...engine.api, baseUrl: "https://api.mirabase.io" } })
  assert.match(text(denied.host), /An Owner or Admin can create API keys\..*For an agent\?/u)
  await click(control("Sign in instead, no key needed", denied.host))
  assert.equal(new URLSearchParams(location.search).get("connect"), "1")
  assert.doesNotMatch(text((await open({ session: member })).host), /For an agent\?/u)
})
