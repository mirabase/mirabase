import type {
  AnswerModelProvider,
  AsrProvider,
  ClassifyProvider,
  DistillProvider,
  EmbeddingProvider,
  FilePayload,
  OcrProvider,
  RerankProvider,
  WebSearchPortProvider,
} from "./ports.js"
import {
  afterRetrieveDecisionProblem,
  beforeIngestDecisionProblem,
  fileParserOutputProblems,
  fileParserProblems,
  HOOK_TIMEOUT_MS,
  processingHooksProblems,
  type AfterRetrieveInput,
  type BeforeIngestInput,
  type FileParser,
  type HookPoint,
  type ProcessingHooks,
  type RetrievedResult,
} from "./parser-hooks.js"
import { PROVIDER_ID_PATTERN, type ProviderPort } from "./plugin.js"

/**
 * Conformance tests: one set of checks every implementation must pass, built-in or third-party. They are independent of
 * any test framework: each returns a report, and any framework can assert `report.ok` (the engine's own cases, in
 * `apps/mirabase-engine/src/adapters/registry/conformance.test.ts`, run it against every built-in implementation behind a
 * local stub service).
 *
 * The checks cover the contracts the engine depends on, not quality: correct dimensions, correct order, numeric scores,
 * stopping on cancellation, no request for empty input. Quality must be evaluated on a real corpus. Some checks send
 * real requests (embedding, rerank, generation), which costs money against a paid service; third-party authors usually
 * run them against a local service or a stub.
 */
export type ConformanceCheck = { readonly name: string; readonly ok: boolean; readonly detail?: string }
/** The eight model ports, plus the two kinds of plugin that are not model providers. */
export type ConformancePort = ProviderPort | "parser" | "hooks"

export type ConformanceReport = {
  readonly port: ConformancePort
  readonly provider: string
  readonly ok: boolean
  readonly checks: readonly ConformanceCheck[]
}

type Check = (record: (name: string, ok: boolean, detail?: string) => void) => Promise<void>

async function run(port: ConformancePort, provider: string, checks: readonly [string, Check][]): Promise<ConformanceReport> {
  const results: ConformanceCheck[] = []
  for (const [name, check] of checks) {
    const before = results.length
    try {
      await check((detail, ok, why) => results.push({ name: `${name}: ${detail}`, ok, ...(why === undefined ? {} : { detail: why }) }))
      if (results.length === before) results.push({ name, ok: true })
    } catch (error) {
      results.push({ name, ok: false, detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) })
    }
  }
  return { port, provider, ok: results.every((check) => check.ok), checks: results }
}

/** A signal that is already aborted must cause a rejection, before any request is sent. */
async function rejectsWhenAborted(work: (signal: AbortSignal) => Promise<unknown>): Promise<boolean> {
  const controller = new AbortController()
  controller.abort(new DOMException("conformance", "AbortError"))
  try {
    await work(controller.signal)
    return false
  } catch {
    return true
  }
}

const SAMPLE_TEXTS = ["Mirabase keeps notes and files.", "The cat sleeps on the warm windowsill.", "季度报告在周五发布。"]

export type EmbeddingConformanceOptions = {
  /** Expected dimension; defaults to the `dimensions` the implementation reports, then 1024. */
  readonly dimensions?: number
}

/**
 * Embedding: `model` is a non-empty label (it identifies the vector space; changing it requires re-embedding
 * everything); one vector per text, matching in count and order; the dimension equals `dimensions`; vectors are finite
 * numbers with length 1 (the index compares by cosine and the engine computes centroids from them); the same text gives
 * the same result twice; empty input returns empty; cancellation stops the call.
 */
export function checkEmbeddingProvider(provider: EmbeddingProvider, options: EmbeddingConformanceOptions = {}): Promise<ConformanceReport> {
  const dimensions = options.dimensions ?? provider.dimensions ?? 1024
  return run("embedding", provider.model, [
    ["model label", async (record) => record("is a non-empty string", typeof provider.model === "string" && provider.model.trim() !== "")],
    ["document vectors", async (record) => {
      const vectors = await provider.embed(SAMPLE_TEXTS, "document")
      record("one vector per text", vectors.length === SAMPLE_TEXTS.length, `got ${String(vectors.length)}`)
      record(`each has ${String(dimensions)} dimensions`, vectors.every((vector) => vector.length === dimensions),
        `got ${[...new Set(vectors.map((vector) => vector.length))].join(", ")}`)
      record("values are finite numbers", vectors.every((vector) => vector.every((value) => typeof value === "number" && Number.isFinite(value))))
      record("vectors are L2-normalized", vectors.every((vector) => Math.abs(Math.hypot(...vector) - 1) < 1e-3))
    }],
    ["order and determinism", async (record) => {
      const forward = await provider.embed([SAMPLE_TEXTS[0] ?? "", SAMPLE_TEXTS[1] ?? ""], "document")
      const backward = await provider.embed([SAMPLE_TEXTS[1] ?? "", SAMPLE_TEXTS[0] ?? ""], "document")
      const same = (left: readonly number[] | undefined, right: readonly number[] | undefined): boolean =>
        left !== undefined && right !== undefined && left.length === right.length && left.every((value, index) => Math.abs(value - (right[index] ?? Number.NaN)) < 1e-4)
      record("vectors come back in input order", same(forward[0], backward[1]) && same(forward[1], backward[0]))
    }],
    ["query vectors", async (record) => {
      const [vector] = await provider.embed([SAMPLE_TEXTS[0] ?? ""], "query")
      record(`query vector has ${String(dimensions)} dimensions`, vector?.length === dimensions)
    }],
    ["empty input", async (record) => record("returns no vectors", (await provider.embed([], "document")).length === 0)],
    ["cancellation", async (record) => record("an aborted signal rejects", await rejectsWhenAborted((signal) => provider.embed(SAMPLE_TEXTS, "document", signal)))],
  ])
}

export type RerankConformanceOptions = {
  /**
   * Whether the implementation returns scores. A scoring one (the engine's relevance floor relies on it) must score
   * every item; a non-scoring one (order only) must score none. Defaults to true.
   */
  readonly scored?: boolean
  /**
   * Whether the obviously relevant item must rank first. Enable it against a real model; a stub service may not
   * understand semantics.
   */
  readonly expectRelevantFirst?: boolean
}

/**
 * Rerank: returns at most `topN` and at most the number of candidates; `index` is the candidate's own `index` as passed
 * in (not the array position) and is unique; scores are either present and finite on every item or absent on all; no
 * candidates returns empty without sending a request; cancellation stops the call.
 */
export function checkRerankProvider(provider: RerankProvider, options: RerankConformanceOptions = {}): Promise<ConformanceReport> {
  const scored = options.scored ?? true
  // Indexes deliberately do not start at 0: the engine passes positions in its pool and the implementation must return
  // them unchanged.
  const candidates = [
    { index: 10, text: "Paris is the capital of France." },
    { index: 11, text: "Bananas are rich in potassium." },
    { index: 12, text: "The Eiffel Tower is in Paris, France." },
    { index: 13, text: "Rust has a borrow checker." },
  ]
  const query = "What is the capital of France?"
  return run("rerank", provider.model, [
    ["model label", async (record) => record("is a non-empty string", typeof provider.model === "string" && provider.model.trim() !== "")],
    ["results", async (record) => {
      const results = await provider.rerank(query, candidates, 3)
      const indexes = results.map((result) => result.index)
      record("at most topN results", results.length <= 3 && results.length >= 1, `got ${String(results.length)}`)
      record("indexes are the candidates' own", indexes.every((index) => candidates.some((candidate) => candidate.index === index)), indexes.join(","))
      record("no index twice", new Set(indexes).size === indexes.length)
      if (scored) {
        record("every result has a finite score", results.every((result) => typeof result.score === "number" && Number.isFinite(result.score)))
        record("best first", results.every((result, position) => position === 0 || (results[position - 1]?.score ?? 0) >= (result.score ?? 0)))
      } else {
        record("no result has a score", results.every((result) => result.score === undefined))
      }
      if (options.expectRelevantFirst === true) record("a relevant candidate ranks first", results[0]?.index === 10 || results[0]?.index === 12)
    }],
    ["topN larger than the pool", async (record) => {
      const results = await provider.rerank(query, candidates.slice(0, 2), 10)
      record("at most as many results as candidates", results.length <= 2)
    }],
    ["no candidates", async (record) => record("returns no results", (await provider.rerank(query, [], 5)).length === 0)],
    ["cancellation", async (record) => record("an aborted signal rejects", await rejectsWhenAborted((signal) => provider.rerank(query, candidates, 3, signal)))],
  ])
}

const JSON_PROMPT = "Return the JSON object {\"ok\": true} and nothing else."

/**
 * Distillation and classification (system prompt plus user input, returning JSON text): the result is one of
 * `generated` (with a string), `failed` (with a reason) or `not_configured`; the text of `generated` is a JSON object
 * (the engine parses and validates it again; this only checks that it is JSON); cancellation stops the call.
 */
export function checkJsonChatProvider(provider: DistillProvider | ClassifyProvider, label = "json-chat"): Promise<ConformanceReport> {
  const call = (signal?: AbortSignal) => "extractFacts" in provider
    ? provider.extractFacts(JSON_PROMPT, signal)
    : provider.classifyEvents(JSON_PROMPT, signal)
  return run("extractFacts" in provider ? "distill" : "classify", label, [
    ["result", async (record) => {
      const result = await call()
      record("is generated, failed or not_configured", ["generated", "failed", "not_configured"].includes(result.kind), result.kind)
      if (result.kind === "generated") {
        let parsed: unknown
        try {
          parsed = JSON.parse(result.json)
        } catch {
          parsed = undefined
        }
        record("generated text is a JSON object", typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      }
      if (result.kind === "failed") record("failure carries a reason", typeof result.reason === "string" && result.reason !== "")
      if (result.kind === "not_configured") record("not_configured matches configured: false", provider.configured === false)
    }],
    ["cancellation", async (record) => {
      // An implementation without a model sends nothing, so there is nothing to cancel.
      if (provider.configured === false) return record("not configured: skipped", true)
      record("an aborted signal rejects", await rejectsWhenAborted((signal) => call(signal)))
    }],
  ])
}

/**
 * Answer: the result is `generated` (with an answer), `failed` or `not_configured`; streaming deltas are strings; an
 * implementation with `configured: false` returns `not_configured`; cancellation stops the call. Whether the answer
 * cites `[c1]` depends on the prompt and is not checked here.
 */
export function checkAnswerProvider(provider: AnswerModelProvider, label = "answer"): Promise<ConformanceReport> {
  const contexts = [{ index: 1, label: "c1", title: "plan.md", text: "The launch moved to Friday 21 November." }]
  return run("answer", label, [
    ["result", async (record) => {
      const deltas: unknown[] = []
      const result = await provider.generateAnswer("When is the launch?", contexts, (chunk) => deltas.push(chunk))
      record("is generated, failed or not_configured", ["generated", "failed", "not_configured"].includes(result.kind), result.kind)
      if (result.kind === "generated") record("answer is a non-empty string", typeof result.answer === "string" && result.answer !== "")
      if (provider.configured === false) record("configured: false answers not_configured", result.kind === "not_configured")
      record("stream deltas are strings", deltas.every((delta) => typeof delta === "string"))
    }],
    ["cancellation", async (record) => {
      if (provider.configured === false) return record("not configured: skipped", true)
      record("an aborted signal rejects", await rejectsWhenAborted((signal) => provider.generateAnswer("When?", contexts, undefined, undefined, undefined, signal)))
    }],
  ])
}

export type RecognitionConformanceOptions = {
  /** Sample file to recognize (an image or a recording). */
  readonly sample: FilePayload
  /**
   * Decides whether the parsed `stdout` of a success is acceptable. Defaults to the structural checks
   * `isOcrOutput` and `isAsrOutput`; the engine passes its own schemas, which also bound sizes and languages.
   */
  readonly accepts?: (parsed: unknown) => boolean
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const isText = (value: unknown): boolean => typeof value === "string" && value.trim() !== ""
const isCount = (value: unknown, least: number): boolean => typeof value === "number" && Number.isInteger(value) && value >= least
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0
const inUnit = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1

/**
 * The OCR output contract: `{ lines }`, each line with non-empty `text`, an integer `order` (reading order within the
 * page), a `box` in normalized coordinates that stays inside the page, and optionally `page` (from 1; required for
 * PDFs), `confidence` (0 to 1) and `rotation_degrees` (0 to 359).
 */
export function isOcrOutput(parsed: unknown): boolean {
  if (!isRecord(parsed) || !Array.isArray(parsed["lines"])) return false
  return parsed["lines"].every((line: unknown) => {
    if (!isRecord(line) || !isText(line["text"]) || !isCount(line["order"], 0)) return false
    const box = line["box"]
    if (!isRecord(box)) return false
    const { x, y, width, height } = box
    if (!inUnit(x) || !inUnit(y) || !inUnit(width) || !inUnit(height) || width <= 0 || height <= 0 || x + width > 1 || y + height > 1) return false
    return (line["page"] === undefined || isCount(line["page"], 1))
      && (line["confidence"] === undefined || inUnit(line["confidence"]))
      && (line["rotation_degrees"] === undefined || (isCount(line["rotation_degrees"], 0) && (line["rotation_degrees"] as number) <= 359))
  })
}

/**
 * The transcription output contract: `{ segments, language? }` with at least one segment; each has `id`, non-empty
 * `text`, `start_ms` before `end_ms` and a `words` array (it may be empty); segments do not overlap and are in order.
 */
export function isAsrOutput(parsed: unknown): boolean {
  if (!isRecord(parsed) || !Array.isArray(parsed["segments"]) || parsed["segments"].length === 0) return false
  if (parsed["language"] !== undefined && typeof parsed["language"] !== "string") return false
  let previousEnd = 0
  for (const segment of parsed["segments"] as readonly unknown[]) {
    if (!isRecord(segment) || !isText(segment["id"]) || !isText(segment["text"]) || !Array.isArray(segment["words"])) return false
    const start = segment["start_ms"]
    const end = segment["end_ms"]
    if (!isTime(start) || !isTime(end) || end <= start || start < previousEnd) return false
    previousEnd = end
  }
  return true
}

/**
 * OCR and transcription: the result has the shape of the command-line contract (`stdout`, `stderr`, `status`), and with
 * exit code 0 `stdout` is JSON of the output contract (`isOcrOutput`, `isAsrOutput`). Rate limiting must return exit
 * code 75 (the engine retries it as a rate limit); other failures return a non-zero code.
 */
export function checkOcrProvider(provider: OcrProvider, options: RecognitionConformanceOptions, label = "ocr"): Promise<ConformanceReport> {
  return run("ocr", label, [["result", async (record) => {
    const result = await provider.recognize(options.sample)
    record("has stdout, stderr and status", typeof result.stdout === "string" && typeof result.stderr === "string" && (typeof result.status === "number" || result.status === null))
    if (result.status === 0) {
      let parsed: unknown
      try { parsed = JSON.parse(result.stdout) } catch { parsed = undefined }
      record("stdout of a success is the OCR JSON", (options.accepts ?? isOcrOutput)(parsed))
    }
  }]])
}

export function checkAsrProvider(provider: AsrProvider, options: RecognitionConformanceOptions, label = "asr"): Promise<ConformanceReport> {
  return run("asr", label, [["result", async (record) => {
    const result = await provider.transcribe(options.sample)
    record("has stdout, stderr and status", typeof result.stdout === "string" && typeof result.stderr === "string" && (typeof result.status === "number" || result.status === null))
    if (result.status === 0) {
      let parsed: unknown
      try { parsed = JSON.parse(result.stdout) } catch { parsed = undefined }
      record("stdout of a success is the ASR JSON", (options.accepts ?? isAsrOutput)(parsed))
    }
  }]])
}

/**
 * Web search: returns an array whose items have string `title`, `url` (http or https) and `content`; at most 20 items.
 */
export function checkWebSearchProvider(provider: WebSearchPortProvider, label = "web-search"): Promise<ConformanceReport> {
  return run("web_search", label, [["results", async (record) => {
    const results = await provider.search("mirabase")
    record("is an array of at most 20", Array.isArray(results) && results.length <= 20)
    record("each has title, url and content", results.every((result) => typeof result.title === "string" && typeof result.content === "string"
      && typeof result.url === "string" && /^https?:\/\//u.test(result.url)))
  }]])
}

export type FileParserConformanceOptions = {
  /** A file of the format the parser claims, with text in it. */
  readonly sample: FilePayload
}

/** The id rule the engine's registries apply (`PROVIDER_ID_PATTERN`), as one check. */
function recordId(record: (name: string, ok: boolean, detail?: string) => void, id: string): void {
  const ok = PROVIDER_ID_PATTERN.test(id)
  record("the id follows the id rules", ok, ok ? undefined : `"${id}": use 1 to 64 of a-z, 0-9, '-', '_', starting with a letter`)
}

/**
 * Whether the engine finds text in `content`: it normalizes the text first (`normalizeDocumentText` in the engine:
 * line breaks folded, NUL characters removed, surrounding whitespace trimmed) and stores a document whose normalized
 * text is empty as one with no recallable content. Zero-width and other control characters are kept by both.
 */
const hasDocumentText = (content: unknown): boolean => typeof content === "string" && content.replaceAll("\u0000", "").trim() !== ""

/**
 * File parser, structurally: the id and registration rules (`fileParserProblems`), the sample is a file the parser
 * claims, the output has the shape the engine accepts (`fileParserOutputProblems`) with text in it, the input bytes are
 * left as they were, the output survives a structured clone (it crosses from the extraction worker to the pipeline's
 * thread), the same bytes give the same output twice, and bytes that are not the format end in an `Error`, a refused
 * output (which the engine fails as it does an `Error`) or a valid output, never in a non-error throw. The engine's own
 * `checkFileParser` also refuses claims of built-in formats and runs the output through its parse stage; run that, or a
 * deployment, before relying on a parser.
 *
 * The parser is given each file's bytes as a plain `Uint8Array`, which is what `FilePayload.bytes` promises. The engine
 * happens to pass a Node `Buffer` today, but a parser must not rely on that: decode with `TextDecoder`, not
 * `bytes.toString("utf8")`, which on a plain `Uint8Array` gives comma-separated numbers instead of the text.
 */
export function checkFileParser(id: string, parser: FileParser, options: FileParserConformanceOptions): Promise<ConformanceReport> {
  const copy = (bytes: Uint8Array = options.sample.bytes): FilePayload => ({ ...options.sample, bytes: Uint8Array.from(bytes) })
  const same = (left: Uint8Array, right: Uint8Array): boolean => left.length === right.length && left.every((byte, index) => byte === right[index])
  return run("parser", id, [
    ["claims", async (record) => {
      recordId(record, id)
      const problems = fileParserProblems(parser)
      record("follow the registration rules", problems.length === 0, problems.length === 0 ? undefined : problems.join("; "))
      const name = options.sample.filename.toLowerCase()
      const type = (options.sample.mime.split(";")[0] ?? "").trim().toLowerCase()
      record("the sample file is one the parser claims", (parser.extensions ?? []).some((extension) => name.endsWith(extension)) || (parser.mediaTypes ?? []).includes(type))
    }],
    ["output", async (record) => {
      const file = copy()
      const output: unknown = await parser.parse(file)
      const problems = fileParserOutputProblems(output)
      record("has the shape the engine accepts", problems.length === 0, problems.length === 0 ? undefined : problems.join("; "))
      const content = (output as { readonly content?: unknown } | null)?.content
      record("has text", hasDocumentText(content))
      record("leaves the input bytes unchanged", same(file.bytes, options.sample.bytes))
      let cloned: boolean
      try { cloned = JSON.stringify(structuredClone(output)) === JSON.stringify(output) } catch { cloned = false }
      record("survives a structured clone", cloned)
    }],
    ["repeatable", async (record) => {
      const first = JSON.stringify(await parser.parse(copy()))
      const second = JSON.stringify(await parser.parse(copy()))
      record("the same bytes give the same output", first === second)
    }],
    ["damaged input", async (record) => {
      const random = Uint8Array.from({ length: 512 }, (_unused, index) => (index * 151 + 7) % 256)
      for (const [label, bytes] of [["empty", new Uint8Array(0)], ["random bytes", random]] as const) {
        let outcome: "output" | "error" | "non-error throw" | "malformed output"
        try {
          outcome = fileParserOutputProblems(await parser.parse(copy(bytes))).length === 0 ? "output" : "malformed output"
        } catch (error) {
          outcome = error instanceof Error ? "error" : "non-error throw"
        }
        // A refused output fails the file in the engine exactly as a thrown Error does, so both are acceptable here.
        record(`${label}: an output or an Error`, outcome !== "non-error throw", outcome)
      }
    }],
  ])
}

/** Calls one hook as the engine does: frozen input, a signal, and the engine's time limit. */
async function callHook<T>(point: HookPoint, call: (context: { readonly signal: AbortSignal }) => T | Promise<T>): Promise<T> {
  const controller = new AbortController()
  const limit = HOOK_TIMEOUT_MS[point]
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`did not finish within ${String(limit)} ms`)
      controller.abort(error)
      reject(error)
    }, limit)
  })
  try {
    const running = Promise.resolve().then(() => call({ signal: controller.signal }))
    running.catch(() => undefined)
    return await Promise.race([running, expired])
  } finally {
    clearTimeout(timer)
  }
}

const HOOK_SAMPLE: BeforeIngestInput = {
  tenant: "conformance",
  entry_id: "ent_conformance",
  version_id: "ver_conformance",
  source: { kind: "file", filename: "notes.md", media_type: "text/markdown" },
  title: "Notes",
  text: "Meeting notes.\nContact: Ada Lovelace <ada@example.com>, +1 415 555 0100.\n季度报告在周五发布。",
  format: "markdown",
}

export type BeforeIngestConformanceOptions = {
  /** Texts to run the hook on, in addition to the built-in sample. */
  readonly texts?: readonly string[]
}

async function ingestAnswer(hooks: ProcessingHooks, text: string): Promise<string> {
  const input: BeforeIngestInput = Object.freeze({ ...HOOK_SAMPLE, source: Object.freeze({ ...HOOK_SAMPLE.source }), text })
  const decision: unknown = await callHook("beforeIngest", (context) => hooks.beforeIngest?.(input, context))
  const problem = beforeIngestDecisionProblem(decision)
  if (problem !== undefined) throw new Error(problem)
  return JSON.stringify(decision ?? null)
}

/**
 * `beforeIngest`, structurally: the id and registration rules (`processingHooksProblems`); for each text the hook answers
 * within the contract (keep, replace with non-blank text within the document limit, or reject) without changing the
 * frozen input and within the engine's time limit; the same text gets the same answer twice, since a retried job runs
 * the hook again; and a long text (200,000 characters) is answered in time too.
 */
export function checkBeforeIngestHook(id: string, hooks: ProcessingHooks, options: BeforeIngestConformanceOptions = {}): Promise<ConformanceReport> {
  const texts = [HOOK_SAMPLE.text, ...(options.texts ?? [])]
  return run("hooks", id, [
    ["registration", async (record) => {
      recordId(record, id)
      const problems = processingHooksProblems(hooks)
      record("follows the registration rules", problems.length === 0, problems.length === 0 ? undefined : problems.join("; "))
      record("defines beforeIngest", typeof hooks.beforeIngest === "function")
    }],
    ["decision", async (record) => {
      for (const [index, text] of texts.entries()) {
        const first = await ingestAnswer(hooks, text)
        record(`text ${String(index + 1)}: within the contract`, true)
        record(`text ${String(index + 1)}: the same answer twice`, first === await ingestAnswer(hooks, text))
      }
    }],
    ["long text", async (record) => {
      await ingestAnswer(hooks, `${HOOK_SAMPLE.text}\n`.repeat(2_500).slice(0, 200_000))
      record("answered within the time limit", true)
    }],
  ])
}

const RETRIEVED_SAMPLE: readonly RetrievedResult[] = [
  { id: "r1", kind: "passage", text: "The launch moved to Friday 21 November. Contact ada@example.com.", title: "plan.md", entry_id: "ent_1", version_id: "ver_1", space_id: "col_1", path: "/plan.md" },
  { id: "r2", kind: "memory", text: "The user prefers answers in Chinese.", entry_id: "ent_2", version_id: "ver_2", space_id: "col_1" },
  { id: "r3", kind: "passage", text: "季度报告在周五发布。", title: "报告.md", entry_id: "ent_3", version_id: "ver_3", space_id: "col_1", path: "/报告.md" },
]

export type AfterRetrieveConformanceOptions = {
  /** Results to run the hook on, in addition to the built-in sample. Ids must be unique within one list. */
  readonly results?: readonly (readonly RetrievedResult[])[]
}

/**
 * `afterRetrieve`, structurally: the id and registration rules; for each list of results the hook answers within the
 * contract (nothing, or only results it was given, each at most once, with string texts: drop or rewrite, never add),
 * without changing the frozen input and within the engine's time limit; an empty list is handled; and the same results
 * get the same answer twice.
 */
export function checkAfterRetrieveHook(id: string, hooks: ProcessingHooks, options: AfterRetrieveConformanceOptions = {}): Promise<ConformanceReport> {
  const lists = [RETRIEVED_SAMPLE, [], ...(options.results ?? [])]
  const answer = async (results: readonly RetrievedResult[]): Promise<string> => {
    const input: AfterRetrieveInput = Object.freeze({
      tenant: "conformance", space_ids: Object.freeze(["col_1"]), task: "When is the launch?",
      results: Object.freeze(results.map((result) => Object.freeze({ ...result }))),
    })
    const decision: unknown = await callHook("afterRetrieve", (context) => hooks.afterRetrieve?.(input, context))
    const problem = afterRetrieveDecisionProblem(decision, results)
    if (problem !== undefined) throw new Error(problem)
    return JSON.stringify(decision ?? null)
  }
  return run("hooks", id, [
    ["registration", async (record) => {
      recordId(record, id)
      const problems = processingHooksProblems(hooks)
      record("follows the registration rules", problems.length === 0, problems.length === 0 ? undefined : problems.join("; "))
      record("defines afterRetrieve", typeof hooks.afterRetrieve === "function")
    }],
    ["decision", async (record) => {
      for (const [index, results] of lists.entries()) {
        const first = await answer(results)
        record(`list ${String(index + 1)}: only drops or rewrites what it was given`, true)
        record(`list ${String(index + 1)}: the same answer twice`, first === await answer(results))
      }
    }],
  ])
}
