import assert from "node:assert/strict"
import { test } from "node:test"

import { agentMcpUrl, agentPrompt } from "./agent-prompt.ts"

const API = "https://api.mirabase.io"
const TOKEN = "mb_live_TESTONLY_not_a_real_key"

test("MCP 地址是接口地址加 /mcp，末尾的斜杠不重复", () => {
  assert.equal(agentMcpUrl(API), "https://api.mirabase.io/mcp")
  assert.equal(agentMcpUrl(`${API}/`), "https://api.mirabase.io/mcp")
})

test("登录的那份：只有地址和传输方式，不带 Key、不带请求头，说明登录和确认的工具", () => {
  for (const language of ["en", "zh"] as const) {
    const prompt = agentPrompt("oauth", { apiUrl: API, language })
    assert.ok(prompt.includes("https://api.mirabase.io/mcp"), language)
    assert.ok(prompt.includes("Streamable HTTP"), language)
    assert.ok(prompt.includes("mira.whoami"), language)
    assert.ok(prompt.includes("mira_list_spaces"), language)
    assert.ok(!prompt.includes("Bearer"), language)
    assert.ok(!prompt.includes("mb_live_"), language)
    assert.ok(!prompt.includes("mirabase.dev"), language)
  }
})

test("带 Key 的那份：Key 只出现在请求头里一次，并叫 Agent 不要回显", () => {
  for (const language of ["en", "zh"] as const) {
    const prompt = agentPrompt("key", { apiUrl: API, language, token: TOKEN })
    assert.equal(prompt.split(TOKEN).length - 1, 1, language)
    assert.ok(prompt.includes(`Authorization: Bearer ${TOKEN}`), language)
    assert.ok(prompt.includes("https://api.mirabase.io/mcp"), language)
    assert.match(prompt, language === "en" ? /Never print, echo or repeat it/u : /不要在回复、日志或其他文件里打印、回显或复述它/u)
  }
})

test("带 Key 的那份没有 Key 就不出", () => {
  assert.throws(() => agentPrompt("key", { apiUrl: API, language: "en" }))
  assert.throws(() => agentPrompt("key", { apiUrl: API, language: "en", token: "" }))
})
