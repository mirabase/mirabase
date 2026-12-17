/**
 * Where people use AI, and how each one connects to Mirabase: one table both editions read (the host picker in the
 * console, the first-run wizard of the hosted edition). Per host: the MCP address, how it signs in, what it needs, the
 * steps, a deep link where the host has one, and where the sign-in returns to.
 *
 * Nothing here claims what a vendor's own screens say beyond what `docs/mcp.md` (Hosted chat apps) and the README state.
 * Menu labels are kept generic and each host carries `checkedOn`, the day its steps were last compared with the vendor's
 * pages; a person has to compare them again before a release (`manualCheck`).
 */

export type Bilingual = { readonly en: string; readonly zh: string }
export type ConnectClientId = "claude" | "chatgpt" | "claude-code" | "cursor" | "vscode" | "codex" | "other" | "api"
export const CONNECT_CLIENT_IDS: readonly ConnectClientId[] = ["claude", "chatgpt", "claude-code", "cursor", "vscode", "codex", "other", "api"]

/** Mirabase Cloud signs in (OAuth) where the host can; a self-hosted engine has no sign-in and takes an API key. */
export type ConnectMode = "cloud" | "self-hosted"
export type ConnectAuth = "oauth" | "key" | "unsupported"

export type ConnectClient = {
  readonly id: ConnectClientId
  readonly name: Bilingual
  /** The line under the tile's name. */
  readonly hint: Bilingual
  readonly auth: Readonly<Record<ConnectMode, ConnectAuth>>
  /** What the host itself needs (a plan, a mode), said honestly. */
  readonly requirements: readonly Bilingual[]
  /**
   * Where the sign-in comes back to, for the consent page to check a console-started connection against: a host name,
   * `loopback` (a local port) or the host's own address scheme.
   */
  readonly returnsTo: readonly string[]
  /** The day the steps were last compared with the vendor's pages. */
  readonly checkedOn: string
  /** Menu labels are not verified against the vendor's current screens: a person compares them before release. */
  readonly manualCheck: boolean
  readonly steps: (url: string, mode: ConnectMode) => readonly Bilingual[]
  /** A command to paste. */
  readonly command?: (url: string, mode: ConnectMode) => string | undefined
  /** A one-click install link; keyless, so Cloud only. */
  readonly link?: (apiUrl: string) => { readonly href: string; readonly label: Bilingual } | undefined
}

/** The MCP address of an API origin. */
export function mcpAddress(apiUrl: string): string {
  return `${apiUrl.replace(/\/+$/u, "")}/mcp`
}

/** The keyless Cursor install link: its `config` is the base64 of `{"url": <address>}`. */
export function cursorInstallLink(apiUrl: string): string {
  const config = btoa(JSON.stringify({ url: mcpAddress(apiUrl) }))
  return `https://cursor.com/en/install-mcp?name=mirabase&config=${config}`
}

/** The keyless VS Code install link: its `config` is the URL-encoded JSON of the server entry. */
export function vscodeInstallLink(apiUrl: string): string {
  const config = encodeURIComponent(JSON.stringify({ type: "http", url: mcpAddress(apiUrl) }))
  return `https://insiders.vscode.dev/redirect/mcp/install?name=mirabase&config=${config}`
}

const KEY_STEP: Bilingual = {
  en: "Make an agent key in the console (API keys) with the access the tool needs, and keep it out of chats and shared files.",
  zh: "在控制台（API Key）里建一把 Agent 用的 Key，权限只给这个工具要用的，不要放进聊天或共享文件。",
}
const CHECKED = "2026-12-17"

export const CONNECT_CLIENTS: readonly ConnectClient[] = [
  {
    id: "claude",
    name: { en: "Claude", zh: "Claude" },
    hint: { en: "Web and desktop app", zh: "网页版和桌面版" },
    auth: { cloud: "oauth", "self-hosted": "key" },
    requirements: [
      { en: "The free plan allows one custom connector. On Team or Enterprise an Owner adds it in the organisation settings.", zh: "免费版只能添加一个自定义连接器；Team 或 Enterprise 版由 Owner 在组织设置中添加。" },
      { en: "Claude connects from Anthropic's servers, so a self-hosted engine must be on a public https address.", zh: "Claude 从 Anthropic 的服务器发起连接，自托管的引擎必须有公网 https 地址。" },
    ],
    returnsTo: ["claude.ai"],
    checkedOn: CHECKED,
    manualCheck: true,
    steps: (url, mode) => mode === "cloud"
      ? [
        { en: "Open Claude's connector settings and add a custom connector.", zh: "打开 Claude 的连接器设置，添加自定义连接器。" },
        { en: `Name it Mirabase and paste ${url}. Leave the advanced settings empty: you don't need a key.`, zh: `名称填 Mirabase，粘贴 ${url}。高级设置留空，不需要 Key。` },
        { en: "Connect it. You come back here to approve; tick Save, or Claude can search but can't remember anything.", zh: "点连接，会跳回这里让你批准；勾上“保存”，否则 Claude 只能检索，记不住内容。" },
      ]
      : [
        { en: `Add a custom connector with ${url} (your engine's public https address plus /mcp/lean).`, zh: `添加自定义连接器，地址填 ${url}（你的引擎公网 https 地址加 /mcp/lean）。` },
        { en: "Choose the API key sign-in method and paste an agent key, or add an Authorization: Bearer header.", zh: "认证方式选 API Key 并粘贴 Agent Key，或自己加 Authorization: Bearer 请求头。" },
      ],
  },
  {
    id: "chatgpt",
    name: { en: "ChatGPT", zh: "ChatGPT" },
    hint: { en: "Needs developer mode", zh: "需要开启开发者模式" },
    auth: { cloud: "oauth", "self-hosted": "unsupported" },
    requirements: [
      { en: "Developer mode is not on every ChatGPT plan, and it asks you to confirm each save.", zh: "并非所有 ChatGPT 套餐都提供开发者模式，而且每次保存都要你确认。" },
      { en: "ChatGPT signs in with OAuth and cannot send an API key, so it cannot connect to a self-hosted engine.", zh: "ChatGPT 只能用 OAuth 登录、不能发送 API Key，所以连不上自托管的引擎。" },
    ],
    returnsTo: ["chatgpt.com"],
    checkedOn: CHECKED,
    manualCheck: true,
    steps: (url, mode) => mode === "cloud"
      ? [
        { en: "Turn on developer mode in ChatGPT's settings, if your plan has it.", zh: "如果你的套餐有，先在 ChatGPT 设置里开启开发者模式。" },
        { en: `Add a new connector with the address ${url} and OAuth as the sign-in method.`, zh: `新建连接器，地址填 ${url}，认证方式选 OAuth。` },
        { en: "Connect it and approve here.", zh: "点连接，回到这里批准。" },
      ]
      : [{ en: "Use the REST API, an SDK, or a client that sends request headers.", zh: "请改用 REST API、SDK 或能发请求头的客户端。" }],
  },
  {
    id: "claude-code",
    name: { en: "Claude Code", zh: "Claude Code" },
    hint: { en: "One command", zh: "一条命令" },
    auth: { cloud: "oauth", "self-hosted": "key" },
    requirements: [{ en: "Add it for your user (--scope user), or it exists only in the current project.", zh: "加到用户范围（--scope user），否则只在当前项目里有。" }],
    returnsTo: ["loopback"],
    checkedOn: CHECKED,
    manualCheck: false,
    command: (url, mode) => mode === "cloud"
      ? `claude mcp add --transport http --scope user mirabase ${url}`
      : `claude mcp add --transport http --scope user mirabase ${url} --header "Authorization: Bearer $MIRABASE_API_KEY"`,
    steps: (_url, mode) => mode === "cloud"
      ? [
        { en: "Run the command in a terminal.", zh: "在终端运行下面的命令。" },
        { en: "Start Claude Code, type /mcp, choose mirabase, then Authenticate. Approve in the browser that opens.", zh: "启动 Claude Code，输入 /mcp，选 mirabase，再点 Authenticate；在打开的浏览器里批准。" },
      ]
      : [
        { en: "Export the agent key as MIRABASE_API_KEY, then run the command.", zh: "先把 Agent Key 导出为 MIRABASE_API_KEY，再运行下面的命令。" },
        { en: "Start Claude Code and type /mcp to check that mirabase is connected.", zh: "启动 Claude Code，输入 /mcp 确认 mirabase 已连接。" },
      ],
  },
  {
    id: "cursor",
    name: { en: "Cursor", zh: "Cursor" },
    hint: { en: "One-click add", zh: "一键添加" },
    auth: { cloud: "oauth", "self-hosted": "key" },
    requirements: [{ en: "If you add it by hand, add the entry under mcpServers in ~/.cursor/mcp.json and keep your other servers.", zh: "手动添加时，把这一项加到 ~/.cursor/mcp.json 的 mcpServers 下，保留其他服务。" }],
    returnsTo: ["cursor"],
    checkedOn: CHECKED,
    manualCheck: true,
    link: (apiUrl) => ({ href: cursorInstallLink(apiUrl), label: { en: "Add to Cursor", zh: "添加到 Cursor" } }),
    steps: (url, mode) => mode === "cloud"
      ? [
        { en: "Use the add button below, or add this entry by hand and restart Cursor.", zh: "点下面的添加按钮，或手动加这一项并重启 Cursor。" },
        { en: `The entry is {"mcpServers": {"mirabase": {"url": "${url}"}}}.`, zh: `这一项是 {"mcpServers": {"mirabase": {"url": "${url}"}}}。` },
        { en: "Sign in when Cursor asks, and approve here.", zh: "Cursor 提示登录时登录，并回到这里批准。" },
      ]
      : [
        KEY_STEP,
        { en: `Add ${url} under mcpServers in ~/.cursor/mcp.json with an Authorization: Bearer header, keep your other servers, and restart Cursor.`, zh: `把 ${url} 加到 ~/.cursor/mcp.json 的 mcpServers 下并带 Authorization: Bearer 请求头，保留其他服务，然后重启 Cursor。` },
      ],
  },
  {
    id: "vscode",
    name: { en: "VS Code", zh: "VS Code" },
    hint: { en: "One-click add", zh: "一键添加" },
    auth: { cloud: "oauth", "self-hosted": "key" },
    requirements: [{ en: "An editor with MCP support.", zh: "需要支持 MCP 的版本。" }],
    returnsTo: ["vscode"],
    checkedOn: CHECKED,
    manualCheck: true,
    link: (apiUrl) => ({ href: vscodeInstallLink(apiUrl), label: { en: "Add to VS Code", zh: "添加到 VS Code" } }),
    steps: (url, mode) => mode === "cloud"
      ? [
        { en: "Use the add button below.", zh: "点下面的添加按钮。" },
        { en: `Or add a server named mirabase of type http with the address ${url} to your MCP settings.`, zh: `或在 MCP 设置里添加名为 mirabase、类型为 http、地址为 ${url} 的服务。` },
        { en: "Sign in when asked, and approve here.", zh: "提示登录时登录，并回到这里批准。" },
      ]
      : [KEY_STEP, { en: `Add a server named mirabase of type http with the address ${url} and an Authorization: Bearer header.`, zh: `添加名为 mirabase、类型为 http、地址为 ${url} 并带 Authorization: Bearer 请求头的服务。` }],
  },
  {
    id: "codex",
    name: { en: "Codex", zh: "Codex" },
    hint: { en: "Uses a key", zh: "使用 Key" },
    auth: { cloud: "key", "self-hosted": "key" },
    requirements: [{ en: "Uses an API key. The export line has to be in your shell profile, or a new terminal has no key.", zh: "使用 API Key。export 那一行要写进 shell 配置，新开的终端才有这把 Key。" }],
    returnsTo: [],
    checkedOn: CHECKED,
    manualCheck: false,
    command: (url) => `export MIRABASE_API_KEY='<your agent key>'\ncodex mcp add mirabase --url ${url} \\\n  --bearer-token-env-var MIRABASE_API_KEY\n# Add the export line to ~/.zshrc (or ~/.bashrc) so new terminals have the key.`,
    steps: () => [
      KEY_STEP,
      { en: "Run the commands, and add the export line to ~/.zshrc (or ~/.bashrc).", zh: "运行下面的命令，并把 export 那一行加进 ~/.zshrc（或 ~/.bashrc）。" },
    ],
  },
  {
    id: "other",
    name: { en: "Other MCP clients", zh: "其他 MCP 客户端" },
    hint: { en: "Any client that speaks MCP over HTTP", zh: "任何支持 MCP over HTTP 的客户端" },
    auth: { cloud: "oauth", "self-hosted": "key" },
    requirements: [{ en: "A client that signs in with OAuth (Cloud), or one that can send an Authorization header.", zh: "能用 OAuth 登录的客户端（Cloud），或能发 Authorization 请求头的客户端。" }],
    returnsTo: [],
    checkedOn: CHECKED,
    manualCheck: false,
    steps: (url, mode) => mode === "cloud"
      ? [
        { en: `Add an MCP server with the address ${url} (Streamable HTTP). No key or header is needed.`, zh: `添加 MCP 服务，地址 ${url}（Streamable HTTP）。不需要 Key 或请求头。` },
        { en: "Sign in when the client asks, and approve here.", zh: "客户端要求登录时登录，并回到这里批准。" },
      ]
      : [KEY_STEP, { en: `Add an MCP server with the address ${url} (Streamable HTTP) and the header Authorization: Bearer <the key>.`, zh: `添加 MCP 服务，地址 ${url}（Streamable HTTP），请求头 Authorization: Bearer <Key>。` }],
  },
  {
    id: "api",
    name: { en: "I'm building an app: use the API", zh: "我在开发应用：用 API" },
    hint: { en: "REST API and SDKs", zh: "REST API 和 SDK" },
    auth: { cloud: "key", "self-hosted": "key" },
    requirements: [{ en: "An API key that can read and write.", zh: "一把能读写的 API Key。" }],
    returnsTo: [],
    checkedOn: CHECKED,
    manualCheck: false,
    steps: () => [
      { en: "Make an API key in the console (API keys).", zh: "在控制台（API Key）里建一把 Key。" },
      { en: "Write a note and ask a question with the first-run commands in Quickstart.", zh: "用快速开始里的命令写入一条笔记并提问。" },
    ],
  },
]

export function connectClient(id: ConnectClientId): ConnectClient {
  const found = CONNECT_CLIENTS.find((client) => client.id === id)
  if (found === undefined) throw new Error(`unknown connect client ${id}`)
  return found
}

/** A `?connect=` / `?start=` value that names a tile; anything else (including `pick`) names none. */
export function parseConnectClient(value: string | null | undefined): ConnectClientId | undefined {
  return CONNECT_CLIENT_IDS.find((id) => id === value)
}

export type ConnectGuide = {
  readonly url: string
  readonly auth: ConnectAuth
  readonly steps: readonly Bilingual[]
  readonly command: string | undefined
  readonly link: { readonly href: string; readonly label: Bilingual } | undefined
}

/**
 * What a card shows for one host. The address is `/mcp`; Claude's web connector on a self-hosted engine, which sends the
 * key as a header, gets the lean address the docs name.
 */
export function connectGuide(client: ConnectClient, input: { readonly apiUrl: string; readonly mode: ConnectMode }): ConnectGuide {
  const base = mcpAddress(input.apiUrl)
  const url = client.id === "claude" && input.mode === "self-hosted" ? `${base}/lean` : base
  return {
    url,
    auth: client.auth[input.mode],
    steps: client.steps(url, input.mode),
    command: client.command?.(url, input.mode),
    link: input.mode === "cloud" ? client.link?.(input.apiUrl) : undefined,
  }
}
