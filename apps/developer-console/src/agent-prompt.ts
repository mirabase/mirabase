/**
 * The "Copy agent prompt" text. Same pattern
 * as the site's "Give your agent the prompt" (`agentPrompt()` in the site's `src/lib/foundation-landing.ts`).
 *
 * Two forms:
 * - `oauth` (default): for clients that can sign in (ChatGPT, Claude, Cursor, Claude Code and other MCP clients with
 *   OAuth). No key: the client finds the authorization server from the 401 of `/mcp` and the person approves in the
 *   console. A signed-in client on `/mcp` gets the lean tools (`mira_search`, `mira_list_spaces`, …), which do not
 *   include `mira.whoami`, so the check names both.
 * - `key`: for clients without OAuth. The key is in the prompt, so the console creates it only after the person
 *   confirms, shows it once, and the prompt tells the agent to keep it in its MCP configuration and never echo it.
 *
 * The MCP address is the API origin the console talks to plus `/mcp`: `https://api.mirabase.io/mcp` in production.
 */

export type AgentPromptKind = "oauth" | "key"

export type AgentPromptInput = {
  /** The API origin, without a trailing slash (`api.baseUrl`). */
  readonly apiUrl: string
  readonly language: "zh" | "en"
  /** The key plain text, only for `key`. */
  readonly token?: string | undefined
}

export function agentMcpUrl(apiUrl: string): string {
  let end = apiUrl.length
  while (end > 0 && apiUrl[end - 1] === "/") end -= 1
  return `${apiUrl.slice(0, end)}/mcp`
}

export function agentPrompt(kind: AgentPromptKind, { apiUrl, language, token }: AgentPromptInput): string {
  const url = agentMcpUrl(apiUrl)
  if (kind === "oauth") {
    return language === "zh"
      ? `请把你自己接入 Mirabase。

1. 添加一个名为 mirabase 的 MCP 服务：地址 ${url}，传输方式 Streamable HTTP。不需要 API Key，也不要添加请求头。
2. 客户端要求登录时，打开登录页，让我在 Mirabase 控制台登录并批准。
3. 调用 mira.whoami 确认连接；如果没有这个工具，调用 mira_list_spaces。告诉我连接是否成功、能用哪些 Space。`
      : `Connect yourself to Mirabase.

1. Add an MCP server named mirabase: URL ${url}, transport Streamable HTTP. No API key or request header is needed.
2. When your client asks to sign in, open the sign-in page so I can sign in to the Mirabase console and approve.
3. Call mira.whoami to confirm the connection; if that tool is not listed, call mira_list_spaces. Tell me whether it worked and which Spaces you can use.`
  }
  if (token === undefined || token === "") throw new Error("agentPrompt: the key form needs the key")
  return language === "zh"
    ? `请用下面的 API Key 把你自己接入 Mirabase。

1. 添加一个名为 mirabase 的 MCP 服务：地址 ${url}，传输方式 Streamable HTTP，请求头 Authorization: Bearer ${token}
2. 这个 Key 只写进你的 MCP 配置。不要在回复、日志或其他文件里打印、回显或复述它。
3. 如果新工具要重启后才能用，先提示我重启，重启后从第 4 步继续。
4. 调用 mira.whoami 确认连接，告诉我连接是否成功、这个 Key 有哪些能力。`
    : `Connect yourself to Mirabase with the API key below.

1. Add an MCP server named mirabase: URL ${url}, transport Streamable HTTP, request header Authorization: Bearer ${token}
2. Store this key only in your MCP configuration. Never print, echo or repeat it in replies, logs or other files.
3. If the new tools need a restart, ask me to restart, then continue from step 4.
4. Call mira.whoami to confirm the connection. Tell me whether it worked and which capabilities the key has.`
}
