import { mcpSessionClient } from "../../request-logs/client.js"
import {
  guideLink, makeHint, mcpHostOf, missingCapabilitySteps, readOnlySteps, sayFor, SPEND_CAP_SAY_ZH,
  type AgentGuideEdition, type Hint, type McpHost,
} from "./agent-guide.js"

/**
 * The hint a failed tool result carries, decided on the server from the real error code, so the agent relays one
 * sentence instead of working out what a code means. A code with no hint here keeps the plain text it always had.
 */
export type HintEnv = { readonly guide?: AgentGuideEdition | undefined; readonly host?: McpHost | undefined }

/** The host of the MCP client of this request, from the session id issued at `initialize`. */
export function hostOfRequest(source: Request | undefined): McpHost {
  return mcpHostOf(mcpSessionClient(source?.headers.get("mcp-session-id"))?.name)
}

/** The fields of an error envelope the hints read. */
export type HintedError = {
  readonly code: string
  readonly message: string
  readonly retryable?: boolean
  readonly cap?: unknown
  readonly retry_after_seconds?: unknown
}

type SpendCap = keyof typeof SPEND_CAP_SAY_ZH

const SPEND_CAP_OF_CODE: Readonly<Record<string, SpendCap>> = {
  balance_insufficient: "balance", budget_exceeded: "budget", key_token_limit_reached: "key_limit",
}

const MAX_RETRY_SECONDS = 3600

function spendCapOf(error: HintedError): SpendCap | undefined {
  const named = typeof error.cap === "string" && error.cap in SPEND_CAP_SAY_ZH ? error.cap as SpendCap : undefined
  return named ?? SPEND_CAP_OF_CODE[error.code]
}

export function errorHint(error: HintedError, env: HintEnv): Hint | undefined {
  const cap = spendCapOf(error)
  if (cap !== undefined && error.code in SPEND_CAP_OF_CODE) {
    // The English sentence is the server's own message, which names the cap that applies. The link is the page that
    // fixes it, in an edition that has one; there is no retry, because waiting does not lift a cap on its own.
    const link = guideLink(env.guide, cap === "key_limit" ? "keys" : "billing")
    return makeHint("spend_cap", {
      say: { en: error.message, zh: SPEND_CAP_SAY_ZH[cap] }, ...(link === undefined ? {} : { link }), data: { code: error.code, cap },
    })
  }
  if (error.code === "rate_limited") {
    const given = typeof error.retry_after_seconds === "number" ? Math.ceil(error.retry_after_seconds) : 1
    const seconds = Math.min(MAX_RETRY_SECONDS, Math.max(1, given))
    return makeHint("rate_limited", { values: { seconds }, retry: { after_seconds: seconds } })
  }
  if (error.code === "answer_not_configured") return makeHint("answer_not_configured")
  return undefined
}

/**
 * The connection cannot write: a viewer key, or an OAuth connection the user set to read only. The steps are numbered and
 * specific to the host; an edition without a console names the page by its label.
 */
export function readOnlyHint(env: HintEnv): Hint {
  const steps = readOnlySteps(env.host ?? "unknown", env.guide)
  const base = sayFor("read_only", { steps: "{steps}" })
  const link = guideLink(env.guide, env.host === "terminal" ? "keys" : "connections")
  return makeHint("read_only", {
    say: { en: base.en.replace("{steps}", steps.en), zh: base.zh.replace("{steps}", steps.zh) },
    ...(link === undefined ? {} : { link }),
  })
}

/** The connection lacks a capability that is not plain write access (memory confirmation, answers). */
export function missingCapabilityHint(scope: string, env: HintEnv): Hint {
  const steps = missingCapabilitySteps(env.host ?? "unknown", env.guide)
  const base = sayFor("missing_capability", { scope, steps: "{steps}" })
  const link = guideLink(env.guide, "connections")
  return makeHint("missing_capability", {
    say: { en: base.en.replace("{steps}", steps.en), zh: base.zh.replace("{steps}", steps.zh) },
    ...(link === undefined ? {} : { link }), data: { scope },
  })
}
