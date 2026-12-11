import { asOfContract, type AsOfContract } from "../../developer-api/as-of-contract-config.js"
import { EngineError } from "../../engine-error.js"
import { AS_OF_ROUTE_COVERAGE, coverageField, coverageHeader, type AsOfCoverage, type AsOfMode, type AsOfRoute } from "./coverage.js"
import { asOfNotSupported } from "./errors.js"
import { asOfQuery, parseAsOf, type AsOf } from "./parse.js"
import { assertWithinHistory } from "./window.js"

type Env = Readonly<Record<string, string | undefined>>
type RawQuery = Readonly<Record<string, readonly string[]>>

/**
 * The one entrance of every route that takes `as_of` (`as-of-call-sites.test.ts` pins the callers): parses the moment
 * under the deployment's contract and says which layers the read reports.
 *
 * Checks that need nothing but the request run here: the format, the range every read shares, conflicts with
 * `version`, `branch` and `snapshot` on file reads, and the history window of retrieval (whose routes checked it first
 * already). The window of a read by path, of the tree and of memories stays where the read resolves the Space or the
 * ledger, so that an invisible Space still answers 404 before the moment is judged, as before the contract.
 */
export type AsOfPlan = {
  readonly asOf: AsOf
  readonly coverage: AsOfCoverage
}

/** Reads of a file or the tree: the moment pins a version itself. */
const FILE_ROUTES = new Set<AsOfRoute>(["files.by_id", "files.by_path", "tree"])

function rejectConflicts(raw: RawQuery): void {
  for (const other of ["version", "branch", "snapshot"] as const) {
    if (raw[other] !== undefined) throw new EngineError("validation_error", 422, `as_of and ${other} cannot be combined`, "as_of")
  }
}

/** `?as_of=` of a read: a file, the tree, memories. */
export function planAsOfQuery(env: Env, route: AsOfRoute, raw: RawQuery): AsOfPlan | undefined {
  const asOf = asOfQuery(raw, asOfContract(env))
  if (asOf === undefined) return undefined
  if (FILE_ROUTES.has(route)) rejectConflicts(raw)
  return { asOf, coverage: AS_OF_ROUTE_COVERAGE[route] }
}

/**
 * `as_of` in the body of search, context and answer: validated, and within the history window (retrieval needs each
 * entry's trash state then).
 */
export function planAsOfBody(env: Env, route: AsOfRoute, value: string | undefined): AsOfPlan | undefined {
  if (value === undefined) return undefined
  const asOf = parseAsOf(value, "as_of", asOfContract(env))
  assertWithinHistory(asOf, "retrieval")
  return { asOf, coverage: AS_OF_ROUTE_COVERAGE[route] }
}

/** The plan with some layers answered differently than the route's default (the context pack reports what it read). */
export function withCoverage(plan: AsOfPlan, coverage: Partial<Readonly<Record<keyof AsOfCoverage, AsOfMode>>>): AsOfPlan {
  return { ...plan, coverage: { ...plan.coverage, ...coverage } }
}

function contractOn(contract: AsOfContract): boolean {
  return contract === "2026-12"
}

/**
 * The headers every response read at a moment carries under `2026-12`: the moment and what each layer did. Empty under
 * `2026-11`, where each route keeps the headers it had.
 */
export function asOfResponseHeaders(plan: AsOfPlan | undefined): Readonly<Record<string, string>> {
  if (plan === undefined || !contractOn(plan.asOf.contract)) return {}
  return { "mirabase-as-of": plan.asOf.iso, "mirabase-as-of-coverage": coverageHeader(plan.coverage) }
}

/** The `coverage` member of an `as_of` object under `2026-12`; nothing under `2026-11`. */
export function asOfCoverageMember(plan: AsOfPlan): { readonly coverage?: Readonly<Record<string, AsOfMode>> } {
  return contractOn(plan.asOf.contract) ? { coverage: coverageField(plan.coverage) } : {}
}

/**
 * Routes that have no state at a moment (the knowledge layer): under `2026-12` a request with `as_of` is 422
 * `as_of_not_supported`; under `2026-11` nothing happens here and the route's own check answers an unknown parameter,
 * as before. Called where that check runs, with the other query checks and before the Space is resolved: a request
 * with `as_of` for a Space the caller cannot see is 422 here, as an unknown parameter is 422 there, not 404. The order
 * "invisible Space first" of the reads above applies to moments a route can answer; this request is refused for its
 * shape, which says nothing about the Space.
 */
export function refuseAsOf(env: Env, raw: RawQuery): void {
  const contract = asOfContract(env)
  if (raw["as_of"] !== undefined && contractOn(contract)) throw asOfNotSupported(contract, "knowledge")
}
