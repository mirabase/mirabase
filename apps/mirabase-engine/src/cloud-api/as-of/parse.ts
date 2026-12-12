import { z } from "zod"

import { AS_OF_CONTRACT_DEFAULT, type AsOfContract } from "../../developer-api/as-of-contract-config.js"
import { EngineError } from "../../engine-error.js"
import { asOfOutOfRange } from "./errors.js"

/**
 * Parsing `as_of`. Only this directory calls `parseAsOf` and `asOfQuery`: routes go through `planAsOf` (`plan.ts`), and
 * `as-of-call-sites.test.ts` holds the list.
 */

const AsOfSchema = z.iso.datetime({ offset: true })

export type AsOf = {
  /**
   * The instant in UTC with microsecond digits, as passed to PostgreSQL: the caller's digits when it gave more than
   * three, otherwise the last microsecond of the millisecond it named (`parseAsOf`).
   */
  readonly text: string
  /** UTC, millisecond precision, for response headers and bodies. */
  readonly iso: string
  readonly at: Date
  /**
   * The contract the read answers with (`MIRABASE_AS_OF_CONTRACT`): decides error codes and messages deeper in the read
   * (`errors.ts`), so a read never mixes the two.
   */
  readonly contract: AsOfContract
}

/** No data is older than the service; earlier instants are refused before they reach the database. */
const EARLIEST_MOMENT_MS = Date.UTC(2000, 0, 1)

/** Clock skew allowed between the caller and this server before a moment counts as the future. */
const FUTURE_TOLERANCE_MS = 5_000

/** An RFC 3339 instant with an offset (`2026-11-20T08:00:00Z`), not in the future. */
export function parseAsOf(raw: string, field = "as_of", contract: AsOfContract = AS_OF_CONTRACT_DEFAULT): AsOf {
  if (!AsOfSchema.safeParse(raw).success) {
    throw new EngineError("validation_error", 422, "as_of must be an RFC 3339 time with an offset, such as 2026-11-20T08:00:00Z", field)
  }
  const at = new Date(raw)
  if (Number.isNaN(at.getTime())) throw new EngineError("validation_error", 422, "as_of is not a valid time", field)
  if (at.getTime() > Date.now() + FUTURE_TOLERANCE_MS) throw asOfOutOfRange("as_of is in the future; omit it to read the present", field)
  if (at.getTime() < EARLIEST_MOMENT_MS) throw asOfOutOfRange("as_of is earlier than anything stored", field)
  // The database gets a UTC instant built here, never the caller's string: an offset or a year PostgreSQL would not
  // parse must not become a 500. Digits beyond milliseconds are carried over (up to microseconds).
  //
  // A moment given to the millisecond or coarser stands for that whole millisecond, so the bound is its last
  // microsecond. This API writes times to the millisecond (a version's `created_at`, a memory's `valid_to`) while rows
  // keep microseconds: without this, the `created_at` of a version echoed back as `as_of` falls a few hundred
  // microseconds before the version and reads the one before it. A moment with more than three
  // fractional digits is exact. Two rows written within one millisecond cannot be told apart by a millisecond moment:
  // it reads the later.
  const iso = at.toISOString()
  const fraction = /\.(\d+)/u.exec(raw)?.[1] ?? ""
  const text = fraction.length <= 3 ? `${iso.slice(0, 23)}999Z` : `${iso.slice(0, 19)}.${fraction.slice(0, 6)}Z`
  return { text, iso, at, contract }
}

/** `?as_of=` given at most once. */
export function asOfQuery(raw: Readonly<Record<string, readonly string[]>>, contract: AsOfContract = AS_OF_CONTRACT_DEFAULT): AsOf | undefined {
  const values = raw["as_of"]
  if (values === undefined) return undefined
  if (values.length !== 1) throw new EngineError("validation_error", 422, "query parameter must be specified once", "as_of")
  return parseAsOf(values[0] ?? "", "as_of", contract)
}
