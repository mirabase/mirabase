/**
 * The "Copy agent prompt" text. Same pattern
 * as the site's "Give your agent the prompt" (`agentPrompt()` in the site's `src/lib/foundation-landing.ts`).
 *
 * Three forms:
 * - `install` (the one the console copies first): the agent runs the installer of `@mirabase/mcp`, which asks which
 *   clients to set up and how each signs in, OAuth or an API key. The agent asks the person first and answers the
 *   installer with that choice; when its shell cannot answer prompts, it hands the command to the person. With
 *   `method: "oauth"` the person has already chosen sign-in in the console, and the prompt says so instead of asking.
 * - `oauth` (default): for clients that can sign in (ChatGPT, Claude, Cursor, Claude Code and other MCP clients with
 *   OAuth). No key: the client finds the authorization server from the 401 of `/mcp` and the person approves in the
 *   console. A signed-in client on `/mcp` gets the lean tools (`mira_search`, `mira_list_spaces`, …), which do not
 *   include `mira.whoami`, so the check names both.
 * - `key`: for clients without OAuth. The key is in the prompt, so the console creates it only after the person
 *   confirms, shows it once, and the prompt tells the agent to keep it in its MCP configuration and never echo it.
 *
 * The MCP address is the API origin the console talks to plus `/mcp`: `https://api.mirabase.io/mcp` in production.
 */

export type AgentPromptKind = "install" | "oauth" | "key"

/** The installer's command: the package's only binary, run through npx (`integrations/mcp`). */
export const INSTALL_COMMAND = "npx -y @mirabase/mcp install"
/** The clients the installer can set up (`HOSTS` in `integrations/mcp`), by the console's client id. */
const INSTALL_HOSTS: ReadonlySet<string> = new Set(["claude-code", "codex", "cursor", "windsurf", "vscode"])
/** The API origin the installer uses when it is given none. */
const DEFAULT_INSTALL_API = "https://api.mirabase.io"

/** The last line of both prompts: the agent proves it works by doing the first useful thing with the person. */
export const FIRST_USE_EN = "Then tell me, in my language, three things I can say to you from now on that use Mirabase (name Mirabase when saving), and do the first one with me."
export const FIRST_USE_ZH = "然后用我的语言告诉我三句我从现在起可以对你说的、会用到 Mirabase 的话（存东西时要说出 Mirabase），并和我一起做第一件。"

export type AgentPromptInput = {
  /** The API origin, without a trailing slash (`api.baseUrl`). */
  readonly apiUrl: string
  readonly language: "zh" | "en"
  /** The key plain text, only for `key`. */
  readonly token?: string | undefined
  /** `install` only: the console's id of the client to set up (`connect-clients.ts`), when the person chose one. */
  readonly client?: string | undefined
  /** `install` only: the sign-in method the person already chose in the console. Absent: the agent asks. */
  readonly method?: "oauth" | undefined
}

/** The installer command for an API origin and, when the installer knows it, one client. */
export function installCommand(apiUrl: string, client?: string): string {
  let end = apiUrl.length
  while (end > 0 && apiUrl[end - 1] === "/") end -= 1
  const origin = apiUrl.slice(0, end)
  const parts = [INSTALL_COMMAND]
  if (client !== undefined && INSTALL_HOSTS.has(client)) parts.push(`--host ${client}`)
  if (origin !== DEFAULT_INSTALL_API) parts.push(`--api-url ${origin}`)
  return parts.join(" ")
}

export function agentMcpUrl(apiUrl: string): string {
  let end = apiUrl.length
  while (end > 0 && apiUrl[end - 1] === "/") end -= 1
  return `${apiUrl.slice(0, end)}/mcp`
}

function installPrompt({ apiUrl, language, client, method }: AgentPromptInput): string {
  const command = installCommand(apiUrl, client)
  const url = agentMcpUrl(apiUrl)
  const oauthOnly = method === "oauth"
  const zh = language === "zh"
  const steps: string[] = zh
    ? [
      oauthOnly
        ? "我已选择用 OAuth 登录：不需要 API Key，也不要添加请求头。"
        : `先问我用哪种方式登录 Mirabase，等我回答：
   - OAuth（推荐）：我在浏览器里登录 Mirabase 控制台并批准，不保存任何 Key。
   - API Key：我在 Mirabase 控制台的“接入 Agent”里为你创建一个 Key 并发给你。`,
      oauthOnly
        ? `在终端运行 ${command}。这是交互式安装程序：问到登录方式时选 OAuth。如果你的终端无法回答这些问题，请让我在自己的终端里运行这条命令。`
        : `在终端运行 ${command}。这是交互式安装程序：它会询问要设置哪些客户端、每个客户端用 OAuth 还是 API Key 登录，按我的选择回答。如果你的终端无法回答这些问题，请让我在自己的终端里运行这条命令。`,
      oauthOnly
        ? `安装程序不可用时，手动添加名为 mirabase 的 MCP 服务：地址 ${url}，传输方式 Streamable HTTP，不加请求头。`
        : `安装程序不可用时，手动添加名为 mirabase 的 MCP 服务：地址 ${url}，传输方式 Streamable HTTP；用 OAuth 时不加请求头，用 API Key 时加请求头 Authorization: Bearer 和 Key。`,
      ...(oauthOnly ? [] : ["用 API Key 时，Key 只写进 MCP 配置。不要在回复、日志或其他文件里打印、回显或复述它。"]),
      `${oauthOnly ? "" : "用 OAuth 时，"}客户端要求登录就打开登录页，让我在 Mirabase 控制台登录，选择可访问的 Space 和权限并批准。在 Claude Code 里是输入 /mcp，选 mirabase，再点 Authenticate。`,
    ]
    : [
      oauthOnly
        ? "I chose to sign in with OAuth: no API key or request header is needed."
        : `Ask me how you should sign in to Mirabase, and wait for my answer:
   - OAuth (recommended): I sign in to the Mirabase console in the browser and approve. No key is stored.
   - API key: I create a key for you under Connect an agent in the Mirabase console and give it to you.`,
      oauthOnly
        ? `Run ${command} in a terminal. The installer is interactive: when it asks how to sign in, choose OAuth. If your terminal cannot answer its questions, ask me to run the command in my own terminal.`
        : `Run ${command} in a terminal. The installer is interactive: it asks which clients to set up and whether each signs in with OAuth or an API key. Answer with my choice. If your terminal cannot answer its questions, ask me to run the command in my own terminal.`,
      oauthOnly
        ? `If the installer is not available, add an MCP server named mirabase by hand: URL ${url}, transport Streamable HTTP, no request header.`
        : `If the installer is not available, add an MCP server named mirabase by hand: URL ${url}, transport Streamable HTTP; with OAuth no request header, with an API key the header Authorization: Bearer and the key.`,
      ...(oauthOnly ? [] : ["With an API key, store the key only in your MCP configuration. Never print, echo or repeat it in replies, logs or other files."]),
      `${oauthOnly ? "When" : "With OAuth, when"} your client asks to sign in, open the sign-in page so I can sign in to the Mirabase console, choose the Spaces and permissions, and approve. In Claude Code that is /mcp, then mirabase, then Authenticate.`,
    ]
  const check = steps.length + 2
  steps.push(zh
    ? `如果新工具要重启后才能用，请求我重启之前，先告诉我重启后要做什么：用 claude --continue 接着这次对话，然后对你说“继续”，你就从第 ${check} 步接着做。新会话里没有这份提示，所以这些要在重启前说清楚。`
    : `If the new tools need a restart: before you ask me to restart, tell me what to do afterwards. In Claude Code that is to resume this conversation with claude --continue and say "continue" so you pick up at step ${check}. A new session does not have this prompt, so say it before the restart.`)
  steps.push(zh
    ? "调用 mira.whoami 确认连接；如果没有这个工具，调用 mira_list_spaces。告诉我连接是否成功、能用哪些 Space。"
    : "Call mira.whoami to confirm the connection; if that tool is not listed, call mira_list_spaces. Tell me whether it worked and which Spaces you can use.")
  const body = steps.map((step, index) => `${index + 1}. ${step}`).join("\n")
  return zh
    ? `请把你自己接入 Mirabase。\n\n${body}\n\n${FIRST_USE_ZH}`
    : `Connect yourself to Mirabase.\n\n${body}\n\n${FIRST_USE_EN}`
}

export function agentPrompt(kind: AgentPromptKind, input: AgentPromptInput): string {
  if (kind === "install") return installPrompt(input)
  const { apiUrl, language, token } = input
  const url = agentMcpUrl(apiUrl)
  if (kind === "oauth") {
    return language === "zh"
      ? `请把你自己接入 Mirabase。

1. 添加一个名为 mirabase 的 MCP 服务：地址 ${url}，传输方式 Streamable HTTP。不需要 API Key，也不要添加请求头。在 Claude Code 里加到用户范围（--scope user），这样在每个项目里都能用。
2. 客户端要求登录时，打开登录页，让我在 Mirabase 控制台登录并批准。
3. 如果新工具要重启后才能用，请求我重启之前，先告诉我重启后要做什么：用 claude --continue 接着这次对话，输入 /mcp，选 mirabase，再点 Authenticate，然后对你说“继续”，你就从第 4 步接着做。新会话里没有这份提示，所以这些要在重启前说清楚。
4. 调用 mira.whoami 确认连接；如果没有这个工具，调用 mira_list_spaces。告诉我连接是否成功、能用哪些 Space。

${FIRST_USE_ZH}`
      : `Connect yourself to Mirabase.

1. Add an MCP server named mirabase: URL ${url}, transport Streamable HTTP. No API key or request header is needed. In Claude Code, add it for the user (--scope user) so it works in every project.
2. When your client asks to sign in, open the sign-in page so I can sign in to the Mirabase console and approve.
3. If the new tools need a restart: before you ask me to restart, tell me what to do afterwards. In Claude Code that is to resume this conversation with claude --continue, type /mcp, choose mirabase, choose Authenticate, and say "continue" so you pick up at step 4. A new session does not have this prompt, so say it before the restart.
4. Call mira.whoami to confirm the connection; if that tool is not listed, call mira_list_spaces. Tell me whether it worked and which Spaces you can use.

${FIRST_USE_EN}`
  }
  if (token === undefined || token === "") throw new Error("agentPrompt: the key form needs the key")
  return language === "zh"
    ? `请用下面的 API Key 把你自己接入 Mirabase。

1. 添加一个名为 mirabase 的 MCP 服务：地址 ${url}，传输方式 Streamable HTTP，请求头 Authorization: Bearer ${token}
2. 这个 Key 只写进你的 MCP 配置。不要在回复、日志或其他文件里打印、回显或复述它。
3. 如果新工具要重启后才能用，请求我重启之前，先告诉我重启后要做什么：用 claude --continue 接着这次对话，然后对你说“继续”，你就从第 4 步接着做。新会话里没有这份提示，所以这些要在重启前说清楚。
4. 调用 mira.whoami 确认连接，告诉我连接是否成功、这个 Key 有哪些能力。

${FIRST_USE_ZH}`
    : `Connect yourself to Mirabase with the API key below.

1. Add an MCP server named mirabase: URL ${url}, transport Streamable HTTP, request header Authorization: Bearer ${token}
2. Store this key only in your MCP configuration. Never print, echo or repeat it in replies, logs or other files.
3. If the new tools need a restart: before you ask me to restart, tell me what to do afterwards. In Claude Code that is to resume this conversation with claude --continue and say "continue" so you pick up at step 4. A new session does not have this prompt, so say it before the restart.
4. Call mira.whoami to confirm the connection. Tell me whether it worked and which capabilities the key has.

${FIRST_USE_EN}`
}
