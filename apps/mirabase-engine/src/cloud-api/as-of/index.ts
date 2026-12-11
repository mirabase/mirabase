/**
 * Reads at a moment (`as_of`), architecture: one definition, two kinds of read, one table of what each layer
 * does (`coverage.ts`), one set of errors (`errors.ts`), one entrance for routes (`plan.ts`).
 *
 * - `parse.ts`: the moment (only this directory parses it).
 * - `window.ts`: how far back each kind of read reaches.
 * - `coverage.ts`: the definition and the capability table, with the header and field that report it.
 * - `errors.ts`: the four codes.
 * - `plan.ts`: what a route calls.
 * - `files.ts`: file, tree and retrieval reads at a moment.
 * - `not-searchable.ts`: retrieval's `as_of.not_searchable` (entries here, memories through `memory-view.ts`); imported
 *   directly, not from here, as `memory-view.ts` imports this index.
 *
 * The contract a deployment answers with is `MIRABASE_AS_OF_CONTRACT` (`developer-api/as-of-contract-config.ts`).
 */
export type { AsOf } from "./parse.js"
export {
  AS_OF_LAYERS, AS_OF_MODES, AS_OF_ROUTE_COVERAGE, coverageField, coverageHeader,
  type AsOfCoverage, type AsOfLayer, type AsOfMode, type AsOfRoute,
} from "./coverage.js"
export {
  asOfBeforeHistory, asOfBeforeMemoryLedger, asOfHistoryTooLarge, asOfNotSupported, asOfOutOfRange, asOfUnresolved,
  type AsOfHistoryLayer, type AsOfUnsupported,
} from "./errors.js"
export { asOfCoverageMember, asOfResponseHeaders, planAsOfBody, planAsOfQuery, refuseAsOf, withCoverage, type AsOfPlan } from "./plan.js"
export { AS_OF_HISTORY_DAYS, assertWithinHistory, assertWithinMemoryHistory, historyWindowStart, memoryLedgerStart } from "./window.js"
export {
  entryVersionAt, listTreeAsOf, readNotSearchableEntriesAt, readVersionsAt, resolveFileAt,
  type FileAt, type NotSearchableEntriesAt, type TreeAtPage, type TreeAtRow, type VersionAt,
} from "./files.js"
