/**
 * The database did not carry out a statement this time: a statement or lock timeout, a cancelled or restarted server,
 * too many connections, no resources, a serialization conflict or a lost connection.
 *
 * It says nothing about the content, so on the main chain it is retried like a provider outage and never ends as a
 * verdict on the version (`jobs/index-failure.ts`). Everything else the database answers (a constraint, a value it
 * cannot store) comes back the same on every try and is not listed here.
 */

/** SQLSTATE classes: connection exception, insufficient resources, operator intervention, system error. */
const TRANSIENT_CLASSES: ReadonlySet<string> = new Set(["08", "53", "57", "58"])

/** Serialization failure, deadlock, lock not available, idle-in-transaction timeout. */
const TRANSIENT_STATES: ReadonlySet<string> = new Set(["40001", "40P01", "55P03", "25P03"])

/** Errors of the driver and the socket carry no SQLSTATE. */
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN",
])
const DRIVER_MESSAGE = /^(?:timeout exceeded when trying to connect|Connection terminated|Query read timeout|Client has encountered a connection error)/u

const SQLSTATE = /^[0-9A-Z]{5}$/u
const MAX_CAUSE_DEPTH = 3

function transientHere(value: { readonly code?: unknown; readonly message?: unknown; readonly severity?: unknown }): boolean {
  const { code, message } = value
  if (typeof code === "string") {
    // The socket names (`EPIPE`) also have five capitals: they are looked up first.
    if (CONNECTION_CODES.has(code) || TRANSIENT_STATES.has(code)) return true
    // `severity` is on every error the server sent, so another library's five-character code is not read as a class.
    if (SQLSTATE.test(code)) return value.severity !== undefined && TRANSIENT_CLASSES.has(code.slice(0, 2))
  }
  return typeof message === "string" && DRIVER_MESSAGE.test(message)
}

export function isTransientDatabaseFailure(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null) return false
    if (transientHere(current)) return true
    current = (current as { readonly cause?: unknown }).cause
  }
  return false
}
