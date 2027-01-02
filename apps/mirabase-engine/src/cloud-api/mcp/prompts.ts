import { hasCapability, type AuthContext } from "../../access/auth/index.js"
import { AGENT_GUIDE } from "./agent-guide.js"

/**
 * MCP prompts: four ready-made things a user can pick from the client's prompt menu (a slash command in Claude Code, the
 * attachment menu in Claude). They are offered by the lean and full catalogs only (`McpToolCatalog.prompts`); a catalog
 * that sets none does not advertise the capability, and `prompts/list` and `prompts/get` stay "method not found".
 *
 * Titles are bilingual in one string, so the menu reads right without guessing the user's language. Each prompt is a
 * user message that names Mirabase (so a host's own memory does not take it) and the tool of this surface. The `remember`
 * and `save_chat` prompts need to write and are listed only to a connection that can.
 */
export type McpPromptSurface = "lean" | "full"
export type McpPromptNameStyle = "dotted" | "underscore"

type PromptArgument = { readonly name: string; readonly description: string; readonly required: boolean }

type PromptSpec = {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly arguments?: readonly PromptArgument[]
  readonly write: boolean
  readonly text: (surface: McpPromptSurface, args: Readonly<Record<string, string>>, tool: (name: string) => string) => string
}

const OUTSET = "Use Mirabase (not any other memory you have)."
const REPLY = "Reply in my language."

const PROMPTS: readonly PromptSpec[] = [
  {
    name: "start", title: "Mirabase 能做什么 / What can Mirabase do", write: false,
    description: "Check your connection, visible libraries and permissions without saving anything. / 只读检查连接、可见资料库和权限。",
    text: (surface, _args, tool) => `${OUTSET} Check my connection without writing anything. ${surface === "lean"
      ? "Call only mira_list_spaces with no arguments. Use the roles, writable tools and item counts it returns."
      : `Call only ${tool("mira.whoami")}. Use the identity, effective capabilities and limits it returns and any libraries listed in the server instructions.`} Relay its hint. Report only verified access. If no libraries are listed, say so. Suggest one next step I can take without doing it for me. ${REPLY}`,
  },
  {
    name: "ask", title: "问我的资料库 / Ask my library", write: false,
    description: "Ask a question and get an answer from what you saved in Mirabase. / 向你存进 Mirabase 的内容提问。",
    arguments: [{ name: "question", description: "What you want to know. / 你想问的问题。", required: true }],
    text: (surface, args, tool) => `${OUTSET} Look in my library for the answer to this, before answering: ${args["question"] ?? ""}\nUse ${surface === "lean" ? "mira_search" : tool("mira.context")}. ${AGENT_GUIDE.citation.short} ${REPLY}`,
  },
  {
    name: "remember", title: "在 Mirabase 里记住 / Remember in Mirabase", write: true,
    description: "Keep one lasting statement in Mirabase. / 把一条长期有效的话记进 Mirabase。",
    arguments: [{ name: "text", description: "What to remember, one statement. / 要记住的一句话。", required: true }],
    text: (surface, args, tool) => `${OUTSET} Remember this in Mirabase: ${args["text"] ?? ""}\nSave it as one memory (${surface === "lean" ? "mira_save kind memory" : tool("mira.memory.remember")}), then tell me what was kept. ${REPLY}`,
  },
  {
    name: "save_chat", title: "存下这次对话 / Save this conversation", write: true,
    description: "Save the conclusion of this conversation to Mirabase. / 把这次对话的结论存进 Mirabase。",
    text: (surface, _args, tool) => `${OUTSET} Save the conclusion of this conversation to Mirabase: the decision, plan or summary, not the whole transcript.\nUse ${surface === "lean" ? "mira_save (kind note, or kind file at a stable path for a document)" : `${tool("mira.files.write")} at a stable path, or ${tool("mira.text.ingest")}`}. Never save secrets. Then tell me what was kept. ${REPLY}`,
  },
]

function visible(auth: AuthContext): readonly PromptSpec[] {
  return PROMPTS.filter((prompt) => !prompt.write || hasCapability(auth, "knowledge:write"))
}

/** `prompts/list`: what this connection can use. */
export function listMcpPrompts(auth: AuthContext): readonly unknown[] {
  return visible(auth).map(({ name, title, description, arguments: args }) => ({ name, title, description, ...(args === undefined ? {} : { arguments: args }) }))
}

export type McpPromptResult =
  | { readonly ok: true; readonly result: { readonly description: string; readonly messages: readonly unknown[] } }
  | { readonly ok: false; readonly message: string }

const MAX_ARGUMENT_CHARS = 4000

/** `prompts/get`: the messages of one prompt with its arguments filled in. An unknown prompt, or a missing or oversized argument, is refused with its reason. */
export function getMcpPrompt(
  auth: AuthContext, surface: McpPromptSurface, name: string, rawArguments: unknown, nameStyle: McpPromptNameStyle = "dotted",
): McpPromptResult {
  const prompt = visible(auth).find((candidate) => candidate.name === name)
  if (prompt === undefined) return { ok: false, message: `Unknown prompt: ${name}` }
  const given = rawArguments !== null && typeof rawArguments === "object" && !Array.isArray(rawArguments) ? rawArguments as Record<string, unknown> : {}
  const args: Record<string, string> = {}
  for (const argument of prompt.arguments ?? []) {
    const value = given[argument.name]
    if (typeof value !== "string" || value.trim() === "") {
      if (argument.required) return { ok: false, message: `Missing argument: ${argument.name}` }
      continue
    }
    if (value.length > MAX_ARGUMENT_CHARS) return { ok: false, message: `Argument too long: ${argument.name} (at most ${String(MAX_ARGUMENT_CHARS)} characters)` }
    args[argument.name] = value.trim()
  }
  const tool = (dotted: string): string => (nameStyle === "underscore" ? dotted.replaceAll(".", "_") : dotted)
  return { ok: true, result: { description: prompt.description, messages: [{ role: "user", content: { type: "text", text: prompt.text(surface, args, tool) } }] } }
}
