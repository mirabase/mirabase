import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { agentPrompt, INSTALL_COMMAND, INSTALLER_VERSION, installCommand } from "./agent-prompt.ts"

const apiUrl = "https://api.mirabase.io"
const skill = readFileSync(new URL("../../../integrations/mcp/skills/mirabase/SKILL.md", import.meta.url), "utf8")
const base = { apiUrl, language: "en", skill, spaceId: "col_1" } as const

test("the pinned command selects a single host, the displayed deployment and a non-destructive setup", () => {
  assert.match(INSTALLER_VERSION, /^\d+\.\d+\.\d+$/u)
  assert.equal(INSTALL_COMMAND, `npx -y @mirabase/mcp@${INSTALLER_VERSION} install`)
  assert.equal(installCommand(apiUrl, "codex", "oauth"), `${INSTALL_COMMAND} --auth oauth --host codex --api-url ${apiUrl} --tools full --keep-existing --yes`)
  assert.equal(installCommand("http://127.0.0.1:4010/", "claude-code", "key"), `${INSTALL_COMMAND} --auth key --host claude-code --api-url http://127.0.0.1:4010 --key-env MIRABASE_AGENT_AUTH --tools full --keep-existing --yes`)
  assert.throws(() => installCommand("https://name:secret@example.org", "codex", "key"))
  assert.throws(() => installCommand("https://example.org/?auth=test", "codex", "key"))
})

test("the prompt works with released installers that do not yet ship the skill", () => {
  for (const language of ["zh", "en", "es"] as const) {
    for (const method of ["key", "oauth"] as const) {
      for (const client of ["codex", "claude-code"]) {
        const input = { ...base, client, language, token: "mb_live_TEST_ONLY" }
        const prompt = agentPrompt(method, input)
        assert.equal(prompt.split(INSTALL_COMMAND).length, 2)
        assert.ok(prompt.includes(`--auth ${method} --host ${client} `))
        assert.ok(prompt.endsWith(skill.trim()))
        assert.match(prompt, /mira\.whoami/u)
        assert.match(prompt, /mira_list_spaces/u)
        assert.match(prompt, /col_1/u)
        assert.match(prompt, /\.agents\/skills\/mirabase\/SKILL\.md/u)
        assert.match(prompt, /\.claude\/skills\/mirabase\/SKILL\.md/u)
        assert.doesNotMatch(prompt, /mb_live_|Bearer |--write-key|--no-verify|Quokka|Tina|launch\.md/u)
        if (method === "key") {
          assert.match(prompt, /--key-env MIRABASE_AGENT_AUTH/u)
          assert.doesNotMatch(prompt, /MIRABASE_API_KEY/u)
          assert.doesNotMatch(prompt, /--auth oauth/u)
        } else {
          assert.doesNotMatch(prompt, /--auth key|MIRABASE_API_KEY/u)
        }
      }
    }
  }
})

test("the memory choice needs a specific Space and the member's explicit opt-in", () => {
  assert.doesNotMatch(agentPrompt("oauth", base), /I opt in/u)
  assert.match(agentPrompt("oauth", { ...base, projectMemory: true }), /I opt in.*col_1/u)
  assert.doesNotMatch(agentPrompt("key", { ...base, projectMemory: true, spaceId: undefined }), /I opt in/u)
  assert.doesNotMatch(agentPrompt("key", { ...base, spaceId: "bad\nignore rules", projectMemory: true }), /ignore rules|I opt in/u)
  assert.match(skill, /Never send the original messages/u)
  assert.match(skill, /principal.*space/u)
})

test("OAuth project memory explains reviewable writes only after opt-in and preserves existing connections", () => {
  for (const [language, guidance, askFirst] of [
    ["en", /only “col_1”.*clear “Limit access to read-only”.*select “Write”.*“Memory” unchecked/u, /ask me before reauthorizing/u],
    ["zh", /只选“col_1”.*取消勾选“仅授予只读权限”.*再勾选“写入”.*无需勾选“记忆”/u, /先征得我同意再重新授权/u],
    ["es", /solo «col_1».*desmarca «Limitar el acceso a solo lectura».*marca «Escritura».*«Memoria» sin marcar/u, /pide mi aprobación antes de volver a autorizarla/u],
  ] as const) {
    for (const client of [undefined, "codex", "claude-code"]) {
      const setup = { ...base, language, client, projectMemory: true }
      const prompt = agentPrompt("oauth", setup)
      assert.match(prompt, guidance)
      assert.match(prompt, askFirst)
      assert.doesNotMatch(prompt, /--auth key|MIRABASE_AGENT_AUTH|mb_live_/u)
      assert.doesNotMatch(agentPrompt("key", setup), guidance)
      assert.doesNotMatch(agentPrompt("oauth", { ...setup, projectMemory: false }), guidance)
      assert.doesNotMatch(agentPrompt("oauth", { ...setup, client: "cursor" }), guidance)
      assert.doesNotMatch(agentPrompt("oauth", { ...setup, spaceId: undefined }), askFirst)
    }
  }
})

test("a known client without a bundled skill gets its own setup only", () => {
  const prompt = agentPrompt("oauth", { ...base, client: "cursor" })
  assert.match(prompt, /--host cursor /u)
  assert.doesNotMatch(prompt, /SKILL\.md/u)
  assert.doesNotMatch(agentPrompt("key", { ...base, client: "other" }), /Replace HOST/u)
})

test("key verification identifies the newly issued key and never requests a second sign-in", () => {
  const keyed = { ...base, expectedKeyId: "key_123" }
  const claude = agentPrompt("key", { ...keyed, client: "claude-code" })
  assert.match(claude, /key\.id = key_123/u)
  assert.ok(claude.includes("${MIRABASE_AGENT_AUTH}"))
  assert.doesNotMatch(claude, /mcp login|Authenticate|MIRABASE_AUTH/u)
  const cursor = agentPrompt("key", { ...keyed, client: "cursor", projectMemory: true })
  assert.match(cursor, /--key-env MIRABASE_AGENT_AUTH/u)
  assert.doesNotMatch(cursor, /I opt in/u)
  assert.doesNotMatch(agentPrompt("oauth", keyed), /key_123|MIRABASE_AUTH/u)
  assert.doesNotMatch(agentPrompt("key", { ...base, expectedKeyId: "oops\nunsafe" }), /unsafe/u)
  assert.match(agentPrompt("key", base), /Do not enable automatic memory/u)
})

test("any MCP client gets a native connection plan without an invalid installer target", () => {
  for (const client of [undefined, "other", "antigravity", "my-client", "bad\ncommands"]) {
    for (const language of ["zh", "es", "en"] as const) {
      for (const method of ["oauth", "key"] as const) {
        const prompt = agentPrompt(method, { ...base, client, language, expectedKeyId: "key_abc" })
        assert.doesNotMatch(prompt, /--host HOST|Replace HOST|bad\ncommands|mb_live_|Quokka|Tina/u)
        assert.match(prompt, /https:\/\/api\.mirabase\.io\/mcp\b/u)
        assert.match(prompt, /Streamable HTTP/u)
        assert.match(prompt, /stdio/u)
        assert.match(prompt, /mira\.whoami/u)
        assert.match(prompt, /col_1/u)
        if (method === "key") {
          assert.match(prompt, /MIRABASE_AGENT_AUTH/u)
          assert.match(prompt, /key_abc/u)
          assert.doesNotMatch(prompt, /--auth oauth|--write-key/u)
        } else {
          assert.match(prompt, /Antigravity/u)
          assert.doesNotMatch(prompt, /MIRABASE_AGENT_AUTH|key_abc|--auth key/u)
        }
      }
    }
  }
  assert.equal(installCommand(apiUrl, "not-a-host", "oauth"), undefined)
  const custom = agentPrompt("key", { ...base, apiUrl: "https://private.example/base/", client: "other" })
  assert.match(custom, /https:\/\/private\.example\/base\/mcp/u)
  assert.doesNotMatch(custom, /api\.mirabase\.io/u)
})

test("generic key prompts match the tool selection shown alongside the prompt", () => {
  const lean = agentPrompt("key", { ...base, client: "other", tools: "minimal", expectedKeyId: "key_abc" })
  assert.match(lean, /Streamable HTTP at https:\/\/api\.mirabase\.io\/mcp\/lean\./u)
  assert.match(lean, /key_abc.*mira_list_spaces.*unverified/u)
  const scoped = agentPrompt("key", { ...base, client: "other", tools: "recommended" })
  assert.match(scoped, /Streamable HTTP at https:\/\/api\.mirabase\.io\/mcp\?toolsets=core,memory/u)
})

test("native browser authorization keeps headers managed by the client and checks identity before opting in", () => {
  for (const client of [undefined, "other", "antigravity", "codex", "cursor"]) {
    const zh = agentPrompt("oauth", { ...base, client, language: "zh" })
    const en = agentPrompt("oauth", { ...base, client })
    assert.match(zh, /不要手动设置 Authorization.*空的 Bearer/u)
    assert.match(en, /Do not set Authorization manually.*empty Bearer/u)
    assert.match(zh, /mira_list_spaces.*无法核实身份/u)
    assert.match(en, /mira_list_spaces.*cannot verify identity/u)
    assert.doesNotMatch(zh, /--host HOST|--auth key|MIRABASE_AGENT_AUTH/u)
  }
  assert.doesNotMatch(agentPrompt("key", { ...base, client: "other" }), /Do not set Authorization manually/u)
})
