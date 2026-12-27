export type ValidationIssue = { readonly field?: string; readonly code: string; readonly message: string }

/**
 * Which limit a 429 `rate_limited` refers to (the `/v2` envelope's `limit`): the request rate, a concurrency slot, or the
 * hourly task record limit.
 */
export type RateLimitKind = "request_rate" | "concurrency" | "task_records"

/** Which stored quota a 429 `quota_exceeded` refers to (the `/v2` envelope's `quota`). */
export const QUOTA_KINDS = ["writes", "storage_bytes", "model_tokens", "model_spend_micro_usd"] as const
export type QuotaKind = (typeof QUOTA_KINDS)[number]

/**
 * Structured detail of an error, beside the positional arguments: the `/v2` envelope used to guess
 * `limit` and `quota` from the English message. Every 429 `rate_limited` and `quota_exceeded` thrown by the engine
 * sets the matching field (`limit-kind.test.ts` scans for it); the message is no longer parsed for them, except for
 * errors that are not an `EngineError` (an `errorBody` written by a middleware).
 */
export type EngineErrorDetail = {
  readonly limitKind?: RateLimitKind
  readonly quotaKind?: QuotaKind
  /** On a 404 for a missing default Space: the Spaces to choose from (the `/v2` envelope's `candidates`). */
  readonly candidates?: readonly SpaceCandidate[]
}

/** A Space an error offers instead of the one that is missing. Only ones the caller can already see. */
export type SpaceCandidate = { readonly id: string; readonly name: string }

export class EngineError extends Error {
  readonly code: string
  readonly status: number
  readonly field: string | undefined
  /** Explicit transport retry contract for errors whose HTTP status alone is insufficient. */
  readonly retryable: boolean | undefined
  /**
   * The processing job the conflict refers to (`MirabaseErrorBody.job_id`). Set only on a 409 `job_in_flight`: an Entry
   * still being processed, or a job still running in a Space that is being deleted. The caller can pass it to
   * `GET /v2/jobs/{job_id}`.
   */
  readonly jobId: string | undefined
  /** On a `/v2` 412 `precondition_failed`: the entry's latest version now, for the caller to re-read. */
  readonly currentVersionId: string | undefined
  /**
   * All problems found when request body validation fails (set by `parseCloudInput`). `errorBody` does not read it, so
   * `/v1` responses are unchanged; the `/v2` middleware writes it to `errors` in the envelope.
   */
  issues: readonly ValidationIssue[] | undefined
  /** On a 429 `rate_limited`: which limit. */
  readonly limitKind: RateLimitKind | undefined
  /** On a 429 `quota_exceeded`: which quota. */
  readonly quotaKind: QuotaKind | undefined
  /** On a 404 for a missing default Space: the Spaces the caller can write in. */
  readonly candidates: readonly SpaceCandidate[] | undefined

  constructor(
    code: string,
    status: number,
    message: string,
    field?: string,
    retryable?: boolean,
    jobId?: string,
    currentVersionId?: string,
    detail?: EngineErrorDetail,
  ) {
    super(message)
    this.code = code
    this.status = status
    this.field = field
    this.retryable = retryable
    this.jobId = jobId
    this.currentVersionId = currentVersionId
    this.limitKind = detail?.limitKind
    this.quotaKind = detail?.quotaKind
    this.candidates = detail?.candidates
  }
}

/** A 429 `rate_limited` that names its limit. `retryable` as in the constructor. */
export function rateLimitedError(limitKind: RateLimitKind, message: string, retryable?: boolean): EngineError {
  return new EngineError("rate_limited", 429, message, undefined, retryable, undefined, undefined, { limitKind })
}
