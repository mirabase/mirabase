import { safeProviderErrorCode } from "../processing/provider-error-code.js"

const MAX_ERROR_BYTES = 16_384

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

// `param` names the request field a provider refused (OpenAI: `error.param`, such as `max_tokens` with
// `unsupported_parameter`): without it a 400 says that something in the request was wrong but not what. It is a field
// path the provider writes, not request content, and it still has to fit this bounded identifier alphabet, so nothing
// else from the body can reach the reason.
const SAFE_PARAM = /^[A-Za-z_][A-Za-z0-9_.\[\]-]{0,63}$/u

/**
 * Reads the error stream once, with a size bound, and returns only the code and the refused field: never the body,
 * the message or credentials.
 */
export async function llmHttpFailureReason(response: Response, apiKey: string): Promise<string> {
  const reason = `llm status ${response.status}`
  if (response.body === null) return reason
  const reader = response.body.getReader()
  try {
    const decoder = new TextDecoder()
    let body = ""
    let bytes = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_ERROR_BYTES) return reason
      body += decoder.decode(chunk.value, { stream: true })
    }
    body += decoder.decode()
    const parsed = record(JSON.parse(body))
    const error = record(parsed?.["error"])
    const code = safeProviderErrorCode(error?.["code"] ?? parsed?.["code"])
    const rawParam = error?.["param"] ?? parsed?.["param"]
    const param = typeof rawParam === "string" && SAFE_PARAM.test(rawParam) && !(apiKey !== "" && rawParam.includes(apiKey))
      ? rawParam : undefined
    const withCode = code === undefined || (apiKey !== "" && code.includes(apiKey)) ? reason : `${reason} code=${code}`
    return param === undefined ? withCode : `${withCode} param=${param}`
  } catch {
    // Malformed JSON or a failed read does not change the HTTP error semantics and must not propagate an exception that
    // carries the raw response.
    return reason
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
