import type { FilePayload } from "@mirabase/document-parsing"
import {
  checkAsrProvider as checkAsrOutput,
  checkOcrProvider as checkOcrOutput,
  type ConformanceCheck,
  type ConformancePort,
  type ConformanceReport,
  type RecognitionConformanceOptions,
} from "@mirabase/plugin-api"

import { OcrCapabilityResultSchema } from "../recognition-schemas/ocr.js"
import { RawAsrSchema } from "../recognition-schemas/asr.js"
import { builtInFormatOf } from "../parsers.js"
import { pluginDocument } from "../plugin-parser.js"
import type { AsrProvider, OcrProvider } from "./ports.js"
import { FileParserRegistry, type FileParser } from "./file-parsers.js"
import {
  HookRegistry,
  IngestRejectedError,
  runAfterRetrieve,
  runBeforeIngest,
  type BeforeIngestInput,
  type ProcessingHooks,
  type RetrievedResult,
} from "./hooks.js"

/**
 * The conformance kit for the model ports now lives in `@mirabase/plugin-api` (`packages/plugin-api/src/conformance.ts`),
 * so a plugin author can run it without a checkout of the engine. This module re-exports it under the names it always
 * had. The two recognition checks are wrapped: inside the engine they validate a success against the engine's own
 * schemas (`adapters/recognition-schemas/`), which bound sizes and languages beyond the package's structural check.
 *
 * The package also has structural checks for file parsers and processing hooks under the same names. The engine's
 * versions below are stricter and are the ones this module exports: they run the parser's output and the hooks through
 * the engine's own acceptance code (`pluginDocument`, `builtInFormatOf`, `HookRegistry`), which the package cannot
 * import. `plugin-api-parity.test.ts` checks that the package's structural rules accept and refuse what this code does.
 */
export type {
  ConformanceCheck,
  ConformancePort,
  ConformanceReport,
  EmbeddingConformanceOptions,
  RecognitionConformanceOptions,
  RerankConformanceOptions,
} from "@mirabase/plugin-api"
export {
  checkAnswerProvider,
  checkEmbeddingProvider,
  checkJsonChatProvider,
  checkRerankProvider,
  checkWebSearchProvider,
} from "@mirabase/plugin-api"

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

export function checkOcrProvider(provider: OcrProvider, options: RecognitionConformanceOptions, label = "ocr"): Promise<ConformanceReport> {
  return checkOcrOutput(provider, { accepts: (parsed) => OcrCapabilityResultSchema.safeParse(parsed).success, ...options }, label)
}

export function checkAsrProvider(provider: AsrProvider, options: RecognitionConformanceOptions, label = "asr"): Promise<ConformanceReport> {
  return checkAsrOutput(provider, { accepts: (parsed) => RawAsrSchema.safeParse(parsed).success, ...options }, label)
}

export type FileParserConformanceOptions = {
  /** A file of the format the parser claims, with text in it. */
  readonly sample: FilePayload
}

/**
 * File parser (`file-parsers.ts`): the claims are well formed and none is a built-in format; a sample file gives a
 * document the engine accepts (`pluginDocument`: text, an allowed format, plain-data metadata within the size limit)
 * with text in it; the same bytes give the same document twice, since a failed job is retried and a file is parsed
 * again for deduplication; the input bytes are left as they were; the output survives a structured clone, because it
 * crosses from the extraction worker to the pipeline's thread; and bytes that are not the format end in an `Error` or
 * a valid document, never in a non-error throw.
 *
 * What this cannot check is time and memory: in the engine the parser runs under the extraction worker's budget.
 */
export function checkFileParser(id: string, parser: FileParser, options: FileParserConformanceOptions): Promise<ConformanceReport> {
  // Plain Uint8Array copies, as the package's check gives: `FilePayload.bytes` promises no more, whatever the worker passes.
  const copy = (): FilePayload => ({ ...options.sample, bytes: Uint8Array.from(options.sample.bytes) })
  return run("parser", id, [
    ["claims", async (record) => {
      new FileParserRegistry().register(id, parser, "conformance")
      const claims = [...(parser.extensions ?? []), ...(parser.mediaTypes ?? [])]
      const builtIn = claims.filter((claim) => builtInFormatOf(claim) !== undefined)
      record("register accepts the id, the extensions and the media types", true)
      record("no claim is a built-in format", builtIn.length === 0, builtIn.join(","))
      const name = options.sample.filename.toLowerCase()
      const type = (options.sample.mime.split(";")[0] ?? "").trim().toLowerCase()
      record("the sample file is one the parser claims", (parser.extensions ?? []).some((extension) => name.endsWith(extension)) || (parser.mediaTypes ?? []).includes(type))
    }],
    ["document", async (record) => {
      const file = copy()
      const output: unknown = await parser.parse(file)
      const document = pluginDocument(id, file, output)
      record("is accepted by the engine", true)
      record("has text", document.content !== "" && document.noRecallableContent === undefined)
      record("leaves the input bytes unchanged", Buffer.from(file.bytes).equals(Buffer.from(options.sample.bytes)))
      record("survives a structured clone", JSON.stringify(structuredClone(output)) === JSON.stringify(output))
    }],
    ["repeatable", async (record) => {
      const first = pluginDocument(id, options.sample, await parser.parse(copy()))
      const second = pluginDocument(id, options.sample, await parser.parse(copy()))
      record("the same bytes give the same document", JSON.stringify(first) === JSON.stringify(second))
    }],
    ["damaged input", async (record) => {
      for (const [label, bytes] of [["empty", new Uint8Array(0)], ["random bytes", Uint8Array.from({ length: 512 }, (_unused, index) => (index * 151 + 7) % 256)]] as const) {
        let outcome: "document" | "error" | "non-error throw"
        try {
          pluginDocument(id, options.sample, await parser.parse({ ...options.sample, bytes: Uint8Array.from(bytes) }))
          outcome = "document"
        } catch (error) {
          outcome = error instanceof Error ? "error" : "non-error throw"
        }
        record(`${label}: a document or an Error`, outcome !== "non-error throw", outcome)
      }
    }],
  ])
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

type IngestOutcome = { readonly kind: "kept" | "replaced"; readonly text: string } | { readonly kind: "rejected"; readonly reason: string }

async function ingestOutcome(id: string, hooks: ProcessingHooks, input: BeforeIngestInput): Promise<IngestOutcome> {
  const registry = new HookRegistry()
  registry.register(id, hooks, "conformance")
  try {
    const outcome = await runBeforeIngest(input, { registry })
    return { kind: outcome.changedBy.length === 0 ? "kept" : "replaced", text: outcome.text }
  } catch (error) {
    if (error instanceof IngestRejectedError) return { kind: "rejected", reason: error.reason }
    throw error
  }
}

/**
 * `beforeIngest` (`hooks.ts`): for each text the hook answers within the contract (keep, replace with non-blank text
 * within the document limit, or reject), without changing the input it was given (the engine freezes it) and within
 * the time limit; the same text gets the same answer twice, since a retried job runs the hook again; and a long text
 * (200,000 characters) is answered in time too.
 */
export function checkBeforeIngestHook(id: string, hooks: ProcessingHooks, options: BeforeIngestConformanceOptions = {}): Promise<ConformanceReport> {
  const texts = [HOOK_SAMPLE.text, ...(options.texts ?? [])]
  return run("hooks", id, [
    ["registration", async (record) => {
      new HookRegistry().register(id, hooks, "conformance")
      record("defines beforeIngest", typeof hooks.beforeIngest === "function")
    }],
    ["decision", async (record) => {
      for (const [index, text] of texts.entries()) {
        const outcome = await ingestOutcome(id, hooks, { ...HOOK_SAMPLE, text })
        record(`text ${String(index + 1)}: within the contract`, true, outcome.kind)
        const again = await ingestOutcome(id, hooks, { ...HOOK_SAMPLE, text })
        record(`text ${String(index + 1)}: the same answer twice`, JSON.stringify(outcome) === JSON.stringify(again))
      }
    }],
    ["long text", async (record) => {
      const outcome = await ingestOutcome(id, hooks, { ...HOOK_SAMPLE, text: `${HOOK_SAMPLE.text}\n`.repeat(2_500).slice(0, 200_000) })
      record("answered within the time limit", true, outcome.kind)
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
 * `afterRetrieve` (`hooks.ts`): for each list of results the hook answers within the contract: nothing, or a list
 * that names only results it was given, each at most once, with string texts. That is the "drop or rewrite, never
 * add" rule, and the engine enforces it on every call, so a hook that fails here would fail requests. Also: the input
 * is left unchanged (the engine freezes it), an empty list is handled, the same results get the same answer twice,
 * and the answer comes within the time limit.
 */
export function checkAfterRetrieveHook(id: string, hooks: ProcessingHooks, options: AfterRetrieveConformanceOptions = {}): Promise<ConformanceReport> {
  const lists = [RETRIEVED_SAMPLE, [], ...(options.results ?? [])]
  const answer = async (results: readonly RetrievedResult[]): Promise<string> => {
    const registry = new HookRegistry()
    registry.register(id, hooks, "conformance")
    const outcome = await runAfterRetrieve({ tenant: "conformance", space_ids: ["col_1"], task: "When is the launch?", results }, { registry })
    return JSON.stringify([...outcome.kept])
  }
  return run("hooks", id, [
    ["registration", async (record) => {
      new HookRegistry().register(id, hooks, "conformance")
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
