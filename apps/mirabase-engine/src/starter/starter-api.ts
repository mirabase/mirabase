import type { StarterCredentials } from "./starter-state.js"
import { withoutTrailingSlashes } from "../requests/developer-public-url.js"

/** The requests the starter's `demo` and `try` commands send to the engine they run next to. */

export type Json = Record<string, unknown>
export type StarterRequest = { readonly body?: string | Uint8Array; readonly headers?: Record<string, string> }
export type StarterCall = (method: string, path: string, init?: StarterRequest) => Promise<{ readonly status: number; readonly body: Json }>

/** How many times a request that meets `409 space_busy` is sent in all, about one second apart. */
const BUSY_ATTEMPTS = 8
const MAX_RETRY_AFTER_MS = 5_000

function retryAfterMs(headers: Headers): number {
  const seconds = Number(headers.get("retry-after") ?? "1")
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : 1000
}

export class StarterHttpError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string, readonly detail: string) {
    super(message)
  }
}

export function starterCall(options: { readonly credentials: StarterCredentials; readonly localUrl: string; readonly fetch?: typeof fetch }): StarterCall {
  const http = options.fetch ?? fetch
  const base = withoutTrailingSlashes(options.localUrl)
  const auth = { authorization: `Bearer ${options.credentials.api_key}` }
  return async (method, path, init = {}) => {
    for (let attempt = 1; ; attempt += 1) {
      const response = await http(`${base}${path}`, { method, headers: { ...auth, ...init.headers }, ...(init.body === undefined ? {} : { body: init.body as BodyInit }) })
      const text = await response.text()
      const body = text === "" ? {} : (JSON.parse(text) as Json)
      // An edit right after a write can meet the file still held by background processing: nothing was written, and
      // the API asks for the same request again after Retry-After (docs/api.md).
      if (response.status === 409 && (body["error"] as Json | undefined)?.["code"] === "space_busy" && attempt < BUSY_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, retryAfterMs(response.headers)))
        continue
      }
      if (response.status >= 400) {
        const error = body["error"] as Json | undefined
        const detail = String(error?.["message"] ?? text)
        throw new StarterHttpError(response.status, error?.["code"] as string | undefined, `${method} ${path} answered ${response.status} ${String(error?.["code"] ?? "")}: ${detail}`, detail)
      }
      return { status: response.status, body }
    }
  }
}

export function jsonRequest(value: unknown): { body: string; headers: Record<string, string> } {
  return { body: JSON.stringify(value), headers: { "content-type": "application/json" } }
}
