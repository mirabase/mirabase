import { BALANCE_PARKED_PREFIX } from "./balance-insufficient.js"

/**
 * The error code of a stored failure, read in one place.
 *
 * `jobs.error` and `versions.error` hold `code: message`. Eight copies of the same prefix rule used to read the code
 * back, each with its own fallback; they now call `errorCodeOf`, and `error-code.test.ts` scans the sources so no other
 * file carries the pattern again. Since the `error-code-columns` migration the code is also stored on its own
 * (`jobs.error_code`, `versions.error_code`). `errorCodeOf` lets a stored code win over the prefix, but in this phase
 * no reader passes `code` yet: they all read the prefix, so the result is the same on rows an older engine wrote
 * during a rolling upgrade (those have `error` but a stale or NULL `error_code`). Phase 2, readers moving to the
 * column, has a precondition: the `errors` backfill (`ops/column-backfill-cli.ts errors --apply`) has run after the
 * last older engine stopped, and reports nothing pending.
 */

/** The code at the start of `code: message`, or undefined when the text does not start with one. */
export function errorCodePrefix(message: string | null | undefined): string | undefined {
  if (message === null || message === undefined) return undefined
  return /^([a-z][a-z0-9_]*):/iu.exec(message)?.[1]
}

/**
 * The code of a stored failure: the stored column when it has one, otherwise the prefix of the message, otherwise
 * `fallback`. Each caller keeps its own fallback (`job_failed`, `purge_failed`, or none at all for a status that did not
 * fail); a blank message is the same as none.
 */
export function errorCodeOf<F extends string | undefined>(
  failure: { readonly message: string | null | undefined; readonly code?: string | null | undefined },
  fallback: F,
): string | F {
  if (failure.code !== null && failure.code !== undefined && failure.code !== "") return failure.code
  const message = failure.message
  if (message === null || message === undefined || message.trim() === "") return fallback
  return errorCodePrefix(message) ?? fallback
}

/** The same rule in SQL (`(?i)` makes it case-insensitive, as the `iu` flags above): NULL when there is no code. */
export function errorCodeSql(expression: string): string {
  return `substring(${expression} from '(?i)^([a-z][a-z0-9_]*):')`
}

/**
 * The columns written next to `error` (core migration `error-code-columns`): append right after `error = <expression>`
 * in the `SET` list of an `UPDATE jobs` or `UPDATE versions`, with the same expression. `park_reason` (jobs only) is
 * `balance` exactly when the text starts with the balance-parked prefix, which is the condition billing wakes jobs by,
 * so the column and the text cannot disagree. The markers let the statement-parity pins set the addition aside
 * (`developer-api/column-statement-test-support.ts`).
 */
export function errorColumnsSql(expression: string, table: "jobs" | "versions"): string {
  const park = table === "jobs"
    ? `, park_reason = CASE WHEN starts_with(${expression}, '${BALANCE_PARKED_PREFIX}') THEN 'balance' END`
    : ""
  return `/* error-code-columns */, error_code = ${errorCodeSql(expression)}${park}/* /error-code-columns */`
}
