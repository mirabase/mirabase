import { mcpUrl, type McpToolChoice } from "./mcp-toolsets.ts"
import { formatDecimal, localeOf, type Language as UiLanguage } from "./i18n.ts"

export type FirstRunInput = {
  readonly apiUrl: string
  /** Agent 拿到哪些工具（`mcp-toolsets.ts`）。缺席时是 `/mcp` 本身，即全部工具。 */
  readonly tools?: McpToolChoice
  /**
   * How the agent snippets authenticate. `key` (the default): a template for local key setup. `oauth`: the
   * address alone, no header and no key; the client signs in (Mirabase Cloud only).
   */
  readonly auth?: "key" | "oauth"
}

const AUTH = `-H "Authorization: Bearer $MIRABASE_API_KEY"`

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

export function firstRunSnippets({ apiUrl, tools = "full", auth = "key" }: FirstRunInput): FirstRunSnippets {
  const setup = { url: mcpUrl(apiUrl, tools), auth }
  // Pin the console's API origin even for the default server: an old MIRABASE_API_URL could point elsewhere.
  const base = JSON.stringify(apiUrl)
  return {
    call: {
      curl: `curl ${quoted(`${apiUrl}/v2/whoami`)} \\\n  ${AUTH}`,
      typescript: `import { Mirabase } from "@mirabase/sdk/developer"\n\nconst mb = new Mirabase({ baseUrl: ${base} }) // reads MIRABASE_API_KEY\nconsole.log(await mb.whoami())`,
      python: `from mirabase import Mirabase\n\nmb = Mirabase(base_url=${base})  # reads MIRABASE_API_KEY\nprint(mb.whoami())`,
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

/**
 * The environment variable that holds one agent's key for the client: `MIRABASE_KEY_` and the agent's name in capitals, with
 * anything other than a letter or a digit as `_`, so a second agent's export line does not replace the first one's.
 * `MIRABASE_AGENT_KEY` when there is no name or nothing of it is left.
 */
export function agentKeyVariable(name: string | undefined): string {
  const part = (name ?? "").toUpperCase().replace(/[^A-Z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 48).replace(/_+$/u, "")
  return part === "" ? "MIRABASE_AGENT_KEY" : `MIRABASE_KEY_${part}`
}

type SetupOptions = { readonly url: string; readonly auth?: "key" | "oauth"; readonly name?: string | undefined }

/** Keep the entire command in a single shell expression so read waits for the user, not the next pasted line. */
function withKey(variable: string, command: string): string {
  return `printf 'Mirabase API key: ' && read -rs ${variable} && printf '\\n' && test -n "$${variable}" && export ${variable} && \\\n  ${command}`
}

/** Setup templates take no secret. Sign-in only needs a URL. Key users enter the key separately on their machine. */
export function agentSetup(client: "claude-code" | "codex" | "cursor" | "windsurf" | "vscode" | "other", options: SetupOptions): AgentSetup
export function agentSetup(client: string, options: SetupOptions): AgentSetup | undefined
export function agentSetup(client: string, { url, auth = "oauth", name }: SetupOptions): AgentSetup | undefined {
  const variable = agentKeyVariable(name)
  const header = auth === "key" ? { Authorization: "Bearer YOUR_API_KEY" } : undefined
  const entry = (fields: Readonly<Record<string, unknown>>): string => JSON.stringify(fields, null, 2)
  switch (client) {
    case "claude-code": {
      const add = `claude mcp add --transport http --scope user mirabase ${shellWord(url)}`
      // Single quotes keep the variable reference literal in Claude Code's user configuration.
      return {
        kind: "command",
        code: auth === "oauth" ? add : withKey(variable, `${add} \\\n  --header 'Authorization: Bearer \${${variable}}'`),
      }
    }
    case "codex": {
      const add = `codex mcp add mirabase --url ${shellWord(url)}`
      return {
        kind: "command",
        code: auth === "oauth" ? add : withKey(variable, `${add} \\\n  --bearer-token-env-var ${variable}`),
      }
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
