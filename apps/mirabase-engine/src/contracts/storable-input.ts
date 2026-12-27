import { z } from "zod"

import { EngineError } from "../engine-error.js"

// What PostgreSQL can never store, in one place: NUL and unpaired surrogates in text, times outside the years 1 to
// 9999, numbers outside their column's range and values too long for an index. A request with such a value is a mistake
// in the request, so it is a 422 that is not worth retrying.
//
// - JSON bodies: `assertJsonShape` refuses NUL and unpaired surrogates in any string (`cloud-api/http.ts`). `readCloudJson`
//   calls it, and so does the MCP address of public repositories, which reads its body itself.
// - Path and query: `storableRequest` refuses both in any parameter (`cloud-api/storable-request.ts`).
// - JSON inside a query parameter: `StorableText` in the schema of the value.
// - Times: `StorableInstantSchema` in the schema of the field; `isStorableTimestamp` for text PostgreSQL parses itself.
// - Cursors: a caller can write one, so their times and ids are checked like any other value.
// - Everything else, and the lengths only the database can judge: `unstorableInput` turns its refusal into the 422.
//
// Background jobs handle text the caller did not write (a parser's metadata, a model's reply, an error message). They
// drop the characters with the `toStorable...` functions: refusing the text would only fail the job on every retry.
// Text that is cut to a length is cut with `headUnits`: `slice` can leave half of an emoji, which JSON cannot store.

const UNSTORABLE_CHARACTER = "contains a character that cannot be stored, such as NUL"
export const UNSTORABLE_TEXT = `a value in the request ${UNSTORABLE_CHARACTER}`
export const UNSTORABLE_TIME = "a date or time in the request is outside the supported range"

/** PostgreSQL text cannot hold NUL, and an unpaired surrogate has no UTF-8 form: in JSON it is refused, elsewhere replaced. */
export function isStorableText(value: string): boolean {
  return !value.includes("\0") && value.isWellFormed()
}

export const StorableText = z.string().refine(isStorableText, UNSTORABLE_CHARACTER)

/** Drops NUL and replaces unpaired surrogates with U+FFFD, which leaves the length and so every offset alone. */
export function toStorableText(value: string): string {
  return isStorableText(value) ? value : value.replaceAll("\0", "").toWellFormed()
}

/** Returns at most the first `max` UTF-16 code units without splitting a surrogate pair. */
export function headUnits(text: string, max: number): string {
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}

function isStorableJson(value: unknown): boolean {
  if (typeof value === "string") return isStorableText(value)
  if (value === null || typeof value !== "object") return true
  if (Array.isArray(value)) return value.every(isStorableJson)
  return Object.entries(value).every(([key, item]) => isStorableText(key) && isStorableJson(item))
}

function withStorableText(value: unknown): unknown {
  if (typeof value === "string") return toStorableText(value)
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(withStorableText)
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [toStorableText(key), withStorableText(item)]))
}

/** The same for every string and key of plain JSON data. Returns the value itself when there is nothing to change. */
export function toStorableJson<T>(value: T): T {
  return isStorableJson(value) ? value : withStorableText(value) as T
}

/** Every escape of a JSON string; a surrogate pair counts as one. */
const JSON_ESCAPE = /\\(?:u[Dd][89ABab][\dA-Fa-f]{2}\\u[Dd][C-Fc-f][\dA-Fa-f]{2}|u[\dA-Fa-f]{4}|[^u])/gu

/** The same for JSON that is still text, such as a model's reply, whose escapes would become such characters. */
export function toStorableJsonText(json: string): string {
  return toStorableText(json).replace(JSON_ESCAPE, (escape) => {
    if (escape === "\\u0000") return ""
    return escape.length === 6 && /^\\u[Dd][89A-Fa-f]/u.test(escape) ? "\\ufffd" : escape
  })
}

export const OUTSIDE_STORABLE_YEARS = "must be between the years 1 and 9999 in UTC"

export function inStorableYears(milliseconds: number): boolean {
  const year = new Date(milliseconds).getUTCFullYear()
  return year >= 1 && year <= 9999
}

/**
 * An RFC 3339 time with an offset, for values that are converted to UTC before they reach PostgreSQL. In UTC it must
 * lie in the years 1 to 9999: PostgreSQL does not parse what JavaScript writes for other years. `0001-01-01T00:00:00+08:00`,
 * the empty date of some clients, is year 0 in UTC.
 */
export const StorableInstantSchema = z.iso.datetime({ offset: true }).refine((value) => {
  const time = new Date(value).getTime()
  // Not a time at all: the format check has already reported it.
  return Number.isNaN(time) || inStorableYears(time)
}, OUTSIDE_STORABLE_YEARS)

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)(?:Z|[+-](\d{2})(?::?[0-5]\d)?)$/u

/**
 * Whether PostgreSQL can read the text as a `timestamptz`: a day on the calendar in the years 1 to 9999, a time of day,
 * and an offset below 16 hours. For times that are handed on as text because a JavaScript date drops the microseconds.
 */
export function isStorableTimestamp(value: string): boolean {
  const [, day, time, offsetHours = "0"] = TIMESTAMP.exec(value) ?? []
  if (day === undefined || time === undefined || day.startsWith("0000") || Number(offsetHours) > 15) return false
  return z.iso.date().safeParse(day).success && z.iso.time().safeParse(time).success
}

/** `[time, id]` of the last row of a page, as the listings write it into their cursor: PostgreSQL text and a row id. */
export const TimeCursorSchema = z.tuple([z.string().refine(isStorableTimestamp), StorableText.min(1).max(256)])

/** SQLSTATEs of a statement parameter PostgreSQL refused, by what was wrong with it. */
const REFUSED_PARAMETER: ReadonlyMap<unknown, string> = new Map([
  // NUL in text, NUL in jsonb.
  ...["22021", "22P05"].map((code) => [code, UNSTORABLE_TEXT] as const),
  // A timestamp outside PostgreSQL's range, its offset included.
  ...["22007", "22008", "22009"].map((code) => [code, UNSTORABLE_TIME] as const),
  ["22003", "a number in the request is outside the supported range"],
])

/** The functions of PostgreSQL that refuse a value too long for an index or a text search vector (SQLSTATE 54000). */
const TOO_LONG_ROUTINES: ReadonlySet<unknown> = new Set(["_bt_check_third_page", "index_form_tuple", "index_form_tuple_context", "make_tsvector"])

type DatabaseError = Error & { readonly code: unknown; readonly where?: unknown; readonly routine?: unknown; readonly detail?: unknown }

/**
 * The 422 for a value of the request that PostgreSQL refused; `undefined` for any other error. Sending the same request
 * again cannot work, so it must not be answered as a retryable 500.
 *
 * The same SQLSTATEs come from casts of stored data, which is a fault of the engine and stays a 500. PostgreSQL tells
 * the two apart: only a refused statement parameter has a context line naming the parameter. (With a translated
 * `lc_messages` the line does not match and the answer is the 500 as well.) A length is refused while the row is
 * written and has no such line; stored values have passed the same limits, so there the value is always a new one.
 */
export function unstorableInput(error: unknown): EngineError | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  const { code, where, routine, detail, message } = error as DatabaseError
  if (code === "54000" && TOO_LONG_ROUTINES.has(routine)) {
    // How long a URL may be depends on how well it compresses, so only the index can tell.
    return new EngineError("validation_error", 422, "a value in the request is too long to be stored", message.includes("entries_canonical_source_idx") ? "url" : undefined)
  }
  if (typeof where !== "string" || !/^(?:unnamed portal|portal ".*") parameter \$\d+/mu.test(where)) return undefined
  // An unpaired surrogate in jsonb is reported as a syntax error; only the detail tells it from a wrongly built document.
  const refused = code === "22P02" && typeof detail === "string" && /surrogate/iu.test(detail) ? UNSTORABLE_TEXT : REFUSED_PARAMETER.get(code)
  return refused === undefined ? undefined : new EngineError("validation_error", 422, refused)
}
