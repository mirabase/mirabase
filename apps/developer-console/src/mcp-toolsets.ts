/**
 * Which MCP tools an agent's connection lists. The server
 * still lists every tool on a bare `/mcp`; the choice only changes the URL the console hands out:
 *
 * - `minimal`: `/mcp/lean`, the short list of the lean transport.
 * - `recommended`: `/mcp?toolsets=core,memory`. The default.
 * - `knowledge`: `/mcp?toolsets=core,memory,knowledge`. Offered only when the deployment reports `knowledge_map`:
 *   without it the server does not know the `knowledge` toolset and answers 422.
 * - `full`: `/mcp`, every tool.
 *
 * Toolset names must be ones the engine accepts (`DEVELOPER_MCP_TOOLSETS` and `requestedToolsets` in
 * `apps/mirabase-engine/src/cloud-api/mcp/developer-tools.ts`); the engine's `console-toolsets.test.ts` checks every
 * URL here against them.
 *
 * Token counts are the tool definitions an agent carries in its context, measured with cl100k on and shown
 * rounded so they stay true across the pending shrink: all tools 12.1k live and 10.5k after it, core and memory 5.7k to
 * 6.6k, plus knowledge 6.9k to 7.9k, lean 2.1k to 2.2k. Nothing is measured at runtime.
 */

import { KNOWLEDGE_MAP_FEATURE } from "./knowledge-api.ts"

export type McpToolChoice = "minimal" | "recommended" | "knowledge" | "full"

/** Smallest first. */
export const MCP_TOOL_CHOICES: readonly McpToolChoice[] = ["minimal", "recommended", "knowledge", "full"]

export const DEFAULT_MCP_TOOL_CHOICE: McpToolChoice = "recommended"

/** The `?toolsets=` of each choice that uses one. */
export const MCP_TOOLSETS: Readonly<Partial<Record<McpToolChoice, readonly string[]>>> = {
  recommended: ["core", "memory"],
  knowledge: ["core", "memory", "knowledge"],
}

/** Approximate tokens of tool definitions, in thousands. */
export const MCP_TOOL_TOKENS_K: Readonly<Record<McpToolChoice, number>> = { minimal: 2, recommended: 6, knowledge: 7, full: 11 }

/** The choices this deployment can serve. While the feature list is unread (`undefined`), the ones every deployment has. */
export function mcpToolChoices(features: ReadonlySet<string> | undefined): readonly McpToolChoice[] {
  return features?.has(KNOWLEDGE_MAP_FEATURE) === true ? MCP_TOOL_CHOICES : MCP_TOOL_CHOICES.filter((choice) => choice !== "knowledge")
}

/** The path and query on the API origin. Commas stay literal, as the server splits on them. */
export function mcpPath(choice: McpToolChoice): string {
  if (choice === "minimal") return "/mcp/lean"
  const toolsets = MCP_TOOLSETS[choice]
  return toolsets === undefined ? "/mcp" : `/mcp?toolsets=${toolsets.join(",")}`
}

export function mcpUrl(apiUrl: string, choice: McpToolChoice): string {
  return `${apiUrl}${mcpPath(choice)}`
}

/** Per person: one browser can be used by several accounts. */
export function mcpToolChoiceKey(principalId: string): string {
  return `mirabase-console-mcp-tools:${principalId}`
}

function isChoice(value: string | null | undefined): value is McpToolChoice {
  return (MCP_TOOL_CHOICES as readonly (string | null | undefined)[]).includes(value)
}

/**
 * The remembered choice if this deployment offers it, otherwise the default. A remembered `knowledge` is kept in
 * storage while the feature list is unread or the feature is off, so it comes back once the feature is on.
 */
export function readMcpToolChoice(
  storage: Pick<Storage, "getItem"> | undefined, principalId: string, available: readonly McpToolChoice[],
): McpToolChoice {
  let stored: string | null | undefined
  try {
    stored = storage?.getItem(mcpToolChoiceKey(principalId))
  } catch {
    stored = undefined
  }
  return isChoice(stored) && available.includes(stored) ? stored : DEFAULT_MCP_TOOL_CHOICE
}

export function rememberMcpToolChoice(storage: Pick<Storage, "setItem"> | undefined, principalId: string, choice: McpToolChoice): void {
  try {
    storage?.setItem(mcpToolChoiceKey(principalId), choice)
  } catch {
    // Private mode or storage full: the choice holds for this page only.
  }
}

/** `localStorage`, or `undefined` where reading it throws (blocked site data, no DOM). */
export function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage
  } catch {
    return undefined
  }
}
