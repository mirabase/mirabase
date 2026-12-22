import type { Context } from "hono"

import { citationFormOf, DEFAULT_CITATION_FORM, type CitationForm } from "../contracts/citation-ids.js"
import { preferenceTokens } from "./prefer-wait.js"

/**
 * `Prefer: citations=source` and `Prefer: citations=sequence` (RFC 7240) on search, context, answer and the knowledge
 * items search: how citation ids are written (`contracts/citation-ids.ts`). A header, not a body field, because servers
 * before 0.12.0 refuse unknown body fields and ignore unknown preferences: a client can always send it and read from
 * the ids, or from `Preference-Applied`, which form it got.
 */
export function requestedCitationForm(raw: string | undefined): CitationForm {
  for (const { name, value } of raw === undefined ? [] : preferenceTokens(raw)) {
    if (name !== "citations") continue
    const form = value?.toLowerCase()
    // Another value is a request this server does not know: ignored, as RFC 7240 says.
    if (form === "source" || form === "sequence") return form
  }
  return DEFAULT_CITATION_FORM
}

/** What an MCP tool, or any caller inside the engine, sends to read ids named by source. */
export const PREFER_SOURCE_CITATIONS = { prefer: "citations=source" } as const

/** RFC 9745: the day the `c1` form was deprecated, 2026-12-22, as a structured date. */
const SEQUENCE_DEPRECATED = "@1797897600"
/** RFC 8594: the `c1` form is answered at least until this day (`docs/versioning.md`). */
const SEQUENCE_SUNSET = "Wed, 30 Jun 2027 00:00:00 GMT"

/** The headers of a successful response whose citation ids have `form`. */
export function citationFormHeaders(form: CitationForm, raw: string | undefined): Readonly<Record<string, string>> {
  const asked = raw !== undefined && preferenceTokens(raw).some(({ name, value }) => name === "citations" && value?.toLowerCase() === form)
  return {
    ...(asked ? { "Preference-Applied": `citations=${form}` } : {}),
    ...(form === "sequence" ? { Deprecation: SEQUENCE_DEPRECATED, Sunset: SEQUENCE_SUNSET } : {}),
  }
}

export function setCitationFormHeaders(context: Context, form: CitationForm): void {
  for (const [name, value] of Object.entries(citationFormHeaders(form, context.req.header("prefer")))) context.header(name, value)
}

/** The form a stored answer was made in; the requested one when it cites nothing. A replay is returned as stored. */
export function storedAnswerForm(
  answer: { readonly citations: readonly { readonly citation_id: string }[]; readonly evidence?: readonly { readonly citation_id: string }[] | undefined },
  requested: CitationForm,
): CitationForm {
  return citationFormOf([...answer.citations, ...(answer.evidence ?? [])].map((item) => item.citation_id)) ?? requested
}
