import type { MiddlewareHandler } from "hono"

import type { CloudHonoEnv } from "../http.js"
import type { AgentGuideEdition } from "./agent-guide.js"
import { developerToolFailure } from "./developer-bridge.js"
import { rpcSuccess, type JsonRpcId } from "./protocol.js"

/** A `tools/call` body is small; one that claims more is never read here, and its 429 or 402 stays an HTTP error. */
const MAX_CALL_BODY_BYTES = 1_000_000

/**
 * On the MCP paths, a 429 (request rate) or 402 (spend cap) that refuses a single `tools/call` is answered as a failed
 * tool result: HTTP 200, `isError: true`, the envelope in `_meta` and the `hint` as the first line of the text. Most MCP
 * clients show the model nothing of an HTTP error, so the agent would not learn that it should wait, or that the account
 * has reached a cap and a retry cannot help. `initialize`, `tools/list` and batches keep their HTTP status: a transport
 * and a session must see the real error. The request body is read only after the refusal, and only when it is small: a
 * refusal comes before any layer reads it.
 *
 * Mounted outside the error remediation, so it sees the envelope with `remediation`, `limit` and `cap`.
 */
export function mcpLimitsAsToolResults(guide: AgentGuideEdition | undefined): MiddlewareHandler<CloudHonoEnv> {
  return async (context, next) => {
    await next()
    const response = context.res
    if ((response.status !== 429 && response.status !== 402) || context.req.method !== "POST") return
    if (Number(context.req.header("content-length") ?? 0) > MAX_CALL_BODY_BYTES) return
    const id = await toolCallId(context.req.raw)
    if (id === undefined) return
    const envelope: unknown = await response.clone().json().catch(() => undefined)
    const error = typeof envelope === "object" && envelope !== null ? (envelope as { readonly error?: unknown }).error : undefined
    const wait = Number(response.headers.get("retry-after"))
    const withWait = typeof error === "object" && error !== null && Number.isFinite(wait) && wait > 0 ? { ...error, retry_after_seconds: Math.ceil(wait) } : error
    const failure = developerToolFailure(id, withWait, { guide, source: context.req.raw })
    if (failure === undefined || !("result" in failure)) return
    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.set("content-type", "application/json")
    context.res = new Response(JSON.stringify(rpcSuccess(id, failure.result)), { status: 200, headers })
  }
}

/** The JSON-RPC id of a request that is exactly one `tools/call`; nothing for anything else, including a body already read. */
async function toolCallId(request: Request): Promise<JsonRpcId | undefined> {
  try {
    const body: unknown = await request.clone().json()
    if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined
    const { method, id } = body as { readonly method?: unknown; readonly id?: unknown }
    return method === "tools/call" && (typeof id === "string" || typeof id === "number") ? id : undefined
  } catch {
    return undefined
  }
}
