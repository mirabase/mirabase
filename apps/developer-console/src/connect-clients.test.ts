import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import {
  CONNECT_CLIENT_IDS, CONNECT_CLIENTS, connectClient, connectGuide, cursorInstallLink, mcpAddress, parseConnectClient, vscodeInstallLink,
} from "./connect-clients.ts"

const API = "https://api.mirabase.io"

test("every tile of the picker has a client, with English and Chinese steps in both modes", () => {
  assert.deepEqual(CONNECT_CLIENTS.map((client) => client.id), [...CONNECT_CLIENT_IDS])
  for (const client of CONNECT_CLIENTS) {
    assert.ok(client.name.en !== "" && client.name.zh !== "", client.id)
    assert.ok(client.hint.en !== "" && client.hint.zh !== "", client.id)
    assert.match(client.checkedOn, /^\d{4}-\d{2}-\d{2}$/u, client.id)
    for (const mode of ["cloud", "self-hosted"] as const) {
      const guide = connectGuide(client, { apiUrl: API, mode })
      assert.ok(guide.steps.length > 0, `${client.id} ${mode}`)
      for (const step of guide.steps) assert.ok(step.en.length > 0 && step.zh.length > 0, `${client.id} ${mode}`)
    }
    for (const requirement of client.requirements) assert.ok(requirement.en !== "" && requirement.zh !== "", client.id)
  }
})

test("the Claude Code command adds the server for the user, not for one project", () => {
  const command = connectGuide(connectClient("claude-code"), { apiUrl: API, mode: "cloud" }).command
  assert.ok(command?.includes("--scope user"))
  assert.ok(command?.includes("https://api.mirabase.io/mcp"))
  assert.ok(!command?.includes("Bearer"), "Cloud signs in; no key in the command")
  const selfHosted = connectGuide(connectClient("claude-code"), { apiUrl: "http://127.0.0.1:4379", mode: "self-hosted" }).command
  assert.ok(selfHosted?.includes("--scope user"))
  assert.ok(selfHosted?.includes("$MIRABASE_API_KEY"))
})

test("the Cursor and VS Code install links carry exactly the Cloud address and no key", () => {
  const cursor = new URL(cursorInstallLink(API))
  assert.equal(cursor.searchParams.get("name"), "mirabase")
  assert.deepEqual(JSON.parse(atob(cursor.searchParams.get("config") ?? "")), { url: "https://api.mirabase.io/mcp" })
  const vscode = new URL(vscodeInstallLink(API))
  assert.deepEqual(JSON.parse(vscode.searchParams.get("config") ?? ""), { type: "http", url: "https://api.mirabase.io/mcp" })
  assert.equal(connectGuide(connectClient("cursor"), { apiUrl: API, mode: "cloud" }).link?.href, cursorInstallLink(API))
  assert.equal(connectGuide(connectClient("cursor"), { apiUrl: API, mode: "self-hosted" }).link, undefined, "the links are keyless: Cloud only")
})

test("the README's Cursor link is the one the table builds", () => {
  const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8")
  assert.ok(readme.includes(cursorInstallLink(API).replaceAll("&", "&amp;")))
})

test("the addresses: one per host and mode, a trailing slash is not doubled", () => {
  assert.equal(mcpAddress(`${API}/`), "https://api.mirabase.io/mcp")
  assert.equal(connectGuide(connectClient("claude"), { apiUrl: API, mode: "cloud" }).url, "https://api.mirabase.io/mcp")
  assert.equal(connectGuide(connectClient("claude"), { apiUrl: API, mode: "self-hosted" }).url, "https://api.mirabase.io/mcp/lean")
})

test("auth is said per host: ChatGPT signs in on Cloud and cannot reach a self-hosted engine; Codex uses a key", () => {
  assert.equal(connectClient("chatgpt").auth.cloud, "oauth")
  assert.equal(connectClient("chatgpt").auth["self-hosted"], "unsupported")
  assert.equal(connectClient("codex").auth.cloud, "key")
  assert.ok(connectClient("chatgpt").requirements.some((item) => /not on every/u.test(item.en)))
})

test("a ?connect value names a tile, or none", () => {
  assert.equal(parseConnectClient("claude-code"), "claude-code")
  assert.equal(parseConnectClient("pick"), undefined)
  assert.equal(parseConnectClient(null), undefined)
  assert.equal(parseConnectClient("bogus"), undefined)
})
