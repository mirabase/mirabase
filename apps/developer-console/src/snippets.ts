import { mcpUrl, type McpToolChoice } from "./mcp-toolsets.ts"
import { formatDecimal, localeOf, type Language as UiLanguage } from "./i18n.ts"
import { DEFAULT_KEY_VARIABLE, readKeyCommand } from "./key-env.ts"

export type FirstRunInput = {
  readonly apiUrl: string
  /** Agent 拿到哪些工具（`mcp-toolsets.ts`）。缺席时是 `/mcp` 本身，即全部工具。 */
  readonly tools?: McpToolChoice
  /**
   * How the agent snippets authenticate. `key` (the default): a template for local key setup. `oauth`: the
   * address alone, no header and no key; the client signs in (Mirabase Cloud only).
   */
  readonly auth?: "key" | "oauth"
  /** The variable that holds the key (`keyVariable`). Unset: `MIRABASE_API_KEY`, which the SDKs read themselves. */
  readonly variable?: string | undefined
}

/** 单引号里只有一种字符要转义。Space id 和地址来自服务端，也不假设它们干净。 */
function quoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** 命令行里的一个词：只有安全字符时原样写，否则加单引号（`?toolsets=` 的问号在 zsh 里是通配符）。 */
function shellWord(value: string): string {
  return /^[\w./:@%+=,-]+$/u.test(value) ? value : quoted(value)
}

/** `1023 B`, `1.5 KiB`, `12 MiB`: the decimal mark is the interface language's (`1,5 KiB` in Spanish). */
export function formatBytes(bytes: number, language: UiLanguage): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KiB", "MiB", "GiB", "TiB"]
  let value = bytes
  let unit = -1
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${formatDecimal(value, value >= 10 ? 0 : 1, language)} ${units[unit] ?? "TiB"}`
}

export function formatFigure(metric: string, value: number, language: UiLanguage): string {
  return metric.endsWith("bytes") ? formatBytes(value, language) : value.toLocaleString(localeOf(language))
}

export const DEFAULT_API_URL = "https://api.mirabase.io"

export type Language = "curl" | "typescript" | "python"
export const LANGUAGES: readonly Language[] = ["curl", "typescript", "python"]

export type AgentClient = "claude" | "cursor" | "codex" | "generic"
export const AGENT_CLIENTS: readonly AgentClient[] = ["claude", "cursor", "codex", "generic"]

export type FirstRunSnippets = {
  readonly call: Readonly<Record<Language, string>>
  readonly agent: Readonly<Record<AgentClient, string>>
}

export function firstRunSnippets({ apiUrl, tools = "full", auth = "key", variable }: FirstRunInput): FirstRunSnippets {
  const setup = { url: mcpUrl(apiUrl, tools), auth, variable }
  // Pin the console's API origin even for the default server: an old MIRABASE_API_URL could point elsewhere.
  const base = JSON.stringify(apiUrl)
  return {
    call: {
      curl: whoamiCommand(apiUrl, variable ?? "MIRABASE_API_KEY"),
      typescript: `import { Mirabase } from "@mirabase/sdk/developer"\n\n${variable === undefined
        ? `const mb = new Mirabase({ baseUrl: ${base} }) // reads MIRABASE_API_KEY`
        : `const mb = new Mirabase({ baseUrl: ${base}, apiKey: process.env.${variable} })`}\nconsole.log(await mb.whoami())`,
      python: variable === undefined
        ? `from mirabase import Mirabase\n\nmb = Mirabase(base_url=${base})  # reads MIRABASE_API_KEY\nprint(mb.whoami())`
        : `import os\n\nfrom mirabase import Mirabase\n\nmb = Mirabase(base_url=${base}, api_key=os.environ["${variable}"])\nprint(mb.whoami())`,
    },
    agent: {
      claude: agentSetup("claude-code", setup).code,
      cursor: agentSetup("cursor", setup).code,
      codex: agentSetup("codex", setup).code,
      generic: agentSetup("other", setup).code,
    },
  }
}

/** A client's setup for the connect flow: a command to run or an entry to add, and what to call it. */
export type AgentSetup = { readonly kind: "command" | "config"; readonly code: string }

type SetupOptions = {
  readonly url: string
  readonly auth?: "key" | "oauth"
  /** The variable that holds this agent's key (`keyVariable`). */
  readonly variable?: string | undefined
}

/** The command that adds the server to Claude Code. The single quotes keep the variable's name in its configuration, not the key. */
export function claudeKeyCommand(url: string, variable: string): string {
  return `claude mcp add --transport http --scope user mirabase ${shellWord(url)} \\\n  --header 'Authorization: Bearer \${${variable}}'`
}

/** The command that adds the server to Codex, which stores the variable's name. */
export function codexKeyCommand(url: string, variable: string): string {
  return `codex mcp add mirabase --url ${shellWord(url)} \\\n  --bearer-token-env-var ${variable}`
}

/**
 * Asks who a key is. `printf` is part of the shell and curl reads the header from its input, so the key is in no
 * process's arguments, where other programs on the machine could read it.
 */
export function whoamiCommand(apiUrl: string, variable: string): string {
  return `printf 'header = "Authorization: Bearer %s"\\n' "$${variable}" | \\\n  curl -sS --config - ${quoted(`${apiUrl}/v2/whoami`)}`
}

/** Keep the entire command in a single shell expression so read waits for the user, not the next pasted line. */
function withKey(variable: string, command: string): string {
  return `${readKeyCommand(variable)} && \\\n  ${command}`
}

/** Setup templates take no secret. Sign-in only needs a URL. Key users enter the key separately on their machine. */
export function agentSetup(client: "claude-code" | "codex" | "cursor" | "windsurf" | "vscode" | "other", options: SetupOptions): AgentSetup
export function agentSetup(client: string, options: SetupOptions): AgentSetup | undefined
export function agentSetup(client: string, { url, auth = "oauth", variable = DEFAULT_KEY_VARIABLE }: SetupOptions): AgentSetup | undefined {
  const header = auth === "key" ? { Authorization: "Bearer YOUR_API_KEY" } : undefined
  const entry = (fields: Readonly<Record<string, unknown>>): string => JSON.stringify(fields, null, 2)
  switch (client) {
    case "claude-code":
      return {
        kind: "command",
        code: auth === "oauth" ? `claude mcp add --transport http --scope user mirabase ${shellWord(url)}` : withKey(variable, claudeKeyCommand(url, variable)),
      }
    case "codex":
      return {
        kind: "command",
        code: auth === "oauth" ? `codex mcp add mirabase --url ${shellWord(url)}` : withKey(variable, codexKeyCommand(url, variable)),
      }
    case "cursor":
    case "windsurf":
      return { kind: "config", code: entry({ mcpServers: { mirabase: { url, ...(header === undefined ? {} : { headers: header }) } } }) }
    case "vscode":
    case "other":
      return { kind: "config", code: entry({ mcpServers: { mirabase: { type: "http", url, ...(header === undefined ? {} : { headers: header }) } } }) }
    default:
      return undefined
  }
}
