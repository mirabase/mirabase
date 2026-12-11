import { PermanentProcessingError } from "@mirabase/document-parsing"

import { CONTENT_MAX_CHARS } from "../../contract.js"
import { log } from "../../observability/logger.js"
import { PROVIDER_ID_PATTERN, ProviderRegistrationError } from "./registry.js"

/**
 * Processing hooks: the deployment's own code at two fixed points of the pipeline, registered by a plugin
 * (`api.hooks.register` in `plugins.ts`). Like every plugin they exist only on a self-hosted deployment; the hosted
 * service loads none (`assertPluginsAllowed`).
 *
 * - **`beforeIngest`** runs in the parse stage (`ingest/stage-parse.ts`), on the text a version was parsed into, before
 *   anything derived from it is stored: the document, its chunks, vectors, summary and memories all come from what the
 *   hook returns. It may keep the text, replace it and the document's title (redact, normalize), or reject the version.
 * - **`afterRetrieve`** runs at the end of context routing (`recall/context-router/route-context.ts`), on the finished
 *   pack, after the last authorization of its content. It may drop results and rewrite their text, nothing else.
 *
 * What the engine guarantees whatever a hook does:
 *
 * - **A hook cannot add a result or widen access.** `afterRetrieve` answers with result ids; an id the engine did not
 *   hand out fails the request, and every field except `text` is taken from the engine's own copy.
 * - **A hook that fails does not let content through.** A thrown error, a timeout or a malformed answer fails the
 *   ingest (retried, then failed with `hook_failed`) or the request (500); there is no fallback to the text the hook did not
 *   approve.
 * - **A file or text that goes through the parse stage is not searchable before the hook has seen it.** While a
 *   `beforeIngest` hook is registered, the write path does not put just-written text into the fresh-text buffer
 *   (`cloud-api/fresh-text.ts`).
 *
 * What a hook does not cover is stated in `docs/providers.md` ("Not covered yet"), and it is not little: the stored
 * original is what was uploaded; an account memory written through the API is active before the parse stage runs
 * (`memory-store/service.ts`); documents restored by a lifecycle import and documents reused by a reprocess were
 * parsed before and are not parsed again; and `afterRetrieve` sees context packs and answers, not search results or
 * file reads.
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

/** The version was rejected by a `beforeIngest` hook. Permanent: the same content is rejected again on a retry. */
export class IngestRejectedError extends PermanentProcessingError {
  readonly code = "ingest_rejected"
  constructor(readonly hook: string, readonly reason: string) {
    super(`ingest_rejected: ${reason}`)
  }
}

/** A hook threw, ran out of time or answered in a shape the contract does not allow. */
export class HookFailedError extends Error {
  override readonly name = "HookFailedError"
  readonly code = "hook_failed"
  constructor(readonly hook: string, readonly point: HookPoint, detail: string) {
    super(`hook_failed: ${point} hook "${hook}" ${detail}`)
  }
}

export const HOOK_POINTS = ["beforeIngest", "afterRetrieve"] as const
export type HookPoint = (typeof HOOK_POINTS)[number]

/**
 * How long one hook call may take. Ingest is a background job; retrieval is inside a request with its own deadline, so
 * a hook there gets little. Fixed on purpose: a slow hook is a bug in the hook, not something to configure around.
 */
export const HOOK_TIMEOUT_MS: Readonly<Record<HookPoint, number>> = { beforeIngest: 30_000, afterRetrieve: 2_000 }

/** What a rejection reason may look like when stored and shown: one line, at most 200 characters. */
const REASON_MAX_CHARS = 200
/** A title a hook gives is stored as one line, cut to this length. */
const TITLE_MAX_CHARS = 500

type Registration = { readonly id: string; readonly hooks: ProcessingHooks; readonly origin: string }

export class HookRegistry {
  readonly #entries: Registration[] = []

  /** `origin` is the name of the registering plugin, used to identify it in errors. Hooks run in registration order. */
  register(id: string, hooks: ProcessingHooks, origin: string): void {
    if (!PROVIDER_ID_PATTERN.test(id)) {
      throw new ProviderRegistrationError(`${origin}: hooks id "${id}" is invalid; use 1 to 64 of a-z, 0-9, '-', '_', starting with a letter`)
    }
    const existing = this.#entries.find((entry) => entry.id === id)
    if (existing !== undefined) throw new ProviderRegistrationError(`${origin}: hooks id "${id}" is already registered by ${existing.origin}`)
    if (typeof hooks !== "object" || hooks === null) throw new ProviderRegistrationError(`${origin}: hooks "${id}" must be an object`)
    const record = hooks as Readonly<Record<string, unknown>>
    const unknown = Object.keys(record).filter((key) => !(HOOK_POINTS as readonly string[]).includes(key))
    if (unknown.length > 0) {
      throw new ProviderRegistrationError(`${origin}: hooks "${id}" has no hook point named ${unknown.map((key) => `"${key}"`).join(", ")}; the points are ${HOOK_POINTS.join(", ")}`)
    }
    const given = HOOK_POINTS.filter((point) => record[point] !== undefined)
    if (given.length === 0) throw new ProviderRegistrationError(`${origin}: hooks "${id}" must define ${HOOK_POINTS.join(" or ")}`)
    for (const point of given) {
      if (typeof record[point] !== "function") throw new ProviderRegistrationError(`${origin}: hooks "${id}" ${point} must be a function`)
    }
    this.#entries.push({ id, hooks, origin })
  }

  /** Whether any hook is registered at this point. The pipeline asks this first and does nothing more when it is false. */
  has(point: HookPoint): boolean {
    return this.#entries.some((entry) => entry.hooks[point] !== undefined)
  }

  ids(): readonly string[] {
    return this.#entries.map((entry) => entry.id)
  }

  at(point: HookPoint): readonly { readonly id: string; readonly hooks: ProcessingHooks }[] {
    return this.#entries.filter((entry) => entry.hooks[point] !== undefined)
  }

  /** For tests only: removes all registered hooks. */
  clear(): void {
    this.#entries.length = 0
  }
}

/** Per process, like the provider registries. */
export const hookRegistry = new HookRegistry()

/**
 * Runs one hook call under its time limit. The hook gets a signal that aborts on the caller's signal or the limit; a
 * hook that ignores it is still abandoned when the limit passes, and its late answer is discarded.
 */
async function callHook<T>(id: string, point: HookPoint, outer: AbortSignal | undefined, call: (context: HookContext) => T | Promise<T>): Promise<T> {
  outer?.throwIfAborted()
  const limit = HOOK_TIMEOUT_MS[point]
  const timeout = new AbortController()
  const signal = outer === undefined ? timeout.signal : AbortSignal.any([outer, timeout.signal])
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new HookFailedError(id, point, `did not finish within ${String(limit)} ms`)
      timeout.abort(error)
      reject(error)
    }, limit)
  })
  // One job or request signal outlives many hook calls: the listener is taken off again in `finally`.
  let onAbort: (() => void) | undefined
  const cancelled = new Promise<never>((_resolve, reject) => {
    if (outer === undefined) return
    onAbort = () => { reject(outer.reason instanceof Error ? outer.reason : new Error("aborted")) }
    outer.addEventListener("abort", onAbort, { once: true })
  })
  try {
    const running = Promise.resolve().then(() => call({ signal }))
    // The hook's own rejection after the race is over must not become an unhandled rejection.
    running.catch(() => undefined)
    return await Promise.race([running, expired, cancelled])
  } catch (error) {
    if (error instanceof HookFailedError || outer?.aborted === true) throw error
    // The hook's message may quote the content it was given: it is logged, not stored and not returned to callers.
    log.warn("hooks.failed", { hook: id, point }, error instanceof Error ? error : new Error(String(error)))
    throw new HookFailedError(id, point, "threw an error")
  } finally {
    clearTimeout(timer)
    if (onAbort !== undefined) outer?.removeEventListener("abort", onAbort)
  }
}

function oneLine(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, max)
}

export type BeforeIngestOutcome = {
  readonly text: string
  /** The title a hook gave (one line; `""` for none). Absent when no hook changed the title. */
  readonly title?: string
  /** The hooks that replaced the text or the title, in the order they ran. Empty when both are as they were parsed. */
  readonly changedBy: readonly string[]
}

/**
 * Runs every `beforeIngest` hook in order; each sees what the one before it returned. Throws `IngestRejectedError`
 * when a hook rejects and `HookFailedError` when one fails; in both cases nothing of this version may be stored.
 */
export async function runBeforeIngest(
  input: BeforeIngestInput,
  options: { readonly signal?: AbortSignal | undefined; readonly registry?: HookRegistry } = {},
): Promise<BeforeIngestOutcome> {
  const registry = options.registry ?? hookRegistry
  let text = input.text
  let title = input.title ?? ""
  let titleChanged = false
  const changedBy: string[] = []
  const { title: _given, ...untitled } = input
  for (const { id, hooks } of registry.at("beforeIngest")) {
    const current: BeforeIngestInput = Object.freeze({ ...untitled, ...(title === "" ? {} : { title }), source: Object.freeze({ ...input.source }), text })
    const decision: unknown = await callHook(id, "beforeIngest", options.signal, (context) => hooks.beforeIngest?.(current, context))
    if (decision === undefined || decision === null) continue
    if (typeof decision !== "object") throw new HookFailedError(id, "beforeIngest", "must return undefined or a decision object")
    const { action, text: nextText, title: nextTitle, reason } = decision as { readonly action?: unknown; readonly text?: unknown; readonly title?: unknown; readonly reason?: unknown }
    if (action === "accept") continue
    if (action === "reject") {
      const why = typeof reason === "string" ? oneLine(reason, REASON_MAX_CHARS) : ""
      throw new IngestRejectedError(id, why === "" ? "rejected by an ingest hook of this deployment" : why)
    }
    if (action !== "replace") throw new HookFailedError(id, "beforeIngest", 'returned an action other than "accept", "replace" or "reject"')
    if (typeof nextText !== "string") throw new HookFailedError(id, "beforeIngest", 'returned "replace" without a text string')
    if (nextText.length > CONTENT_MAX_CHARS) throw new HookFailedError(id, "beforeIngest", `returned ${String(nextText.length)} characters, over the ${String(CONTENT_MAX_CHARS)}-character document limit`)
    if (nextText.trim() === "") throw new HookFailedError(id, "beforeIngest", 'returned "replace" with blank text; reject the version instead')
    if (nextTitle !== undefined && typeof nextTitle !== "string") throw new HookFailedError(id, "beforeIngest", "returned a title that is not a string")
    const cleanTitle = nextTitle === undefined ? title : oneLine(nextTitle, TITLE_MAX_CHARS)
    if (nextText !== text || cleanTitle !== title) changedBy.push(id)
    if (cleanTitle !== title) titleChanged = true
    text = nextText
    title = cleanTitle
  }
  return { text, ...(titleChanged ? { title } : {}), changedBy }
}

export type AfterRetrieveOutcome = {
  /** The results that stay, by id, with the text each one leaves with. Ids absent from the map are dropped. */
  readonly kept: ReadonlyMap<string, string>
  readonly dropped: number
  readonly rewritten: number
}

/**
 * Runs every `afterRetrieve` hook in order; each sees only what the ones before it kept, with their rewrites. The
 * outcome can only be a subset of `input.results`: an id the engine did not hand out, or one listed twice, throws
 * `HookFailedError`, and nothing but `text` is read from a hook's answer.
 */
export async function runAfterRetrieve(
  input: AfterRetrieveInput,
  options: { readonly signal?: AbortSignal | undefined; readonly registry?: HookRegistry } = {},
): Promise<AfterRetrieveOutcome> {
  const registry = options.registry ?? hookRegistry
  let results = input.results
  for (const { id, hooks } of registry.at("afterRetrieve")) {
    const current: AfterRetrieveInput = Object.freeze({
      ...input, space_ids: Object.freeze([...input.space_ids]), results: Object.freeze(results.map((result) => Object.freeze({ ...result }))),
    })
    const decision: unknown = await callHook(id, "afterRetrieve", options.signal, (context) => hooks.afterRetrieve?.(current, context))
    if (decision === undefined || decision === null) continue
    if (!Array.isArray(decision)) throw new HookFailedError(id, "afterRetrieve", "must return undefined or an array of results")
    const offered = new Map(results.map((result) => [result.id, result]))
    const texts = new Map<string, string>()
    for (const item of decision as readonly unknown[]) {
      if (typeof item !== "object" || item === null) throw new HookFailedError(id, "afterRetrieve", "returned an item that is not an object")
      const { id: resultId, text } = item as { readonly id?: unknown; readonly text?: unknown }
      const original = typeof resultId === "string" ? offered.get(resultId) : undefined
      if (typeof resultId !== "string" || original === undefined) throw new HookFailedError(id, "afterRetrieve", "returned a result it was not given; a hook may drop or rewrite results, not add them")
      if (texts.has(resultId)) throw new HookFailedError(id, "afterRetrieve", "returned the same result twice")
      if (text !== undefined && typeof text !== "string") throw new HookFailedError(id, "afterRetrieve", "returned a text that is not a string")
      texts.set(resultId, text ?? original.text)
    }
    // The engine's own copies, in the engine's order, with only the text replaced.
    results = results.flatMap((result) => {
      const text = texts.get(result.id)
      return text === undefined ? [] : [text === result.text ? result : { ...result, text }]
    })
  }
  const before = new Map(input.results.map((result) => [result.id, result.text]))
  const kept = new Map(results.map((result) => [result.id, result.text]))
  return {
    kept,
    dropped: before.size - kept.size,
    rewritten: [...kept].filter(([id, text]) => before.get(id) !== text).length,
  }
}
