import { EngineError } from "../engine-error.js"

/** SQLSTATEs of a timestamp outside PostgreSQL's range (its offset included), and of text it cannot store (NUL). */
const DATE_CODES: ReadonlySet<unknown> = new Set(["22007", "22008", "22009"])
const TEXT_CODE = "22021"

/**
 * The 422 for a value of the request that PostgreSQL refused; `undefined` for any other error. Sending the same request
 * again cannot work, so it must not be answered as a retryable 500.
 *
 * The same SQLSTATEs come from casts of stored data, which is a fault of the engine and stays a 500. PostgreSQL tells
 * the two apart: only a refused statement parameter has a context line naming the parameter. (With a translated
 * `lc_messages` the line does not match and the answer is the 500 as well.)
 */
export function unstorableInput(error: unknown): EngineError | undefined {
  if (!(error instanceof Error) || !("code" in error) || !("where" in error)) return undefined
  if (typeof error.where !== "string" || !/^(?:unnamed portal|portal ".*") parameter \$\d+/mu.test(error.where)) return undefined
  if (DATE_CODES.has(error.code)) return new EngineError("validation_error", 422, "a date or time in the request is outside the supported range")
  if (error.code === TEXT_CODE) return new EngineError("validation_error", 422, "a value in the request contains a character that cannot be stored, such as NUL")
  return undefined
}
