import assert from "node:assert/strict"
import { test } from "node:test"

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
    assert.match(command, /read -rs MIRABASE_AGENT_KEY .*export MIRABASE_AGENT_KEY/u)
    assert.doesNotMatch(command, /~\/\.(bash|zsh)rc|export MIRABASE_AGENT_KEY=/u)
  }
  assert.ok(agent.claude.includes("--header 'Authorization: Bearer ${MIRABASE_AGENT_KEY}'"))
  assert.match(agent.codex, /--bearer-token-env-var MIRABASE_AGENT_KEY/u)
  for (const config of [agent.cursor, agent.generic]) {
    assert.equal(JSON.parse(config).mcpServers.mirabase.headers.Authorization, "Bearer YOUR_API_KEY")
  }
})

test("all first API calls check permissions without writing to a Space or copying the key", () => {
  const snippets = firstRunSnippets(INPUT)
  assert.deepEqual(Object.keys(snippets).sort(), ["agent", "call"])
  const { call } = snippets
  assert.match(call.curl, /^curl 'https:\/\/api\.mirabase\.io\/v2\/whoami'/u)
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

test("a Codex key lives in a variable named after its agent, so a second agent does not replace the first one's export", async () => {
  const { agentKeyVariable, agentSetup } = await import("./snippets.ts")
  assert.equal(agentKeyVariable("codex-2026-12-18"), "MIRABASE_KEY_CODEX_2026_12_18")
  assert.equal(agentKeyVariable("  laptop agent #2 "), "MIRABASE_KEY_LAPTOP_AGENT_2")
  assert.equal(agentKeyVariable("代理"), "MIRABASE_AGENT_KEY", "nothing of the name is left")
  assert.equal(agentKeyVariable(undefined), "MIRABASE_AGENT_KEY")
  assert.ok(agentKeyVariable("x".repeat(300)).length <= "MIRABASE_KEY_".length + 48)
  const first = agentSetup("codex", { url: "https://x.test/mcp", auth: "key", name: "codex-2026-12-18" })?.code ?? ""
  const second = agentSetup("codex", { url: "https://x.test/mcp", auth: "key", name: "codex-2026-12-18-2" })?.code ?? ""
  assert.match(first, /read -rs MIRABASE_KEY_CODEX_2026_12_18 &&/u)
  assert.match(first, /--bearer-token-env-var MIRABASE_KEY_CODEX_2026_12_18$/mu)
  assert.match(second, /--bearer-token-env-var MIRABASE_KEY_CODEX_2026_12_18_2$/mu)
})
