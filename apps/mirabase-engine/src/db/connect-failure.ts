/**
 * The error a failed connection to PostgreSQL turns into when the database was never reached (no answer, refused,
 * unknown host). node-postgres says only "timeout expired" or "connect ECONNREFUSED", which names neither the address
 * it tried nor a next step; an outside report had the engine fail that way because a host firewall
 * dropped traffic between containers, and the logs said "timeout expired" and "engine is unhealthy" and nothing else.
 *
 * The message names host and port (never the user or the password of the URL) and points at `self-host.sh doctor`,
 * which tests the network between the containers. Errors of a database that answered (authentication, a missing
 * database, a schema that is behind) are returned unchanged: they already say what is wrong.
 */

const UNREACHED_CODES: Readonly<Record<string, string>> = {
  ECONNREFUSED: "connection refused",
  ENOTFOUND: "the host name does not resolve",
  EAI_AGAIN: "the host name does not resolve (temporary DNS failure)",
  EHOSTUNREACH: "no route to the host",
  ENETUNREACH: "no route to the network",
  ETIMEDOUT: "no answer",
}

/** node-postgres's own wordings for a handshake that did not finish in time (client and pool). */
const CONNECT_TIMEOUT = /timeout expired|connection timeout|timeout exceeded when trying to connect/iu

/** `host:port` of a connection string, without credentials; a socket directory (`?host=/run/postgresql`) as given. */
export function databaseAddress(url: string): string {
  try {
    const parsed = new URL(url)
    const socketHost = parsed.searchParams.get("host")
    const host = socketHost !== null && socketHost !== "" ? socketHost : decodeURIComponent(parsed.hostname)
    if (host === "") return "the configured database"
    return `${host}:${parsed.port === "" ? "5432" : parsed.port}`
  } catch {
    return "the configured database"
  }
}

function reasonOf(error: unknown, timeoutMs: number | undefined): string | undefined {
  if (!(error instanceof Error)) return undefined
  const code = (error as { readonly code?: unknown }).code
  if (typeof code === "string" && code in UNREACHED_CODES) return `${UNREACHED_CODES[code]} (${code})`
  const cause = (error as { readonly cause?: unknown }).cause
  if (CONNECT_TIMEOUT.test(error.message) || (cause instanceof Error && CONNECT_TIMEOUT.test(cause.message))) {
    return timeoutMs === undefined ? `no answer (${error.message})` : `no answer within ${timeoutMs} ms (${error.message})`
  }
  return undefined
}

/**
 * The error to throw instead of `error` when the database at `url` was not reached; `error` itself otherwise. The
 * original stays as `cause`, and its `code` is kept, so callers that look at it see the same value.
 */
export function describeConnectFailure(error: unknown, url: string, timeoutMs?: number): unknown {
  const reason = reasonOf(error, timeoutMs)
  if (reason === undefined) return error
  const described = new Error(
    `could not connect to the database at ${databaseAddress(url)}: ${reason}. Check that PostgreSQL is running and that `
      + "this process can reach that address. With Docker Compose, a host firewall that drops traffic between containers "
      + "looks exactly like this: './scripts/self-host.sh doctor' (add --starter for the starter) checks it",
    { cause: error },
  )
  const code = (error as { readonly code?: unknown }).code
  if (typeof code === "string") Object.assign(described, { code })
  return described
}
