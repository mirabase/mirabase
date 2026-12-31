import assert from "node:assert/strict"
import { test } from "node:test"

import { keyVariable } from "./key-env.ts"
import { firstRunSnippets, LANGUAGES } from "./snippets.ts"

const INPUT = { apiUrl: "https://api.mirabase.io", token: "mb_live_TESTONLY_not_a_real_key" } as const

test("the Claude Code command is added for the user, not for the current project", () => {
  const { claude } = firstRunSnippets(INPUT).agent
  assert.match(claude, /claude mcp add --transport http --scope user mirabase /u)
})

test("key setup prompts locally and only configures environment variable references", () => {
  const { agent } = firstRunSnippets(INPUT)
  for (const snippet of Object.values(agent)) assert.ok(!snippet.includes(INPUT.token))
  for (const command of [agent.claude, agent.codex]) {
    assert.match(command, /read -rs MIRABASE_AGENT_AUTH .*export MIRABASE_AGENT_AUTH/u)
    assert.doesNotMatch(command, /~\/\.(bash|zsh)rc|export MIRABASE_AGENT_AUTH=/u)
  }
  assert.ok(agent.claude.includes("--header 'Authorization: Bearer ${MIRABASE_AGENT_AUTH}'"))
  assert.match(agent.codex, /--bearer-token-env-var MIRABASE_AGENT_AUTH/u)
  for (const config of [agent.cursor, agent.generic]) {
    assert.equal(JSON.parse(config).mcpServers.mirabase.headers.Authorization, "Bearer YOUR_API_KEY")
  }
})

test("all first API calls check permissions without writing to a Space or copying the key", () => {
  const snippets = firstRunSnippets(INPUT)
  assert.deepEqual(Object.keys(snippets).sort(), ["agent", "call"])
  const { call } = snippets
  assert.match(call.curl, /curl -sS --config - 'https:\/\/api\.mirabase\.io\/v2\/whoami'$/u)
  assert.match(call.typescript, /console\.log\(await mb\.whoami\(\)\)/u)
  assert.match(call.python, /print\(mb\.whoami\(\)\)/u)
  for (const language of LANGUAGES) {
    assert.ok(call[language].includes("MIRABASE_API_KEY"), language)
    assert.ok(!call[language].includes(INPUT.token), language)
    assert.doesNotMatch(call[language], /-X |--data|\.write\(|\/files|retrieval|export /u, language)
  }
})

test("the permission check uses the configured API origin in every language", () => {
  const { call } = firstRunSnippets({ apiUrl: "https://api.test" })
  assert.ok(call.curl.includes("'https://api.test/v2/whoami'"))
  assert.ok(call.typescript.includes('baseUrl: "https://api.test"'))
  assert.ok(call.python.includes('base_url="https://api.test"'))
})

test("the OAuth variants carry the address alone: no key, no header, no variable", async () => {
  const { agentSetup } = await import("./snippets.ts")
  const { agent } = firstRunSnippets({ apiUrl: INPUT.apiUrl, auth: "oauth" })
  for (const [client, text] of Object.entries(agent)) {
    assert.doesNotMatch(text, /Bearer|Authorization|MIRABASE_API_KEY|--header/u, client)
    // Every address in the snippet, parsed whole: the MCP endpoint and nothing else.
    const urls = (text.match(/https?:\/\/[^\s"'`\\)]+/gu) ?? []).map((url) => new URL(url))
    assert.ok(urls.length > 0, client)
    for (const url of urls) assert.deepEqual([url.origin, url.pathname], ["https://api.mirabase.io", "/mcp"], client)
  }
  for (const client of ["claude-code", "codex", "cursor", "vscode", "windsurf", "other"]) {
    const oauth = agentSetup(client, { url: "https://api.mirabase.io/mcp" })
    assert.ok(oauth !== undefined, client)
    assert.doesNotMatch(oauth.code, /Bearer|Authorization/u, client)
    const key = agentSetup(client, { url: "https://api.mirabase.io/mcp", auth: "key" })
    assert.ok(key !== undefined, client)
    assert.match(key.code, key.kind === "command" ? /read -rs/u : /Bearer YOUR_API_KEY/u, client)
  }
  assert.equal(agentSetup("claude", { url: "https://api.mirabase.io/mcp" }), undefined, "set up in Claude's own settings")
  assert.deepEqual(JSON.parse(agentSetup("windsurf", { url: "https://x.test/mcp" })?.code ?? ""), { mcpServers: { mirabase: { url: "https://x.test/mcp" } } })
  assert.deepEqual(JSON.parse(agentSetup("vscode", { url: "https://x.test/mcp", auth: "key" })?.code ?? ""), { mcpServers: { mirabase: { type: "http", url: "https://x.test/mcp", headers: { Authorization: "Bearer YOUR_API_KEY" } } } })
  // `codex mcp add` opens the sign-in page itself: a second command would ask the person to sign in twice.
  assert.equal(agentSetup("codex", { url: "https://x.test/mcp" })?.code, "codex mcp add mirabase --url https://x.test/mcp")
  assert.equal(agent.codex, "codex mcp add mirabase --url https://api.mirabase.io/mcp")
})

test("a client's key lives in the variable it is given, so a second agent does not replace the first one's export", async () => {
  const { agentSetup } = await import("./snippets.ts")
  for (const client of ["codex", "claude-code"] as const) {
    const code = (keyId: string) => agentSetup(client, { url: "https://x.test/mcp", auth: "key", variable: keyVariable(keyId) }).code
    assert.match(code("key_0a1b"), /read -rs MIRABASE_AUTH_0A1B &&/u)
    assert.match(code("key_0a1b"), client === "codex" ? /--bearer-token-env-var MIRABASE_AUTH_0A1B$/mu : /Bearer \$\{MIRABASE_AUTH_0A1B\}'$/mu)
    assert.doesNotMatch(code("key_2c3d"), /0A1B/u)
  }
})

test("the permission check reads the variable the panel names", () => {
  const { call } = firstRunSnippets({ ...INPUT, variable: "MIRABASE_AUTH_0A1B" })
  assert.match(call.curl, /^printf .*Bearer %s.* "\$MIRABASE_AUTH_0A1B" \| /u)
  assert.match(call.typescript, /apiKey: process\.env\.MIRABASE_AUTH_0A1B/u)
  assert.match(call.python, /api_key=os\.environ\["MIRABASE_AUTH_0A1B"\]/u)
  for (const language of LANGUAGES) assert.doesNotMatch(call[language], /MIRABASE_API_KEY/u, language)
})
