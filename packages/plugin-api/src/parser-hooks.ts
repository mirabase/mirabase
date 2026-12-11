import type { FilePayload } from "./ports.js"

/**
 * File parsers and processing hooks: the two kinds of plugin that are not model providers. The types are those of the
 * engine (`adapters/registry/file-parsers.ts` and `hooks.ts`), written out here because this package does not import
 * the engine; `plugin-api-parity.test.ts` in the engine fails the type check when the two differ.
 *
 * The `...Problems` functions apply the engine's registration rules and output rules as far as they can be applied
 * without an engine. Two things only the engine knows: which file formats are built in (a parser cannot claim `.pdf`,
 * `.md`, `text/html` and the rest), and the stricter document checks of its parse stage. Run the engine's
 * `checkFileParser` and hook checks, or a running engine, for those.
 */

/**
 * A parser for a text-like file type: `api.parser.register("ics", { extensions: [".ics"], parse })`. It runs in the
 * engine's extraction worker thread, which loads the plugin file itself, so it must be a pure function of the file.
 */
export type FileParser = {
  /** File name extensions, lowercase with the leading dot (`".ics"`). At least one extension or media type. */
  readonly extensions?: readonly string[]
  /** Media types, lowercase, without parameters (`"text/calendar"`). Wildcards and generic types are refused. */
  readonly mediaTypes?: readonly string[]
  /**
   * Turns the file into text. Runs in the extraction worker thread. Throwing fails the version permanently with
   * `parser_plugin_failed`: the same bytes give the same result on a retry.
   */
  parse(file: FilePayload): FileParserOutput | Promise<FileParserOutput>
}

export type FileParserOutput = {
  /** The searchable text. Empty (after trimming) means the file has nothing to recall, which is not a failure. */
  readonly content: string
  /** Defaults to `"text"`. */
  readonly format?: "text" | "markdown"
  readonly title?: string
  /** Plain JSON data about the file, at most 64 KiB; stored as `documents.meta.parser_meta`. */
  readonly meta?: Readonly<Record<string, unknown>>
  /** Why there is no text, when `content` is empty. */
  readonly noRecallableContent?: string
}

/** `.ics`, `.org`; `.tar.gz` is not one extension: only the last dot counts when a file name is matched. */
export const PARSER_EXTENSION_PATTERN = /^\.[a-z0-9][a-z0-9_+-]{0,15}$/u
export const PARSER_MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/u

/** Types that say nothing about the content: claiming one would take every upload that omits its type. */
export const PARSER_GENERIC_MEDIA_TYPES: readonly string[] = [
  "application/octet-stream", "binary/octet-stream", "application/unknown", "application/binary",
]

/** At most this many bytes of `meta`, as JSON. */
export const PARSER_META_MAX_BYTES = 64 * 1024

/** The longest text a document may have, in characters; also the limit of a `beforeIngest` replacement. */
export const DOCUMENT_MAX_CHARS = 2_000_000

function claimProblems(value: unknown, what: string): { readonly claims: readonly string[]; readonly problems: readonly string[] } {
  if (value === undefined) return { claims: [], problems: [] }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return { claims: [], problems: [`${what} must be an array of strings`] }
  const list = value as readonly string[]
  return { claims: list, problems: new Set(list).size === list.length ? [] : [`${what} lists a value twice`] }
}

/**
 * The engine's registration rules for a parser, except the one about built-in formats: a `parse` function, claims that
 * are arrays of distinct strings, at least one claim, extensions lowercase with the leading dot, media types specific
 * and lowercase without parameters. Empty when the parser passes.
 */
export function fileParserProblems(parser: unknown): readonly string[] {
  if (typeof parser !== "object" || parser === null || typeof (parser as { readonly parse?: unknown }).parse !== "function") {
    return ["needs a parse(file) function"]
  }
  const { extensions: givenExtensions, mediaTypes: givenMediaTypes } = parser as { readonly extensions?: unknown; readonly mediaTypes?: unknown }
  const extensions = claimProblems(givenExtensions, "extensions")
  const mediaTypes = claimProblems(givenMediaTypes, "mediaTypes")
  const problems = [...extensions.problems, ...mediaTypes.problems]
  if (problems.length > 0) return problems
  if (extensions.claims.length + mediaTypes.claims.length === 0) return ["must claim at least one extension or media type"]
  for (const extension of extensions.claims) {
    if (!PARSER_EXTENSION_PATTERN.test(extension)) problems.push(`extension "${extension}" is invalid; write it lowercase with the leading dot, such as ".ics"`)
  }
  for (const mediaType of mediaTypes.claims) {
    if (!PARSER_MEDIA_TYPE_PATTERN.test(mediaType) || PARSER_GENERIC_MEDIA_TYPES.includes(mediaType)) {
      problems.push(`media type "${mediaType}" is invalid; write a specific lowercase type without parameters, such as "text/calendar"`)
    }
  }
  return problems
}

/**
 * What the engine requires of a parser's output: an object with `content` as a string, `format` `"text"` or
 * `"markdown"` if given, `title` and `noRecallableContent` strings if given, `meta` a plain object of JSON data within
 * 64 KiB, and content within the document limit. Empty when the output passes.
 */
export function fileParserOutputProblems(output: unknown): readonly string[] {
  if (typeof output !== "object" || output === null) return ["must return an object { content, … }"]
  const { content, format, title, meta, noRecallableContent } = output as Readonly<Record<string, unknown>>
  const problems: string[] = []
  if (typeof content !== "string") problems.push("must return content as a string")
  else if (content.length > DOCUMENT_MAX_CHARS) problems.push(`returned ${String(content.length)} characters, over the ${String(DOCUMENT_MAX_CHARS)}-character document limit`)
  if (format !== undefined && format !== "text" && format !== "markdown") problems.push('returned a format other than "text" or "markdown"')
  if (title !== undefined && typeof title !== "string") problems.push("returned a title that is not a string")
  if (noRecallableContent !== undefined && typeof noRecallableContent !== "string") problems.push("returned a noRecallableContent that is not a string")
  if (meta !== undefined) {
    if (typeof meta !== "object" || meta === null || Array.isArray(meta)) problems.push("returned a meta that is not a plain object")
    else {
      let json: string | undefined
      try { json = JSON.stringify(meta) } catch { json = undefined }
      if (json === undefined) problems.push("returned a meta that is not JSON data")
      else if (new TextEncoder().encode(json).byteLength > PARSER_META_MAX_BYTES) problems.push(`returned more than ${String(PARSER_META_MAX_BYTES)} bytes of meta`)
    }
  }
  return problems
}

/**
 * Code at two fixed points of the pipeline: `api.hooks.register("redact", { beforeIngest, afterRetrieve })`.
 * `beforeIngest` runs on the parsed text of a version before anything derived from it is stored; `afterRetrieve` runs
 * on a finished context pack and may drop results or rewrite their text, nothing else. A hook that throws, runs out of
 * time or answers outside the contract fails the ingest or the request: nothing falls back to unhooked content.
 */
export type ProcessingHooks = {
  beforeIngest?(input: BeforeIngestInput, context: HookContext): BeforeIngestDecision | Promise<BeforeIngestDecision>
  afterRetrieve?(input: AfterRetrieveInput, context: HookContext): AfterRetrieveDecision | Promise<AfterRetrieveDecision>
}

/** `signal` aborts when the job or request is cancelled or the hook's time is up; pass it to anything that waits. */
export type HookContext = { readonly signal: AbortSignal }

export type BeforeIngestInput = {
  readonly tenant: string
  readonly entry_id: string
  readonly version_id: string
  /** How the content arrived: text in the request, a fetched page, a record, an event, or a file. */
  readonly source: {
    readonly kind: string
    readonly filename?: string
    readonly media_type?: string
  }
  /** The title the document would be stored with: the one the caller declared, else the parser's (a subject line, a PDF title). */
  readonly title?: string
  /** The parsed text, after cleaning. */
  readonly text: string
  readonly format: "text" | "markdown"
}

/**
 * `undefined` and `accept` keep the text. `replace` gives the text to store instead; it must not be blank (reject the
 * version to store nothing). With `title`, `replace` also gives the document's title: the title is indexed with the
 * text, so a hook that redacts must look at both. A blank title stores the document without one. `reject` fails the
 * version with `ingest_rejected` and the reason, one line.
 */
export type BeforeIngestDecision =
  | undefined
  | void
  | { readonly action: "accept" }
  | { readonly action: "replace"; readonly text: string; readonly title?: string }
  | { readonly action: "reject"; readonly reason: string }

export type RetrievedResult = {
  /** Names this result in the hook's answer. Valid for this call only. */
  readonly id: string
  /** `passage`: text of a file, page, note or conversation. `memory`: a memory statement. */
  readonly kind: "passage" | "memory"
  readonly text: string
  readonly title?: string
  readonly entry_id?: string
  readonly version_id?: string
  readonly space_id?: string
  readonly path?: string
  readonly url?: string
}

export type AfterRetrieveInput = {
  readonly tenant: string
  readonly space_ids: readonly string[]
  /** The task or question the pack was built for. */
  readonly task: string
  readonly results: readonly RetrievedResult[]
}

/**
 * `undefined` keeps everything. Otherwise the results to keep, by id; a result that is not listed is dropped, and a
 * listed one with `text` gets that text. Order does not matter: the pack keeps its own.
 */
export type AfterRetrieveDecision = undefined | void | readonly { readonly id: string; readonly text?: string }[]

export const HOOK_POINTS = ["beforeIngest", "afterRetrieve"] as const
export type HookPoint = (typeof HOOK_POINTS)[number]

/** How long one hook call may take, in milliseconds. Fixed: a slow hook is a bug in the hook. */
export const HOOK_TIMEOUT_MS: Readonly<Record<HookPoint, number>> = { beforeIngest: 30_000, afterRetrieve: 2_000 }

/**
 * The engine's registration rules for hooks: an object whose keys are hook points only, with at least one point
 * defined, each a function. Empty when the hooks pass.
 */
export function processingHooksProblems(hooks: unknown): readonly string[] {
  if (typeof hooks !== "object" || hooks === null) return ["must be an object"]
  const record = hooks as Readonly<Record<string, unknown>>
  const unknown = Object.keys(record).filter((key) => !(HOOK_POINTS as readonly string[]).includes(key))
  if (unknown.length > 0) return [`has no hook point named ${unknown.map((key) => `"${key}"`).join(", ")}; the points are ${HOOK_POINTS.join(", ")}`]
  const given = HOOK_POINTS.filter((point) => record[point] !== undefined)
  if (given.length === 0) return [`must define ${HOOK_POINTS.join(" or ")}`]
  return given.filter((point) => typeof record[point] !== "function").map((point) => `${point} must be a function`)
}

/** Why the engine would refuse this `beforeIngest` answer, or `undefined` when it is within the contract. */
export function beforeIngestDecisionProblem(decision: unknown): string | undefined {
  if (decision === undefined || decision === null) return undefined
  if (typeof decision !== "object") return "must return undefined or a decision object"
  const { action, text, title } = decision as { readonly action?: unknown; readonly text?: unknown; readonly title?: unknown }
  if (action === "accept" || action === "reject") return undefined
  if (action !== "replace") return 'returned an action other than "accept", "replace" or "reject"'
  if (typeof text !== "string") return 'returned "replace" without a text string'
  if (text.length > DOCUMENT_MAX_CHARS) return `returned ${String(text.length)} characters, over the ${String(DOCUMENT_MAX_CHARS)}-character document limit`
  if (text.trim() === "") return 'returned "replace" with blank text; reject the version instead'
  if (title !== undefined && typeof title !== "string") return "returned a title that is not a string"
  return undefined
}

/**
 * Why the engine would refuse this `afterRetrieve` answer to `given`, or `undefined` when it is within the contract:
 * only results it was given, each at most once, with string texts. A hook may drop or rewrite results, not add them.
 */
export function afterRetrieveDecisionProblem(decision: unknown, given: readonly RetrievedResult[]): string | undefined {
  if (decision === undefined || decision === null) return undefined
  if (!Array.isArray(decision)) return "must return undefined or an array of results"
  const offered = new Set(given.map((result) => result.id))
  const seen = new Set<string>()
  for (const item of decision as readonly unknown[]) {
    if (typeof item !== "object" || item === null) return "returned an item that is not an object"
    const { id, text } = item as { readonly id?: unknown; readonly text?: unknown }
    if (typeof id !== "string" || !offered.has(id)) return "returned a result it was not given; a hook may drop or rewrite results, not add them"
    if (seen.has(id)) return "returned the same result twice"
    if (text !== undefined && typeof text !== "string") return "returned a text that is not a string"
    seen.add(id)
  }
  return undefined
}
