import { OPERATOR_READER_ROLE, type AuthContext } from "../access/auth/index.js"
import { EngineError } from "../engine-error.js"

/**
 * Operator read keys: a key the operator's read-only dashboard holds instead of the root
 * key. It is a key of a dedicated principal of the root tenant whose only role is `operator_reader` and which has no
 * capability; the hosted build issues it and decides what it may read
 * (`assertDeveloperOperatorRead` in `operator-gate.ts`).
 *
 * This file is the other half, and it is in every build: a principal with the role may call nothing but
 * the `GET` routes listed in `OPERATOR_READER_PATHS`. The check runs where every request gets its identity (`authenticateCloudRequest`) and in the
 * developer API middleware before a route reads the body, so a new route is refused by default. Without it the key
 * would still hold no capability, but routes that ask for none (`whoami`, limits, usage) would answer it with facts of
 * the root tenant.
 *
 * The role is read from the directory on every request, so removing it or revoking the key takes effect on the next
 * request. A build without operator routes answers 404 there, so the key is useless in it.
 */
export function isOperatorReader(auth: AuthContext): boolean {
  return auth.roles.includes(OPERATOR_READER_ROLE)
}

/**
 * The reports a read key may read, by exact path (review of 2026-12-10: the key used to pass every `GET` under
 * `/v2/operator/`, and the account list there carries email addresses and GitHub logins). Aggregates only: nothing
 * here names a person. `analytics` drops its address digests for a read key (the route does that).
 *
 * Adding a path here is a permissions change. Not here on purpose: `developer-accounts` (emails, logins, closure
 * errors), `tenants/{id}/usage` (one customer's usage by key), `read-keys`.
 */
export const OPERATOR_READER_PATHS: ReadonlySet<string> = new Set([
  "/v2/operator/analytics",
  "/v2/operator/costs",
  "/v2/operator/growth",
  "/v2/operator/queue",
  "/v2/operator/signup",
])

/** Hono dispatches `HEAD` as `GET`, so it is treated as `GET` here too. */
export function assertOperatorReaderRoute(auth: AuthContext, method: string, path: string): void {
  if (!isOperatorReader(auth)) return
  if ((method === "GET" || method === "HEAD") && OPERATOR_READER_PATHS.has(path)) return
  throw new EngineError("forbidden", 403, "This API key only reads the operator reports it is listed for")
}
