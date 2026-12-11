/**
 * Which contract reads at a moment (`as_of`) answer with.
 *
 * - `2026-11` (the default): responses, headers, error codes and messages exactly as before the contract existed.
 * - `2026-12`: one contract for every read that takes `as_of`. Each response says, per layer, whether the moment was
 *   replayed, filtered or left out (`Mirabase-As-Of-Coverage`, and `as_of.coverage` where `as_of` is an object);
 *   `Mirabase-As-Of` is on every such response; a read that cannot be answered at a moment is 422
 *   `as_of_not_supported` instead of `validation_error`; out-of-range messages share one wording.
 *
 * Read per request through `engine.env`, so replicas with the same value answer alike. Turn it on only once every
 * replica runs a version that knows it. Only the two literals are accepted; anything else fails at startup
 * (`engine.ts`) with a message naming only the variable.
 */
export const AS_OF_CONTRACT_ENV = "MIRABASE_AS_OF_CONTRACT"

export const AS_OF_CONTRACTS = ["2026-11", "2026-12"] as const
export type AsOfContract = (typeof AS_OF_CONTRACTS)[number]

export const AS_OF_CONTRACT_DEFAULT: AsOfContract = "2026-11"

type Env = Readonly<Record<string, string | undefined>>

export function asOfContract(env: Env): AsOfContract {
  const value = env[AS_OF_CONTRACT_ENV]?.trim() ?? ""
  if (value === "") return AS_OF_CONTRACT_DEFAULT
  const known = AS_OF_CONTRACTS.find((contract) => contract === value)
  if (known === undefined) throw new Error(`${AS_OF_CONTRACT_ENV} must be one of ${AS_OF_CONTRACTS.join(", ")}`)
  return known
}

/** Whether this deployment answers with the unified contract. */
export function asOfContractOn(env: Env): boolean {
  return asOfContract(env) === "2026-12"
}
