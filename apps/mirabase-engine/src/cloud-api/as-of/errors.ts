import type { AsOfContract } from "../../developer-api/as-of-contract-config.js"
import { EngineError } from "../../engine-error.js"
import { asOfHistoryTooLarge } from "../../paths/as-of.js"

/**
 * The errors of reads at a moment. Four codes, each with one place that builds it:
 *
 * | code                      | status | when                                                                  |
 * |---------------------------|--------|-----------------------------------------------------------------------|
 * | `as_of_out_of_range`      | 422    | in the future, before 2000, or before the history of the layer read   |
 * | `as_of_not_supported`     | 422    | a read with no state at a moment (account memories, `status=forgotten`, the knowledge layer); `2026-12` contract only |
 * | `as_of_unresolved`        | 409    | a file existed then at a path no longer on record                     |
 * | `as_of_history_too_large` | 422    | too much retained history to rebuild a tree                           |
 *
 * Under the `2026-11` contract the messages and codes are those of before the contract, byte for byte (the layered
 * messages and `as_of_not_supported` exist only under `2026-12`).
 */

export { asOfHistoryTooLarge }

export function asOfOutOfRange(message: string, field = "as_of"): EngineError {
  return new EngineError("as_of_out_of_range", 422, message, field)
}

export function asOfUnresolved(field = "path"): EngineError {
  return new EngineError(
    "as_of_unresolved", 409,
    "a file that existed at that moment was moved or renamed since, and its earlier path is no longer on record; read it by entry id with as_of",
    field,
  )
}

/** The layers whose history has a lower bound (`window.ts`). */
export type AsOfHistoryLayer = "files" | "memories" | "retrieval"

const LAYER_NAMES: Readonly<Record<AsOfHistoryLayer, string>> = {
  files: "paths and trash state",
  memories: "memory",
  retrieval: "retrieval",
}

const BY_ID = "(versions of an entry can be read by id for any time)"

/** The message of `2026-11`, which every layer shared. */
function legacyWindowMessage(days: number, earliest: Date): string {
  return `paths and trash state are on record for ${String(days)} days; as_of may not be earlier than ${earliest.toISOString()} ${BY_ID}`
}

/** The moment is earlier than the history window of the layer read. */
export function asOfBeforeHistory(
  contract: AsOfContract,
  layer: AsOfHistoryLayer,
  input: { readonly days: number; readonly earliest: Date },
  field = "as_of",
): EngineError {
  if (contract === "2026-11") return asOfOutOfRange(legacyWindowMessage(input.days, input.earliest), field)
  return asOfOutOfRange(`${LAYER_NAMES[layer]} history is on record from ${input.earliest.toISOString()}; as_of may not be earlier ${BY_ID}`, field)
}

/**
 * The moment is earlier than the memory ledger of this account (`window.ts`). The start is a fact about the whole
 * tenant and is never put in the message.
 */
export function asOfBeforeMemoryLedger(contract: AsOfContract, field = "as_of"): EngineError {
  if (contract === "2026-11") return asOfOutOfRange("as_of is earlier than the history of memories on record", field)
  return asOfOutOfRange(`memory history starts later for this account; as_of may not be earlier ${BY_ID}`, field)
}

/** What a read at a moment cannot be answered for. */
export type AsOfUnsupported = "account_memories" | "forgotten_memories" | "knowledge"

const UNSUPPORTED_MESSAGES: Readonly<Record<AsOfUnsupported, string>> = {
  account_memories: "as_of is not available for account memories",
  forgotten_memories: "as_of is not available with status=forgotten",
  knowledge: "as_of is not available for the knowledge layer; it describes the present",
}

/**
 * 422 `as_of_not_supported` under `2026-12`; under `2026-11` the `validation_error` that was answered before. The
 * knowledge layer has no `2026-11` form here: its routes answer an unknown parameter there (`refuseAsOf`).
 */
export function asOfNotSupported(contract: AsOfContract, what: AsOfUnsupported, field = "as_of"): EngineError {
  const message = UNSUPPORTED_MESSAGES[what]
  return contract === "2026-11"
    ? new EngineError("validation_error", 422, message, field)
    : new EngineError("as_of_not_supported", 422, message, field)
}
